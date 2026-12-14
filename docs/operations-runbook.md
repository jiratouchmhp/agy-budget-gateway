# Operations Runbook

Day-2 operating procedures for Platform Operations, FinOps, and Security (SecOps) teams running the Antigravity Enterprise Budget Gateway in production. See the [Architecture Guide](architecture.md) for system internals, the [Deployment Guide](deployment-guide.md) for infrastructure changes, and the [Admin Onboarding Guide](admin-onboarding.md) for Day-0/Day-1 setup.

---

## 1. Managing Hierarchical Budgets & Threshold Policies

All policies are authored in PostgreSQL (`agy_control_plane.budget_policies`) and synchronized immediately to Memorystore Redis (`agy:policy:*`).

### Via the Admin Console

1. Open the Admin Console (`Ops Console` mode) and navigate to **Budget Hierarchy**.
2. Expand `Organization -> Business Unit -> Team -> User` to inspect real-time spend (merged via `Math.max` across PostgreSQL, live BigQuery `ag_finops` rollups via `bigqueryTelemetry.ts`, and live Memorystore Redis spend + inflight reservations).
3. Use **Create** actions to add Organizations, Business Units, Teams, or Users.
4. Click any scope row to open the **Policy Drawer** and update:
   - `monthlyUsdLimit`: Base monthly cap in USD.
   - `dailyUsdLimit`: Optional per-user daily cap (`user_daily`) to stop runaway agent loops before monthly quota is exhausted.
   - `alertPct1` (default `70`), `alertPct2` (default `85`), `downgradePct` (default `90`), `hardStopPct` (default `100`).
   - `downgradeMap`: Model-to-economy fallback mapping applied at `downgradePct` (defaults to downgrading `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`, and 3P Pro/Frontier models to `gemini-4-hydrogen`; economy floor models `gemini-4-hydrogen` and `claude-haiku-5-5` are never downgraded).

### Via Control Plane REST API

Role-based access control is enforced across all 3 auth topologies (`gcp_identity` IAP/OIDC, `oidc_sso` signed `agy_session` cookie or Bearer OIDC, and `local_pilot`/`self_serve` signed `agy_session` cookie) as well as `OIDC_ENFORCE=true`:
- Budget updates (`PUT /api/v1/budgets/*`) require `org_admin`, `bu_admin`, or `team_manager`.
- Hierarchy CRUD (`/api/v1/hierarchy/*`) and Identity routes (`/api/v1/identity*`) require `org_admin` or `bu_admin`.
- Onboarding wizard routes (`/api/v1/onboarding/*`) require `org_admin`.

*(In `oidc_sso` or `local_pilot` browser session modes, replace `-H "Authorization: Bearer <OIDC_OR_IAP_TOKEN>"` in the examples below with `-b cookies.txt` obtained from your authenticated session.)*

```bash
# Update a user's monthly & daily budget policy (syncs to Redis immediately)
curl -X PUT "${CONTROL_PLANE_URL}/api/v1/budgets/user/<USER_UUID>" \
  -H "Authorization: Bearer <OIDC_OR_IAP_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "monthlyUsdLimit": 250,
    "dailyUsdLimit": 40,
    "alertPct1": 70,
    "alertPct2": 85,
    "downgradePct": 90,
    "hardStopPct": 100,
    "updatedBy": "finops-admin@your-company.com"
  }'
```

Supported scope types for `PUT /api/v1/budgets/:scopeType/:scopeId`: `org`, `bu`, `team`, `user`.

Hierarchy CRUD endpoints:
- `GET /api/v1/hierarchy`
- `POST /api/v1/hierarchy/orgs`, `PATCH /api/v1/hierarchy/orgs/:orgId`
- `POST /api/v1/hierarchy/bus`, `PATCH /api/v1/hierarchy/bus/:buId`
- `POST /api/v1/hierarchy/teams`, `PATCH /api/v1/hierarchy/teams/:teamId`
- `POST /api/v1/hierarchy/users`, `PATCH /api/v1/hierarchy/users/:userId`

---

## 2. Top-Up Approvals, Emergency Overrides & Alert Handling

### Reviewing Pending Top-Up Requests

When a scope reaches `100%`, requests fail with `HTTP 429` pointing the developer to `<CONTROL_PLANE_URL>/topup`.

1. Open **Top-Up Approvals** in the Ops Console (or call `GET /api/v1/topups?status=pending`).
2. Review the requester, target scope (`user`, `team`, or `bu`), requested USD, duration (`1–31` days), and justification.
3. Click **Approve** or **Reject** (or invoke the decision endpoint):

```bash
curl -X POST "${CONTROL_PLANE_URL}/api/v1/topups/<REQUEST_UUID>/decide" \
  -H "Authorization: Bearer <OIDC_OR_IAP_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "decision": "approved",
    "approverEmail": "manager@your-company.com",
    "decisionNote": "Approved for release sprint."
  }'
```

