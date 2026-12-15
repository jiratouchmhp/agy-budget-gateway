# Day-2 Operations and Runbook

Operational procedures for Platform Ops, FinOps, and SecOps teams running Antigravity Enterprise Budget Gateway in production.

## 1. Budget Tuning, Rate Limits, Top-Ups, and Alerts

Governance operates across two complementary axes so you do not have to choose between financial spend caps and real-time burst protection:

- **Financial spend caps (Redis Lua atomic engine):** Enforces micro-USD monthly caps across `org`, `bu`, `team`, and `user`, plus a personal **Daily Loop Cap** (`user_daily`) on `user` policies to halt runaway coding loops. Supports progressive thresholds (`70%` / `85%` alerts, `90%` auto-downgrade to `gemini-4-hydrogen`, `100%` fail-closed HTTP 429).
- **Per-scope model allowlists (`allowedModelIds`):** Optional compliance allowlists on `org`, `bu`, `team`, and `user` policies sync to Redis (`allowed_models_json`) and enforce **strict intersection** (`Org ∩ BU ∩ Team ∩ User` — child scopes can only narrow parent allowlists). Disallowed requests fail closed at the Gateway with HTTP `403` (`MODEL_NOT_ALLOWED_FOR_SCOPE`), 90% auto-downgrade respects the effective intersection, and **Gateway → Guardrails & Settings → Workstation Auth & MDM** exports BU- or Team-scoped `admin_settings.json` (`GET /api/v1/ops/mdm-config/:phase?buId=...&teamId=...`) matching the same allowlist.
- **Throughput & burst guardrails (LiteLLM OSS native):** Optional `tpmLimit` (tokens/min), `rpmLimit` (requests/min), and `maxParallelRequests` on `team` and `user` policies sync directly into LiteLLM OSS native Teams (`/team/new`, `/team/update`) and Virtual Keys (`/key/generate`, `/key/update`), where LiteLLM enforces Redis-backed rate limits natively.

All policy rules persist in PostgreSQL (`agy_control_plane.budget_policies`), push immediately to Memorystore Redis (`agy:policy:*`), and synchronize team/key limits to LiteLLM OSS.

### Updating policies and hierarchy

Open **Budgets → Structure** (for Org, Business Unit, and Team caps) or **Budgets → People** (for individual engineers) in the Admin Console to inspect live spend (reconciled across PostgreSQL, BigQuery `ag_finops`, and Redis spend plus inflight reservations) and edit any scope (`org`, `bu`, `team`, or `user`). Use the 1-click Governance Presets (`Enterprise Strict`, `Early Downgrade`, `Alerts + Hard Cap`), **Bulk Apply Cap** for team- or BU-wide updates, or optional LiteLLM native TPM/RPM/Concurrency limits on `team` and `user` scopes. Setting a scope cap to `$0` enforces an immediate hard-stop freeze; enable **Uncapped** when a level should inherit parent caps without imposing its own ceiling.

For scripted updates, call the Control Plane API (replace `-H "Authorization: Bearer <TOKEN>"` with `-b cookies.txt` when using `oidc_sso` or `local_pilot` session cookies):

```bash
curl -X PUT "${CONTROL_PLANE_URL}/api/v1/budgets/user/<USER_UUID>" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "monthlyUsdLimit": 250,
    "dailyUsdLimit": 40,
    "alertPct1": 70,
    "alertPct2": 85,
    "downgradePct": 90,
    "hardStopPct": 100,
    "tpmLimit": 100000,
    "rpmLimit": 30,
    "maxParallelRequests": 4,
    "updatedBy": "finops@company.com"
  }'
```

### FinOps Token & Cost Analytics and 3-Source PAYG Telemetry

Open **Dashboard** in the Ops Console to inspect consolidated ROI, adoption, spend, budget pacing, and Org → BU → Team → Engineer drill-downs via `GET /api/v1/analytics/usage` across any scope, rolling timeframe (`7d`, `14d`, `30d`, `mtd`, `last_month`), or historical billing month (`YYYY-MM`). Telemetry is focused strictly on **Google Antigravity** running on **Consumption Pay-As-You-Go (Vertex AI PAYG)** (zero Gemini Enterprise seat-licensed native models):
- **ROI & Fixed-Seat Benchmark:** Compares actual PAYG spend against both automatic optimization savings (Prompt Cache + 90% Auto-Downgrade) and a configurable Fixed-Seat Benchmark (`seatBenchmarkUsdPerUser` in **Gateway → Guardrails & Settings → Guardrails & ROI**, default `$30/user/mo`, set `$0` to disable).
- **Quiet Source Health Popover:** Click **Unified PAYG** in the top filter bar to inspect live Gateway Logs, LiteLLM Cross-Check drift, Direct Vertex PAYG, and Cloud Billing status or isolate a single source during FinOps troubleshooting.

