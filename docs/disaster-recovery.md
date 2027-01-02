# Disaster Recovery and Business Continuity

This runbook defines recovery targets and step-by-step procedures for restoring AI Enterprise Gateway after a zonal outage, regional outage, Redis memory flush, database corruption, or Terraform state loss.

For single-release container rollbacks, standard in-place Cloud SQL backup restore, PITR cloning, and database password rotation, see [Rollback, Restore, and Password Rotation](rollback.md).

Replace `<PROJECT_ID>`, `<PRIMARY_REGION>`, `<DR_REGION>`, and `<ENV>` with your environment values.

## 1. Recovery Objectives (RPO and RTO)

These are target operational objectives for a practiced SRE team running the documented configuration. Verify actual timings during your own quarterly or semi-annual DR drills, because Cloud SQL cross-region promotion and DNS propagation times vary by region and database size.

| Deployment profile | Failure scenario | Target RPO | Target RTO | Primary recovery mechanism |
| :--- | :--- | :--- | :--- | :--- |
| **`pilot`** (zonal SQL, `BASIC` Redis) | Single-zone outage | Up to 5-15 min (PITR logs) or last daily backup if zone storage unavailable | 30-90 min | Restore/clone `agy-budget-pg-<ENV>` from backup; Redis rebuilds automatically from BigQuery + `budget_counter_snapshots` |
| **`ha_prod`** (regional SQL, `STANDARD_HA` Redis) | Single-zone outage | **0** (synchronous standby for Cloud SQL); seconds (Redis replication) | 1-5 min (automatic) | Cloud SQL `REGIONAL` automatic failover + Memorystore `STANDARD_HA` automatic failover + multi-zone Cloud Run |
| **`ha_prod`** (single region) | Redis flush / crash | Up to ~1 min (`budget_counter_snapshots`) / seconds (BigQuery `ag_finops`) | 5-15 min | Control Plane restarts/resyncs policies, JWKS, users, and spend counters before setting `agy:bootstrap:policies_ready = "1"` |
| **`ha_prod`** (no DR replica) | Accidental data corruption / bad delete | **1 second - 1 minute** (PITR, 7-day window) | 20-60 min | Cloud SQL PITR clone (`docs/rollback.md`) |
| **`ha_prod` + cross-region SQL DR replica** (`enable_sql_dr_replica = true`) | Full primary GCP region outage | **1-5 min** (async replication lag) | 30-90 min | Promote `agy-budget-pg-dr-<ENV>`, stand up Cloud Run + Redis in `<DR_REGION>`, switch DNS/ALB and update `managed_extension_settings.json` / `GATEWAY_PUBLIC_HOST` |
| **BigQuery / KMS** | Accidental dataset/table deletion | N/A (prevented by `bq_deletion_protection` and KMS `prevent_destroy`) | 15-60 min (BigQuery 7-day time travel) | BigQuery time-travel / table snapshots; note that **destroyed KMS key versions cannot be recovered** |

> **Fail-closed during recovery:** Because `BUDGET_FAIL_OPEN=false`, the Gateway returns HTTP `503` while Redis is unreachable or while `agy:bootstrap:policies_ready` is unset. Inference stops cleanly rather than allowing uncapped spend.

## 2. Cloud SQL Cross-Region DR Replica: Failover and Failback

Enable the cross-region replica in `environments/<ENV>/overrides.tfvars` before an incident:

```hcl
enable_sql_dr_replica      = true
sql_dr_replica_region      = "<DR_REGION>"
sql_dr_encryption_key_name = "projects/<PROJECT_ID>/locations/<DR_REGION>/keyRings/<KR>/cryptoKeys/<KEY>" # optional CMEK in DR region
sql_backup_location        = "<MULTI_REGION_OR_DR_REGION>" # optional cross-region backup storage
```

Terraform provisions `agy-budget-pg-dr-<ENV>` in `<DR_REGION>` with the same `max_connections` flag (required by PostgreSQL hot standby), private IP over Private Service Access, `ENCRYPTED_ONLY` SSL, and a maintenance window staggered 1 hour after the primary (Sunday 04:00 UTC). Note that Cloud SQL does not run automated backups on read replicas until they are promoted.

### 2.1 Verify replica readiness (before promoting)

```bash
gcloud sql instances describe "agy-budget-pg-dr-${ENV}" \
  --project="${PROJECT_ID}" \
  --format="yaml(name,region,state,replicaConfiguration,settings.availabilityType,diskEncryptionConfiguration)"
```