Approval executes an atomic conditional update (`status = 'pending'`) inside a single PostgreSQL transaction to prevent double-crediting, adds `temp_topup_usd` with `temp_topup_expires_at`, and pushes the updated hash to Redis immediately. The `HTTP 429` block clears on the next gateway request, and the temporary credit expires automatically in Lua once `now_sec > topup_expires_epoch`.

### Issuing an Emergency Top-Up (`org_admin` / `bu_admin`)

During production incidents, bypass the approval queue via **Emergency Top-Up** in the Ops Console or `POST /api/v1/topups/emergency` (supports `org`, `bu`, `team`, and `user` scopes):

```bash
curl -X POST "${CONTROL_PLANE_URL}/api/v1/topups/emergency" \
  -H "Authorization: Bearer <OIDC_OR_IAP_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "scopeType": "team",
    "scopeId": "<TEAM_ID>",
    "amountUsd": 500,
    "durationDays": 3,
    "reason": "SEV-1 incident mitigation",
    "operatorEmail": "oncall@your-company.com"
  }'
```

This updates `budget_policies` and Redis immediately and records an auto-approved audit entry in `topup_requests` for `user`, `team`, and `bu` scopes.

### Budget Alert Delivery & Dead-Letter Queue

Deduplicated `70%` / `85%` / `90%` / `100%` alerts publish to Pub/Sub topic `agy-budget-alerts-<env>` (`agy-budget-alerts-sub-<env>`, 7-day retention, 5 delivery attempts before routing to `agy-budget-alerts-dlq-<env>`). Configure Slack/Teams webhooks and email recipients under **Ops & Guardrails** (`PUT /api/v1/ops/settings`) and acknowledge ledger alerts via `POST /api/v1/logs/alerts/:alertId/ack`.

Inspect recent budget alerts on the pull subscription (or attach a pull subscription to `agy-budget-alerts-dlq-<ENV>` to inspect messages that exceeded 5 delivery attempts):

```bash
gcloud pubsub subscriptions pull "agy-budget-alerts-sub-<ENV>" \
  --project="<PROJECT_ID>" --limit=10
```

---

## 3. Model Catalog Pricing Updates & Cloud Billing Reconciliation

### Updating Model Rates, Live Redis Propagation & Approved Models

1. Open **Model Catalog & Pricing** in the Ops Console (or call `GET /api/v1/models`, `POST /api/v1/models`, `PATCH /api/v1/models/:modelId`, `DELETE /api/v1/models/:modelId`). Production deployments maintain the 11-model latest-generation catalog (4 first-party Gemini 4 models enabled by default plus 7 latest 3P partner models across Anthropic, OpenAI, and xAI).
2. Update `inputUsdPer1m`, `outputUsdPer1m`, `cachedInputUsdPer1m`, `thinkingOutputUsdPer1m`, `longContextThreshold`, `longContextMultiplier`, `enabled`, or `downgradeTargetModelId` (defaulting to `gemini-4-hydrogen` for Pro/Frontier models).
3. **Live Redis Propagation (Zero Redeploy for Pricing & Guardrails):** Writes to PostgreSQL `model_catalog` and **Operations & Guardrails** (`PUT /api/v1/ops/settings`, including `autoDowngradeEnabled`, `modelArmorMode`, and `failClosedOnRedisError`) propagate immediately to Memorystore Redis (`agy:model:<model_id>` and Ops Guardrail hashes). Running LiteLLM Gateway workers refresh live model rates, downgrade targets, and guardrail settings from Redis on a 15-second in-memory cache (falling back to compiled defaults in [`gateway/callbacks.py`](../gateway/callbacks.py) only if Redis keys are absent), so pricing and guardrail changes apply without restarting or redeploying Cloud Run.
4. **Adding New Upstream Model Garden Routes:** Rebuilding and redeploying the gateway image is required only when onboarding a new publisher route not yet declared in [`gateway/config.yaml`](../gateway/config.yaml):
   - Enable the publisher model in the Vertex AI Model Garden console.
   - Add or uncomment the `model_list` entry (and any effort suffix aliases in `router_settings.model_group_alias`) in [`gateway/config.yaml`](../gateway/config.yaml).
   - Rebuild and redeploy via `infra/scripts/deploy.sh` or Cloud Build + Terraform, then toggle the model on in **Model Catalog & Pricing**.

### Live LLM Test Console

Platform administrators (`org_admin` and `bu_admin`) can verify end-to-end Vertex AI connectivity and gateway routing directly from **Model Catalog & Pricing** without installing the `agy` CLI, or invoke the endpoint directly:

```bash
curl -X POST "${CONTROL_PLANE_URL}/api/v1/models/gemini-4-hydrogen/test" \
  -H "Authorization: Bearer <OIDC_OR_IAP_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"prompt": "Reply with exactly MODEL_TEST_OK"}'
```