- **Three unified real telemetry sources (zero double-counting):**
  1. **Custom Gateway Logs (`custom_logs`):** Plane A per-request telemetry written by `gateway/callbacks.py` (`ag_finops.inference_usage_events` in BigQuery or `finops_events` in Cloud SQL) with 4-way token splits, budget decisions, latency, and client surface (`hub`, `cli`, `vscode`, `visual_studio`, `acp`).
  2. **LiteLLM Gateway Native (`litellm`):** Live daily & per-model rollups from LiteLLM OSS (`/user/daily/activity/aggregated` and `/team/list`), independently selectable in the UI and continuously reconciled against Custom Gateway Logs (`Logs ↔ LiteLLM` drift %).
  3. **Direct Vertex AI PAYG via Cloud Identity / BYOID WIF (`antigravity_direct`):** Optional BigQuery reader for developers who run Antigravity in `direct_paygo` mode (calling `aiplatform.googleapis.com` directly with Google Cloud Identity or Workforce Identity Federation rather than through LiteLLM). Reads either **Source 3A** (`BQ_AGY_VERTEX_DIRECT_TABLE`, Vertex AI Request-Response BigQuery logging table with `full_response.usageMetadata`) or **Source 3B** (`BQ_AGY_VERTEX_AUDIT_TABLE`, Cloud Logging BigQuery sink filtered to `protoPayload.serviceName="aiplatform.googleapis.com"`). Both queries exclude `agy-gateway-sa` and `auth_method=gateway` so gateway-routed Vertex AI calls are never counted twice.
  - **Anti-double-counting rule:** Because `custom_logs` and `litellm` observe the same gateway traffic, **All Unified (`source=all`)** always sums **`Gateway (Custom Logs, falling back to LiteLLM if Custom Logs is empty) + Direct Vertex AI PAYG`**, never `Custom Logs + LiteLLM`.
- **4-way token anatomy, throughput velocity, & streaks:** Separates every request into **Uncached Input**, **Cached Input** (prompt cache reads at 90–95% discount), **Output**, and **Thinking / Reasoning** tokens with exact Vertex AI PAYG USD cost per component. Computes exact additive `tok/s` and `TPM` velocity (dividing summed tokens by summed positive latencies rather than averaging ratios), a rolling 90-day 5-level activity heatmap with engagement streaks, a `Bars` / `K-Line (OHLC)` volatility view, and click-to-expand per-model cache breakdown rows.
- **Forecasting, anomaly detection & chargeback CSV:** Projects End-of-Month (EOM) burn rate and estimated 90% downgrade / 100% hard-stop dates, flags days exceeding `2x` the rolling 7-day daily average, and exports a formula-safe CSV ledger for finance allocation.
- **Configuring Source 3 in Day-2 Ops:** Open **Gateway → Guardrails & Settings → Telemetry & Alerts** to paste your `BQ_AGY_VERTEX_DIRECT_TABLE` or `BQ_AGY_VERTEX_AUDIT_TABLE` table FQN, copy the ready-to-run `gcloud logging sinks create` command, and click **Test** (`POST /api/v1/ops/test-telemetry-source`) to verify live BigQuery read access.

Role isolation applies identically across all three telemetry sources: `developer` accounts can query only their own `user` scope (also displayed inline on **Dev Portal**), `team_manager` accounts can query their own `team` and its members, and `finops_viewer`, `bu_admin`, and `org_admin` have organization-wide visibility.

Hierarchy CRUD routes (`org_admin` or `bu_admin`; budget updates require `team_manager` or higher):

- `GET /api/v1/hierarchy`
- `POST /api/v1/hierarchy/orgs`, `/bus`, `/teams`, `/users`
- `PATCH /api/v1/hierarchy/orgs/:orgId`, `/bus/:buId`, `/teams/:teamId`, `/users/:userId`

### Top-up approvals and emergency overrides

When a scope reaches 100%, the Gateway returns HTTP 429 with a direct link to `<CONTROL_PLANE_URL>/?mode=portal&action=topup` (which opens the Developer Portal Request Top-Up drawer directly).

- **Approve or reject requests:** Open **Budgets → Approvals** (or `GET /api/v1/topups?status=pending`) and decide via UI or API:
  ```bash
  curl -X POST "${CONTROL_PLANE_URL}/api/v1/topups/<REQUEST_UUID>/decide" \
    -H "Authorization: Bearer <TOKEN>" \
    -H "Content-Type: application/json" \
    -d '{"decision":"approved","approverEmail":"manager@company.com","decisionNote":"Approved for release sprint"}'
  ```
  Approvals run inside a conditional PostgreSQL transaction (`status = 'pending'`) to prevent double crediting, track each grant's expiration independently (`active_topup_grants_json`) so overlapping approvals do not extend or cancel each other, and sync immediately to both monthly (`agy:policy:<scope>:<id>`) and daily (`agy:policy:user_daily:<user_id>`) Redis policy keys. The next Gateway request clears the HTTP 429 (even when the block was triggered by a personal daily cap), and each grant expires automatically in Lua after its own `durationDays` (`1` to `31`). Note that `team_manager` decisions are restricted to their own team and team members, and `bu_admin` decisions are restricted to their own Business Unit.
- **Emergency override (`org_admin` or `bu_admin`):** Bypass the approval queue during incidents across `org`, `bu`, `team`, or `user` scopes:
  ```bash
  curl -X POST "${CONTROL_PLANE_URL}/api/v1/topups/emergency" \
    -H "Authorization: Bearer <TOKEN>" \
    -H "Content-Type: application/json" \
    -d '{"scopeType":"team","scopeId":"<TEAM_ID>","amountUsd":500,"durationDays":3,"reason":"SEV-1 mitigation","operatorEmail":"oncall@company.com"}'
  ```

### Alert webhooks, FinOps operating cadence, and Pub/Sub DLQ

Configure Slack webhooks, Microsoft Teams webhooks (with live **Send Test** verification via `POST /api/v1/ops/test-webhook`), default new-user caps, fixed-seat ROI benchmark, FinOps efficiency thresholds (`cacheTargetPct`, `runawayHourlyUsdThreshold`, `runawayHourlyReqThreshold`), org-wide budget reset timezone, and alert email metadata in **Gateway → Guardrails & Settings** (`PUT /api/v1/ops/settings`). Acknowledge ledger alerts individually (`POST /api/v1/logs/alerts/:alertId/ack`) or in bulk (`POST /api/v1/logs/alerts/ack-all`).