Check `cloudsql.googleapis.com/database/replication/replica_lag` in Cloud Monitoring and record the last observed lag timestamp as your actual RPO.

### 2.2 Promote the DR replica (regional failover)

Promotion is a one-way operation that turns `agy-budget-pg-dr-<ENV>` into a standalone writable primary. Pause scheduled jobs in `<PRIMARY_REGION>` first (if the control plane in that region is reachable) so nothing writes to a partially available old primary (split-brain prevention):

```bash
export PROJECT_ID="my-gcp-project"
export PRIMARY_REGION="asia-southeast1"
export DR_REGION="asia-northeast1"
export ENV="prod"

# 1. Pause schedulers in the primary region (best effort if region is degraded)
for job in "agy-idp-directory-sync-${ENV}" "agy-maintenance-${ENV}" "agy-weekly-finops-digest-${ENV}"; do
  gcloud scheduler jobs pause "${job}" --location="${PRIMARY_REGION}" --project="${PROJECT_ID}" || true
done

# 2. Promote the cross-region replica
gcloud sql instances promote-replica "agy-budget-pg-dr-${ENV}" \
  --project="${PROJECT_ID}" --quiet

# 3. Wait until RUNNABLE and enable automated backups + PITR + REGIONAL HA on the new primary
gcloud sql instances describe "agy-budget-pg-dr-${ENV}" --project="${PROJECT_ID}" --format="value(state)"
gcloud sql instances patch "agy-budget-pg-dr-${ENV}" \
  --project="${PROJECT_ID}" \
  --availability-type=REGIONAL \
  --backup-start-time=02:00 \
  --retained-backups-count=14 \
  --enable-point-in-time-recovery \
  --retained-transaction-log-days=7
```

### 2.3 Stand up compute and Redis in `<DR_REGION>`

Cloud Run services, Memorystore Redis, Model Armor templates, and BigQuery datasets are regional. During a full primary-region outage:

1. Ensure the Artifact Registry images (`agy-control-plane` and `agy-litellm-gateway`, plus optional `agy-eval-runner`) are mirrored in a multi-region or `<DR_REGION>` Artifact Registry repository, pinned by `@sha256:` digest.
2. Deploy the DR Terraform state (or workspace `<ENV>-dr`) targeting `<DR_REGION>` with:
   - The new Cloud SQL private IP and server CA certificate (`PG_CA_CERT`) of `agy-budget-pg-dr-<ENV>` (import it into state or point a pre-staged DR stack at it).
   - A fresh `STANDARD_HA` Memorystore Redis 7.2 instance in `<DR_REGION>` (`maxmemory-policy = noeviction`, `redis_enable_rdb_persistence = true`).
   - Regional Secret Manager replicas (include `<DR_REGION>` in `secret_replication_locations` ahead of time so secrets remain readable during a primary-region outage).
   - A Model Armor template in `<DR_REGION>` (or the nearest supported REP).
   - `GATEWAY_PUBLIC_HOST` set to the custom domain fronted by your Global External ALB / DNS, so workstation `managed_extension_settings.json` host pinning does not need to change.
3. Verify the Control Plane in `<DR_REGION>` completes its Redis cold rebuild (Section 3) and `GET /api/v1/health` returns `dbConnected: true`, `redisConnected: true`, `policiesSynced: true`.
4. Update the Global External ALB backend or DNS record to send traffic to `<DR_REGION>`, then run `make verify-prod ENV="${ENV}-dr"`.
5. Note on `ag_finops` and `ag_audit_prompts`: BigQuery datasets in `<PRIMARY_REGION>` cannot be written to while `<PRIMARY_REGION>` is down. Configure the DR stack to write to DR-region datasets (`ag_finops_dr` / `ag_audit_prompts_dr`) with a DR-region KMS key during the failover, and run `backfill_usage_from_logs.py` or a cross-region BigQuery copy/transfer after recovery.

### 2.4 Planned failback to `<PRIMARY_REGION>`

Never switch traffic straight back to the old primary after writes occurred in `<DR_REGION>`.