In production Cloud Run deployments, `POST /api/v1/models/:modelId/test` routes through the live LiteLLM Gateway (`executionMode: "live_gateway"`) and returns `ok`, `servedModel`, `responseText`, `budgetAction`, `modelArmorVerdict`, `usage` (tokens and estimated USD cost), and `latencyMs`. In local `SEED_MODE=demo`, it exercises the built-in gateway simulator (`executionMode: "local_dev"`).

### Live Control Plane Cloud Billing Reconciliation

`apps/api/src/services/bigqueryTelemetry.ts` reconciles daily Vertex AI net Cloud Billing spend directly inside `GET /api/v1/overview` when `BQ_BILLING_EXPORT_TABLE` (via `--bq-billing-export-table` / `bq_billing_export_table`) or `ops_settings.bqBillingExportTable` (configured in Onboarding Step 2 or `PUT /api/v1/ops/settings`) is populated.

Verify table read permissions from the Control Plane service account before saving:

```bash
curl -X POST "${CONTROL_PLANE_URL}/api/v1/onboarding/test-billing" \
  -H "Authorization: Bearer <OIDC_OR_IAP_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"bqBillingExportTable": "<BILLING_PROJECT>.<DATASET>.gcp_billing_export_v1_<ID>"}'
```

*(Grant `roles/bigquery.dataViewer` on the billing dataset to `serviceAccount:agy-control-plane-sa-<env>@<PROJECT_ID>.iam.gserviceaccount.com` if the export resides in another GCP project.)*

### Optional BigQuery SQL Views (`db/bigquery_views.sql`)

For Looker Studio dashboards or external SQL reporting, deploy the views in [`db/bigquery_views.sql`](../db/bigquery_views.sql) after replacing `<PROJECT_ID>` and `<BILLING_EXPORT_TABLE>`:

```bash
sed \
  -e 's/<PROJECT_ID>/<YOUR_PROJECT_ID>/g' \
  -e 's/<BILLING_EXPORT_TABLE>/<BILLING_PROJECT>.<DATASET>.gcp_billing_export_resource_v1_<ID>/g' \
  db/bigquery_views.sql | bq query --use_legacy_sql=false --project_id="<YOUR_PROJECT_ID>"
```

Query daily reconciliation variance:

```sql
SELECT
  usage_date,
  gateway_estimated_usd,
  gcp_billed_net_usd,
  reconciliation_status
FROM `<PROJECT_ID>.ag_finops.v_reconciliation_daily`
ORDER BY usage_date DESC
LIMIT 14;
```

| `reconciliation_status` | Meaning & Action |
| :--- | :--- |
| `NOT_CONFIGURED` | No Cloud Billing export table is configured in `BQ_BILLING_EXPORT_TABLE` or `ops_settings.bqBillingExportTable` (`gcpBilledNetUsd` is returned as `null`; zero fabricated values). Connect your export table in Onboarding Step 2 or `PUT /api/v1/ops/settings`. |
| `RECONCILED` | Gateway estimate is within `2%` of net Vertex AI Cloud Billing spend. No action required. |
| `PENDING_BILLING_EXPORT` | Normal for today (`UTC`) and yesterday while Cloud Billing export finishes settling. |
| `RATE_DRIFT_REVIEW` | Variance exceeds `2%`. Compare Vertex AI SKU list prices against `model_catalog` (check cached-input rates such as `$0.075/1M` on `gemini-4-hydrogen` and per-model long-context rules: `>100K` `5.0x` on `claude-haiku-5-5`, `>200K` `2.0x` on `grok-4.7`, `>272K` `2.0x` on `gpt-6.2-sol`/`gpt-6.3-astra`, and `1M` `1.0x` on Gemini 4) and update rates live in **Model Catalog & Pricing** (propagates immediately via Redis). |
| `MISSING_BILLING_DATA` | No Vertex AI rows found for a date older than 1 day. Verify the billing export table filter and project ID. |

---

## 4. Split-Plane Observability & Live BigQuery Telemetry

In Cloud Run deployments, `GET /api/v1/health` and `GET /api/v1/ops/capabilities` confirm `telemetrySource: "bigquery"`. `apps/api/src/services/bigqueryTelemetry.ts` serves:
- `GET /api/v1/overview` and `GET /api/v1/logs/finops` directly from `<PROJECT_ID>.ag_finops.inference_usage_events`.
- `GET /api/v1/logs/soc` directly from `<PROJECT_ID>.ag_audit_prompts.prompt_audit_events` for `org_admin` and `bu_admin` roles when `enable_console_soc_audit_viewer = true` (`socViewerEnabled: true`). When `enable_console_soc_audit_viewer = false`, `agy-control-plane-sa-<env>` holds no BigQuery or KMS permissions on Plane B, and SOC investigators query BigQuery directly.

### Cloud Logging: Confirming Gemini Enterprise Attribution

Verify that Vertex AI Data Access audit logs record `auth_method=gateway` from `AntigravityCompatCallback`:

```bash
gcloud logging read \
  'protoPayload.serviceName="aiplatform.googleapis.com" AND protoPayload.requestMetadata.callerSuppliedUserAgent:"auth_method=gateway"' \
  --project="<PROJECT_ID>" \
  --limit=20 \
  --format="table(timestamp,protoPayload.methodName,protoPayload.requestMetadata.callerSuppliedUserAgent)"
```

Inspect gateway, control-plane, or directory-sync job logs:

```bash
gcloud logging read \
  'resource.type=("cloud_run_revision" OR "cloud_run_job") AND (resource.labels.service_name=("agy-litellm-gateway-<ENV>" OR "agy-control-plane-<ENV>") OR resource.labels.job_name="agy-idp-directory-sync-job-<ENV>") AND severity>=WARNING' \
  --project="<PROJECT_ID>" \
  --limit=50
```

### BigQuery Plane A: FinOps & Chargeback (`ag_finops`, Metadata Only)

Accessible to `finops_viewer_group_email`, `control_plane_sa`, optional `admin_user_email`, and project owners. Contains no prompts or source code.

**Monthly chargeback rollup by BU, Team, and Model:**

```sql
SELECT
  billing_month,
  bu_id,
  team_id,
  served_model,
  SUM(total_requests) AS total_requests,
  SUM(downgraded_requests) AS downgraded_requests,
  SUM(blocked_requests) AS blocked_requests,
  SUM(sum_input_tokens) AS sum_input_tokens,
  SUM(sum_cached_input_tokens) AS sum_cached_input_tokens,
  SUM(sum_output_tokens) AS sum_output_tokens,
  SUM(sum_thinking_tokens) AS sum_thinking_tokens,
  ROUND(SUM(estimated_usd), 4) AS estimated_usd
FROM `<PROJECT_ID>.ag_finops.v_finops_hierarchy_monthly`
WHERE billing_month = FORMAT_TIMESTAMP('%Y-%m', CURRENT_TIMESTAMP(), 'UTC')
GROUP BY 1, 2, 3, 4
ORDER BY estimated_usd DESC;
```

**Top spenders and downgrade/block activity (last 7 days):**

```sql
SELECT
  user_email,
  team_id,
  COUNT(*) AS requests,
  COUNTIF(budget_action = 'DOWNGRADE') AS downgraded,
  COUNTIF(budget_action = 'BLOCK') AS blocked,
  ROUND(SUM(estimated_usd), 4) AS spend_usd
FROM `<PROJECT_ID>.ag_finops.inference_usage_events`
WHERE event_ts >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)
GROUP BY 1, 2
ORDER BY spend_usd DESC
LIMIT 25;
```

*(To restrict BU managers to their own Business Unit rows, apply the commented `CREATE OR REPLACE ROW ACCESS POLICY` template at the bottom of `db/bigquery_views.sql`.)*

### BigQuery Plane B: SOC Redacted Prompt Audit (`ag_audit_prompts`, CMEK)

Read access is granted to `soc_audit_group_email`, optional `admin_user_email`, project owners (`projectOwners`), and optionally `agy-control-plane-sa-<env>` when `enable_console_soc_audit_viewer = true` (set `false` in Terraform for strict air-gapped SOC deployments). Encrypted with Cloud KMS `agy-soc-prompt-audit-key`.

**Investigate Model Armor SDP redactions and blocks (last 24 hours):**

```sql
SELECT
  event_ts,
  request_id,
  trace_id,
  user_email,
  bu_id,
  served_model,
  model_armor_verdict,
  SUBSTR(redacted_prompt_json, 1, 400) AS redacted_prompt_preview
FROM `<PROJECT_ID>.ag_audit_prompts.prompt_audit_events`
WHERE event_ts >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 24 HOUR)
  AND model_armor_verdict IN ('MASKED', 'BLOCKED')
ORDER BY event_ts DESC
LIMIT 50;
```

Correlate a specific FinOps anomaly with its redacted SOC audit record using `request_id` or `trace_id`.

### Cloud Trace & BigQuery Deep Linking

1. Open **Observability & Audit** in the Ops Console and click any row in the FinOps or SOC event tables to query `GET /api/v1/logs/traces/:traceId`.
2. In production Cloud Run deployments (`telemetrySource: "bigquery"`), `GET /api/v1/logs/traces/:traceId` resolves the live trace from BigQuery (`source: "bigquery"`) and returns a direct `cloudTraceUrl` deep link into **Google Cloud Trace Explorer** for `<PROJECT_ID>` filtered to that `trace_id`:
   ```bash
   curl "${CONTROL_PLANE_URL}/api/v1/logs/traces/<LIVE_TRACE_ID>" \
     -H "Authorization: Bearer <OIDC_OR_IAP_TOKEN>"
   ```
