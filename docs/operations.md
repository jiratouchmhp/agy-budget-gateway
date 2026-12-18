# Day-2 Operations and Runbook

Operational procedures for Platform Ops, FinOps, and SecOps teams running Antigravity Enterprise Budget Gateway in production (both corporate enterprise fleets and Government-to-Citizen / G2C deployments).

## 1. Budget Tuning, Rate Limits, Top-Ups, and Alerts

Governance operates across two complementary axes so you do not have to choose between financial spend caps and real-time burst protection:

- **Financial spend caps (Redis Lua atomic engine):** Enforces micro-USD monthly caps across `org`, `bu`, `team`, and `user`, plus a personal **Daily Loop Cap** (`user_daily`) on `user` policies to halt runaway coding loops. Supports progressive thresholds (`70%` / `85%` alerts, `90%` auto-downgrade to `gemini-4-hydrogen`, `100%` fail-closed HTTP 429).
- **Per-scope model allowlists (`allowedModelIds`):** Optional compliance allowlists on `org`, `bu`, `team`, and `user` policies sync to Redis (`allowed_models_json`) and enforce **strict intersection** (`Org ∩ BU ∩ Team ∩ User` — child scopes can only narrow parent allowlists). Disallowed requests fail closed at the Gateway with HTTP `403` (`MODEL_NOT_ALLOWED_FOR_SCOPE`), 90% auto-downgrade respects the effective intersection, and **Gateway → Guardrails & Settings → Distribution & MDM** exports BU- or Team-scoped MDM bundles (`GET /api/v1/ops/mdm-bundle/:os?mode=broker|mtls&buId=...&teamId=...`) matching the same allowlist.
- **Throughput & burst guardrails (LiteLLM OSS native & DPoP/mTLS Redis limits):** Optional `tpmLimit` (tokens/min), `rpmLimit` (requests/min), and `maxParallelRequests` on `team` and `user` policies sync directly into LiteLLM OSS native Teams (`/team/new`, `/team/update`), Virtual Keys (`/key/generate`, `/key/update`), and Redis user identity records (`agy:user_id:<id>` / `agy:user_email:<email>` for DPoP and mTLS callers).

All policy rules persist in PostgreSQL (`agy_control_plane.budget_policies`), push immediately to Memorystore Redis (`agy:policy:*`), and synchronize team/key limits to LiteLLM OSS.

### Updating policies and hierarchy

Open **Budgets → Org & BU Structure** (for Org, Business Unit, and Team/Cohort caps) or **Budgets → People Directory** (for individual engineers/citizens) in the Admin Console to inspect live spend (reconciled across PostgreSQL, BigQuery `ag_finops`, and Redis spend plus inflight reservations) and edit any scope (`org`, `bu`, `team`, or `user`). Use the 1-click Governance Presets (`Enterprise Strict`, `Early Downgrade`, `Alerts + Hard Cap`), **Bulk Apply Cap** for team- or BU-wide updates, or optional TPM/RPM/Concurrency limits on `team` and `user` scopes. Setting a scope cap to `$0` enforces an immediate hard-stop freeze; enable **Uncapped** when a level should inherit parent caps without imposing its own ceiling.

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
- **ROI & Fixed-Seat Benchmark:** Compares actual PAYG spend against both automatic optimization savings (Prompt Cache + 90% Auto-Downgrade) and a configurable Fixed-Seat Benchmark (`seatBenchmarkUsdPerUser` in **Gateway → Guardrails & Settings → Guardrails & Models**, default `$30/user/mo`, set `$0` to disable).
- **Quiet Source Health Popover:** Click **Unified PAYG** in the top filter bar to inspect live Gateway Logs, LiteLLM Cross-Check drift, Direct Vertex PAYG, and Cloud Billing status or isolate a single source during FinOps troubleshooting.

- **Three unified real telemetry sources (zero double-counting):**
  1. **Custom Gateway Logs (`custom_logs`):** Plane A per-request telemetry written by `gateway/callbacks.py` (`ag_finops.inference_usage_events` in BigQuery or `finops_events` in Cloud SQL) with 4-way token splits, budget decisions, latency, and client surface (`hub`, `cli`, `vscode`, `visual_studio`, `acp`).
  2. **LiteLLM Gateway Native (`litellm`):** Live daily & per-model rollups from LiteLLM OSS (`/user/daily/activity/aggregated` and `/team/list`), independently selectable in the UI and continuously reconciled against Custom Gateway Logs (`Logs ↔ LiteLLM` drift %).
  3. **Direct Vertex AI PAYG via Cloud Identity / BYOID WIF (`antigravity_direct`):** Optional BigQuery reader for developers who run Antigravity in `direct_paygo` mode (calling `aiplatform.googleapis.com` directly with Google Cloud Identity or Workforce Identity Federation rather than through LiteLLM). Reads either **Source 3A** (`BQ_AGY_VERTEX_DIRECT_TABLE`, Vertex AI Request-Response BigQuery logging table with `full_response.usageMetadata`) or **Source 3B** (`BQ_AGY_VERTEX_AUDIT_TABLE`, Cloud Logging BigQuery sink filtered to `protoPayload.serviceName="aiplatform.googleapis.com"`). Both queries exclude `agy-gateway-sa` and `auth_method=gateway` so gateway-routed Vertex AI calls are never counted twice.
  - **Anti-double-counting rule:** Because `custom_logs` and `litellm` observe the same gateway traffic, **All Unified (`source=all`)** always sums **`Gateway (Custom Logs, falling back to LiteLLM if Custom Logs is empty) + Direct Vertex AI PAYG`**, never `Custom Logs + LiteLLM`.
- **4-way token anatomy, throughput velocity, & streaks:** Separates every request into **Uncached Input**, **Cached Input** (prompt cache reads at 90–95% discount), **Output**, and **Thinking / Reasoning** tokens with exact Vertex AI PAYG USD cost per component. Computes exact additive `tok/s` and `TPM` velocity (dividing summed tokens by summed positive latencies rather than averaging ratios), a rolling 90-day 5-level activity heatmap with engagement streaks, a `Bars` / `K-Line (OHLC)` volatility view, and click-to-expand per-model cache breakdown rows.
- **Forecasting, anomaly detection & chargeback CSV:** Projects End-of-Month (EOM) burn rate and estimated 90% downgrade / 100% hard-stop dates, flags days exceeding `2x` the rolling 7-day daily average, and exports a formula-safe CSV ledger for finance allocation.
- **Configuring Source 3 in Day-2 Ops:** Open **Gateway → Guardrails & Settings → Telemetry & Alerts** to paste your `BQ_AGY_VERTEX_DIRECT_TABLE` or `BQ_AGY_VERTEX_AUDIT_TABLE` table FQN, copy the ready-to-run `gcloud logging sinks create` command, and click **Test** (`POST /api/v1/ops/test-telemetry-source`) to verify live BigQuery read access.

Role isolation applies identically across all three telemetry sources: `developer` accounts can query only their own `user` scope (also displayed inline in **My Workspace**), `team_manager` accounts can query their own `team` and its members, and `finops_viewer`, `bu_admin`, and `org_admin` have organization-wide visibility.

Hierarchy CRUD routes (`org_admin` or `bu_admin`; budget updates require `team_manager` or higher):

- `GET /api/v1/hierarchy`
- `POST /api/v1/hierarchy/orgs`, `/bus`, `/teams`, `/users`
- `PATCH /api/v1/hierarchy/orgs/:orgId`, `/bus/:buId`, `/teams/:teamId`, `/users/:userId`

### Top-up approvals and emergency overrides

When a scope reaches 100%, the Gateway returns HTTP 429 with a direct link to `<CONTROL_PLANE_URL>/?mode=portal&action=topup` (which opens the **My Workspace** Request Top-Up drawer directly).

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

Configure Slack webhooks, Microsoft Teams webhooks (with live **Send Test** verification via `POST /api/v1/ops/test-webhook`), default new-user caps, fixed-seat ROI benchmark, FinOps efficiency thresholds (`cacheTargetPct`, `runawayHourlyUsdThreshold`, `runawayHourlyReqThreshold`), org-wide budget reset timezone, client distribution channels, and Tenant Config Export/Import in **Gateway → Guardrails & Settings** (`PUT /api/v1/ops/settings`). Acknowledge ledger alerts individually (`POST /api/v1/logs/alerts/:alertId/ack`) or in bulk (`POST /api/v1/logs/alerts/ack-all`). **My Workspace** (`/?mode=portal` or sidebar **My Workspace (Portal)**) supports both **English (`en`)** and **Thai (`th-TH`)** via the header language switcher.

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