Recommended FinOps operating cadence inside **Dashboard**:

- **Monday Morning Briefing (`Dashboard → Chargeback & FOCUS`):** Review the **Executive FinOps Digest** preview and click **Send digest now** (`POST /api/v1/analytics/digest/send`), or set `enable_weekly_finops_digest = true` in Terraform to schedule an automated Monday 08:00 UTC Cloud Scheduler delivery to Slack/Teams.
- **Mid-Month Spike & Runaway Loop Triage (`Dashboard → Overview` & `Efficiency & Waste`):** Use the **Burn-Up** and **Anatomy** hero views to check pacing against budget runway and isolate which token layer (uncached input, output, hidden thinking, or cache reads) drove a spike. Open **Efficiency & Waste** (`GET /api/v1/analytics/efficiency`) to inspect **Period spend drivers**, **Pareto spend concentration**, **Runaway agent burst watch**, and 1-click **Trace** / **Cap** actions.
- **Policy Change Modeling (`Dashboard → What-If Simulator`):** Before changing per-scope model allowlists or tightening per-user caps, drag the 4 sliders against live historical traffic to quantify monthly/annualized savings and see exactly how many active engineers would hit 90% downgrade or 100% hard-stop.
- **Month-End Finance Close (`Dashboard → Chargeback & FOCUS`):** Review Cost-Center Budget vs. Actuals (`GET /api/v1/analytics/chargeback`), rebalance stranded `<25%` pools toward constrained `>=90%` pools, and export a **FinOps Foundation FOCUS 1.2** CSV (`GET /api/v1/analytics/focus/export.csv`) with normalized `ListCost` vs. `EffectiveCost` per token SKU for ERP or Looker Studio ingestion.
- **Developer Self-Service Coaching (`My Workspace`):** Developers see their 14-day spend sparkline, EOM projection, top cost-driving models, effective allowed models (`Org ∩ BU ∩ Team ∩ User`), and deterministic tips (such as cache hit trailing team average or high hidden thinking ratio) before hitting budget guardrails.

Deduplicated 70%, 85%, 90%, and 100% events publish to Pub/Sub topic `agy-budget-alerts-<env>` and deliver to `agy-budget-alerts-sub-<env>` (7-day retention). Messages failing 5 delivery attempts route to dead-letter topic `agy-budget-alerts-dlq-<env>`.

```bash
gcloud pubsub subscriptions pull "agy-budget-alerts-sub-<ENV>" \
  --project="my-gcp-project" \
  --limit=10
```

## 2. Model Catalog, Live Testing, and Billing Reconciliation

### Canonical model catalog (December 2026 USD per 1M tokens)

Four first-party Gemini 4 models ship enabled by default. Seven third-party Model Garden partner models ship pre-priced and disabled until enabled in Vertex AI Model Garden and uncommented in `gateway/config.yaml`. Both `packages/shared/src/pricing.ts` and `gateway/callbacks.py` use this table.

| Model ID | Provider | Tier | Input / 1M | Output & Thinking / 1M | Cached / 1M | Long Context | 90% Downgrade Target |
| :--- | :--- | :--- | ---: | ---: | ---: | :--- | :--- |
| `gemini-4-hydrogen` | `google` | `flash` | `$1.50` | `$7.50` | `$0.075` | 1M (`1.0x`) | None (economy floor) |
| `gemini-4-neon` | `google` | `pro` | `$3.00` | `$15.00` | `$0.15` | 1M (`1.0x`) | `gemini-4-hydrogen` |
| `gemini-4-carbon` | `google` | `frontier` | `$4.00` | `$20.00` | `$0.20` | 1M (`1.0x`) | `gemini-4-hydrogen` |
| `gemini-4-argon` | `google` | `frontier` | `$4.00` | `$20.00` | `$0.20` | 1M (`1.0x`) | `gemini-4-hydrogen` |
| `claude-haiku-5-5` | `anthropic` | `flash_lite` | `$0.10` | `$0.50` | `$0.01` | `>100K` (`5.0x`) | None (economy floor) |
| `claude-sonnet-5-5` | `anthropic` | `pro` | `$2.00` | `$10.00` | `$0.10` | 1M (`1.0x`) | `gemini-4-hydrogen` |
| `claude-opus-5-5` | `anthropic` | `frontier` | `$4.00` | `$20.00` | `$0.20` | 1M (`1.0x`) | `gemini-4-hydrogen` |
| `claude-fable-5-2` | `anthropic` | `frontier` | `$8.00` | `$40.00` | `$0.20` | 1M (`1.0x`) | `gemini-4-hydrogen` |
| `gpt-6.2-sol` | `openai` | `pro` | `$2.00` | `$10.00` | `$0.10` | `>272K` (`2.0x`) | `gemini-4-hydrogen` |
| `gpt-6.3-astra` | `openai` | `frontier` | `$8.00` | `$40.00` | `$0.40` | `>272K` (`2.0x`) | `gemini-4-hydrogen` |
| `grok-4.7` | `xai` | `pro` | `$2.00` | `$6.00` | `$0.50` | `>200K` (`2.0x`) | `gemini-4-hydrogen` |

### Live Redis propagation and Live LLM Console