3. Follow `cloudTraceUrl` (or open **Cloud Trace -> Trace Explorer** in `<PROJECT_ID>` filtered by service name `agy-litellm-gateway-<ENV>`) to inspect distributed OTLP spans for gateway latency, Redis checks, Model Armor calls, and upstream Vertex AI calls. Spans contain **no** prompt or completion attributes (`turn_off_message_logging: true`).
4. In local development (`SEED_MODE=demo`), `GET /api/v1/logs/traces/:traceId` returns `source: "sql"` from simulated SQLite waterfall spans.

---

## 5. Live IdP Directory Sync (`*/15m`), Offboarding & Staging Resets

### Automated 15-Minute Directory Reconciliation

Terraform provisions Cloud Scheduler job `agy-idp-directory-sync-<env>` running on `*/15 * * * *` (UTC):
- In **`multi_device` mode** (`gcp_identity`, `oidc_sso`, and `local_pilot`/`self_serve`) or whenever IAP is enabled, Cloud Scheduler authenticates with `oauth_token` as `agy-idp-sync-sa-<env>` and executes Cloud Run v2 Job `agy-idp-directory-sync-job-<env>` (`apps/api/src/idpSyncJob.ts`).
- In **`internal_vpc` mode** (without IAP), Cloud Scheduler sends an OIDC-signed `POST /api/v1/identity/sync` directly to `agy-control-plane-<env>`.

When `syncMode` is `directory_api_live` (Google Cloud Identity Groups API v1 or Microsoft Entra Graph API v1.0):
- Every member of a mapped IdP group is created or updated with their highest-priority (lowest integer `priority`) mapped BU, Team, and Role, and receives a default personal budget policy synced to Redis if missing.
- When `autoOffboardEnabled` is `true`, Entra users with `accountEnabled === false` and active IdP-managed users absent from all mapped groups (when `groupsDiscovered > 0`) are marked `offboarded` and all their LiteLLM virtual keys are deleted immediately. `BOOTSTRAP_ADMIN_EMAIL` is excluded from auto-offboarding to prevent lockout.
- When `syncMode` is `jit_claims_only` (Generic OIDC or missing directory API permissions) or `standalone_local`, scheduled sync still revokes any lingering keys belonging to locally `suspended` or `offboarded` users.

Manage IdP settings, live group discovery, and Group -> BU/Team/Role mappings under **Identity & Access** or via:
- `GET/PUT /api/v1/identity/config`
- `GET /api/v1/identity/discover-groups` (returns `provider`, `syncMode`, `groups`, `warning`, `actionRequired`, `controlPlaneServiceAccountEmail`)
- `GET/POST /api/v1/identity/mappings`, `PATCH/DELETE /api/v1/identity/mappings/:id`
- `POST /api/v1/identity/sync`

Trigger a manual sync immediately:

```bash
# Via Cloud Scheduler (works in both modes)
gcloud scheduler jobs run "agy-idp-directory-sync-<ENV>" \
  --location="<REGION>" \
  --project="<PROJECT_ID>"

# Or execute the Cloud Run Job directly in multi_device / IAP mode
gcloud run jobs execute "agy-idp-directory-sync-job-<ENV>" \
  --region="<REGION>" \
  --project="<PROJECT_ID>" \
  --wait
```

Inspect structured sync output (`idp_directory_sync_completed` with `syncMode`, `groupsDiscovered`, `usersCreated`, `usersUpdated`, `usersOffboarded`, `keysRevoked`, `warning`, `actionRequired`) in Cloud Logging:

```bash
gcloud logging read \
  'resource.type="cloud_run_job" AND resource.labels.job_name="agy-idp-directory-sync-job-<ENV>"' \
  --project="<PROJECT_ID>" \
  --limit=20
```

### Day-2 Directory Sync & OIDC Troubleshooting

- **Google Cloud Identity returns `syncMode: "jit_claims_only"` with HTTP 401/403:**
  1. Call `GET /api/v1/identity/discover-groups` as `org_admin` or `bu_admin` and read `controlPlaneServiceAccountEmail`, `warning`, and `actionRequired`.
  2. Verify `agy-control-plane-sa-<env>@<project>.iam.gserviceaccount.com` is assigned **Groups Reader** in Google Admin Console (`https://admin.google.com` -> **Account** -> **Admin roles** -> **Groups Reader** -> **Assign service accounts**).
  3. Confirm `cloudidentity.googleapis.com` is enabled (`gcloud services list --enabled --filter="config.name:cloudidentity.googleapis.com" --project="<PROJECT_ID>"`) and `gcpCustomerId` (`C0xxxxxxx`) matches `gcloud organizations list --format='value(owner.directoryCustomerId)'`.