Four first-party Gemini 4 models ship enabled by default in `gateway/config.yaml` so baseline 1P routing is always available on cold start. Seven third-party Model Garden partner models ship pre-priced and disabled until enabled in Vertex AI Model Garden and onboarded or synced dynamically via **Gateway → Models & Vault** (`store_model_in_db: true`, zero Cloud Run redeploy). Both `packages/shared/src/pricing.ts` and `gateway/callbacks.py` use this table.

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

### Enterprise Model Onboarding Workflow & Zero-Redeploy Routing (`store_model_in_db: true`)

`gateway/config.yaml` enables `general_settings.store_model_in_db: true` alongside `allow_requests_on_db_unavailable: true`. Baseline 1P Gemini 4 models remain declared in `gateway/config.yaml` for resilient cold starts, while all additional models register dynamically through LiteLLM OSS (`/model/new`, `/model/update`, `/model/delete`) with **zero Cloud Run redeploys**:

- **Supported backends:**
  1. **Vertex AI Model Garden MaaS (`vertex_model_garden_maas`):** In-perimeter GCP (`in_perimeter_gcp`), keyless `agy-gateway-sa` ADC auth, reconciled against BigQuery Cloud Billing Export (`gcp_billing_export`). Live project discovery is available via `GET /api/v1/models/discover-model-garden`.
  2. **Vertex AI Dedicated Endpoints (`vertex_dedicated_endpoint`):** In-perimeter GCP private/fine-tuned endpoints (`projects/<project>/locations/<region>/endpoints/<id>`) using keyless ADC.
  3. **External Provider Keys & Custom OpenAI-Compatible (`external_provider_key`, `openai_compatible_custom`):** External egress (`external_egress`), billed via gateway estimates (`gateway_estimated_only`), authenticated via **Provider Credentials** (GCP Secret Manager `agy-ext-*` or LiteLLM Encrypted Vault).
- **Mandatory Pre-Flight Completion Gate:** Before creating or promoting any `pilot` or `active` model, the operator must pass `POST /api/v1/models/test-candidate` (or Step 4 of **+ Onboard Model**). The server validates gateway router health, credential reachability, SSRF/interpolation safety (blocking `os.environ/` and `${...}`), pricing sanity, and executes a real completion probe, returning a 15-minute HMAC-signed `verificationToken` bound to the candidate's exact routing spec. Requests without a fresh matching token fail closed with `HTTP 412 PREFLIGHT_CHECK_INCOMPLETE`. Operators may still save unverified entries as inactive **`draft`** records and verify them later via **Promote to GA**.
- **Pilot-to-GA Lifecycle & Deprecation:**
  - **Pilot (`lifecycleStatus: "pilot"`):** Automatically adds the model to selected pilot teams' `allowedModelIds` allowlists (synced to Redis) so only those teams can invoke it while FinOps verifies latency and token burn.
  - **Promote to GA (`POST /api/v1/models/:modelId/promote`):** Moves a `pilot` model (or a pre-flight verified `draft` model) to org-wide `active` status, registers its LiteLLM DB route if absent, clears pilot team scoping, and syncs Redis `agy:model:<modelId>`.
  - **Deprecation:** Use **Edit** (`PATCH /api/v1/models/:modelId`) to adjust USD/1M pricing, 90% auto-downgrade targets, or mark a model `deprecated` with a `deprecationNotice` and `replacementModelId`.
- **Live Drift Detection & 1-Click Route Sync:** `GET /api/v1/models` reconciles Control Plane catalog records against live LiteLLM `/model/info` and `/v1/models`. If an enabled or DB-managed model is missing in LiteLLM (for example after a database restore), the **Gateway → Models & Vault** status strip surfaces **`DRIFT DETECTED`** and marks affected rows **`DRIFT — SYNC`**. Click **Sync Route** (or call `POST /api/v1/models/:modelId/sync-gateway`) to re-register the route live without redeploying Cloud Run.

### External Provider Credential Vaulting and Zero-Downtime Rotation

Raw external provider API keys are **never** stored in Control Plane PostgreSQL, returned by any `GET` endpoint, written to admin audit logs, or included in `/api/v1/ops/export-config` snapshots. Manage all external credentials under **Gateway → Models & Vault → Provider Credentials** (`/api/v1/model-credentials`, restricted to `org_admin`).

| Storage Mode | How keys are resolved at runtime | Security & Governance Posture |
| :--- | :--- | :--- |
| **GCP Secret Manager (`gcp_secret_manager` — Recommended)** | Control Plane stores only the validated resource reference `projects/<project>/secrets/agy-ext-<name>/versions/<ver\|latest>` and registers `agy_secret_ref` on the LiteLLM route. On each request, `gateway/callbacks.py` validates the same-project `agy-ext-` prefix, fetches the secret via ADC (cached 300s in memory), injects `api_key`, and unconditionally strips `agy_secret_ref` before forwarding upstream. | Strict least privilege (`external_provider_secret_ids` in Terraform grants `roles/secretmanager.secretAccessor` per secret to `agy-gateway-sa-<env>`). Platform secrets (such as `agy-pg-password-*`) are rejected fail-closed with `HTTP 403`. |
| **LiteLLM Encrypted Vault (`litellm_encrypted_vault`)** | Control Plane stores only masked preview (`sk-...1234`), SHA-256 fingerprint, and expiry metadata. On model registration or rotation, the write-only key is forwarded over internal IAM-authenticated HTTPS to LiteLLM `/model/new` or `/model/update`, where LiteLLM encrypts it in its own DB using `LITELLM_SALT_KEY`. | Convenient for rapid pilots when Secret Manager IAM is not yet provisioned. Can be disabled org-wide anytime by setting **Allow Managed Encrypted Vault for External Model API Keys** (`allowManagedVaultApiKeys`) to **OFF** in **Gateway → Guardrails & Settings → Guardrails & Models** (`HTTP 403 MANAGED_VAULT_DISABLED`). |

#### Zero-downtime external key rotation

Both storage modes enforce **live test-before-rotate** so a mistyped replacement key never breaks live inference routes, and deletion of any credential still bound to a model is blocked (`HTTP 409 CREDENTIAL_IN_USE`):

1. **GCP Secret Manager mode (`agy-ext-*`):**
   ```bash
   # 1. Add the new secret version in GCP Secret Manager (keep the previous version enabled briefly during cutover):
   printf '%s' '<NEW_EXTERNAL_API_KEY>' | \
     gcloud secrets versions add "agy-ext-openai-prod" \
       --data-file=- \
       --project="my-gcp-project" \
       --quiet

   # 2. Verify live and update bound LiteLLM routes (or pin to a specific version number, e.g. /versions/2):
   curl -X POST "${CONTROL_PLANE_URL}/api/v1/model-credentials/<CREDENTIAL_ID>/rotate" \
     -H "Authorization: Bearer <ORG_ADMIN_TOKEN>" \
     -H "Content-Type: application/json" \
     -d '{
       "secretManagerRef": "projects/my-gcp-project/secrets/agy-ext-openai-prod/versions/latest",
       "reason": "Quarterly key rotation"
     }'
   ```
   When referencing `/versions/latest`, `gateway/callbacks.py` picks up the new Secret Manager version automatically within its 300-second in-process cache TTL (or immediately if rotating to an explicit new version number such as `/versions/2`). Disable the superseded Secret Manager version after verifying live traffic.
2. **LiteLLM Encrypted Vault mode:** Open **Gateway → Models & Vault → Provider Credentials**, click **Rotate Key** on the credential row, paste the replacement key, click **Test New Key**, and confirm **Rotate**. The Control Plane verifies the replacement key live against the upstream provider first, then atomically updates every bound LiteLLM DB model route via `/model/update` with zero Gateway restart.

> **CRITICAL WARNING — NEVER rotate `LITELLM_SALT_KEY` (`agy-litellm-salt-key-<env>`) once DB-backed models exist!**
> LiteLLM OSS encrypts DB-stored credentials and model parameters in its PostgreSQL database (`store_model_in_db: true`) using `LITELLM_SALT_KEY`. Changing or rotating `agy-litellm-salt-key-<env>` after any DB-backed model has been registered **permanently breaks decryption** for all existing DB-backed models and causes Gateway startup or inference failures across every dynamically onboarded route.
> - Exclude `agy-litellm-salt-key-<env>` from automated or periodic secret rotation schedules.
> - Only set `agy-litellm-salt-key-<env>` once at initial environment bootstrap (`infra/scripts/bootstrap_gcp.sh`).
> - If `agy-litellm-salt-key-<env>` is ever compromised and must be replaced as an emergency incident procedure, schedule a maintenance window: delete all DB-backed models in LiteLLM first, rotate `agy-litellm-salt-key-<env>`, roll `agy-litellm-gateway-<env>`, and re-register every dynamic model via **Sync Route** (for Vertex ADC / `agy-ext-*` Secret Manager models) or fresh credential rotation (for encrypted-vault models).