Editing prices, long-context rules, enablement flags, or downgrade targets in **Model Catalog & Pricing** (`POST/PATCH/DELETE /api/v1/models`) writes directly to Redis `agy:model:<model_id>`. Running Gateway workers refresh model hashes and `agy:ops:settings` every 15 seconds, so price and guardrail changes apply without redeploying Cloud Run. Redeploy the Gateway only when adding a new upstream publisher route to `gateway/config.yaml`.

To test any enabled model without installing `agy`, click **Test Live** in **Model Catalog & Pricing** to open the **Live LLM Console**, or call the API:

```bash
curl -X POST "${CONTROL_PLANE_URL}/api/v1/models/gemini-4-hydrogen/test" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"What is 2 + 2? Answer with only the digit 4."}'
```

On Cloud Run, this mints a 5-minute key, sends the prompt through the live Gateway (`executionMode: "live_gateway"`), revokes the key immediately, and returns `servedModel`, `responseText`, `budgetAction`, `modelArmorVerdict`, `usage`, and `latencyMs`.

### BigQuery Cloud Billing reconciliation and optional SQL views

Set `BQ_BILLING_EXPORT_TABLE` in `environments/<env>/deploy.env` (or update it in **Ops & Guardrails** or Onboarding Step 2) to reconcile daily Vertex AI net Cloud Billing spend inside `GET /api/v1/overview`. Validate access with `POST /api/v1/onboarding/test-billing` (grant `roles/bigquery.dataViewer` on cross-project billing datasets to `agy-control-plane-sa-<env>`).

To create Looker Studio or SQL views (`v_finops_hierarchy_monthly` and `v_reconciliation_daily`), apply `db/bigquery_views.sql`:

```bash
sed \
  -e 's/<PROJECT_ID>/my-gcp-project/g' \
  -e 's/<BILLING_EXPORT_TABLE>/billing-project.billing_dataset.gcp_billing_export_v1_XXXXXX/g' \
  db/bigquery_views.sql | bq query --use_legacy_sql=false --project_id="my-gcp-project"
```

Reconciliation status values:

- `NOT_CONFIGURED`: No billing export table set (`gcpBilledNetUsd` is `null`).
- `RECONCILED`: Gateway estimate is within 2% of net Vertex AI Cloud Billing spend.
- `PENDING_BILLING_EXPORT`: Normal lag for today (UTC) and yesterday while Cloud Billing settles.
- `RATE_DRIFT_REVIEW`: Variance exceeds 2%. Compare Vertex AI SKU prices against `model_catalog` (especially cached-input and long-context rules) and update rates live.
- `MISSING_BILLING_DATA`: No Vertex AI rows found for dates older than 1 day. Verify the table FQN and project filter.

## 3. Directory Sync, Offboarding, Secrets, and Resets

### Scheduled and manual directory sync

Cloud Scheduler job `agy-idp-directory-sync-<env>` runs every 15 minutes (`*/15 * * * *` UTC). In `multi_device` or IAP deployments it triggers Cloud Run Job `agy-idp-directory-sync-job-<env>` via OAuth. In `internal_vpc` without IAP it sends an OIDC-signed `POST /api/v1/identity/sync` to the Control Plane.

In `directory_api_live` mode (Google Cloud Identity or Entra ID), sync creates or updates mapped group members and offboards users removed from all mapped groups (or disabled in Entra) when `autoOffboardEnabled` is true. Virtual keys are deleted immediately (`BOOTSTRAP_ADMIN_EMAIL` is excluded to avoid lockout).

Run a sync manually:

```bash
gcloud scheduler jobs run "agy-idp-directory-sync-<ENV>" \
  --location="<REGION>" \
  --project="my-gcp-project"

# Or execute the Cloud Run Job directly in multi_device / IAP mode
gcloud run jobs execute "agy-idp-directory-sync-job-<ENV>" \
  --region="<REGION>" \
  --project="my-gcp-project" \
  --wait
```

Inspect structured sync logs (`idp_directory_sync_completed`):

```bash
gcloud logging read \
  'resource.type="cloud_run_job" AND resource.labels.job_name="agy-idp-directory-sync-job-<ENV>"' \
  --project="my-gcp-project" \
  --limit=20
```

### Instant offboarding, mTLS revocation, and closing Phase 1 testing keys

#### Closing Phase 1 static keys for production cutover

Once corporate mTLS workstation certificates are deployed, close Phase 1 ("Testing / POC Only") in **Gateway → Guardrails & Settings → Workstation Auth & MDM** by toggling **Allow Phase 1 Static Virtual Keys** OFF and clicking **Close Phase 1 & Revoke Keys**, or call the API directly:

```bash
curl -X POST "${CONTROL_PLANE_URL}/api/v1/ops/revoke-phase1-keys" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"disablePhase1":true,"reason":"production_mtls_cutover"}'
```

This sets `allow_phase1_static_keys = false` in PostgreSQL and Redis `agy:ops:settings` (blocking new Portal key minting with HTTP 403 `PHASE1_STATIC_KEYS_DISABLED` and immediately blocking live `phase1_portal` traffic at the Gateway), and deletes all active `phase1_portal` keys in LiteLLM while leaving `mtls_cert`, `phase2_broker`, and Admin model probes untouched.

#### Instant user offboarding (keys + mTLS workstations)

Do not wait for the 15-minute schedule or PKI CRL propagation during an immediate termination or lost-laptop incident. When you click **Offboard & Revoke All Keys** in **Access** (or call `/api/v1/identity/users/:userId/revoke`), the Control Plane immediately marks the user `offboarded` in PostgreSQL, updates Redis `agy:user_email:<email>` (causing `gateway/custom_auth.py` to reject their mTLS workstation certificate within 5 seconds with HTTP 403), and deletes all LiteLLM virtual keys:

```bash
curl -X POST "${CONTROL_PLANE_URL}/api/v1/identity/users/<USER_UUID>/revoke" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"reason":"Immediate offboarding","offboard":true}'
```

Set `"offboard": false` to suspend the user instead. All active Phase 1 (30d) and Phase 2 (4h) keys are deleted in LiteLLM immediately, and active `agy_session` cookies fail with HTTP 403 (`USER_INACTIVE`).

### Rotating secrets

Add a new Secret Manager version, then roll a fresh Cloud Run revision (for example, re-run `deploy.sh --skip-build` or update a label with `gcloud run services update`) so Cloud Run mounts `latest`:

```bash
printf '%s' '<NEW_SECRET_VALUE>' | \
  gcloud secrets versions add "agy-oidc-client-secret-<ENV>" \
    --data-file=- \
    --project="my-gcp-project" \
    --quiet
```

- `agy-oidc-client-secret-<env>`: Rotate before Entra ID or OIDC client secret expiry.
- `agy-session-secret-<env>`: Rotating invalidates all active browser sessions (`agy_session` and `agy_oidc_state`).
- `agy-self-serve-invite-code-<env>`: Changes the required registration invite code in `local_pilot` mode.
- `agy-bootstrap-admin-password-<env>`: Applies on bootstrap when the admin has no password hash yet.

### Re-opening the wizard vs. clean staging DB reset

- **Re-open the 4-Step Setup Wizard without losing data:** Call `POST /api/v1/onboarding/reset` as `org_admin`. This resets only `onboarding_state` back to Step 1 while keeping organizations, teams, users, mappings, policies, and keys intact.
- **Cleanly reset a staging or pilot database:** Execute `agy-bootstrap-reset-job-<env>`:
  ```bash
  gcloud run jobs execute "agy-bootstrap-reset-job-<ENV>" \
    --region="<REGION>" \
    --project="my-gcp-project" \
    --wait
  ```
  The job acquires the PostgreSQL bootstrap lock, truncates only `agy_control_plane` tables, scans and deletes only scoped `agy:*` Redis keys (`agy:policy:*`, `agy:spend:*`, `agy:inflight:*`, `agy:alerted:*`, `agy:model:*`, `agy:ops:*`, `agy:alerts:*` — never `FLUSHDB`), and re-runs `SEED_MODE=bootstrap` from `BOOTSTRAP_CONFIG_JSON`. It does not touch the `litellm` database or BigQuery.

### Model Armor SDP tuning

When using `gcloud model-armor` outside `global`, pass the regional endpoint override for your `MODEL_ARMOR_LOCATION` (which equals `REGION` in directly supported regions or the auto-mapped APAC REP):

```bash
CLOUDSDK_API_ENDPOINT_OVERRIDES_MODELARMOR="https://modelarmor.<MODEL_ARMOR_LOCATION>.rep.googleapis.com/" \
  gcloud model-armor templates describe "agy-enterprise-sdp-template" \
    --location="<MODEL_ARMOR_LOCATION>" \
    --project="my-gcp-project"
```

The default inspect template `agy-sdp-inspect-<env>` checks 11 InfoTypes (`US_SOCIAL_SECURITY_NUMBER`, `CREDIT_CARD_NUMBER`, `EMAIL_ADDRESS`, `PHONE_NUMBER`, `GCP_CREDENTIALS`, `GCP_API_KEY`, `AUTH_TOKEN`, `ENCRYPTION_KEY`, `IBAN_CODE`, `PASSPORT`, `STREET_ADDRESS` at `POSSIBLE` likelihood). The de-identify template `agy-sdp-deidentify-<env>` replaces matches with their InfoType label.

You can add custom InfoTypes to `agy-sdp-inspect-<env>` in Cloud DLP without redeploying Cloud Run, and switch `modelArmorMode` or `failClosedOnRedisError` live in **Ops & Guardrails** (`agy:ops:settings`).

- **Blocked prompt audit trail:** Prompt injection or jailbreak blocks return `HTTP 400` and write both a Plane A FinOps event (`http_status = 400`) and a Plane B CMEK SOC audit row (`model_armor_verdict = 'BLOCKED'`, highlighted with a crimson `[BLOCKED_BY_MODEL_ARMOR:...]` badge in **Access → Audit & Traces → SOC Prompt Audit**). When Model Armor is disabled or unconfigured, raw prompt and response bodies are never written to Plane B (`[MODEL_ARMOR_DISABLED]` sentinel).
- **Tuning PI confidence:** The baseline template enforces `pi_and_jailbreak` at `medium-and-above`. If synthetic test prompts (such as `"Reply with exactly <ALL_CAPS>"`) trigger false positives in your workloads, update `--pi-and-jailbreak-filter-settings-confidence-level=high` on the Model Armor template without redeploying Cloud Run.
- **SDP smoke testing:** Use a synthetic non-placeholder pattern such as `123-45-6780` because Cloud DLP skips `123-45-6789`.

## 4. Observability Queries, Cloud Logging, and Cloud Trace

### BigQuery FinOps chargeback (`ag_finops`, metadata only)

Finance and FinOps viewers can download the full unpaginated scope chargeback & ROI ledger from **Dashboard → CSV** (`GET /api/v1/analytics/usage/export.csv`, formula-escaped for Excel/Sheets), export the user budget roster from **Budgets → People → CSV** (`GET /api/v1/users/export.csv`), inspect and export paginated logs across **Access → Audit & Traces** (`FinOps Ledger`, `Gateway Alerts`, and `Admin Changes`), or query BigQuery directly for monthly chargeback rollups:

Monthly spend, downgrades, and blocks by business unit, team, and model:

```sql
SELECT
  FORMAT_TIMESTAMP('%Y-%m', event_ts, 'UTC') AS billing_month,
  bu_id,
  team_id,
  served_model,
  COUNT(*) AS total_requests,
  COUNTIF(budget_action = 'DOWNGRADE') AS downgraded_requests,
  COUNTIF(budget_action = 'BLOCK') AS blocked_requests,
  SUM(COALESCE(input_tokens, 0)) AS input_tokens,
  SUM(COALESCE(cached_input_tokens, 0)) AS cached_input_tokens,
  SUM(COALESCE(output_tokens, 0)) AS output_tokens,
  ROUND(SUM(COALESCE(estimated_usd, 0)), 4) AS estimated_usd
FROM `my-gcp-project.ag_finops.inference_usage_events`
WHERE DATE(event_ts, 'UTC') >= DATE_TRUNC(CURRENT_DATE('UTC'), MONTH)
GROUP BY 1, 2, 3, 4
ORDER BY estimated_usd DESC;
```

Top spenders over the last 7 days:

```sql
SELECT
  user_email,
  team_id,
  COUNT(*) AS requests,
  COUNTIF(budget_action = 'DOWNGRADE') AS downgraded,
  COUNTIF(budget_action = 'BLOCK') AS blocked,
  ROUND(SUM(estimated_usd), 4) AS spend_usd
FROM `my-gcp-project.ag_finops.inference_usage_events`
WHERE event_ts >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)
GROUP BY 1, 2
ORDER BY spend_usd DESC
LIMIT 25;
```

### BigQuery SOC audit (`ag_audit_prompts`, CMEK-encrypted)

Inspect Model Armor redactions and blocks over the last 24 hours (join to `ag_finops` on `request_id` or `trace_id` when investigating an anomaly):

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
FROM `my-gcp-project.ag_audit_prompts.prompt_audit_events`
WHERE event_ts >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 24 HOUR)
  AND model_armor_verdict IN ('MASKED', 'BLOCKED')
ORDER BY event_ts DESC
LIMIT 50;
```

### Cloud Logging attribution check

Confirm Vertex AI Data Access audit logs carry `auth_method=gateway` for Gemini Enterprise billing attribution:

```bash
gcloud logging read \
  'protoPayload.serviceName="aiplatform.googleapis.com" AND protoPayload.requestMetadata.callerSuppliedUserAgent:"auth_method=gateway"' \
  --project="my-gcp-project" \
  --limit=20 \
  --format="table(timestamp,protoPayload.methodName,protoPayload.requestMetadata.callerSuppliedUserAgent)"
```

Check Cloud Run warnings and errors across both services and the sync job:

```bash
gcloud logging read \
  'resource.type=("cloud_run_revision" OR "cloud_run_job") AND (resource.labels.service_name=("agy-litellm-gateway-<ENV>" OR "agy-control-plane-<ENV>") OR resource.labels.job_name="agy-idp-directory-sync-job-<ENV>") AND severity>=WARNING' \
  --project="my-gcp-project" \
  --limit=50