- **Microsoft Entra ID returns `syncMode: "jit_claims_only"` or HTTP 401/403:**
  1. Confirm `entraTenantId` and `entraClientId` are set in `idp_config` (`GET /api/v1/identity/config`).
  2. Confirm `agy-oidc-client-secret-<env>` holds an active, non-expired Entra client secret (not the initial placeholder). After adding a new secret version, roll a fresh Cloud Run revision or wait for the next Cloud Run Job execution so `latest` is mounted.
  3. Confirm **Application** permissions (not Delegated permissions) `GroupMember.Read.All` and `User.Read.All` have **Admin consent granted** in the Entra App Registration.
  4. Verify mapped `idpGroupId` values are Entra Group **Object IDs (GUIDs)** rather than display names.
- **Generic OIDC reports `syncMode: "jit_claims_only"`:**
  - Expected behavior because Generic OIDC has no standard directory listing endpoint. Confirm your IdP includes group memberships in the claim matching `oidcGroupsClaim` (default `"groups"`) on the ID token or `/userinfo` endpoint.
- **Browser OIDC SSO callback redirects with `/?auth_error=<code>`:**
  - `invalid_state` / `invalid_nonce`: `agy_oidc_state` cookie expired (10-minute TTL) or was stripped across mismatched hostnames; verify `control_plane_public_url` matches the browser origin.
  - `token_exchange_failed`: Redirect URI mismatch (must be exact `https://<control-plane>/api/v1/auth/oidc/callback`) or stale `agy-oidc-client-secret-<env>`.
  - `invalid_id_token` / `jwks_failed`: Issuer or Client ID mismatch, or Cloud NAT egress blocked from reaching the IdP's `jwks_uri`.
  - `email_unverified` / `domain_mismatch`: Google account lacks `email_verified: true` or hosted domain `hd` does not match `gcpDomain`.
  - `unmapped_group`: User authenticated at the IdP but belongs to no mapped group while `unmappedUserPolicy` is `"deny"`. Add the user to a mapped IdP group or switch `unmappedUserPolicy` to `"jit_default_team"`.

### Immediate Offboarding / Emergency Key Revocation

Do not wait for the 15-minute scheduler when terminating access for an offboarded employee or compromised laptop:

1. **Ops Console:** Go to **Identity & Access**, locate the user, and click **Offboard & Revoke All Keys**.
2. **REST API:**
   ```bash
   curl -X POST "${CONTROL_PLANE_URL}/api/v1/identity/users/<USER_UUID>/revoke" \
     -H "Authorization: Bearer <OIDC_OR_IAP_TOKEN>" \
     -H "Content-Type: application/json" \
     -d '{
       "reason": "Immediate termination / security incident",
       "offboard": true
     }'
   ```
   *(Set `"offboard": false` to suspend the account instead of marking it `offboarded`.)*

This endpoint (and `PATCH /api/v1/hierarchy/users/:userId` with `status: "offboarded"` or `"suspended"`) immediately revokes all active Phase 1 (30d) and Phase 2 (4h) records in `issued_keys` and calls LiteLLM `/key/delete` for each key hash. Subsequent requests from that user fail with `HTTP 401`, and existing `agy_session` cookies are rejected with `HTTP 403` (`USER_INACTIVE`).

### Re-Opening Admin Onboarding, Clean Staging Resets & Secret Rotation

- **Re-Open 4-Step Admin Onboarding Wizard (Non-Destructive):** Run `POST /api/v1/onboarding/reset` (or trigger from **Operations & Guardrails**) as `org_admin`. Preserves all existing data.
- **Purge Demo/Staging Data or Recover Retired Bootstrap Admin (`agy-bootstrap-reset-job-<env>`):**
  ```bash
  gcloud run jobs execute "agy-bootstrap-reset-job-<ENV>" \
    --region="<REGION>" \
    --project="<PROJECT_ID>" \
    --wait
  ```
  Truncates only `agy_control_plane` tables, deletes only scoped Redis keys (`agy:policy:*`, `agy:spend:*`, `agy:inflight:*`, `agy:alerted:*`), re-runs `SEED_MODE=bootstrap` from `BOOTSTRAP_CONFIG_JSON` (resetting `bootstrapAdminRetired: false` and `onboarding_state.completed: false`), and resyncs policies to Redis without touching the `litellm` database or BigQuery.
- **Rotating Auth Secrets:** Add a new Secret Manager version and redeploy (or roll a new Cloud Run revision) so `latest` is picked up:
  - `agy-oidc-client-secret-<env>`: rotate whenever Entra ID or OIDC client secrets expire.
  - `agy-session-secret-<env>`: rotating invalidates all active `agy_session` and `agy_oidc_state` cookies immediately.
  - `agy-self-serve-invite-code-<env>`: rotating immediately changes the required registration invite code when `self_serve_require_invite_code = true` in `local_pilot` mode.
  - `agy-bootstrap-admin-password-<env>`: applies on bootstrap when the admin has no existing password hash.

---

## 6. Model Armor SDP Tuning

### Inspecting & Updating Templates

For any non-`global` region, pass the regional endpoint override when running `gcloud model-armor`:

```bash
CLOUDSDK_API_ENDPOINT_OVERRIDES_MODELARMOR="https://modelarmor.<REGION>.rep.googleapis.com/" \
  gcloud model-armor templates describe "agy-enterprise-sdp-template" \
    --location="<REGION>" \
    --project="<PROJECT_ID>"
```

- **Default Cloud DLP InfoTypes** (created by `bootstrap_gcp.sh` in `agy-sdp-inspect-<env>`): `US_SOCIAL_SECURITY_NUMBER`, `CREDIT_CARD_NUMBER`, `EMAIL_ADDRESS`, `PHONE_NUMBER`, `GCP_CREDENTIALS`, `GCP_API_KEY`, `AUTH_TOKEN`, `ENCRYPTION_KEY`, `IBAN_CODE`, `PASSPORT`, `STREET_ADDRESS` (`minLikelihood: POSSIBLE`), replaced with infoType labels by `agy-sdp-deidentify-<env>`.
- **Adding Custom Detectors:** Update the Cloud DLP inspect template (`agy-sdp-inspect-<env>`) via the Sensitive Data Protection console or DLP API; Model Armor picks up template updates without redeploying Cloud Run.
- **Native GenAI Guardrail Controls & Live Redis Guardrail Propagation:** `NativeGenAIModelArmorCallback` runs fail-closed on `/v1beta/models/*:generateContent` and `:streamGenerateContent?alt=sse`. Baseline environment defaults on `agy-litellm-gateway-<env>` (`MODEL_ARMOR_ENABLED="true"`, `MODEL_ARMOR_FAIL_ON_ERROR="true"`, `MODEL_ARMOR_TIMEOUT_SEC="15.0"`, `MODEL_ARMOR_TEMPLATE_ID`, `MODEL_ARMOR_LOCATION`) can be adjusted dynamically at runtime through **Operations & Guardrails** (`PUT /api/v1/ops/settings`), which propagates `modelArmorMode`, `failClosedOnRedisError`, and `autoDowngradeEnabled` live into Memorystore Redis without redeploying Cloud Run.
- **Testing SDP Masking:** Cloud DLP's `US_SOCIAL_SECURITY_NUMBER` detector intentionally ignores the documentation placeholder `123-45-6789`. Test live masking using a synthetic non-placeholder pattern such as `123-45-6780` (as implemented in Gate 8 of `scripts/verify_multi_device_gateway.sh`).

---

## 7. Troubleshooting Reference