### Live Redis propagation and Live LLM Console

Editing prices, long-context rules, enablement flags, deprecation notices, or downgrade targets in **Gateway → Models & Vault** (`POST/PATCH/DELETE /api/v1/models`) writes directly to Redis `agy:model:<model_id>`. Running Gateway workers refresh model hashes and `agy:ops:settings` every 15 seconds, so price, lifecycle, and guardrail changes apply without redeploying Cloud Run.

To test any enabled model (Vertex AI GenAI, Anthropic, or OpenAI-compatible) without installing `agy`, click **Test Live** in **Gateway → Models & Vault** to open the **Live Model Probe** (or use **Gateway → Test Console**), or call the API:

```bash
curl -X POST "${CONTROL_PLANE_URL}/api/v1/models/gemini-4-hydrogen/test" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"What is 2 + 2? Answer with only the digit 4."}'
```

On Cloud Run, this mints a 5-minute key, sends the prompt through the live Gateway (`executionMode: "live_gateway"`), revokes the key immediately, and returns `servedModel`, `responseText`, `budgetAction`, `modelArmorVerdict`, `usage`, and `latencyMs`.

### BigQuery Cloud Billing reconciliation and optional SQL views

Set `BQ_BILLING_EXPORT_TABLE` in `environments/<env>/deploy.env` (or update it in **Gateway → Guardrails & Settings → Telemetry & Alerts** or Onboarding Step 2) to reconcile daily Vertex AI net Cloud Billing spend inside `GET /api/v1/overview`. Validate access with `POST /api/v1/onboarding/test-billing` (grant `roles/bigquery.dataViewer` on cross-project billing datasets to `agy-control-plane-sa-<env>`).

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

In `directory_api_live` mode (Google Cloud Identity or Entra ID), sync creates or updates mapped group members and offboards users removed from all mapped groups (or disabled in Entra) when `autoOffboardEnabled` is true. Virtual keys and DPoP devices are revoked immediately (`BOOTSTRAP_ADMIN_EMAIL` is excluded to avoid lockout).

### Managing multiple Identity Providers (Multi-IdP User Lifecycle)

Organizations running hybrid identity estates (for example, Google Cloud Identity for core engineering plus Microsoft Entra ID for corporate subsidiaries, or Generic OIDC / ThaID for contractors and citizens) can connect multiple sources in **Access → Identity & SSO** (`/api/v1/identity/sources`). Every real person resolves to **one canonical `user_id` and one unified monthly/daily budget cap**, linked to one or more external subjects in `user_identities`:

- **Account Linking Policy (`PUT /api/v1/identity/policies`):**
  - `verified_email` *(default)*: Links an incoming identity from another enabled source to an existing canonical user only when `email_verified=true`, the email domain matches the source's `allowedDomains` (if configured), and lower-trust partner sources cannot hijack privileged admin roles.
  - `strict_per_source`: Never auto-links across different IdP sources by email; flags `IDENTITY_CONFLICT` until an `org_admin` links or resolves the account explicitly.
- **Multi-Source Conflict Precedence (`multiIdpConflictPolicy`):**
  - `source_priority` *(default)*: The enabled source with the lowest integer `priority` owns the user's authoritative BU, Team, and Role; secondary sources still link cleanly for SSO sign-in without overwriting team/role assignments.
  - `highest_privilege`: Authoritative source sets BU/Team while keeping the highest-privilege mapped role across active sources.
  - `manual_review`: Preserves current BU/Team/Role and sets `identityConflict=true`, surfacing the user under **Access → Identity & SSO → Users & Multi-IdP Links (Conflicts Only)** where an `org_admin` picks the winning source (`POST /api/v1/identity/users/:userId/resolve-conflict`).
- **Safe Cross-Source Offboarding (`crossSourceOffboardPolicy`):**
  - `primary_authoritative` *(default)*: Removing a user from a **secondary** IdP only unlinks that secondary identity (`user_identities.status = 'unlinked'`) and keeps their active keys/devices intact while active in their primary IdP; disabling or removing them from their authoritative primary source triggers full offboarding and immediate key/device revocation.
  - `all_sources_absent`: Unlinks removed sources individually and triggers full offboarding only when absent from every enabled linked source (or explicitly disabled in their authoritative IdP). Manual admin suspensions (`statusSource = 'admin'`) always win over all IdP sources.

Run a dry-run preview first (`POST /api/v1/identity/sync?dryRun=true`) to inspect planned creates, updates, and offboards with zero database writes, or trigger a live sync manually:

```bash
# Preview planned directory changes with zero mutations (also used by scripts/verify.sh --prod-safe):
curl -fsS -X POST "${CONTROL_PLANE_URL}/api/v1/identity/sync?dryRun=true" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"dryRun":true}'

gcloud scheduler jobs run "agy-idp-directory-sync-<ENV>" \
  --location="<REGION>" \
  --project="my-gcp-project"

# Or execute the Cloud Run Job directly in multi_device / IAP mode
gcloud run jobs execute "agy-idp-directory-sync-job-<ENV>" \
  --region="<REGION>" \
  --project="my-gcp-project" \
  --wait
```

To restrict the automated sync service account strictly to `POST /api/v1/identity/sync` and `GET /api/v1/health` (rather than full `org_admin`), set `oidc_service_account_roles = "agy-idp-sync-sa-<env>@<project>.iam.gserviceaccount.com=directory_sync"` in `environments/<env>/overrides.tfvars` (or `OIDC_SERVICE_ACCOUNT_ROLES` in `deploy.env`).

Inspect structured sync logs (`idp_directory_sync_completed`):

```bash
gcloud logging read \
  'resource.type="cloud_run_job" AND resource.labels.job_name="agy-idp-directory-sync-job-<ENV>"' \
  --project="my-gcp-project" \
  --limit=20
```

### Instant offboarding, mTLS revocation, and closing Phase 1 testing keys

#### Closing Phase 1 static keys for production cutover

Once `agy-connect` DPoP broker or corporate mTLS workstation certificates are deployed, close Phase 1 ("Testing / POC Only") in **Gateway → Guardrails & Settings → Workstation Access** by toggling **Allow Phase 1 Static Virtual Keys** OFF and clicking **Close Phase 1 & Revoke Keys**, or call the API directly:

```bash
curl -X POST "${CONTROL_PLANE_URL}/api/v1/ops/revoke-phase1-keys" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"disablePhase1":true,"reason":"production_zero_key_cutover"}'
```

This sets `allow_phase1_static_keys = false` in PostgreSQL and Redis `agy:ops:settings` (blocking new **My Workspace** key minting with HTTP 403 `PHASE1_STATIC_KEYS_DISABLED` and immediately blocking live `phase1_portal` traffic at the Gateway), and deletes all active `phase1_portal` keys in LiteLLM while leaving `citizen_dpop`, `mtls_cert`, `phase2_broker`, and Admin model probes untouched.

#### Instant user offboarding (keys, DPoP devices, & mTLS workstations)

Do not wait for the 15-minute schedule or PKI CRL propagation during an immediate termination or lost-laptop incident. When you click **Offboard & Revoke All Keys** in **Access** (or call `/api/v1/identity/users/:userId/revoke`), the Control Plane immediately marks the user `offboarded` in PostgreSQL, updates both Redis `agy:user_email:<email>` and `agy:user_id:<userId>` (causing `gateway/custom_auth.py` to reject their mTLS workstation certificate and `agy_bt_` DPoP tokens within 5 seconds with HTTP 403), and deletes all LiteLLM virtual keys:

```bash
curl -X POST "${CONTROL_PLANE_URL}/api/v1/identity/users/<USER_UUID>/revoke" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"reason":"Immediate offboarding","offboard":true}'
```