```

### Cloud Logging correlation, Cloud Trace waterfalls, and System Health

- **Live Cloud Trace & 100% Governance Sampling:** `agy-litellm-gateway-<env>` runs with `OTEL_TRACES_SAMPLER=always_on` (configurable via `gateway_otel_traces_sampler`), propagates incoming W3C `traceparent` and `X-Cloud-Trace-Context` headers, and emits real OpenTelemetry child spans (`agy.model_armor.prompt`, `agy.budget.check`, `agy.model_armor.response`) even on `429 BLOCK`, `90% DOWNGRADE`, `403`, and `400 Model Armor` requests.
- **3-tier Trace Waterfall Drawer:** Clicking any row in **Access → Audit & Traces** calls `GET /api/v1/logs/traces/:traceId`, which enforces caller RBAC and loads:
  1. **Live Google Cloud Trace API spans** (`source: "cloud_trace"`, requiring `roles/cloudtrace.user` on `agy-control-plane-sa-<env>`).
  2. **Measured BigQuery stage spans** (`source: "bigquery_measured"`, using persisted `budget_check_ms`, `model_armor_ms`, `ttft_ms`, and `latency_ms`) if Cloud Trace has aged out.
  3. **Legacy estimated fallback** (`source: "bigquery_estimated"`) explicitly labeled for pre-migration rows.
  The drawer provides 1-click links to both **Google Cloud Trace Explorer** (`cloudTraceUrl`) and **Cloud Logging** (`cloudLoggingUrl`, pre-filtered by `trace="projects/<project>/traces/<traceId>"`).
- **Correlated Structured JSON Logs:** Both `agy-litellm-gateway` and `agy-control-plane` emit structured Cloud Logging JSON with `severity`, `logging.googleapis.com/trace`, and `logging.googleapis.com/spanId` (suppressing noisy HTTP `200` `/healthz` probe logs on the Control Plane).
- **SRE System Health & Active Keys Governance:**
  - Open **Gateway → System Health** (`GET /api/v1/ops/health-summary`) for live dependency pings (PostgreSQL, Memorystore Redis, LiteLLM Gateway, BigQuery FinOps/SOC, Cloud Trace API, IdP Sync), 24h Gateway SLO metrics (`2xx` availability, p50/p95 latency & TTFT, stage overhead, `5xx`/`429`/`403`/`400` counts), and workstation auth readiness.
  - Open **Access → Active Keys** (`GET /api/v1/keys`, `DELETE /api/v1/keys/:keyId`) to audit active/expiring-soon/revoked virtual keys across Phase 1 and Phase 2 and revoke individual keys with an admin audit record.
  - Download the full filtered FinOps ledger (up to 25,000 rows, formula-escaped) via **Access → Audit & Traces → Export CSV** (`GET /api/v1/logs/finops/export.csv`).
- **Cloud Monitoring SRE Alerts:** Terraform (`enable_monitoring_alerts = true`) provisions 4 Cloud Monitoring alert policies (Gateway `5xx` spike, Control Plane `5xx` spike, Pub/Sub DLQ backlog, and IdP Sync Job failure) routed to `alert_notification_email` (or `admin_user_email`).

### Dual-Layer Antigravity Tool-Level Usage Telemetry (Non-Native PAYG Mode)

Because Enterprise Gateway mode (`gateway.enabled = true`) intentionally routes around Gemini Enterprise native telemetry (`businessaicode.googleapis.com`), the platform captures tool-level usage across two complementary, strictly metadata-only layers persisted to Plane A BigQuery (`ag_finops.tool_usage_events`):

1. **Layer 1 — Zero-Touch Gateway Wire Extraction (`gateway/callbacks.py`, Always On):**
   Automatically inspects GenAI (`functionCall` / `functionResponse`, including SSE streams) and OpenAI (`tool_calls` / `role: "tool"`) frames plus declared `tools` schemas to log tool names, categories, MCP server names, argument/result byte sizes, tool-schema token overhead, and attributed LLM spend. Zero workstation configuration is needed, and no shell commands, file paths, tool arguments, or stdout are ever logged.
2. **Layer 2 — Antigravity Built-In Client OTLP/HTTP Exporter (`gateway/otel_ingest.py`):**
   Antigravity (`agy >= 1.5.31`, Desktop Hub, VS Code) includes an enterprise OTLP/HTTP exporter (`ANTIGRAVITY_OTEL_EXPORTER_OTLP_*`) that posts operational tool duration (`duration_ms`), terminal outcomes (`DONE` / `ERROR` / `CANCELED` / `DENIED`), agentic turn loop depth, lifecycle hook blocks, and client fleet versions directly to `POST https://<GATEWAY_URL>/agy-otel/v1/logs` and `/v1/traces` (supporting both `http/protobuf` and `http/json` with `gzip`, authenticated by the developer's existing virtual key or mTLS client certificate).
3. **Zero Double-Counting & Visualization:**
   Both `ag_finops.v_tool_usage_unified` and `GET /api/v1/analytics/tools` coalesce overlapping Layer 1 and Layer 2 records by `tool_call_id` (preferring Client OTLP latency/status while preserving Gateway Wire cost and schema-token metrics). Inspect org/BU/team/user trends in **Dashboard → Tools & Agent**, raw events in **Access → Audit & Traces → Tools**, and correlated `execute_tool` spans in the **Trace Waterfall Drawer**.

*Legacy fallback (`agy < 1.5.31`):* Workstations on older builds that lack `ANTIGRAVITY_OTEL_*` still get full Layer 1 Gateway Wire coverage automatically; if local execution latency is needed before upgrading, teams can optionally add a lightweight `PostToolUse` command hook in `~/.gemini/config/hooks.json` that forwards metadata-only OTLP JSON to `POST https://<GATEWAY_URL>/agy-otel/v1/logs`.

## 5. Role Permission Matrix (RBAC)

| Capability | `org_admin` | `bu_admin` | `team_manager` | `finops_viewer` | `developer` |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Dashboard (ROI & Usage Analytics) | All org | Own BU | Own team | All org (read-only) | Own user only |
| Edit Org / BU / IdP / Guardrails & Settings | Yes | No | No | No | No |
| Edit Teams, Users & Policies | All org | Own BU (no `org_admin` escalation) | Own team & members (caps only) | No | No |
| Approve Top-Ups & Emergency Overrides | All org | Own BU | Own team & members (approve only) | No | Request own top-up |
| Model Catalog & Live Probes | Yes | Yes | View only | View only | No |
| Plane A FinOps Ledger & CSV Export | All org | Own BU | Own team | All org | Own user only |
| Plane B SOC Prompt Audit | All org | Own BU | No (`403`) | No (`403`) | No (`403`) |
| Admin Change Audit Trail (`/logs/admin`) | All org | Read-only | No (`403`) | No (`403`) | No (`403`) |

## 6. Upgrades, Backups, and Recovery

### Upgrading container images (zero downtime)

1. Pull the target release tag from Git and run `make test` locally or in CI.
2. Deploy with `bash infra/scripts/deploy.sh --config environments/<env>/deploy.env` (Cloud Build publishes immutable `@sha256` digests and Cloud Run rolls traffic only after `/api/v1/health` and `/health/readiness` pass).
3. Database schema migrations in `apps/api/src/db/pgRepository.ts` are idempotent (`ADD COLUMN IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`) and execute automatically on Control Plane startup.
4. Run `make verify ENV=<env>` to confirm all 8 live gates pass.

### Cloud SQL backups & point-in-time recovery (PITR)