| Symptom / Error | Likely Root Cause | Diagnostic Check | Resolution |
| :--- | :--- | :--- | :--- |
| **`HTTP 401` on Gateway inference** | Missing/malformed `Authorization: Bearer sk-...` header, expired Phase 1/2 key, or revoked user key. | Check user status & `issued_keys` in **Identity & Access** or `GET /api/v1/portal/me?email=<email>`. | Mint a fresh virtual key in Dev Portal (Phase 1) or re-authenticate the Phase 2 loopback helper (auto-invalidates cache on 401). |
| **`HTTP 401` on Control Plane API** | Missing/expired `agy_session` cookie (`UNAUTHENTICATED` in `oidc_sso`/`local_pilot`), invalid password (`INVALID_CREDENTIALS`), missing/expired Bearer JWT under `OIDC_ENFORCE=true`, or missing IAP headers in `gcp_identity`. | Inspect Control Plane Cloud Run logs for `UNAUTHENTICATED`, `INVALID_OIDC_TOKEN`, `MISSING_OIDC_TOKEN`, or `USER_NOT_FOUND`. | Sign in again via Enterprise SSO (`/api/v1/auth/oidc/start`) or `/api/v1/auth/login`, verify `OIDC_ISSUER_URL` / `OIDC_CLIENT_ID` / `OIDC_GCP_DOMAIN`, or verify IAP headers (`TRUST_IAP_HEADERS=true`). |
| **`HTTP 302` or `HTTP 403` on Admin Console / API** | Caller not in `iap_access_members` (`roles/iap.httpsResourceAccessor`), not in a mapped IdP group under Strict Deny (`UNMAPPED_IDP_GROUP`), unenrolled in `jit_default_team` (`USER_NOT_ENROLLED`), retired bootstrap password (`BOOTSTRAP_ADMIN_RETIRED`), lacks RBAC role (`FORBIDDEN_ROLE`), failed `local_pilot` domain/invite/toggle checks (`DOMAIN_NOT_ALLOWED`, `INVALID_INVITE_CODE`, `SELF_REGISTRATION_DISABLED`), called password auth in `gcp_identity` (`SELF_SERVE_DISABLED`), or account is `suspended`/`offboarded` (`USER_INACTIVE`). | Check error `code` in API response or `?auth_error=` query parameter; for IAP, run `gcloud iap web get-iam-policy --resource-type=cloud-run --service=agy-control-plane-<env> --region=<REGION> --project=<PROJECT_ID>`. | Grant IAP principal in `iap_access_members`; add user to a mapped IdP group; use Enterprise SSO once bootstrap admin is retired; verify `role`/`status`, `allowLocalSelfRegistration`, `--allowed-domains`, or `agy-self-serve-invite-code-<env>`. |
| **Directory sync reports `jit_claims_only` or 0 groups** | Missing Google Admin **Groups Reader** role on `agy-control-plane-sa-<env>`, unset `gcpCustomerId`, missing Entra Graph `GroupMember.Read.All` / `User.Read.All` admin consent, placeholder `agy-oidc-client-secret-<env>`, or `generic_oidc` active. | Call `GET /api/v1/identity/discover-groups` or inspect `agy-idp-directory-sync-job-<env>` logs for `warning` and `actionRequired`. | Assign **Groups Reader** in Google Admin Console and set `gcpCustomerId`, or grant Entra Graph Application consent and update `agy-oidc-client-secret-<env>`. See Section 5 troubleshooting above. |
| **`HTTP 400` on Gateway inference** | Model Armor blocked the prompt or response (PI/jailbreak, RAI, malicious URI, or unmasked SDP), or requested model is not enabled in Model Garden. | Check `ag_audit_prompts.prompt_audit_events` for `BLOCKED` verdict and Gateway Cloud Run logs for Model Armor or Vertex AI 400 details. | Review matched Model Armor filter with SecOps; if a 3P partner model failed, confirm publisher enablement in Vertex AI Model Garden. |
| **`HTTP 429` on Gateway inference** | Budget reached `100%` at one of the 5 scopes (`user_daily`, `user_monthly`, `team_monthly`, `bu_monthly`, `org_monthly`), or upstream Vertex AI quota exhausted. | Read the `429` error detail (names `triggered_scope` and `%` used) or check **Budget Hierarchy** in Ops Console. | Approve a Manager Top-Up (`POST /api/v1/topups/:id/decide`) or issue an Emergency Top-Up (`POST /api/v1/topups/emergency`). If Vertex AI quota, request a GCP quota increase. |
| **`HTTP 503` on Gateway or `/healthz`** | Fail-closed breaker tripped: Memorystore Redis unreachable (`BUDGET_FAIL_OPEN=false`), Redis policies unsynced, Cloud SQL unreachable, or Model Armor API timeout (`MODEL_ARMOR_FAIL_ON_ERROR=true`). | Call `GET /api/v1/health` on Control Plane (check `dbConnected`, `redisConnected`, `policiesSynced`) and inspect Gateway logs for Redis/Model Armor exceptions. | Verify Memorystore instance health, PSA peering, and `agy-redis-auth-<env>` secret. Control Plane automatically resyncs policies on Redis reconnect. Check Model Armor service status and `roles/dlp.reader`/`roles/dlp.user` on the Model Armor service agent. |
| **Overview shows `NOT_CONFIGURED` or empty BigQuery charts** | `BQ_BILLING_EXPORT_TABLE` not set (normal until connected), BigQuery streaming buffer lag (5–30s after first call), or missing `roles/bigquery.dataViewer` on a cross-project billing export dataset. | Check `GET /api/v1/ops/capabilities` (`telemetrySource`, `socViewerEnabled`, `billingExportConfigured`) and test billing access via `POST /api/v1/onboarding/test-billing`. | Connect Cloud Billing Export FQN in Onboarding Step 2 or `PUT /api/v1/ops/settings`, and grant `agy-control-plane-sa-<env>` `roles/bigquery.dataViewer` on cross-project billing datasets. |
| **`admin_settings.json` ignored / `agy` prompts for Google login** | Wrong permissions (`0600` from `sudo cp` instead of `0644`), missing Windows `Users:(R)` ACL, wrong file path, invalid `caCertPath` pointing to a missing file on public `*.run.app`, or JetBrains/Zed ACP missing IDE env vars. | Check `ls -la` on macOS/Linux (must be `-rw-r--r-- root`) or `icacls "%ProgramData%\Antigravity\admin_settings.json"` on Windows. | Reinstall with `sudo install -m 0644` (Unix) or `icacls ... "Users:(R)"` (Windows). Remove `caCertPath` for `*.run.app`. For JetBrains/Zed, set `AGY_LLM_GATEWAY_*` inside IDE Agent Server settings. |
| **SSE stream disconnects before completion** | Intermediate corporate proxy buffering or timeout shorter than `3600s`, or stalled inflight reservation. | Verify Cloud Run `timeout = 3600s` on `agy-litellm-gateway-<env>` and test direct `curl -N` streaming. | Disable response buffering on corporate egress proxies for the gateway host; expired inflight ZSET reservations auto-purge after `BUDGET_RESERVATION_TTL_SEC` (`3600s`). |

---

## Related Guides

- [Repository Overview](../README.md)
- [Admin Onboarding Guide](admin-onboarding.md)
- [Architecture Guide](architecture.md)
- [Deployment Guide](deployment-guide.md)
- [Developer Onboarding Guide](developer-onboarding.md)