1. Wait until `<PRIMARY_REGION>` is fully healthy and delete (or rename/retire) the old diverged `agy-budget-pg-<ENV>` instance after taking a final forensic backup. (Remember GCP holds a deleted Cloud SQL instance name for up to 7 days; reuse a fresh name suffix such as `-r2` if failing back immediately.)
2. Create a new cross-region read replica in `<PRIMARY_REGION>` replicating **from** `agy-budget-pg-dr-<ENV>` (`gcloud sql instances create ... --master-instance-name="agy-budget-pg-dr-${ENV}"`).
3. Wait until `replica_lag` drops to near zero.
4. Schedule a short maintenance window (5-15 minutes), pause Cloud Scheduler jobs in `<DR_REGION>`, stop write traffic (set `maintenance` or shift ALB traffic off), verify zero replication lag, and promote the `<PRIMARY_REGION>` replica.
5. Re-enable backups, PITR, and `REGIONAL` HA on the new `<PRIMARY_REGION>` primary, reconcile Terraform state (`terraform state rm` / `terraform import` and `terraform plan` showing zero unexpected changes), switch DNS/ALB back to `<PRIMARY_REGION>`, resume schedulers, and recreate the cross-region DR replica in `<DR_REGION>`.
6. Verify with `make verify-prod ENV="${ENV}"` and merge any BigQuery usage rows collected in `<DR_REGION>` back into the primary `ag_finops` dataset.

## 3. Memorystore Redis `noeviction` and Cold Rebuild

Memorystore Redis (`agy-budget-redis-<ENV>`) stores:

- Budget policies (`agy:policy:*`), user identities (`agy:user_id:*`, `agy:user_email:*`), models (`agy:model:*`), ops settings (`agy:ops:settings`), and broker JWKS (`agy:broker:jwks`).
- Live 5-scope spend counters (`agy:spend:*`) and inflight reservations (`agy:inflight_*`).
- Active device revocations (`agy:revoked:device:<did>`, 3600s TTL), DPoP replay keys (`agy:dpop:jti:*`, 300s TTL), and the 24-hour clean-only Model Armor verdict cache.
- Readiness sentinel `agy:bootstrap:policies_ready` (`"1"`).

Because `maxmemory-policy` is set to `noeviction`, Redis will **not** silently drop keys under memory pressure. Instead, writes fail and the Gateway stops requests with HTTP `503` (`BUDGET_FAIL_OPEN=false`).

### 3.1 Recovering from `OOM` (`noeviction`) saturation

If `redis_memory_high` or `redis_evicted_keys` fires (or the Gateway returns `503` with `OOM command not allowed`):

1. Check memory usage and key counts in Cloud Monitoring (`redis.googleapis.com/stats/memory/usage_ratio`).
2. Scale up `redis_memory_size_gb` in `environments/<ENV>/overrides.tfvars` (for example from `4` to `8` or `16` GiB) and run `terraform apply` (or lower `MODEL_ARMOR_VERDICT_CACHE_TTL_SEC` temporarily to reclaim verdict-cache headroom if needed).
3. On `STANDARD_HA`, scaling up keeps existing keys intact across the resize. Verify Gateway health returns `200` afterward.

### 3.2 Cold rebuild after a Redis flush or instance replacement

On a `BASIC` instance maintenance event (Sunday 04:00 UTC) or after replacing a failed Redis instance:

1. Because `agy:bootstrap:policies_ready` is missing on an empty Redis instance, `gateway/redis_budget.lua` blocks requests (`503`) so zeroed counters cannot leak spend.
2. Roll `agy-control-plane-<ENV>` to trigger a full bootstrap sync (or wait for the next startup sync):
   ```bash
   gcloud run services update "agy-control-plane-${ENV}" \
     --region="${PRIMARY_REGION}" --project="${PROJECT_ID}" \
     --update-labels="redis-rebuild=$(date +%Y%m%d%H%M)"
   ```
3. During startup, `BudgetEngine` (`apps/api/src/services/budgetEngine.ts`):
   - Resyncs all org/BU/team/user policies, active top-ups, user identities, revoked device tombstones (for recently revoked devices), model catalog rows, ops settings, and `agy:broker:jwks` from PostgreSQL.
   - Rebuilds all 5-scope spend counters (`user_daily`, `user_monthly`, `team_monthly`, `bu_monthly`, `org_monthly`) from BigQuery `ag_finops.inference_usage_events` merged with `GREATEST(...)` against PostgreSQL `budget_counter_snapshots` (which snapshots active Redis spend every ~1 minute via `apps/api/src/services/budgetSnapshot.ts`). If BigQuery is temporarily unreachable, it rebuilds from `budget_counter_snapshots` alone.
   - Sets `agy:bootstrap:policies_ready = "1"` **only after** spend counters finish loading.
4. Confirm recovery:
   ```bash
   curl -fsS "${CONTROL_PLANE_URL}/api/v1/health" -H "Authorization: Bearer <TOKEN>"
   ```
   Verify `redisConnected: true`, `policiesSynced: true`, and spot-check a known active user's MTD spend in **People**.