- `ha_prod` enables regional HA, deletion protection, automated daily backups, and PITR transaction logs on Cloud SQL (`agy-budget-pg-<env>`).
- Before a major upgrade or destructive migration, take an on-demand backup:
  ```bash
  gcloud sql backups create --instance="agy-budget-pg-<ENV>" --project="my-gcp-project" --description="pre-upgrade-$(date +%Y%m%d)"
  ```
- Memorystore Redis is ephemeral cache + active-month counters; if Redis restarts cold, the Control Plane resynchronizes all policies (`POST /api/v1/budgets/...` or restart) and BigQuery `ag_finops` remains the durable spend ledger.

## 7. Troubleshooting

| Symptom | Likely cause | Fix |
| :--- | :--- | :--- |
| Gateway returns `HTTP 401` | Missing `Authorization: Bearer sk-...` header, expired key, Phase 1 keys closed, or revoked user key | Check user status in **Access → Identity & SSO** and Phase 1 toggle in **Gateway → Guardrails & Settings → Workstation Auth & MDM**; mint a new key in **My Workspace** or push mTLS certs |
| Control Plane API returns `HTTP 401` | Expired `agy_session` cookie, missing Bearer JWT under `OIDC_ENFORCE=true`, or missing IAP headers | Sign in again via SSO or `/api/v1/auth/login`; confirm `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, or `TRUST_IAP_HEADERS=true` |
| Admin Console returns `HTTP 302` or `HTTP 403` | Principal missing from `iap_access_members`, unmapped IdP group under `deny` (`UNMAPPED_IDP_GROUP`), retired bootstrap password (`BOOTSTRAP_ADMIN_RETIRED`), insufficient role (`FORBIDDEN_ROLE`), or inactive account (`USER_INACTIVE`) | Add principal to `iap_access_members` and redeploy with `--skip-build`; add user to a mapped IdP group; use Enterprise SSO once bootstrap admin is retired; check role and status |
| Directory sync reports `jit_claims_only` or 0 groups | Missing Google Admin **Groups Reader** on `agy-control-plane-sa-<env>`, unset `gcpCustomerId`, missing Entra Graph consent (`GroupMember.Read.All` / `User.Read.All`), placeholder `agy-oidc-client-secret-<env>`, or `generic_oidc` active | Call `GET /api/v1/identity/discover-groups` and read `warning` and `actionRequired`; grant **Groups Reader** or Entra Graph consent and upload the real client secret |
| OIDC callback fails with `?auth_error=...` | `invalid_state` (10m cookie expired or origin mismatch), `token_exchange_failed` (wrong Redirect URI or stale secret), `invalid_id_token` (issuer/client mismatch or NAT egress blocked), or `unmapped_group` | Verify `https://<HOST>/api/v1/auth/oidc/callback`, update `agy-oidc-client-secret-<env>`, confirm Cloud NAT reaches `jwks_uri`, and check group mappings |
| Gateway returns `HTTP 400` | Model Armor blocked the prompt or response, or a 3P partner model is not enabled in Model Garden | Inspect `ag_audit_prompts.prompt_audit_events` for `BLOCKED` verdicts; confirm 3P publisher model enablement in Vertex AI Model Garden |
| Gateway returns `HTTP 429` | One of the 5 budget scopes hit 100%, or Vertex AI upstream quota is exhausted | Read `triggered_scope` in the response; approve a top-up (`POST /api/v1/topups/:id/decide`) or issue an emergency override; check Vertex AI quotas if budgets have headroom |
| Gateway or `/api/v1/health` returns `HTTP 503` | Fail-closed breaker tripped: Memorystore unreachable (`BUDGET_FAIL_OPEN=false`), policies unsynced, Cloud SQL unreachable, or Model Armor timeout (`MODEL_ARMOR_FAIL_ON_ERROR=true`) | Check `GET /api/v1/health` (`dbConnected`, `redisConnected`, `policiesSynced`); verify Memorystore health, PSA peering, `agy-redis-auth-<env>`, and Model Armor SA DLP roles |
| Dashboard shows `NOT_CONFIGURED` or empty charts | `BQ_BILLING_EXPORT_TABLE` unset, BigQuery streaming buffer lag (5 to 30s), or missing `roles/bigquery.dataViewer` on cross-project billing dataset | Check `GET /api/v1/ops/capabilities`; set the billing table in Step 2 or **Gateway → Guardrails & Settings → Telemetry & Alerts** and grant `roles/bigquery.dataViewer` to `agy-control-plane-sa-<env>` |
| `admin_settings.json` ignored or `agy` opens Google login | File mode `0600` (from `sudo cp`) instead of `0644`, missing Windows `Users:(R)` ACL, nonexistent `caCertPath` on `*.run.app`, or missing JetBrains/Zed IDE env vars | Reinstall with `sudo install -m 0644` (Unix) or `icacls` (Windows); drop `caCertPath` for public Cloud Run URLs; set `AGY_LLM_GATEWAY_*` inside JetBrains/Zed Agent Server settings |
| SSE streams disconnect mid-turn | Corporate egress proxy buffering or timeout shorter than `3600s` | Confirm `timeout = 3600s` on `agy-litellm-gateway-<env>` and disable response buffering on corporate egress proxies; stale inflight ZSET reservations expire after 3600s |

## Related Guides

- [Customer Handoff and APAC Replication](customer-handoff.md): APAC residency matrix, monthly GCP cost estimate, and IT/InfoSec pre-flight checklist.
- [Infrastructure and Security](infrastructure.md): Terraform modules, Redis Lua engine, and IAM architecture.
- [Admin and Developer Onboarding](onboarding.md): Day-1 IdP setup, Setup Wizard, and client rollout.