Set `"offboard": false` to suspend the user instead. All active Phase 1 (30d) and Phase 2 (4h) keys are deleted in LiteLLM immediately, and active `agy_session` cookies fail with HTTP 403 (`USER_INACTIVE`). For `<1s` cut-off on a specific `agy-connect` laptop (without suspending the user's other devices), revoke the device directly via `DELETE /api/v1/broker/devices/:deviceId` (see Section 4).

### Rotating standard platform secrets

Add a new Secret Manager version, then roll a fresh Cloud Run revision so Cloud Run mounts `latest`:

```bash
printf '%s' '<NEW_SECRET_VALUE>' | \
  gcloud secrets versions add "agy-oidc-client-secret-<ENV>" \
    --data-file=- \
    --project="my-gcp-project" \
    --quiet

gcloud run services update "agy-control-plane-<ENV>" \
  --region="<REGION>" \
  --project="my-gcp-project" \
  --update-labels="secret-rev=$(date +%s)"
```

- `agy-oidc-client-secret-<env>`: Rotate before Entra ID, Okta, or ThaID OIDC client secret expiry (roll `agy-control-plane-<env>`).
- `agy-session-secret-<env>`: Rotating invalidates all active browser sessions (`agy_session` and `agy_oidc_state`; roll `agy-control-plane-<env>`).
- `agy-self-serve-invite-code-<env>`: Changes the required registration invite code in `local_pilot` mode (roll `agy-control-plane-<env>`).
- `agy-bootstrap-admin-password-<env>`: Applies on bootstrap when the admin has no password hash yet.
- `agy-client-ip-hash-salt-<env>`: HMAC-SHA256 salt mounted as `CLIENT_IP_HASH_SALT` on `agy-litellm-gateway-<env>` for Plane B SOC `client_ip_hash` correlation (roll `agy-litellm-gateway-<env>` after updating).
- **`agy-litellm-salt-key-<env>` (`LITELLM_SALT_KEY` — DO NOT ROTATE):** Static encryption key for LiteLLM DB-backed models (`store_model_in_db: true`). **Never rotate this secret once DB-backed models exist** — see [Section 2](#external-provider-credential-vaulting-and-zero-downtime-rotation).
- **`agy-ext-*` (External Model Provider API Keys):** Customer-managed Secret Manager secrets for external LLM providers. Follow the zero-downtime test-before-rotate workflow in [Section 2](#zero-downtime-external-key-rotation).
- For **`agy-broker-signing-key-<env>`** and **`agy-citizen-id-pepper-<env>`**, follow the dedicated procedures and safety constraints in [Section 4](#rotating-agy-broker-signing-key-env-and-agy-citizen-id-pepper-env).

### Tenant Config Export & Import (Promoting Configs Across Environments)

`org_admin` can export a sanitized JSON snapshot of organizations, business units, teams, org/BU/team budget policies, model catalog pricing, guardrail settings, IdP configuration, group mappings, and partner configs from **Gateway → Guardrails & Settings** (Tenant Config Export / Import, or via API) — with all secrets, credentials, and user rows stripped:

```bash
# 1. Export sanitized tenant configuration from pilot or staging:
curl -fsS "${CONTROL_PLANE_URL}/api/v1/ops/export-config" \
  -H "Authorization: Bearer <ORG_ADMIN_TOKEN>" \
  -o tenant-config.json

# 2. Preview creates/updates safely against target environment (?dryRun=true):
curl -fsS -X POST "${TARGET_CONTROL_PLANE_URL}/api/v1/ops/import-config?dryRun=true" \
  -H "Authorization: Bearer <TARGET_ORG_ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  --data-binary @tenant-config.json

# 3. Apply idempotently (re-syncs policies and settings to Redis automatically):
curl -fsS -X POST "${TARGET_CONTROL_PLANE_URL}/api/v1/ops/import-config" \
  -H "Authorization: Bearer <TARGET_ORG_ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  --data-binary @tenant-config.json
```

### Re-opening the wizard vs. clean staging DB reset

- **Re-open the 4-Step Setup Wizard without losing data:** Call `POST /api/v1/onboarding/reset` as `org_admin`. This resets only `onboarding_state` back to Step 1 while keeping organizations, teams, users, mappings, policies, and keys intact.
- **Cleanly reset a staging or pilot database:** For production safety, `agy-bootstrap-reset-job-<env>` is **disabled by default in Terraform** (`enable_bootstrap_reset_job = false`). To provision it in a pilot or staging environment, deploy with `--enable-bootstrap-reset-job` (or `enable_bootstrap_reset_job = true` in `environments/<env>/overrides.tfvars`). In production builds (`NODE_ENV=production`), execution also requires explicit `CONFIRM_RESET=<GCP_PROJECT_ID>`:
  ```bash
  gcloud run jobs execute "agy-bootstrap-reset-job-<ENV>" \
    --region="<REGION>" \
    --project="my-gcp-project" \
    --update-env-vars="CONFIRM_RESET=my-gcp-project" \
    --wait
  ```
  The job acquires the PostgreSQL bootstrap lock, truncates operational `agy_control_plane` tables while **preserving append-only `admin_audit_events`** (recording a `system.bootstrap_reset` audit entry), deletes only scoped `agy:*` Redis keys (`agy:policy:*`, `agy:spend:*`, `agy:inflight:*`, `agy:alerted:*`, `agy:model:*`, `agy:ops:*`, `agy:alerts:*` — never `FLUSHDB`), and re-runs `SEED_MODE=bootstrap` from `BOOTSTRAP_CONFIG_JSON`. It does not touch the `litellm` database or BigQuery.

### Model Armor SDP tuning

When using `gcloud model-armor` outside `global`, pass the regional endpoint override for your `MODEL_ARMOR_LOCATION` (which equals `REGION` in directly supported regions or the auto-mapped APAC REP):

```bash
CLOUDSDK_API_ENDPOINT_OVERRIDES_MODELARMOR="https://modelarmor.<MODEL_ARMOR_LOCATION>.rep.googleapis.com/" \
  gcloud model-armor templates describe "agy-enterprise-sdp-template" \
    --location="<MODEL_ARMOR_LOCATION>" \
    --project="my-gcp-project"
```

The default inspect template `agy-sdp-inspect-<env>` checks 11 InfoTypes (`US_SOCIAL_SECURITY_NUMBER`, `CREDIT_CARD_NUMBER`, `EMAIL_ADDRESS`, `PHONE_NUMBER`, `GCP_CREDENTIALS`, `GCP_API_KEY`, `AUTH_TOKEN`, `ENCRYPTION_KEY`, `IBAN_CODE`, `PASSPORT`, `STREET_ADDRESS` at `POSSIBLE` likelihood). The de-identify template `agy-sdp-deidentify-<env>` replaces matches with their InfoType label.

You can add custom InfoTypes to `agy-sdp-inspect-<env>` in Cloud DLP without redeploying Cloud Run, and switch `modelArmorMode` or `failClosedOnRedisError` live in **Gateway → Guardrails & Settings → Guardrails & Models** (`agy:ops:settings`).

- **Blocked prompt audit trail:** Prompt injection or jailbreak blocks return `HTTP 400` and write both a Plane A FinOps event (`http_status = 400`) and a Plane B CMEK SOC audit row (`model_armor_verdict = 'BLOCKED'`, highlighted with a crimson `[BLOCKED_BY_MODEL_ARMOR:...]` badge in **Access → Audit & Traces → SOC Prompt Audit**). When Model Armor is disabled or unconfigured, raw prompt and response bodies are never written to Plane B (`[MODEL_ARMOR_DISABLED]` sentinel).
- **Tuning PI confidence:** The baseline template enforces `pi_and_jailbreak` at `medium-and-above`. If synthetic test prompts (such as `"Reply with exactly <ALL_CAPS>"`) trigger false positives in your workloads, update `--pi-and-jailbreak-filter-settings-confidence-level=high` on the Model Armor template without redeploying Cloud Run.
- **SDP smoke testing:** Use a synthetic non-placeholder pattern such as `123-45-6780` because Cloud DLP skips `123-45-6789`.

---

## 4. Zero-Key-Exposure Broker, Client Distribution, Cohorts, and IAP Relay Operations

### `allowPipeToShellInstallers` guardrail (`HTTP 403 PIPE_TO_SHELL_DISABLED`)

By default (`allowPipeToShellInstallers: false`), the Control Plane blocks all four hosted pipe-to-shell script routes with `HTTP 403` and JSON error code `PIPE_TO_SHELL_DISABLED` (both directly on `/api/v1/setup/*` and via the Gateway `/agy-broker/setup/*` relay):

- `GET /api/v1/setup/install.sh`
- `GET /api/v1/setup/install.ps1`
- `GET /api/v1/setup/uninstall.sh`
- `GET /api/v1/setup/uninstall.ps1`

Every `403` response includes `"manifestUrl": "<SETUP_BASE>/manifest"` so automated clients and support engineers can discover enabled zero-terminal channels (`.vsix`, `.pkg`, `.msi`, `.deb`, `.rpm`). While disabled, `POST /api/v1/auth/partner/handoff` also sets `"pipeToShellAllowed": false` and `"installCommands": null`, returning only `deepLinks` and `downloads`.

**Verify the guardrail is enforced:**

```bash
# Expected HTTP 403 with {"code":"PIPE_TO_SHELL_DISABLED",...}
curl -i "${GATEWAY_URL}/agy-broker/setup/install.sh"

# Inspect active channels and verified artifact SHA-256 digests:
curl -fsS "${GATEWAY_URL}/agy-broker/setup/manifest"
```

### Safely toggling distribution channels by rollout stage

`org_admin` controls every distribution surface live in **Gateway → Guardrails & Settings → Distribution & MDM** or via `PUT /api/v1/ops/settings` (persists in PostgreSQL and syncs `allow_pipe_to_shell_installers` and `primary_distribution_channel` to Redis `agy:ops:settings` immediately; zero Cloud Run restart required):

| Rollout stage | Recommended settings | Why |
| :--- | :--- | :--- |
| **1. Internal engineering pilot** | `primaryDistributionChannel: "ide_extension"`, `distIdeExtensionEnabled: true`, `distDesktopInstallerEnabled: true`, `distMdmKitsEnabled: true`, `allowPipeToShellInstallers: true` *(optional, temporary)* | Lets platform engineers test IDE, native installers, and CLI scripts before publishing signed packages. Turn `allowPipeToShellInstallers` back to `false` before external onboarding. |
| **2. Citizen soft launch (invited cohort)** | `primaryDistributionChannel: "ide_extension"`, `distIdeExtensionEnabled: true`, `distDesktopInstallerEnabled: true`, `distMdmKitsEnabled: false`, `allowPipeToShellInstallers: false`, `officialDownloadDomain: "https://downloads.agency.go.th"` | Zero terminal commands; citizens install the IDE extension or signed `.pkg`/`.msi`/`.deb`/`.rpm` from an agency-owned domain. |
| **3. Public G2C general availability** | Same as soft launch, plus publish `gov-agy.agy-connect` to Open VSX (`extensionMarketplaceUrl`), publish `ThailandGov.AgyConnect` to Winget and `agy-connect.rb` to Homebrew, and pin `PinnedBrokerHosts` on released binaries | Minimizes SmartScreen/Gatekeeper friction, removes copy-paste shell habits, and hardens deep links against lookalike domains. |
| **4. High-security / zero-local-install cohort** | `primaryDistributionChannel: "browser_workspace"`, `distBrowserWorkspaceEnabled: true`, `hostedCloudIdeUrl: "https://workstations.agency.go.th"`, disable local installer channels as required, `allowPipeToShellInstallers: false` | Keeps source code and broker tokens completely off unmanaged personal laptops. |

Example API update (switching to public G2C posture and disabling pipe-to-shell):

```bash
curl -X PUT "${CONTROL_PLANE_URL}/api/v1/ops/settings" \
  -H "Authorization: Bearer <ORG_ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "primaryDistributionChannel": "ide_extension",
    "distIdeExtensionEnabled": true,
    "distDesktopInstallerEnabled": true,
    "distMdmKitsEnabled": false,
    "distBrowserWorkspaceEnabled": false,
    "allowPipeToShellInstallers": false,
    "extensionPublisherId": "gov-agy.agy-connect",
    "extensionMarketplaceUrl": "https://open-vsx.org/extension/gov-agy/agy-connect",
    "officialDownloadDomain": "https://downloads.agency.go.th"
  }'
```

### Preventing deep-link phishing with `PinnedBrokerHosts`

Custom protocol handlers (`agy-connect://enroll?...` and `antigravity://gov-agy.agy-connect/enroll?...`) remove terminal copy-paste risk, but without host pinning a phishing site could still craft a link pointing `broker=` or `gateway=` at an attacker-controlled server. Two complementary controls close that gap:

1. **Compile-time pinning in `agy-connect` (`-X main.PinnedBrokerHosts=...`):**
   Pass `pinned_broker_hosts` (for example `ai.agency.go.th,*.go.th`) to `.github/workflows/release-client.yml` (or Docker build arg `PINNED_BROKER_HOSTS`). When non-empty, `agy-connect enroll-uri` (`client/agy-connect/uri_handler.go`) enforces:
   - Strict `https://` scheme (no `http://`, no embedded `user:pass@`, no shell metacharacters, no path traversal).
   - Every endpoint (`broker`, `gateway`, and `controlPlane` — **both** in the clicked URI and in the server's `complete-bootstrap` JSON response) must match an exact hostname or `*.suffix` rule in `PinnedBrokerHosts`. Lookalike hosts such as `evil-go.th` or `go.th.attacker.example` are rejected before any network call or file edit occurs.
   - An explicit confirmation prompt displays the exact validated broker hostname before enrolling.
2. **Workspace/policy pinning in the IDE extension (`agyConnect.trustedBrokerHosts`):**
   Configure `agyConnect.trustedBrokerHosts` (exact hostnames or `*.go.th` wildcard suffixes) via IDE settings or managed enterprise defaults. The extension validates deep-link URLs against that allowlist and shows a modal confirmation dialog naming the exact broker host before writing `~/.gemini/config/config.json`.

### Instant device revocation (`<1s` Redis kill-switch)

Enrolled `agy-connect` devices are tracked in PostgreSQL (`enrolled_devices`) and exposed via a server-paginated, RBAC-scoped API (`org_admin`/`finops_viewer` see all scopes; `bu_admin` sees own BU; `team_manager` sees own team; `developer` sees own devices):

```bash
# 1. List active enrolled devices (filter by status, buId, teamId, userId, or search):
curl -fsS "${CONTROL_PLANE_URL}/api/v1/broker/devices?status=active&search=alice&page=1&pageSize=25" \
  -H "Authorization: Bearer <TOKEN>"

# 2. Revoke a specific lost or compromised device (<1s Redis kill-switch):
curl -X DELETE "${CONTROL_PLANE_URL}/api/v1/broker/devices/<DEVICE_ID>?reason=lost_laptop" \
  -H "Authorization: Bearer <TOKEN>"
```

**What happens on revocation:**
1. The Control Plane updates `enrolled_devices.status = 'revoked'` in PostgreSQL, records an append-only admin audit event (`action: "device.revoke"`), and immediately executes `SET agy:revoked:device:<DEVICE_ID> "1" EX 3600` in Memorystore Redis (TTL covers the maximum allowed broker access token lifetime).
2. `gateway/custom_auth.py` queries `agy:revoked:device:<did>` **live (uncached)** on every DPoP request. Even an already-minted 15-minute `agy_bt_<jwt>` token fails within milliseconds with `HTTP 401` (`DEVICE_REVOKED`).
3. Any subsequent `POST /api/v1/broker/token` refresh attempt for that device returns `HTTP 401` (`DEVICE_REVOKED`).

**Automatic containment triggers:**
- **Refresh-token reuse detection:** If an attacker replays a previously rotated refresh token (`prev_refresh_token_hash`), `POST /api/v1/broker/token` returns `HTTP 401` (`TOKEN_REUSE_DETECTED`) and revokes **all devices in that `refresh_family_id`** in both PostgreSQL and Redis immediately.
- **Per-user device cap (`maxDevicesPerUser`):** Default `2` (configurable `1–10` via `PUT /api/v1/ops/settings`). Enrolling a 3rd device automatically evicts the oldest active device in PostgreSQL and writes `agy:revoked:device:<oldId>` to Redis.
- **Emergency broker kill-switch & client guard:** Set `zeroExposureBrokerEnabled: false` via `PUT /api/v1/ops/settings` to halt all new enrollments and token refreshes immediately (`HTTP 403` `BROKER_DISABLED`), or toggle `enforceAntigravityClientOnly: true` to restrict DPoP traffic to Antigravity paths and headers (propagates to Gateway workers within 15 seconds via `agy:ops:settings`).

### Rotating `agy-broker-signing-key-<env>` and `agy-citizen-id-pepper-<env>`

#### Rotating `agy-broker-signing-key-<env>` (ES256 P-256 token signing key)

Rotate periodically (for example every 90–180 days) or immediately if Control Plane secret compromise is suspected. Pipe the new key straight into Secret Manager so plaintext key material never hits local disk:

```bash
# 1. Generate a fresh EC P-256 (prime256v1) key and upload a new Secret Manager version:
openssl ecparam -name prime256v1 -genkey -noout | \
  gcloud secrets versions add "agy-broker-signing-key-<ENV>" \
    --data-file=- \
    --project="my-gcp-project" \
    --quiet

# 2. Roll a fresh Control Plane revision so Cloud Run mounts `latest` and publishes the new JWKS to Redis:
gcloud run services update "agy-control-plane-<ENV>" \
  --region="<REGION>" \
  --project="my-gcp-project" \
  --update-labels="broker-key-rotated=$(date +%Y%m%d%H%M)"

# 3. Verify the new `kid` is live via JWKS (direct or IAP relay):
curl -fsS "${GATEWAY_URL}/agy-broker/jwks.json"
```

**Expected behavior during rotation (zero user re-login):**
- On startup, the new Control Plane revision computes `kid = "agy-bk-<thumbprint[:16]>"` and publishes the public JWK to `agy:broker:jwks` in Redis and `/api/v1/broker/.well-known/jwks.json`.
- `gateway/custom_auth.py` caches `agy:broker:jwks` for 60 seconds and performs an instant 1x cache-miss reload whenever it encounters an unknown `kid`.
- Because the single-key broker publishes only the active key in `agy:broker:jwks`, any in-flight 15-minute `agy_bt_<jwt>` tokens signed by the old key will receive a single `HTTP 401` on the Gateway. `agy-connect` automatically invalidates its RAM token on HTTP 401 and transparently mints a new token signed by the new key using its OS Keychain refresh token on the next request — **users do not need to re-enroll or sign in again**.
- Disable the superseded Secret Manager version after confirming the new revision serves 100% of traffic (`gcloud secrets versions disable <OLD_VER> --secret="agy-broker-signing-key-<ENV>"`). If Redis is ever flushed cold during an incident, setting `BROKER_JWKS_JSON` on the Gateway provides a static JWKS fallback until the Control Plane repopulates `agy:broker:jwks`.

#### Rotating `agy-citizen-id-pepper-<env>` (PDPA National ID HMAC pepper)

> **Warning — Never rotate `agy-citizen-id-pepper-<env>` mid-cohort.**
> `citizen_id_hash = HMAC-SHA256(CITIZEN_ID_PEPPER, normalized_pid)` is a deterministic deduplication key stored in PostgreSQL `users.citizen_id_hash` (raw National IDs are never stored, so existing hashes cannot be recomputed from the database). Rotating the pepper while a cohort is active causes returning citizens to hash to brand-new values, defeating **1 Citizen = 1 Grant** deduplication (or causing `HTTP 409` `CITIZEN_ID_CONFLICT` on matching emails).

Treat `agy-citizen-id-pepper-<env>` as a **program-epoch secret**:

1. Rotate only **between independent grant programs** (after the previous cohort's `expiresAt` has elapsed and old citizen records are archived/purged, or before launching a fresh deployment).
2. Add a new 256-bit hex secret version without trailing newlines and roll the Control Plane revision:
   ```bash
   openssl rand -hex 32 | tr -d '\n' | \
     gcloud secrets versions add "agy-citizen-id-pepper-<ENV>" \
       --data-file=- \
       --project="my-gcp-project" \
       --quiet

   gcloud run services update "agy-control-plane-<ENV>" \
     --region="<REGION>" \
     --project="my-gcp-project" \
     --update-labels="citizen-pepper-rotated=$(date +%Y%m%d%H%M)"
   ```

### Managing citizen cohort expirations (`team.expiresAt`)

Any team can act as a time-boxed citizen or pilot cohort by setting an ISO-8601 UTC `expiresAt` timestamp (or `null` for no expiration):

```bash
# Create a time-boxed citizen cohort team:
curl -X POST "${CONTROL_PLANE_URL}/api/v1/hierarchy/teams" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "buId": "bu-citizen-programs",
    "teamId": "team-cohort-2026-q4",
    "name": "2026 Q4 Citizen Cohort",
    "monthlyUsdLimit": 10000,
    "expiresAt": "2027-01-31T16:59:59Z"
  }'

# Extend (or shorten / remove) a cohort's expiration date:
curl -X PATCH "${CONTROL_PLANE_URL}/api/v1/hierarchy/teams/team-cohort-2026-q4" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"expiresAt": "2027-03-31T16:59:59Z"}'
```

**How expiration is enforced across the stack:**
- **Immediate PostgreSQL gate:** OIDC login (`?auth_error=cohort_expired`), Partner handoff & SSO (`HTTP 403` `COHORT_EXPIRED`), and broker enrollment/refresh (`POST /device/approve`, `/complete`, `/complete-bootstrap`, `/token` -> `HTTP 403` `COHORT_EXPIRED`) check `team.expiresAt` directly against PostgreSQL.
- **Gateway inference gate:** Every minted `agy_bt_<jwt>` embeds `cohort_exp` (Unix epoch), and Redis `agy:user_id:<userId>` mirrors `cohort_expires_at`. `gateway/custom_auth.py` enforces both on every request (`HTTP 403` `COHORT_EXPIRED`).
- **Operational note when changing `expiresAt` retroactively:** Updating `team.expiresAt` takes effect immediately for all new logins, partner handoffs, and token refreshes (<= 15 minutes). Because `PATCH /api/v1/hierarchy/teams/:teamId` does not fan out across every user's Redis key immediately, **roll a Control Plane revision** (which runs `syncAllUserIdentitiesToRedis()` on boot) whenever you need an extended cohort's existing Redis `agy:user_id:*` entries updated right away, or when shortening a cohort retroactively alongside revoking active devices.

### Operating and verifying the IAP `/agy-broker/*` relay

When Cloud Run IAP protects `agy-control-plane-<env>` (`auth_mode = "gcp_identity"` / `enable_control_plane_iap = true`), unauthenticated downloads and headless `agy-connect` DPoP refreshes traverse `https://<GATEWAY_URL>/agy-broker/*` (see [Infrastructure and Security](infrastructure.md#iap-agy-broker-relay-architecture) for the full 17-route allowlist).

**Smoke-test the relay after deploy or IAM changes:**

```bash
# 1. Verify Gateway -> Control Plane IAM ID token relay across IAP:
curl -fsS "${GATEWAY_URL}/agy-broker/jwks.json"

# 2. Verify distribution manifest and artifact availability via relay:
curl -fsS "${GATEWAY_URL}/agy-broker/setup/manifest"

# 3. Verify unified SHA-256 checksums (6 Go binaries + agy-connect.vsix + Linux .deb/.rpm):
curl -fsS "${GATEWAY_URL}/agy-broker/setup/checksums.txt"

# 4. Verify IDE extension streaming download via relay:
curl -fsSI "${GATEWAY_URL}/agy-broker/setup/extension.vsix"

# 5. Confirm pipe-to-shell kill-switch returns HTTP 403 PIPE_TO_SHELL_DISABLED when disabled:
curl -s -o /dev/null -w "%{http_code}\n" "${GATEWAY_URL}/agy-broker/setup/install.sh"
```

**Checklist if `/agy-broker/*` returns `HTTP 502` or `HTTP 503`:**
1. Confirm `CONTROL_PLANE_INTERNAL_URL` and `CONTROL_PLANE_IAM_AUDIENCE` are set on `agy-litellm-gateway-<env>` (automatically wired by Terraform `modules/cloud_run`).
2. Confirm `agy-gateway-sa-<env>` holds both `roles/run.invoker` and (when IAP is enabled) `roles/iap.httpsResourceAccessor` on `agy-control-plane-<env>`.
3. Confirm `agy-control-plane-<env>` has `/app/client-downloads` populated (built by `apps/api/Dockerfile` Stages 1 & 2) if `/agy-broker/setup/checksums.txt`, `/extension.vsix`, `/package/*`, or `/binary/*` returns `HTTP 404`.
4. Confirm you are **not** calling `/agy-broker/device/approve` or admin endpoints — those are intentionally excluded from the relay allowlist and must be reached directly on `${CONTROL_PLANE_URL}` with an authenticated IAP/OIDC browser session.

---

## 5. Observability Queries, Cloud Logging, and Cloud Trace

### BigQuery FinOps chargeback (`ag_finops`, metadata only)

Finance and FinOps viewers can download the full unpaginated scope chargeback & ROI ledger from **Dashboard → CSV** (`GET /api/v1/analytics/usage/export.csv`, formula-escaped for Excel/Sheets), export the user budget roster from **Budgets → People Directory → CSV** (`GET /api/v1/users/export.csv`), inspect and export paginated logs across **Access → Audit & Traces** (`FinOps Ledger`, `SOC Prompt Audit`, `Budget Alerts`, and `Admin Changes`), or query BigQuery directly for monthly chargeback rollups:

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
- **SRE System Health & Devices/Keys Governance:**
  - Open **Gateway → System Health** (`GET /api/v1/ops/health-summary`) for live dependency pings (PostgreSQL, Memorystore Redis, LiteLLM Gateway, BigQuery FinOps/SOC, Cloud Trace API, IdP Sync), 24h Gateway SLO metrics (`2xx` availability, p50/p95 latency & TTFT, stage overhead, `5xx`/`429`/`403`/`400` counts), and workstation auth readiness.
  - Open **Access → Devices & Keys** (`GET /api/v1/broker/devices`, `GET /api/v1/keys`, `DELETE /api/v1/keys/:keyId`) to audit enrolled DPoP devices and active/expiring-soon/revoked virtual keys across Phase 1 and Phase 2, and revoke individual devices or keys with an admin audit record.
  - Download the full filtered FinOps ledger (up to 25,000 rows, formula-escaped) via **Access → Audit & Traces → Export CSV** (`GET /api/v1/logs/finops/export.csv`).
- **Cloud Monitoring SRE Alerts:** Terraform (`enable_monitoring_alerts = true`) provisions 4 Cloud Monitoring alert policies (Gateway `5xx` spike, Control Plane `5xx` spike, Pub/Sub DLQ backlog, and IdP Sync Job failure) routed to `alert_notification_email` (or `admin_user_email`).

### Dual-Layer Antigravity Tool-Level Usage Telemetry (Non-Native PAYG Mode)

Because Enterprise Gateway mode (`gateway.enabled = true`) intentionally routes around Gemini Enterprise native telemetry (`businessaicode.googleapis.com`), the platform captures tool-level usage across two complementary, strictly metadata-only layers persisted to Plane A BigQuery (`ag_finops.tool_usage_events`):

1. **Layer 1 — Zero-Touch Gateway Wire Extraction (`gateway/callbacks.py`, Always On):**
   Automatically inspects GenAI (`functionCall` / `functionResponse`, including SSE streams) and OpenAI (`tool_calls` / `role: "tool"`) frames plus declared `tools` schemas to log tool names, categories, MCP server names, argument/result byte sizes, tool-schema token overhead, and attributed LLM spend. Zero workstation configuration is needed, and no shell commands, file paths, tool arguments, or stdout are ever logged.
2. **Layer 2 — Antigravity Built-In Client OTLP/HTTP Exporter (`gateway/otel_ingest.py`):**
   Antigravity (`agy >= 1.5.31`, Desktop Hub, VS Code) includes an enterprise OTLP/HTTP exporter (`ANTIGRAVITY_OTEL_EXPORTER_OTLP_*`) that posts operational tool duration (`duration_ms`), terminal outcomes (`DONE` / `ERROR` / `CANCELED` / `DENIED`), agentic turn loop depth, lifecycle hook blocks, and client fleet versions to `POST /agy-otel/v1/logs` and `/v1/traces` (supporting both `http/protobuf` and `http/json` with `gzip`). In `agy-connect` broker mode, `ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT` points to `http://127.0.0.1:8787/agy-otel` so `agy-connect` injects the RAM-only `agy_bt_<jwt>` + DPoP proof automatically (zero static keys); in mTLS or Phase 1 modes it posts directly to `<GATEWAY_URL>/agy-otel`.
3. **Zero Double-Counting & Visualization:**
   Both `ag_finops.v_tool_usage_unified` and `GET /api/v1/analytics/tools` coalesce overlapping Layer 1 and Layer 2 records by `tool_call_id` (preferring Client OTLP latency/status while preserving Gateway Wire cost and schema-token metrics). Inspect org/BU/team/user trends in **Dashboard → Tools & Agent**, raw events in **Access → Audit & Traces → Tools**, and correlated `execute_tool` spans in the **Trace Waterfall Drawer**.

*Legacy fallback (`agy < 1.5.31`):* Workstations on older builds that lack `ANTIGRAVITY_OTEL_*` still get full Layer 1 Gateway Wire coverage automatically; if local execution latency is needed before upgrading, teams can optionally add a lightweight `PostToolUse` command hook in `~/.gemini/config/hooks.json` that forwards metadata-only OTLP JSON to `POST https://<GATEWAY_URL>/agy-otel/v1/logs`.

### Individual Self-Service Usage Telemetry (`GET /api/v1/broker/me/usage` & `X-AGY-User-*` Headers)

Enrolled developers and citizens monitor their own real-time spend and quota directly inside their IDE or terminal without opening the web console or accessing any shared tenant analytics. `GET /api/v1/broker/me/usage` (also relayed across Cloud Run IAP via Gateway `GET /agy-broker/me/usage`, which forwards the caller's `agy_bt_...` token in `X-AGY-Broker-Access-Token`) requires a valid ES256 broker access token and a fresh RFC 9449 `DPoP` proof verified for `ath` (access-token SHA-256 hash), `jkt` (constant-time match against `cnf.jkt` and the active device record), `htm`/`htu`, and Redis `jti` anti-replay (`60 req/min` per device, `Cache-Control: no-store`). The handler enforces strict caller-only scope isolation by reading the identity exclusively from `verifiedToken.sub`—ignoring any `?userId`/`?email` query parameters or IAP service-account headers—so a caller can never inspect org, BU, team, or peer spend. Complementing periodic `/me/usage` syncs, `gateway/callbacks.py` attaches atomic `X-AGY-User-*` personal budget headers (`X-AGY-User-Spend-Usd`, `X-AGY-User-Limit-Usd`, `X-AGY-User-Pct`, `X-AGY-User-Daily-Spend-Usd`, and `X-AGY-User-Daily-Pct`) to every inference response (including HTTP 429 blocks) directly from Redis Lua settlement state, powering live zero-latency updates in the `agy-connect.vsix` v1.1.0 Antigravity Usage sidebar/status bar and the `agy-connect usage` CLI (`--once`, `--json`, `--prompt`, plus `agy-connect wrap`).

## 6. Role Permission Matrix (RBAC)

| Capability | `org_admin` | `bu_admin` | `team_manager` | `finops_viewer` | `developer` |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Dashboard (ROI & Usage Analytics) | All org | Own BU | Own team | All org (read-only) | Own user only |
| Edit Org / BU / IdP / Partner Federations / Guardrails | Yes | No | No | No | No |
| Edit Teams (incl. Cohort `expiresAt`), Users & Policies | All org | Own BU (no `org_admin` escalation) | Own team & members (caps only) | No | No |
| View & Revoke Enrolled Broker Devices (`/broker/devices`) | All org | Own BU (no `org_admin`) | Own team (no admins) | Read-only (all org) | Own devices only |
| Approve Top-Ups & Emergency Overrides | All org | Own BU | Own team & members (approve only) | No | Request own top-up |
| Model Catalog & Live Probes | Yes | Yes | View only | View only | No |
| Plane A FinOps Ledger & CSV Export | All org | Own BU | Own team | All org | Own user only |
| Plane B SOC Prompt Audit | All org | Own BU | No (`403`) | No (`403`) | No (`403`) |
| Admin Change Audit Trail (`/logs/admin`) | All org | Read-only | No (`403`) | No (`403`) | No (`403`) |

## 7. Upgrades, Backups, and Recovery

### Upgrading container images (zero downtime)

1. Pull the target release tag from Git and run `make test` locally or in CI.
2. Deploy with `bash infra/scripts/deploy.sh --config environments/<env>/deploy.env` (Cloud Build compiles all 6 `agy-connect` Go binaries into the Control Plane image, publishes immutable `@sha256` digests, and rolls traffic only after `/api/v1/health` and `/health/readiness` pass).
3. Database schema migrations in `apps/api/src/db/pgRepository.ts` are idempotent (`ADD COLUMN IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`) and execute automatically on Control Plane startup.
4. Run `make verify ENV=<env>` on pilot/staging (all 8 gates) or `make verify-prod ENV=<env>` (`scripts/verify.sh --prod-safe`) on hardened production deployments where Phase 1 static keys are closed.

### Cloud SQL backups & point-in-time recovery (PITR)

- `ha_prod` enables regional HA, deletion protection, automated daily backups, and PITR transaction logs on Cloud SQL (`agy-budget-pg-<env>`).
- Before a major upgrade or destructive migration, take an on-demand backup:
  ```bash
  gcloud sql backups create --instance="agy-budget-pg-<ENV>" --project="my-gcp-project" --description="pre-upgrade-$(date +%Y%m%d)"
  ```
- Memorystore Redis is ephemeral cache + active-month counters; if Redis restarts cold, the Control Plane resynchronizes all policies, user identities, and `agy:broker:jwks` automatically on boot (or on `POST /api/v1/budgets/...`), while BigQuery `ag_finops` remains the durable spend ledger.

## 8. Troubleshooting

| Symptom | Likely cause | Fix |
| :--- | :--- | :--- |
| Gateway returns `HTTP 401` (`DEVICE_REVOKED` or `TOKEN_REUSE_DETECTED`) | Enrolled device was revoked by admin/user, evicted by `maxDevicesPerUser`, or an older rotated refresh token was replayed | Inspect device status via `GET /api/v1/broker/devices`; re-enroll workstation with `agy-connect login --gateway-url <URL>` (if `TOKEN_REUSE_DETECTED`, investigate potential credential theft first) |
| Gateway returns `HTTP 401` (`DPOP_IAT_OUT_OF_RANGE` or `DPOP_REPLAY`) | Workstation clock drifted more than `±120s` from UTC, or a DPoP proof `jti` was replayed within 180s | Run `agy-connect doctor` to measure clock skew, sync workstation NTP time (`sntp` / `w32tm /resync` / `timedatectl`), and retry |
| Gateway returns `HTTP 401` (virtual key) | Missing `Authorization: Bearer sk-...` header, expired key, Phase 1 keys closed, or revoked user key | Check user status in **Access → Identity & SSO** and Phase 1 toggle in **Gateway → Guardrails & Settings → Workstation Access**; switch to `agy-connect` broker or mTLS |
| `/setup/install.sh` or `install.ps1` returns `HTTP 403` (`PIPE_TO_SHELL_DISABLED`) | Pipe-to-shell scripts are disabled by default (`allowPipeToShellInstallers: false`) | Use the Antigravity IDE extension (`extension.vsix` / Open VSX) or signed OS installer (`GET /setup/manifest`), or opt in explicitly under **Gateway → Guardrails & Settings → Distribution & MDM** for internal technical pilots |
| `agy-connect enroll-uri` fails with `rejected by pinned broker host policy` | Deep link targeted a host outside compile-time `PinnedBrokerHosts` (or a phishing link) | Verify the portal domain matches your agency's official host; if migrating domains, rebuild client installers with the updated `pinned_broker_hosts` input in `.github/workflows/release-client.yml` |
| Gateway or Control Plane returns `HTTP 403` (`COHORT_EXPIRED`) | Assigned team's `expiresAt` timestamp has elapsed | Check `GET /api/v1/hierarchy` for the cohort's `expiresAt`; extend via `PATCH /api/v1/hierarchy/teams/:teamId` and roll Control Plane if immediate Redis `agy:user_id:*` refresh is needed |
| Gateway returns `HTTP 403` (`NON_ANTIGRAVITY_CLIENT_BLOCKED`) | `enforceAntigravityClientOnly` is enabled and caller hit a non-Antigravity path or omitted Antigravity client headers | Route traffic through Antigravity App / `agy` CLI / VS Code via `agy-connect`, or disable `enforceAntigravityClientOnly` in `PUT /api/v1/ops/settings` if third-party clients are intended |
| Partner handoff returns `HTTP 401` (`ASSERTION_REPLAYED` / `ASSERTION_TTL_EXCEEDED`) | Reused `jti`, or assertion JWT `exp - iat > 300s` | Generate a fresh UUID `jti` per handoff/SSO call and keep assertion TTL `<= 300` seconds |
| `/agy-broker/*` returns `HTTP 502` or `HTTP 503` | `CONTROL_PLANE_INTERNAL_URL` missing on Gateway, or `agy-gateway-sa-<env>` lacks `roles/run.invoker` / `roles/iap.httpsResourceAccessor` on Control Plane | Verify Gateway env vars and Control Plane IAM / IAP bindings in Terraform `modules/cloud_run`, then test `curl -fsS "${GATEWAY_URL}/agy-broker/jwks.json"` |
| Control Plane API returns `HTTP 401` | Expired `agy_session` cookie, missing Bearer JWT under `OIDC_ENFORCE=true`, or missing IAP headers | Sign in again via SSO or `/api/v1/auth/login`; confirm `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, or `TRUST_IAP_HEADERS=true` |
| Admin Console returns `HTTP 302` or `HTTP 403` | Principal missing from `iap_access_members`, unmapped IdP group under `deny` (`UNMAPPED_IDP_GROUP`), retired bootstrap password (`BOOTSTRAP_ADMIN_RETIRED`), insufficient role (`FORBIDDEN_ROLE`), or inactive account (`USER_INACTIVE`) | Add principal to `iap_access_members` and redeploy with `--skip-build`; add user to a mapped IdP group; use Enterprise SSO once bootstrap admin is retired; check role and status |
| Directory sync reports `jit_claims_only` or 0 groups | Missing Google Admin **Groups Reader** on `agy-control-plane-sa-<env>`, unset `gcpCustomerId`, missing Entra Graph consent (`GroupMember.Read.All` / `User.Read.All`), placeholder `agy-oidc-client-secret-<env>`, or `generic_oidc` active | Call `GET /api/v1/identity/discover-groups` and read `warning` and `actionRequired`; grant **Groups Reader** or Entra Graph consent and upload the real client secret |
| OIDC callback fails with `?auth_error=...` | `invalid_state` (10m cookie expired or origin mismatch), `token_exchange_failed` (wrong Redirect URI or stale secret), `invalid_id_token`, `unmapped_group`, `duplicate_citizen` (National ID already claimed under `requireCitizenIdDedup`), or `cohort_expired` | Verify `https://<HOST>/api/v1/auth/oidc/callback`, update `agy-oidc-client-secret-<env>`, confirm Cloud NAT reaches `jwks_uri`, and inspect citizen deduplication / cohort expiry state |
| `export_windows_scep_cert.ps1` fails with "private key is marked non-exportable" | Intune SCEP profile enrolled the key into TPM KSP or disabled "Key exportable" | Update the Intune SCEP profile to use **Software KSP** with **Key exportable** enabled, re-issue the cert, and re-run the Proactive Remediation |
| Gateway returns `HTTP 400` | Model Armor blocked the prompt or response, or a 3P partner model is not enabled in Model Garden | Inspect `ag_audit_prompts.prompt_audit_events` for `BLOCKED` verdicts; confirm 3P publisher model enablement in Vertex AI Model Garden |
| Model create or promote returns `HTTP 412` (`PREFLIGHT_CHECK_INCOMPLETE`) | Live pre-flight verification was skipped, expired (>15m), or inputs changed after testing | Re-run Step 4 (**Status Check & Live Test**) or `POST /api/v1/models/test-candidate` to mint a fresh `verificationToken` matching the exact routing spec |
| External credential create/rotate returns `HTTP 403` (`MANAGED_VAULT_DISABLED`) | Enterprise policy enforces strict Secret Manager mode (`allowManagedVaultApiKeys: false`) | Store the key in GCP Secret Manager under an `agy-ext-*` secret name and register its reference, or enable **Allow Managed Encrypted Vault** in **Gateway → Guardrails & Settings → Guardrails & Models** |
| Model row displays `DRIFT — SYNC` in **Gateway → Models & Vault** | Enabled or DB-managed model is absent from live LiteLLM `/v1/models` (for example after a DB restore) | Click **Sync Route** on the row (or **Sync Drift** in the top readiness strip) to re-register via `POST /api/v1/models/:modelId/sync-gateway` with zero redeploy |
| Gateway returns `HTTP 429` | One of the 5 budget scopes hit 100%, or Vertex AI upstream quota is exhausted | Read `triggered_scope` in the response; approve a top-up (`POST /api/v1/topups/:id/decide`) or issue an emergency override; check Vertex AI quotas if budgets have headroom |
| Gateway or `/api/v1/health` returns `HTTP 503` | Fail-closed breaker tripped: Memorystore unreachable (`BUDGET_FAIL_OPEN=false`), policies unsynced, Cloud SQL unreachable, or Model Armor timeout (`MODEL_ARMOR_FAIL_ON_ERROR=true`) | Check `GET /api/v1/health` (`dbConnected`, `redisConnected`, `policiesSynced`); verify Memorystore health, PSA peering, `agy-redis-auth-<env>`, and Model Armor SA DLP roles |
| Dashboard shows `NOT_CONFIGURED` or empty charts | `BQ_BILLING_EXPORT_TABLE` unset, BigQuery streaming buffer lag (5 to 30s), or missing `roles/bigquery.dataViewer` on cross-project billing dataset | Check `GET /api/v1/ops/capabilities`; set the billing table in Step 2 or **Gateway → Guardrails & Settings → Telemetry & Alerts** and grant `roles/bigquery.dataViewer` to `agy-control-plane-sa-<env>` |
| `admin_settings.json` ignored or `agy` opens Google login | File mode `0600` (from `sudo cp`) instead of `0644`, missing Windows `Users:(R)` ACL, nonexistent `caCertPath` on `*.run.app`, `agy-connect` service stopped, or missing JetBrains/Zed IDE env vars | Run `agy-connect doctor` (or `agy-connect status`); reinstall with `sudo install -m 0644` (Unix) or `icacls` (Windows); drop `caCertPath` for public Cloud Run URLs; set `AGY_LLM_GATEWAY_*` inside JetBrains/Zed Agent Server settings |
| SSE streams disconnect mid-turn | Corporate egress proxy buffering or timeout shorter than `3600s` | Confirm `timeout = 3600s` on `agy-litellm-gateway-<env>` and disable response buffering on corporate egress proxies; stale inflight ZSET reservations expire after 3600s |

## Related Guides

- [Customer Handoff and APAC Replication](customer-handoff.md): APAC residency matrix, monthly GCP cost estimate, and IT/InfoSec pre-flight checklist.
- [Infrastructure and Security](infrastructure.md): G2C zero-key-exposure architecture, honest 5-layer threat model, IAP `/agy-broker/*` relay, Terraform modules, and Redis Lua engine.
- [Admin and Developer Onboarding](onboarding.md): Day-1 IdP setup, ThaID & Partner Portal federation, Setup Wizard, cross-OS setup & revert, and MDM kits.