5. Note on `agy:dpop:jti:*` after a cold flush: in-flight DPoP replay keys (300s TTL) are lost. Because DPoP `iat` skew is bounded to `±120s`, any theoretical replay window on an already-captured proof closes within 5 minutes. If a Gateway crash also dropped Redis mid-flight while BigQuery was unreachable, review `budget_counter_snapshots` age in PostgreSQL to confirm drift is under 1 minute.
6. Enable `redis_enable_rdb_persistence = true` on `STANDARD_HA` (`ha_prod`) so 12-hour RDB snapshots shorten recovery after cold restarts (note: `policies_ready` is still verified against BigQuery and `budget_counter_snapshots`).

## 4. BigQuery and Cloud KMS Recovery

- **Accidental table deletion or overwrite:** Keep `bq_deletion_protection = true` in `ha_prod`. BigQuery retains **7 days** of time-travel by default (plus optional fail-safe window). Restore a deleted or overwritten table with `bq cp '<PROJECT_ID>:ag_finops.inference_usage_events@<EPOCH_MS>' '<PROJECT_ID>:ag_finops.inference_usage_events_restored'`.
- **Upgraded pre-`v2.0.0` `prompt_audit_events` expiration:** Verify `expirationTime` is `null` on `ag_audit_prompts.prompt_audit_events` (only `timePartitioning.expirationMs` should be set). See [CHANGELOG.md](../CHANGELOG.md).
- **Cross-region BigQuery DR:** For regulated organizations that must survive a regional BigQuery outage, schedule a daily BigQuery Data Transfer Service dataset copy or snapshot into `<DR_REGION>` (or deploy BigQuery dual-region datasets where available and permitted by residency policy).
- **Cloud KMS keys (`agy-soc-prompt-audit-key` and customer CMEK keys):** Terraform sets `lifecycle { prevent_destroy = true }` and a scheduled destruction duration (default 30 days) on `soc_audit_cmek`. **If a Cloud KMS key version enters `DESTROYED` state, every BigQuery table, Cloud SQL backup, or Redis instance encrypted under that version is permanently unrecoverable (crypto-shredded).** If a key version is accidentally scheduled for destruction (`DESTROY_SCHEDULED`), restore it immediately:
  ```bash
  gcloud kms keys versions restore "<VERSION>" \
    --key="agy-soc-prompt-audit-key" \
    --keyring="agy-governance-kr-${ENV}" \
    --location="${PRIMARY_REGION}" \
    --project="${PROJECT_ID}"
  ```
- **Dropped streaming usage rows:** If Gateway logs show `bq_usage_row_dropped` after a transient BigQuery outage, run the backfill workflow in [Day-2 Operations](operations.md#backfilling-dropped-bigquery-usage-rows).

## 5. Terraform Remote State Protection

- `deploy.sh` requires a remote GCS backend when `SIZING="ha_prod"` (configured via `infra/terraform/backend.tf` using [infra/terraform/backend.tf.example](../infra/terraform/backend.tf.example)).
- Place the state bucket in a **separate administrative GCP project** (or a dedicated bucket outside `agy-cloudbuild-sa`'s write scope), with:
  - Uniform bucket-level access enabled.
  - Object versioning enabled (keep at least 30 noncurrent versions).
  - Dual-region or multi-region storage (covering `<PRIMARY_REGION>` and `<DR_REGION>`).
  - Soft delete enabled (7+ days) and strict IAM (only the CI deployer SA and platform admins).
  - Restrict `roles/storage.objectViewer` and run Terraform `>= 1.11` write-only secret attributes so database passwords and shared secrets do not persist in state.
- **Restoring a corrupted or lost state object:**
  ```bash
  gcloud storage ls -a "gs://<STATE_BUCKET>/agy/${PROJECT_ID}/${ENV}/default.tfstate"
  gcloud storage cp "gs://<STATE_BUCKET>/agy/${PROJECT_ID}/${ENV}/default.tfstate#<GENERATION>" /tmp/recovered.tfstate
  terraform -chdir=infra/terraform state push /tmp/recovered.tfstate
  rm -f /tmp/recovered.tfstate
  terraform -chdir=infra/terraform plan
  ```
- If `default.tfstate` is stuck locked after an interrupted CI run, verify no other Terraform process is running, then run `terraform -chdir=infra/terraform force-unlock <LOCK_ID>`.
- Never commit `infra/terraform/backend.tf`, `*.tfstate*`, or `environments/<ENV>/` to Git.
