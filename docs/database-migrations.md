# Database Schema and Migration Guide

This guide explains how AI Enterprise Gateway manages PostgreSQL 16 schemas, LiteLLM Prisma migrations, and BigQuery additive changes, plus how to add constraints, indexes, and rollbacks safely on live production databases.

## 1. Two Separate PostgreSQL Databases

Cloud SQL PostgreSQL 16 (`agy-budget-pg-<ENV>`) hosts two independent databases on the same private-IP instance:

| Database | Owner | Schema source of truth | Migration runner |
| :--- | :--- | :--- | :--- |
| **`agy_control_plane`** | Control Plane API and Jobs (`@agy/api`) | `db/schema.sql` (~1,421 lines, 46 tables), mirrored in `apps/api/src/db/pgRepository.ts` and SQLite `apps/api/src/db/repository.ts` | `PgControlPlaneRepository.init()` (with advisory lock and version tracking in `agy_schema_meta`) |
| **`litellm`** | LiteLLM Gateway (`gateway/`) | Upstream LiteLLM Prisma schema (bundled in `/opt/prisma`) | Pre-rollout Prisma migration job (or `gateway/entrypoint.sh` when `DISABLE_SCHEMA_UPDATE=false`) |

Keeping both databases separate prevents LiteLLM Prisma migrations from touching Control Plane tables and keeps `docker-compose.yml` aligned with Terraform.

## 2. How `agy_control_plane` Migrations Work

The Control Plane uses idempotent forward DDL (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, and guarded `DO $$ ... $$` constraint blocks) rather than a directory of numbered down-migration files.

- **Schema parity test:** CI runs `schemaParity.test.ts` to verify `db/schema.sql`, `apps/api/src/db/pgRepository.ts`, and SQLite `apps/api/src/db/repository.ts` stay aligned. Whenever you add a table, column, index, or constraint, update all three and bump any post-DDL backfill marker so `CURRENT_SCHEMA_VERSION` changes.
- **Version tracking (`agy_schema_meta`):** `PgControlPlaneRepository.init()` computes `CURRENT_SCHEMA_VERSION` (`computePgSchemaVersion`) and stores it in `agy_schema_meta` (`id = 'default'`). On subsequent boots, if the recorded `schema_version` matches `CURRENT_SCHEMA_VERSION` (`skipIfVersionMatches = true`), `init()` skips DDL completely for fast cold starts.
- **`SKIP_SCHEMA_INIT=true` on scheduled jobs:** `apps/api/src/idpSyncJob.ts`, `apps/api/src/maintenanceJob.ts`, and `apps/api/src/finopsDigestJob.ts` pass `SKIP_SCHEMA_INIT=true`. If `organizations` exists **and** `agy_schema_meta.schema_version` matches `CURRENT_SCHEMA_VERSION`, the job skips `init()`. If the recorded version differs (for example, a job was deployed ahead of the API), `init()` logs a warning and still runs so the job does not fail on a missing column.

### 2.1 Bootstrap advisory lock and lock timeout

When multiple Cloud Run Control Plane instances boot concurrently on a new release, `withBootstrapLock()` (`apps/api/src/db/pgRepository.ts`) serializes schema initialization:

1. Acquires a session-level PostgreSQL advisory lock:
   ```sql
   SELECT pg_advisory_lock(hashtext('agy_control_plane_init'));
   ```
2. Re-checks `agy_schema_meta` inside the lock so the second instance immediately skips DDL if the first instance already upgraded `schema_version`.
3. Applies `DEFAULT_PG_INIT_LOCK_TIMEOUT_MS = 2000` (2 seconds) to avoid queuing behind a long-running table query and blocking all live traffic indefinitely.
4. Executes the DDL body and updates `agy_schema_meta` inside a single `BEGIN ... COMMIT` transaction (rolling back on error).
5. Releases `pg_advisory_unlock(hashtext('agy_control_plane_init'))` in a `finally` block (and discards the pooled connection if unlocking fails).

## 3. Online `NOT VALID` Constraints

Adding a `CHECK` or `FOREIGN KEY` constraint normally takes an `ACCESS EXCLUSIVE` lock while PostgreSQL scans the entire table. On busy production tables, `db/schema.sql` and `pgRepository.ts` therefore add new constraints with **`NOT VALID`** (for example, `issued_keys_auth_phase_check`, `topup_requests_scope_type_check`, `users_role_check`, and `budget_policies` checks).

- `NOT VALID` enforces the constraint immediately on all **new** `INSERT` and `UPDATE` rows with only a brief metadata lock.
- After deploying and confirming no legacy rows violate the rule, validate constraints during a low-traffic window using `VALIDATE CONSTRAINT`, which takes only `SHARE UPDATE EXCLUSIVE` (reads and writes continue):

```sql
-- Find unvalidated constraints in agy_control_plane
SELECT conrelid::regclass AS table_name, conname, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE NOT convalidated
ORDER BY 1, 2;

-- Validate an individual constraint online (example)
ALTER TABLE topup_requests VALIDATE CONSTRAINT topup_requests_scope_type_check;
```

## 4. Creating Large Indexes with `CONCURRENTLY`

Because `PgControlPlaneRepository.init()` runs inside a `BEGIN ... COMMIT` transaction, it cannot run `CREATE INDEX CONCURRENTLY` (PostgreSQL forbids `CONCURRENTLY` inside transaction blocks). For small tables this is instantaneous, but for large production tables (such as `admin_audit_events`, `budget_counter_snapshots`, `trace_spans`, or `access_review_items` at 10,000+ users), use a two-step workflow:

1. **Before** rolling out a release that queries a new index on a large table, connect to `agy_control_plane` (via VPC jump host / IAP tunnel or Cloud SQL Auth Proxy) and create the index outside a transaction:
   ```sql
   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pg_example_ts
     ON admin_audit_events (event_ts DESC);
   ```
2. Verify the build succeeded and did not leave an `INVALID` index behind:
   ```sql
   SELECT schemaname, tablename, indexname, indisvalid
   FROM pg_indexes i
   JOIN pg_class c ON c.relname = i.indexname
   JOIN pg_index x ON x.indexrelid = c.oid
   WHERE NOT x.indisvalid;
   ```
   If an index is `INVALID`, drop it (`DROP INDEX CONCURRENTLY <indexname>;`) and retry.
3. Because `init()` uses `CREATE INDEX IF NOT EXISTS`, the subsequent release sees the existing index and skips rebuilding it.

## 5. `admin_audit_events` Immutability Triggers

`db/schema.sql` installs two triggers on `admin_audit_events`:
- `trg_admin_audit_events_immutable` (`BEFORE UPDATE OR DELETE`)
- `trg_admin_audit_events_no_truncate` (`BEFORE TRUNCATE`)

Both raise an exception unless `app.allow_audit_purge` is set to `'on'` in the active session. Only enable this flag inside an authorized, ticketed DSAR erasure or retention-purge transaction:

```sql
BEGIN;
SET LOCAL app.allow_audit_purge = 'on';
DELETE FROM admin_audit_events WHERE event_ts < NOW() - INTERVAL '7 years';
COMMIT;
```

Using `SET LOCAL` guarantees the override clears automatically when the transaction commits or rolls back.

## 6. Pre-Rollout LiteLLM Prisma Migration Job

By default, if `DISABLE_SCHEMA_UPDATE` is unset or `false`, `gateway/entrypoint.sh` runs a single-process Prisma schema pre-flight before spawning multi-worker Uvicorn/LiteLLM processes:

```bash
DISABLE_SCHEMA_UPDATE=false litellm --config /app/config.yaml --skip_server_startup
```

During high-scale rollouts or autoscaling spikes, running Prisma on every serving Gateway instance slows cold starts and risks concurrent schema-lock contention against `litellm`. In `ha_prod` / `v2.0.0`, Terraform supports setting `DISABLE_SCHEMA_UPDATE=true` on the serving `agy-litellm-gateway-<env>` service and running the dedicated pre-rollout Prisma migration Cloud Run Job once per Gateway image upgrade:

1. Take an on-demand Cloud SQL backup before upgrading `LITELLM_BASE_IMAGE`:
   ```bash
   gcloud sql backups create --instance="agy-budget-pg-${ENV}" \
     --project="${PROJECT_ID}" --description="pre-litellm-upgrade-$(date +%Y%m%d)"
   ```
2. Update the migration job to the new `@sha256:`-pinned Gateway image and execute it with `--wait` **before** shifting serving Gateway traffic.
3. Confirm exit code `0` in Cloud Logging, then roll `agy-litellm-gateway-<ENV>` (with `DISABLE_SCHEMA_UPDATE=true`).

## 7. BigQuery Additive Migrations and Views

- **Additive columns:** `infra/scripts/deploy.sh` (`migrate_bq_additive_columns`) executes `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` statements before rolling the new Gateway, failing loudly on HTTP/SQL errors (while ignoring `404 Not Found` on fresh projects before Terraform creates the tables).
- **Views:** `db/bigquery_views.sql` mirrors the Terraform-managed views in `infra/terraform/modules/observability/main.tf` (`v_tool_usage_unified`, `v_finops_hierarchy_monthly`, `v_finops_focus_daily`, `v_finops_attribution_daily`, and optional `v_reconciliation_daily`).
- **One-time fix for pre-`v2.0.0` installs:** Clear any inherited table-level expiration on `ag_audit_prompts.prompt_audit_events` (so only daily partitions expire):
  ```sql
  ALTER TABLE `<PROJECT_ID>.ag_audit_prompts.prompt_audit_events`
  SET OPTIONS (expiration_timestamp = NULL);
  ```

## 8. Upgrade and Rollback Rules (Expand/Contract)

All schema changes follow **expand/contract**:

1. **Expand:** Add new columns (nullable or with safe defaults), tables, or `NOT VALID` constraints. Both the old (`N-1`) and new (`N`) binaries must tolerate the expanded schema during a rolling deploy.
2. **Migrate / backfill:** Populate new columns online (or inside a bounded idempotent backfill in `init()`).
3. **Contract (later release `N+1` or `N+2`):** Drop obsolete columns only after `N-1` is no longer a rollback target.

Because migrations are forward-only, rolling back from `N` to `N-1` normally requires only pinning the previous `@sha256:` container images (see [Rollback, Restore, and Password Rotation](rollback.md)). If a release includes a breaking constraint change (such as the historical `v1.1.0` `issued_keys.auth_phase = 'eval_runner'` note in `docs/rollback.md`), follow the documented pre-check SQL or restore a PITR clone taken before the upgrade.

### Verify TLS to Cloud SQL

Confirm `PGSSLMODE=verify-ca` (with `PG_CA_CERT` mounted from Cloud SQL's `server_ca_cert`) is active across `agy-control-plane-<env>` and all scheduled Node.js jobs (`server.ts`, `maintenanceJob.ts`, `idpSyncJob.ts`, `bootstrapResetJob.ts`, `finopsDigestJob.ts`). On `agy-litellm-gateway-<env>`, `PG_CA_CERT` is mounted while `PGSSLMODE` defaults to `require` (controlled by `gateway_pg_ssl_mode`) until `gateway/entrypoint.sh` materializes `sslrootcert=` in `DATABASE_URL`.
