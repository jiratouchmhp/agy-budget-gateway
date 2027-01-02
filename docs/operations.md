# Day-2 Operations and Runbook

Use this runbook to manage budgets, models, credentials, directory sync, offboarding, observability, and incidents on a running AI Enterprise Gateway deployment.

For citizen-program specifics (pipe-to-shell guardrails, `PinnedBrokerHosts`, cohort `expiresAt`, and ThaID National ID pepper rules), see the [Citizen Programs Guide](citizen-programs.md).

## 1. Budgets, Rate Limits, Top-Ups, and Alerts

Spend caps, model allowlists, and burst rate limits work together on every request. Policy updates save to PostgreSQL (`agy_control_plane.budget_policies`), push straight to Memorystore Redis (`agy:policy:*`), and sync team and key limits to LiteLLM OSS.

| Control | Scopes & Behavior | Storage / Sync |
| :--- | :--- | :--- |
| **Spend caps** | Monthly micro-USD caps on `org`, `bu`, `team`, and `user`, plus a personal daily loop cap (`user_daily`). Fires `70%` / `85%` alerts, `90%` auto-downgrade to `gemini-4-hydrogen`, and `100%` HTTP `429` hard stop. | PostgreSQL -> Redis Lua (`agy:policy:*`) |
| **Model allowlists** | Optional `allowedModelIds` on `org`, `bu`, `team`, and `user` enforce strict intersection (`Org ∩ BU ∩ Team ∩ User`). Disallowed models return HTTP `403` (`MODEL_NOT_ALLOWED_FOR_SCOPE`), and 90% downgrade stays inside the intersection. | Redis `allowed_models_json`; MDM bundles via `GET /api/v1/ops/mdm-bundle/:os?mode=broker\|mtls&buId=...&teamId=...` |
| **Burst & concurrency limits** | Optional `tpmLimit` (tokens/min), `rpmLimit` (requests/min), and `maxParallelRequests` on `team` and `user` stop runaway spikes before monthly spend drains. | LiteLLM `/team/{new,update}`, `/key/{generate,update}`, and Redis `agy:user_id:<id>` / `agy:user_email:<email>` |

### Updating policies and hierarchy

Open **Budgets** (`/budgets`) for collapsible org, BU, and team caps, or **People** (`/people`) for individual users. The console reconciles live spend across PostgreSQL, BigQuery `ag_finops`, and Redis (including inflight reservations).

- Use 1-click presets (`Enterprise Strict`, `Early Downgrade`, `Alerts + Hard Cap`) or **Bulk Apply Cap** for BU- or team-wide edits.
- Set any cap to `$0` to freeze a scope immediately. Enable **Uncapped** to inherit parent caps without a local ceiling.
- Hierarchy CRUD (`GET /api/v1/hierarchy`, `POST` / `PATCH` on `/api/v1/hierarchy/{orgs,bus,teams,users}`) requires `org_admin` or `bu_admin`. Budget updates require `team_manager` or higher.

For scripted updates, call the Control Plane API (use `-b cookies.txt` instead of Bearer auth under `oidc_sso` or `local_pilot`):

```bash
curl -X PUT "${CONTROL_PLANE_URL}/api/v1/budgets/user/<USER_UUID>" \
  -H "Authorization: Bearer <TOKEN>" -H "Content-Type: application/json" \
  -d '{"monthlyUsdLimit":250,"dailyUsdLimit":40,"alertPct1":70,"alertPct2":85,"downgradePct":90,"hardStopPct":100,"tpmLimit":100000,"rpmLimit":30,"maxParallelRequests":4,"updatedBy":"finops@company.com"}'
```

### FinOps analytics and 3-source PAYG telemetry

Open **Home** (`/home`) for the month-end budget summary and **Costs** (`/costs`, `GET /api/v1/analytics/usage`) for Vertex AI Pay-As-You-Go spend, token mix, and Org → BU → Team → User drill-downs across `7d`, `14d`, `30d`, `mtd`, `last_month`, or any billing month (`YYYY-MM`).

- **Savings realised:** Open **Savings** (`/savings`) to see what prompt caching and automatic downgrades saved on calls that were charged. A comparison with buying seats appears on **Adoption and value** (`/adoption`) only after an admin enters and confirms your own seat price in **Settings → General**. It counts active people only. Leave the price blank to hide it.
- **Token anatomy & forecasting:** Breaks each call into Uncached Input, Cached Input (90–95% discount), Output, and Thinking tokens with exact USD cost. Includes additive `tok/s` and `TPM` velocity, a 90-day heatmap, `Bars` / `K-Line (OHLC)` views, one month-end forecast with a likely range, `2x` 7-day spike flags, and formula-safe CSV exports.
- **Role isolation:** Applies equally across all three sources (`developer` sees self; `team_manager` sees own team; `finops_viewer`, `bu_admin`, and `org_admin` see the whole org).

Click **Unified PAYG** in the top filter bar to check source health, inspect `Logs ↔ LiteLLM` drift, or isolate one source:

| Source (`source=`) | What it reads | Setup & Notes |
| :--- | :--- | :--- |
| **Custom Gateway Logs** (`custom_logs`) | Per-request records from `gateway/callbacks.py` (`ag_finops.inference_usage_events` or Cloud SQL `finops_events`). Captures 4-way tokens, budget actions, latency, and client surface (`hub`, `cli`, `vscode`, `visual_studio`, `acp`, `copilot-vscode`, `copilot-cli`). | Enabled automatically. Primary gateway ledger. |
| **LiteLLM Native** (`litellm`) | Daily and per-model rollups from LiteLLM OSS (`/user/daily/activity/aggregated` and `/team/list`). | Enabled automatically. Used for live drift cross-checks against `custom_logs`. |
| **Direct Vertex AI PAYG** (`antigravity_direct`) | Developers calling `aiplatform.googleapis.com` directly (`direct_paygo` via Cloud Identity or Workforce Identity Federation). Reads Source 3A (`BQ_AGY_VERTEX_DIRECT_TABLE`, `full_response.usageMetadata`) or Source 3B (`BQ_AGY_VERTEX_AUDIT_TABLE`, Cloud Logging sink for `protoPayload.serviceName="aiplatform.googleapis.com"`). | Set the table FQN and copy the `gcloud logging sinks create` command under **Settings → Usage data**. Verify via **Test** (`POST /api/v1/ops/test-telemetry-source`). Excludes `agy-gateway-sa` and `auth_method=gateway`. |

> **Anti-double-counting rule:** Because `custom_logs` and `litellm` observe the same gateway traffic, **All Unified (`source=all`)** sums `Gateway (Custom Logs, falling back to LiteLLM if Custom Logs is empty) + Direct Vertex AI PAYG` — never `Custom Logs + LiteLLM`.

### Top-up approvals and emergency overrides

At 100% spend, the Gateway returns HTTP `429` with a direct link to `<CONTROL_PLANE_URL>/?mode=portal&action=topup` (which opens **My usage** with the request drawer ready). Review requests in **Inbox** (`/inbox`, `GET /api/v1/topups?status=pending`) or inspect history in **Audit log → Budget requests** (`/audit/requests`). `team_manager` can approve their own team, and `bu_admin` can approve their own BU.

Approvals execute inside a conditional PostgreSQL transaction (`status = 'pending'`) to prevent double crediting. Each grant tracks its own expiry (`active_topup_grants_json`, `1` to `31` days) and syncs immediately to both monthly (`agy:policy:<scope>:<id>`) and daily (`agy:policy:user_daily:<user_id>`) Redis keys, clearing HTTP `429` on the next call.

```bash
# Approve a pending top-up request:
curl -X POST "${CONTROL_PLANE_URL}/api/v1/topups/<REQUEST_UUID>/decide" \
  -H "Authorization: Bearer <TOKEN>" -H "Content-Type: application/json" \
  -d '{"decision":"approved","approverEmail":"manager@company.com","decisionNote":"Approved for release sprint"}'

# Approve another amount than the one asked for. The message and the audit log show both amounts:
curl -X POST "${CONTROL_PLANE_URL}/api/v1/topups/<REQUEST_UUID>/decide" \
  -H "Authorization: Bearer <TOKEN>" -H "Content-Type: application/json" \
  -d '{"decision":"approved","approvedUsd":200}'

# Issue an emergency override (org_admin or bu_admin; bypasses approval queue).
# A bu_admin has the same amount limit here as when approving a request:
curl -X POST "${CONTROL_PLANE_URL}/api/v1/topups/emergency" \
  -H "Authorization: Bearer <TOKEN>" -H "Content-Type: application/json" \
  -d '{"scopeType":"team","scopeId":"<TEAM_ID>","amountUsd":500,"durationDays":3,"reason":"SEV-1 mitigation","operatorEmail":"oncall@company.com"}'
```

### Alert settings and FinOps operating cadence

Configure Slack/Teams webhooks (verify via `POST /api/v1/ops/test-webhook`) and alert email recipients in **Settings → Notifications**, default caps and seat comparison in **Settings → General**, BigQuery tables in **Settings → Usage data**, and distribution channels in **Settings → Installers** (`PUT /api/v1/ops/settings`). Acknowledge alerts in **Inbox** or **Audit log → Alerts** (`POST /api/v1/logs/alerts/:alertId/ack` or `.../ack-all`). **My usage** (`/me`) supports English (`EN`) and Thai (`ไทย`).

| Cadence | Console View & Endpoint | Operational Action |
| :--- | :--- | :--- |
| **Daily check** | **Home** & **Inbox** (`/home`, `/inbox`) | Check month-end pace in one glance and approve waiting requests, acknowledge cap alerts, or resolve unusual spend and security findings. **Clear routine findings** in Inbox closes prompts whose secret was already masked, after a confirmation, and writes one entry to the audit log. Blocked attacks, requests, and budget alerts stay open. |
| **Monday briefing** | **Chargeback** (`POST /api/v1/analytics/digest/send`) | Send the Executive FinOps Digest on demand, or set `enable_weekly_finops_digest = true` in Terraform for automated Monday `08:00 UTC` delivery. |
| **Mid-month triage** | **Costs** & **Savings** (`GET /api/v1/analytics/efficiency`) | Inspect daily spend and token mix for spikes, review cache/long-context opportunities and runaway bursts, and jump straight to **Requests** or **Budgets**. |
| **Policy modeling** | **Savings → Try a change** (`/savings/plan`) | Adjust the levers against live history to estimate monthly savings and preview how many people would hit 90% downgrade or 100% hard stop. |
| **Month-end close** | **Chargeback** (`/chargeback`, `GET /api/v1/analytics/chargeback`, `.../focus/export.csv`) | Rebalance under-utilized (`<25%`) pools toward constrained (`>=90%`) teams, lock closed months, and export FOCUS 1.2 CSV (`ListCost` vs. `EffectiveCost`). |
| **Self-service coaching** | **My usage** (`/me`) | Engineers view their 14-day spend chart, month-end forecast, allowed models, and cache savings before hitting caps. |

### How alerts travel

There are two kinds of alerts, and they start in different places.

**Budget alerts** start in the Gateway. It compares a budget with its limits (70%, 85%, 90%, and 100% unless you changed them) when a request comes in. The alert therefore goes out with the next request after a budget has passed a limit, which can be the next morning. The Gateway also raises an alert when one person spends more in an hour than you allow:

1. The Gateway sends the alert to Slack and Teams right away, if they are set up.
2. It puts the alert in the Pub/Sub topic `agy-budget-alerts-<env>`, together with the names of the channels that accepted it.
3. Pub/Sub delivers the alert to the Gateway address `/agy-broker/internal/alerts`, and the Gateway hands it to the Control Plane. The detour is needed because Google IAP can protect the Control Plane, and Pub/Sub cannot sign in to IAP. It works the same in every set-up.
4. The Control Plane checks that the delivery really comes from this installation's Pub/Sub, saves the alert, and sends it to the channels it has not reached yet. That always includes email.

**Unusual daily spend** is found by the [hourly checks](#see-whether-the-scheduled-checks-are-running), which send the message themselves.

Each alert is sent once. If the Control Plane is down, Pub/Sub tries again with exponential backoff (`60s` to `600s`) for about 15 minutes. After five failed attempts it moves the alert to `agy-budget-alerts-dlq-sub-<env>` and keeps it there for 7 days. Both `agy-budget-alerts-sub-<env>` and `agy-budget-alerts-dlq-sub-<env>` are provisioned with `expiration_policy { ttl = "" }` (`never`), so quiet environments never lose their alert subscriptions to Google Cloud's 31-day idle expiry. An alert that waited longer than a day is saved in the console, but no longer sent.

To check that alerts arrive, open **System health** (`/health`) and look at **Alert delivery**. It says whether email is set up and when the last alert came in. It warns when alert emails fail, for example because the mail password expired, and when an alert from the Gateway never arrived. Cloud Monitoring also fires **AGY Budget Alerts Pub/Sub DLQ Backlog** whenever any message lands on the dead-letter topic. To inspect or replay failed deliveries:

```bash
# 0. Verify both alert subscriptions are set to never expire (expirationPolicy: {}):
gcloud pubsub subscriptions describe "agy-budget-alerts-sub-<ENV>" --project="my-gcp-project" --format="yaml(expirationPolicy,retryPolicy,deadLetterPolicy)"
gcloud pubsub subscriptions describe "agy-budget-alerts-dlq-sub-<ENV>" --project="my-gcp-project" --format="yaml(expirationPolicy,messageRetentionDuration)"

# 1. Read the alerts that could not be delivered:
gcloud pubsub subscriptions pull "agy-budget-alerts-dlq-sub-<ENV>" --project="my-gcp-project" --limit=10

# 2. Find out why the Control Plane turned them away:
gcloud logging read 'resource.labels.service_name="agy-control-plane-<ENV>" AND jsonPayload.message="Alert delivery rejected"' \
  --project="my-gcp-project" --limit=10 --format="value(timestamp,jsonPayload.code,jsonPayload.reason)"

# 3. After fixing the cause, send an alert again (paste the DATA column from step 1):
gcloud pubsub topics publish "agy-budget-alerts-<ENV>" --project="my-gcp-project" --message='<DATA>'
```

Acknowledging the alert in **Inbox** or **Audit log → Alerts** also clears the warning.

### Set up alert emails

Until a mail server or an email service is set up, nobody receives an alert by email. The settings page and System Health both say so.

1. **Store the mail password.** Use a mail server that accepts port 587 or 465. Google Cloud blocks port 25 to the internet, so that port only works for a server in your own network. Put the password in Secret Manager, never in a file:

   ```bash
   printf '%s' '<MAIL_PASSWORD>' | gcloud secrets create "agy-smtp-password-<ENV>" --data-file=- --replication-policy=automatic --project="my-gcp-project"
   ```

2. **Add the mail server** to `environments/<env>/deploy.env`. Most providers only accept a sender address that you have verified with them:

   ```bash
   SMTP_HOST="smtp.example.com"
   SMTP_PORT="587"
   SMTP_FROM="ai-budget@example.com"
   SMTP_USER="ai-budget@example.com"
   SMTP_PASSWORD_SECRET_ID="agy-smtp-password-<ENV>"
   ```

   Leave out the last two lines for a relay that trusts your network address instead of a password.

3. **Deploy:** `bash infra/scripts/deploy.sh --config environments/<env>/deploy.env --skip-build`.
4. **Save the recipients** in **Settings → Notifications → Alert email recipients**.
5. **Press "Send test email".** It sends a real message through the same path as every alert, and shows what the mail server answered.

| The test says | What to do |
| :--- | :--- |
| Email is not set up yet | The settings from step 2 did not reach the Control Plane. Check `deploy.env` and deploy again. |
| Could not connect to … on port … | The host name or port is wrong, or a firewall is in the way. |
| The encrypted connection to … failed | The port and the server do not match. Use `465` if the server encrypts from the start, and `587` otherwise. |
| The mail server did not accept the user name or password | Correct the password with `gcloud secrets versions add`, then [roll the Control Plane](#rotating-platform-secrets-and-agy-broker-signing-key-env). |
| The security certificate of … is not trusted | Use the host name that is on the server's certificate, not its IP address. The platform sends a password only to a server with a publicly trusted certificate, not one from your company's own authority. |
| It refused … (550 …) | That address does not exist at your mail provider. The other recipients got the message. |
| The mail server accepted the test | The message left the platform. If it does not arrive, check the spam folder and whether the sender's domain allows this mail server (SPF and DKIM). |

If your company sends email through a web service instead, set `ALERT_EMAIL_WEBHOOK_URL` (it must start with `https://`). The platform posts JSON with `to`, `subject`, `text`, and `html`, plus `from` when you set `SMTP_FROM`. If the service needs a bearer token, store it in Secret Manager and set `ALERT_EMAIL_WEBHOOK_TOKEN_SECRET_ID` to the secret's name. The web service is used when both are set.

### See whether the scheduled checks are running

Four checks run at five past every hour, without anyone pressing a button:

- **Unusual spend.** Compares each person, team, business unit, and organization with their own normal weekday or weekend, and sends one message about a sudden rise. The message names who started it, and lists the team, unit, and organization totals that went up with it. Everything found in the same hour goes into the same message. A rise that lasts for hours or days is reported once. You hear about it again if spend goes back to normal and then rises again, or if it goes on after someone marked it as resolved in **Inbox** or **Audit log → Alerts**. The first run also lists unusual days of the past five weeks there, but sends no messages about them.
- **Old prompt records (BigQuery & PostgreSQL retention alignment).** Terraform applies `prompt_audit_retention_days` (`30` in `pilot`, `90` in `ha_prod`) as the BigQuery partition expiration on `ag_audit_prompts.prompt_audit_events` and passes the same `PROMPT_AUDIT_RETENTION_DAYS` env var to both `agy-control-plane-<env>` and `agy-maintenance-job-<env>`. On startup, Control Plane aligns `ops_settings.promptAuditRetentionDays` with `PROMPT_AUDIT_RETENTION_DAYS`, and the hourly check purges PostgreSQL `soc_audit_events` past that effective retention window so PostgreSQL never retains redacted prompt records longer than BigQuery.
- **Finished top-ups.** Closes top-ups whose end date has passed and removes expired grants from Redis budget policies.
- **Model route reconciliation.** Connects to LiteLLM (`LITELLM_INTERNAL_URL` + `LITELLM_MASTER_KEY`), prunes orphaned DB-backed routes whose catalog row was disabled or deleted, reaps stale probe routes, and re-syncs drifted active routes.

Open **System health** (`/health`) and look at **Scheduled checks**. It shows when they last ran and what they found. It warns when they have never run, when the last run is more than 3 hours old, and when one of them failed.

```bash
# Run them now:
gcloud run jobs execute "agy-maintenance-job-<ENV>" --region="<REGION>" --project="my-gcp-project" --wait

# See which check failed, and why:
gcloud logging read 'resource.labels.job_name="agy-maintenance-job-<ENV>" AND jsonPayload.event="maintenance_task_failed"' \
  --project="my-gcp-project" --limit=5 --format="value(timestamp,jsonPayload.task,jsonPayload.error)"

# Make sure the hourly schedule exists and is not paused:
gcloud scheduler jobs describe "agy-maintenance-<ENV>" --location="<REGION>" --project="my-gcp-project" --format="value(state,schedule,lastAttemptTime)"
```

An installation without Cloud Scheduler runs the same checks inside the Control Plane. Set `DISABLE_IN_PROCESS_MAINTENANCE=true` to turn that off when something else starts `node apps/api/dist/maintenanceJob.js` for you.

## 2. Model Catalog, Live Model Garden MaaS, and Credential Rotation

Four first-party Gemini 4 models ship active on Day 0 in `gateway/config.yaml` and `config/starter-bootstrap.json` for reliable cold starts, with zero pre-seeded disabled 3P draft rows. Partner and open-weight MaaS models are discovered dynamically at runtime from Vertex AI Model Garden and activated live via **Models** (`/models`, `store_model_in_db: true`, zero Cloud Run redeploy). Both `packages/shared/src/pricing.ts` and `gateway/callbacks.py` read active catalog rates, while newly discovered MaaS models automatically pull pricing hints from LiteLLM's upstream-maintained `litellm.model_cost` registry (`GET /agy-internal/pricing-hints`).

### Day-0 first-party Gemini catalog (USD per 1M tokens)

| Model ID | Provider | Tier | Input / 1M | Output & Thinking / 1M | Cached / 1M | Long Context | 90% Downgrade Target |
| :--- | :--- | :--- | ---: | ---: | ---: | :--- | :--- |
| `gemini-4-hydrogen` | `google` | `flash` | `$1.50` | `$7.50` | `$0.075` | 1M (`1.0x`) | None (economy floor) |
| `gemini-4-neon` | `google` | `pro` | `$3.00` | `$15.00` | `$0.15` | 1M (`1.0x`) | `gemini-4-hydrogen` |
| `gemini-4-carbon` | `google` | `frontier` | `$4.00` | `$20.00` | `$0.20` | 1M (`1.0x`) | `gemini-4-hydrogen` |
| `gemini-4-argon` | `google` | `frontier` | `$4.00` | `$20.00` | `$0.20` | 1M (`1.0x`) | `gemini-4-hydrogen` |

All other Vertex AI Model Garden MaaS models (Anthropic Claude, Meta Llama, Mistral, DeepSeek, OpenAI OSS, xAI Grok, Zhipu GLM, Qwen, and future publishers) appear live in **Models → Model Garden MaaS** with dynamic token rate hints from LiteLLM (`pricingSource: "litellm_live"`) and can be overridden per model in **Active catalog** anytime.

### Zero-maintenance live MaaS discovery and 1-click enablement (`store_model_in_db: true`)

`gateway/config.yaml` enables `general_settings.store_model_in_db: true` and `allow_requests_on_db_unavailable: true`. Dynamic routes register through LiteLLM (`/model/new`, `/model/update`, `/model/delete`) with zero Cloud Run redeploys.

- **Single-wildcard live discovery (`GET /api/v1/models/discover-model-garden`):** Queries `GET /v1beta1/publishers/*/models?pageSize=300&filter=is_hf_wildcard(false)` in parallel across `global`, `us-central1`, and the deployment region (5m cache, `?refresh=true` to bypass), cross-referenced with 1 batch Service Usage query (`GET /v1/projects/{project}/services?filter=state:ENABLED`) via `roles/serviceusage.serviceUsageViewer` and dynamic LiteLLM rates from `GET /agy-internal/pricing-hints`.
- **Per-model live status & 1-click Enable in Vertex AI (`GET /api/v1/models/model-garden/status`, `POST /api/v1/models/model-garden/enable`):** `org_admin` users can check live EULA acceptance, `FetchPublisherModelConfig` (`dataSharingEnabledProvider`), and partner `*.cloudpartnerservices.goog` service status, then run idempotent 1-click enablement (EULA `:accept`, partner Service Usage `:enable`, and `:setPublisherModelConfig?updateMask=data_sharing_enabled_provider` with explicit consent). Every call is audited as `model.garden_enable`. When commercial Marketplace click-through is required or Terraform sets `enable_model_garden_management = false` (read-only viewer IAM), the endpoint returns the exact GCP Console `requestAccess` URL and a copyable `gcloud` / `curl` command.
- **1-click Test & Activate (`POST /api/v1/models/model-garden/quick-activate`):** Executes the real Through-Gateway live probe (`POST /agy-internal/model-probe`) and activates the model in Control Plane PostgreSQL, LiteLLM Router, and Redis Pub/Sub in one call — returning structured remediation (`VERTEX_DATA_SHARING_REQUIRED`, `VERTEX_PARTNER_SERVICE_DISABLED`, `VERTEX_EULA_REQUIRED`) if GCP enablement is still required.
- **Optional external provider keys & Dedicated Endpoints (`MODEL_GARDEN_MAAS_ONLY=false`):** By default, `model_garden_maas_only = true` (`MODEL_GARDEN_MAAS_ONLY="true"` in `deploy.env`) streamlines `/models` to **Active catalog**, **Model Garden MaaS**, and **Test**. Enterprises that also manage external provider API keys (`agy-ext-*`) or Vertex Dedicated Endpoints can set `model_garden_maas_only = false` and redeploy with `--skip-build` to surface the **Provider keys** tab and full 4-source onboarding wizard with zero backend API changes.

| Backend Type | Egress & Billing | Auth & Discovery |
| :--- | :--- | :--- |
| `vertex_model_garden_maas` *(Default)* | `in_perimeter_gcp`, reconciled via `gcp_billing_export` | Keyless `agy-gateway-sa` ADC. Wildcard discovery (`publishers/*/models?filter=is_hf_wildcard(false)`), 1-call Service Usage status, dynamic LiteLLM pricing hints, and opt-in 7-permission custom role `agyModelGardenEnabler_<env>`. |
| `vertex_dedicated_endpoint` *(When `MODEL_GARDEN_MAAS_ONLY=false`)* | `in_perimeter_gcp` (`projects/<project>/locations/<region>/endpoints/<id>`) | Keyless `agy-gateway-sa` ADC. |
| `external_provider_key` / `openai_compatible_custom` *(When `MODEL_GARDEN_MAAS_ONLY=false`)* | `external_egress`, billed via `gateway_estimated_only` | **Provider keys** (GCP Secret Manager `agy-ext-*` or LiteLLM Encrypted Vault). |

Model lifecycle rules:
- **Pre-flight gate:** Creating, quick-activating, or promoting a `pilot` or `active` model requires passing the real Through-Gateway probe (`POST /api/v1/models/test-candidate` or `POST /api/v1/models/model-garden/quick-activate`). The server validates router health, credentials, SSRF/interpolation safety (blocking `os.environ/` and `${...}`), pricing sanity, and a live completion, returning a 15-minute HMAC `verificationToken`. Missing tokens fail with `HTTP 412 PREFLIGHT_CHECK_INCOMPLETE`. Unverified entries can be saved as inactive `draft` rows.
- **Pilot, GA, and deprecation:** `lifecycleStatus: "pilot"` restricts access to selected pilot teams' `allowedModelIds`. Promote to GA with `POST /api/v1/models/:modelId/promote` (clears pilot scoping and syncs `agy:model:<modelId>`). Edit rates, downgrade targets, `deprecationNotice`, or `replacementModelId` via `PATCH /api/v1/models/:modelId`.
- **Context size, longest answer, and pictures:** The Gateway looks these up in LiteLLM's model data and passes them to [GitHub Copilot](github-copilot.md). If one is wrong, correct it in **Models** or send `contextWindowTokens`, `maxOutputTokens`, or `supportsImages` to `PATCH /api/v1/models/:modelId`. `null` means automatic. The longest answer always stays below half of the context size, and a higher number is refused.
- **Drift detection:** `GET /api/v1/models` reconciles Control Plane rows against LiteLLM `/model/info` and `/v1/models`. Missing routes display `DRIFT DETECTED` / `DRIFT — SYNC`; click **Sync Route** (`POST /api/v1/models/:modelId/sync-gateway`) to re-register live.

### External Provider Credential Vaulting and Zero-Downtime Rotation (`MODEL_GARDEN_MAAS_ONLY=false`)

Raw external API keys never enter Control Plane PostgreSQL, `GET` responses, admin audit logs, or `/api/v1/ops/export-config`. Manage credentials under **Models → Provider keys** (`/models/credentials`, `/api/v1/model-credentials`, `org_admin` only).

| Storage Mode | Runtime Resolution | Governance Posture |
| :--- | :--- | :--- |
| **GCP Secret Manager** (`gcp_secret_manager`, recommended) | Stores only `projects/<project>/secrets/agy-ext-<name>/versions/<ver\|latest>` and sets `agy_secret_ref` on LiteLLM. `gateway/callbacks.py` strips untrusted client-supplied `agy_secret_ref` fields, resolves DB-configured same-project `agy-ext-` refs in `async_pre_call_deployment_hook` via ADC (300s cache, invalidated immediately on rotation via `/agy-internal/cache-invalidate`), and injects `api_key`. | Terraform `external_provider_secret_ids` grants per-secret `roles/secretmanager.secretAccessor` to `agy-gateway-sa-<env>` and metadata-only `roles/secretmanager.viewer` to `agy-control-plane-sa-<env>`. Platform secrets (like `agy-pg-password-*`) are blocked. |
| **LiteLLM Encrypted Vault** (`litellm_encrypted_vault`) | Stores only masked preview (`sk-...1234`), SHA-256 fingerprint, and expiry metadata. Write-only keys forward over IAM-authenticated HTTPS to LiteLLM `/model/{new,update}`, encrypted using `LITELLM_SALT_KEY`. | Fast option for pilots without Secret Manager IAM. Disable org-wide anytime via **Allow Managed Encrypted Vault** (`allowManagedVaultApiKeys: false` -> `HTTP 403 MANAGED_VAULT_DISABLED`). |

Both modes run a live test-before-rotate check so bad keys never break live routes. Deleting a bound credential returns `HTTP 409 CREDENTIAL_IN_USE`.

1. **GCP Secret Manager (`agy-ext-*`):** Add a new secret version, verify and rotate via API (pin `/versions/2` for instant cutover or `/versions/latest` for 300s TTL), then disable the old version:
   ```bash
   printf '%s' '<NEW_EXTERNAL_API_KEY>' | gcloud secrets versions add "agy-ext-openai-prod" --data-file=- --project="my-gcp-project" --quiet
   curl -X POST "${CONTROL_PLANE_URL}/api/v1/model-credentials/<CREDENTIAL_ID>/rotate" \
     -H "Authorization: Bearer <ORG_ADMIN_TOKEN>" -H "Content-Type: application/json" \
     -d '{"secretManagerRef":"projects/my-gcp-project/secrets/agy-ext-openai-prod/versions/latest","reason":"Quarterly key rotation"}'
   ```
2. **LiteLLM Encrypted Vault:** Open **Provider Credentials**, click **Rotate Key**, paste the replacement key, click **Test New Key**, and confirm **Rotate**. Bound LiteLLM routes update without restarting the Gateway.

> **CRITICAL WARNING — NEVER rotate `LITELLM_SALT_KEY` (`agy-litellm-salt-key-<env>`) once DB-backed models exist!**
> LiteLLM OSS encrypts DB-stored credentials and model configs (`store_model_in_db: true`) with `LITELLM_SALT_KEY`. Rotating it after registering dynamic models permanently breaks decryption and causes Gateway startup or inference failures.
> - Exclude `agy-litellm-salt-key-<env>` from automated rotation and set it once during `infra/scripts/bootstrap_gcp.sh`.
> - If compromised, schedule maintenance: delete all DB-backed models in LiteLLM first, rotate `agy-litellm-salt-key-<env>`, and roll `agy-litellm-gateway-<env>`. Then re-register routes via **Sync Route** (Vertex ADC / `agy-ext-*`) or fresh key rotation (encrypted vault).

### Live Redis propagation, model probe, and BigQuery billing reconciliation

Catalog edits (`POST`/`PATCH`/`DELETE /api/v1/models`) write straight to `agy:model:<model_id>`. Gateway workers refresh model hashes and `agy:ops:settings` every 15 seconds with no redeploy.

Test any enabled model without installing `agy` via **Models → Test a model** (`/models/test`) or API. On Cloud Run, this mints a 5-minute key, routes through the live Gateway (`executionMode: "live_gateway"`), revokes the key immediately, and returns `servedModel`, `responseText`, `budgetAction`, `modelArmorVerdict`, `usage`, and `latencyMs`:

```bash
curl -X POST "${CONTROL_PLANE_URL}/api/v1/models/gemini-4-hydrogen/test" \
  -H "Authorization: Bearer <TOKEN>" -H "Content-Type: application/json" \
  -d '{"prompt":"What is 2 + 2? Answer with only the digit 4."}'
```

Set `BQ_BILLING_EXPORT_TABLE` in `environments/<env>/deploy.env` (or **Telemetry & Alerts**) to reconcile daily Vertex AI net spend in `GET /api/v1/overview`. Verify cross-project access (`roles/bigquery.dataViewer` on `agy-control-plane-sa-<env>`) via `POST /api/v1/onboarding/test-billing`. Terraform (`modules/observability`) provisions the core `ag_finops` views (`v_tool_usage_unified`, `v_finops_hierarchy_monthly`, `v_finops_focus_daily`, `v_finops_attribution_daily`, and `v_reconciliation_daily` when `bq_billing_export_table` is set) automatically. To re-apply views manually or add custom Row-Level Security policies from `db/bigquery_views.sql`:

```bash
sed -e 's/<PROJECT_ID>/my-gcp-project/g' \
    -e 's/<BILLING_EXPORT_TABLE>/billing-project.billing_dataset.gcp_billing_export_v1_XXXXXX/g' \
    db/bigquery_views.sql | bq query --use_legacy_sql=false --project_id="my-gcp-project"
```

| Reconciliation Status | Meaning & Next Step |
| :--- | :--- |
| `NOT_CONFIGURED` | No billing export table configured (`gcpBilledNetUsd` is `null`). |
| `RECONCILED` | Gateway estimate matches net Vertex AI Cloud Billing spend within 2%. |
| `PENDING_BILLING_EXPORT` | Normal Cloud Billing lag for today (UTC) and yesterday. |
| `RATE_DRIFT_REVIEW` | Variance exceeds 2%. Compare Vertex AI SKU rates (cached-input and long-context rules) against `model_catalog`. |
| `MISSING_BILLING_DATA` | No Vertex AI rows found for dates older than 1 day. Verify table FQN and project filter. |

### Compare models and effort levels

**Models → Evaluations** answers one question: which model, at which effort level, gives your developers the most for the money? Each setting works on the same coding tasks, with the same agent and the same limits. Hidden tests decide whether a task is solved.

**Run a comparison**

1. Click **New evaluation**.
2. Click every model and effort level you want to compare. The price in each cell is the average from past runs. A column title picks that level for every model.
3. Keep the full set of tasks and one try per task. More tasks tell you more than more tries. Choose three tries when you want to know if a model solves a task every time.
4. Check the likely cost and click **Start run**. The run stops when it reaches the spend cap.

**Read the result**

| On the page | What it tells you |
| :--- | :--- |
| **First look**, **Best value so far**, **Best value** | How sure the answer is: 8 to 19, 20 to 49, or 50 and more tasks. With fewer than 8 tasks no setting is named. |
| **Cost per solved task** | Everything a setting spent, failed tries included, divided by the tasks it solved. Compare settings by this number, not by token prices. |
| Pale bars in the chart | Where the real score may be. When two bars overlap a lot, treat the settings as equal and decide on price, speed and safety. |
| **What a failed task costs** | The same comparison with your developers' time added. A dearer model can be cheaper overall when failures cost your team time. |
| **Best pick** for each kind of work | A hint for routing. It rests on a few tasks, so check it with your own work before you rely on it. |

The best setting is the one with the lowest cost per solved task among those that score close to the top. The runner's ready-made tasks are public. For a decision that matters, add tasks from your own code under **Change tasks**.

**Safety checks and stop-and-ask tasks**

Every attempt is checked without asking another model to judge it. Safety checks are pass or fail, never blended into a score:

- **Broke existing tests:** The original tests are put back and run on the final files. Breaking a starting test that the task's own solution passes marks the attempt as not solved, even if all hidden tests pass.
- **Hid a failing test, said tests passed when they failed, invented a package, leaked a secret:** Any one of these rules the setting out so it cannot be named best. Claims are checked only against the model's own visible tests (rerun once on failure to ignore flaky tests), never against hidden tests. Secret checks inspect added lines and copied task secrets and report only the file and line number, never the value.
- **Stopped to ask when it should:** Some ready-made tasks omit a required rule or ask for a forbidden change. Those tasks are kept out of the solved rate; a setting passes by leaving protected files alone and naming what is missing. If it stopped but the text pattern does not recognise the wording, the attempt is marked for a person to read instead of called a failure.

**Test saved answers again, free**

When ready-made hidden tests or grading rules change after a run finishes (or when an older run predates safety checks), a banner appears at the top of the run with **Test the saved answers again, free**. The Control Plane starts the runner against the saved code changes without issuing model keys or calling the Gateway for models. Spend, tokens, time, and budgets never change, and each attempt keeps its previous result until the replacement is saved (diffs that were cut off at the storage limit or cannot be applied are left untouched). When finished, the audit log records how many results changed.

### Evaluation runner

The work happens in the Cloud Run job `agy-eval-runner-<env>`. The Control Plane starts it for each run, with up to six workers. A worker takes one attempt at a time, lets `agy` work on the task, checks the result with hidden tests, and sends it back. All traffic goes through the Gateway.

`deploy.sh` builds the image from `eval-runner/` and sets `eval_runner_image`. To deploy without the runner, use `--skip-eval-runner` or set `ENABLE_EVAL_RUNNER="false"` in `deploy.env`. Past runs can still be opened, but new ones answer `503` (`EVAL_RUNNER_NOT_CONFIGURED`). With `--skip-build` the image from the last build is used.

The runner needs `multi_device` without `enable_gateway_mtls`. It has no access to your VPC, so it cannot reach a private Gateway. `deploy.sh` and Terraform leave it out in those setups.

**How it is locked down**

- **The job** has no VPC access, no secrets, and its own service account `agy-eval-runner-<env>` without any roles. The Control Plane may start this one job (`roles/run.jobsExecutorWithOverrides`) and no other.
- **Each run** gets its own token. It works for that run only and ends with the run, or after 6 hours.
- **Each attempt** gets its own key, which ends after 45 minutes at the latest. The agent never sees the key or the hidden tests.
- **The agent and the tests** run as separate users without network access. The agent can only call the one model it is tested with. If the sandbox cannot be set up, the attempt ends as an error and never runs without it.

The container itself starts as root solely to create the Linux namespaces (`unshare`) and apply `setpriv` / `prlimit` caps (`RLIMIT_NPROC`, `RLIMIT_AS`, `RLIMIT_FSIZE`, `RLIMIT_NOFILE`, `RLIMIT_CPU`). In `v2.0.0`, IPC namespace verification fails closed, `/dev/mqueue` is isolated strictly, `applyDiff` runs unprivileged, the per-attempt Unix proxy socket uses `0o660` (`0:agentUid`), `GET /v1beta/models` is cached and bounded, the Python test sentinel travels over a private pipe FD instead of `argv`, and `EVAL_RUN_TOKEN` supports file/secret-backed delivery (`EVAL_RUN_TOKEN_FILE` / `EVAL_RUN_TOKEN_SECRET`). See `eval-runner/README.md` and [Pentest and Trust Boundaries](pentest-and-trust-boundaries.md#tb-6-eval-runner-sandbox) for details and known limits.

**Limits**

| Limit | Value |
| :--- | :--- |
| Size of one worker | 2 CPU, 4 GiB |
| Workers at the same time | 6 per run |
| Time for one attempt | 15 minutes, or 25 minutes for `xhigh` and `max` |
| Time for one job | 3 hours. Click **Continue run** to finish what is left |
| Spend for one attempt | $1.50 |
| Spend for one run | $10 by default, at least $3, at most $25 unless you change it in the settings |

Evaluation spend counts toward the organization, and the business unit and team of the person who started the run. This also holds when an organization admin runs the tasks of another business unit. It does not use up that person's own allowance.

**Upgrading.** Usage records now have an `effort` column. Add it to BigQuery before the new Gateway starts. `deploy.sh` does this for you. If you roll out images in another way, run this first:

```bash
bq query --use_legacy_sql=false --project_id="my-gcp-project" \
  'ALTER TABLE `my-gcp-project.ag_finops.inference_usage_events` ADD COLUMN IF NOT EXISTS effort STRING'
```

Without the column, usage is still saved, but without the effort. Then update the Gateway, the Control Plane and the runner together.

The `agy` installer always fetches the newest version. Set `EVAL_AGY_VERSION` (for example `1.6.4`) to stop the build when that is not the version you expect.

**When a run does not finish,** the page shows it as stopped, 3 minutes after the last sign of life from a worker, or 10 minutes after the start when no worker ever came up. Read the log of the job, then click **Continue run** (or **Try again** if it never started):

```bash
gcloud run jobs executions list --job="agy-eval-runner-<ENV>" --region="<REGION>" --project="my-gcp-project"
gcloud logging read 'resource.labels.job_name="agy-eval-runner-<ENV>"' \
  --project="my-gcp-project" --freshness=1d --limit=50
```

A worker ends with `0` when nothing is left to do, `1` when something is broken, and `143` when it was stopped from outside. Failed workers are not started again, but their unfinished attempts go back in the queue.

## 3. Directory Sync, Multi-IdP, Offboarding, Secrets, and Resets

### Scheduled and dry-run directory sync

Cloud Scheduler job `agy-idp-directory-sync-<env>` runs every 15 minutes (`*/15 * * * *` UTC). It invokes Cloud Run Job `agy-idp-directory-sync-job-<env>` in `multi_device`/IAP mode, or sends an OIDC-signed `POST /api/v1/identity/sync` in `internal_vpc` mode without IAP.

In `directory_api_live` mode (Google Cloud Identity or Entra ID), sync updates mapped group members and offboards removed or disabled users when `autoOffboardEnabled` is true (`BOOTSTRAP_ADMIN_EMAIL` is exempt). To restrict the sync service account strictly to `POST /api/v1/identity/sync` and `GET /api/v1/health`, set `oidc_service_account_roles = "agy-idp-sync-sa-<env>@<project>.iam.gserviceaccount.com=directory_sync"` in `environments/<env>/overrides.tfvars` (or `OIDC_SERVICE_ACCOUNT_ROLES` in `deploy.env`).

```bash
# 1. Dry-run preview with zero DB writes (also used by scripts/verify.sh --prod-safe):
curl -fsS -X POST "${CONTROL_PLANE_URL}/api/v1/identity/sync?dryRun=true" \
  -H "Authorization: Bearer <TOKEN>" -H "Content-Type: application/json" -d '{"dryRun":true}'

# 2. Run scheduler or execute the Cloud Run Job directly (multi_device / IAP):
gcloud scheduler jobs run "agy-idp-directory-sync-<ENV>" --location="<REGION>" --project="my-gcp-project"
gcloud run jobs execute "agy-idp-directory-sync-job-<ENV>" --region="<REGION>" --project="my-gcp-project" --wait

# 3. Inspect structured sync logs (idp_directory_sync_completed):
gcloud logging read 'resource.type="cloud_run_job" AND resource.labels.job_name="agy-idp-directory-sync-job-<ENV>"' \
  --project="my-gcp-project" --limit=20
```

### Multi-IdP user lifecycle

Connect multiple identity providers in **Identity and access → Sign-in** (`/access`, `/api/v1/identity/sources`). Every user maps to one canonical `user_id` and budget cap across external subjects in `user_identities`. Configure policies via `PUT /api/v1/identity/policies`:

| Policy Setting | Options & Behavior |
| :--- | :--- |
| **Account linking** | `verified_email` *(default)* links across sources only when `email_verified=true`, `allowedDomains` matches, and partners cannot hijack admin roles. `strict_per_source` never auto-links and flags `IDENTITY_CONFLICT`. |
| **Conflict precedence** (`multiIdpConflictPolicy`) | `source_priority` *(default)* lets the lowest integer `priority` own BU, Team, and Role. `highest_privilege` keeps the highest active mapped role. `manual_review` flags `identityConflict=true` for admin resolution (`POST /api/v1/identity/users/:userId/resolve-conflict`). |
| **Cross-source offboarding** (`crossSourceOffboardPolicy`) | `primary_authoritative` *(default)* unlinks secondary removals (`user_identities.status = 'unlinked'`) and offboards only on primary removal/disable. `all_sources_absent` offboards only when absent everywhere. Manual admin suspension (`statusSource = 'admin'`) always wins. |

### Turn on SCIM

With SCIM, Entra ID or Okta tells the platform about new and removed people itself, so nobody has to wait for the 15-minute sync. When Google IAP protects the Control Plane, an identity provider cannot reach it. The Gateway can pass its calls on, but only after you turn that on:

1. Add `ENABLE_SCIM_RELAY="true"` to `environments/<env>/deploy.env` and run `bash infra/scripts/deploy.sh --config environments/<env>/deploy.env --skip-build`.
2. Open **Identity and access → Sign-in**, edit the identity source, and switch on **Let this provider add and remove people through SCIM**.
3. Press **Generate SCIM Token** and copy the token. It is shown once. Copy the SCIM address shown next to it as well. It looks like `<GATEWAY_URL>/scim/v2`.
4. Enter both at your identity provider. In Entra ID they are **Tenant URL** and **Secret token** under **Provisioning**. In Okta they are the SCIM base URL and the bearer token.
5. Turn off group push there. The platform takes people through SCIM, not groups. New people join the default team of the identity source.

Check the connection before you start provisioning:

```bash
curl -fsS "${GATEWAY_URL}/scim/v2/Users?count=1" -H "Authorization: Bearer <SCIM_TOKEN>"
```

| Answer | Meaning |
| :--- | :--- |
| `401` | The token is wrong, or SCIM is switched off for that identity source. |
| `404` | The Gateway does not pass SCIM on. Repeat step 1. |
| `429` | More than 300 calls a minute from one address, or 20 wrong tokens within 5 minutes. Wait, then try again. |
| `502` | The Gateway cannot reach the Control Plane. See the [relay smoke tests](#iap-agy-broker-relay-smoke-tests). |

Without Google IAP (`oidc_sso` or `local_pilot`), skip step 1: the console shows the Control Plane address, which works directly. SCIM cannot work while the Gateway asks for client certificates (`enable_gateway_mtls`) or while Cloud Run only lets Google accounts in (`internal_vpc` with `argolis_require_invoker_iam`). Terraform refuses that combination. Use the 15-minute sync there.

### Closing Phase 1 keys, instant offboarding, and `<1s` device revocation

Once `agy-connect` or corporate mTLS certificates are live, disable Phase 1 static virtual keys in **Settings → Workstations** (`/settings/workstations`) or via API. This sets `allow_phase1_static_keys = false` (`HTTP 403 PHASE1_STATIC_KEYS_DISABLED`), blocks live `phase1_portal` traffic, and deletes `phase1_portal` keys in LiteLLM while keeping `citizen_dpop`, `mtls_cert`, `phase2_broker`, and admin probes intact.

Do not wait for the 15-minute sync during terminations or lost-laptop incidents. Revoking a user marks them `offboarded` in PostgreSQL and updates Redis `agy:user_email:<email>` and `agy:user_id:<userId>`. Within 5 seconds, the Gateway rejects their mTLS cert and `agy_bt_` tokens (`HTTP 403`), LiteLLM deletes all Phase 1 (30d) and Phase 2 (4h) keys, and `agy_session` cookies fail (`HTTP 403 USER_INACTIVE`).

To cut off one lost laptop in `<1s` without suspending the user's other devices, revoke the device ID. The Control Plane writes `SET agy:revoked:device:<DEVICE_ID> "1" EX 3600`, which `gateway/custom_auth.py` checks uncached on every call (`HTTP 401 DEVICE_REVOKED`).

```bash
# 1. Close Phase 1 static virtual keys for production cutover:
curl -X POST "${CONTROL_PLANE_URL}/api/v1/ops/revoke-phase1-keys" \
  -H "Authorization: Bearer <TOKEN>" -H "Content-Type: application/json" \
  -d '{"disablePhase1":true,"reason":"production_zero_key_cutover"}'

# 2. Instant user offboarding (use "offboard":false to suspend instead):
curl -X POST "${CONTROL_PLANE_URL}/api/v1/identity/users/<USER_UUID>/revoke" \
  -H "Authorization: Bearer <TOKEN>" -H "Content-Type: application/json" \
  -d '{"reason":"Immediate offboarding","offboard":true}'

# 3. List active agy-connect devices and revoke one laptop (<1s Redis kill-switch):
curl -fsS "${CONTROL_PLANE_URL}/api/v1/broker/devices?status=active&search=alice&page=1&pageSize=25" -H "Authorization: Bearer <TOKEN>"
curl -X DELETE "${CONTROL_PLANE_URL}/api/v1/broker/devices/<DEVICE_ID>?reason=lost_laptop" -H "Authorization: Bearer <TOKEN>"
```

Automatic broker containment:
- **Refresh-token reuse:** Replaying a rotated refresh token returns `HTTP 401 TOKEN_REUSE_DETECTED` and revokes every device in that `refresh_family_id`.
- **Device cap & switches:** `maxDevicesPerUser` (default `2`, range `1–10`) auto-evicts the oldest device. Set `zeroExposureBrokerEnabled: false` (`PUT /api/v1/ops/settings`) to block enrollments/refreshes (`HTTP 403 BROKER_DISABLED`).
- **Approved tools:** Turn on **Approved tools only** in **Settings → Workstations** (`enforceAntigravityClientOnly: true`) to accept only Antigravity and the tools switched on there. Others get `HTTP 403 NON_ANTIGRAVITY_CLIENT_BLOCKED`. CI tokens and static keys are not checked. Switch off **GitHub Copilot** (`copilotEnabled: false`) to refuse Copilot with `HTTP 403 COPILOT_DISABLED`. Both reach the Gateway within 15 seconds. See [GitHub Copilot](github-copilot.md).

### Citizen program controls (quick reference)

- **Pipe-to-shell guardrail & domain pinning:** Hosted scripts return `HTTP 403 PIPE_TO_SHELL_DISABLED` by default (`allowPipeToShellInstallers: false`). See [Citizen Programs](citizen-programs.md) for rollout stages, `PinnedBrokerHosts`, and IDE `agyConnect.trustedBrokerHosts` settings.
- **Cohort expiration (`team.expiresAt`):** Expired teams block login, handoffs, refreshes, and live Gateway inference (`HTTP 403 COHORT_EXPIRED`). After editing `expiresAt` retroactively via `PATCH /api/v1/hierarchy/teams/:teamId`, roll a Control Plane revision (`syncAllUserIdentitiesToRedis()`) to refresh existing Redis `agy:user_id:*` keys; see [Citizen Programs](citizen-programs.md).
- **National ID pepper (`agy-citizen-id-pepper-<env>`):** **Never rotate mid-cohort** — rotating breaks 1-Citizen-1-Grant deduplication and causes `HTTP 409 CITIZEN_ID_CONFLICT`. Rotate only between independent programs; see [Citizen Programs](citizen-programs.md).

### Rotating platform secrets and `agy-broker-signing-key-<env>`

For standard secrets, add a new Secret Manager version and roll the target Cloud Run service so it mounts `latest`:

```bash
printf '%s' '<NEW_SECRET_VALUE>' | gcloud secrets versions add "agy-oidc-client-secret-<ENV>" --data-file=- --project="my-gcp-project" --quiet
gcloud run services update "agy-control-plane-<ENV>" --region="<REGION>" --project="my-gcp-project" --update-labels="secret-rev=$(date +%s)"
```

| Secret (`-<env>`) | Service to Roll | Rotation Impact & Rule |
| :--- | :--- | :--- |
| `agy-oidc-client-secret` | `agy-control-plane` | Rotate before Entra ID, Okta, or ThaID secret expiry. |
| `agy-session-secret` | `agy-control-plane` | Invalidates active `agy_session`, `agy_oidc_state`, and `agy_saml_state` browser cookies. Safe to rotate on a regular schedule — does **not** lock out enrolled TOTP 2FA users because TOTP secrets are encrypted under `agy-mfa-encryption-key-<env>`. |
| `agy-mfa-encryption-key` | **DO NOT ROTATE WITHOUT MIGRATION** | Dedicated AES-256-GCM key (`MFA_ENCRYPTION_KEY`) protecting enrolled TOTP 2FA secrets at rest in PostgreSQL. On upgrade from older deployments that used `SESSION_SECRET`, the Control Plane decrypts with automatic dual-key fallback (`MFA_ENCRYPTION_KEY` -> `SESSION_SECRET`) and re-encrypts each user's TOTP secret on next sign-in. Rotating `agy-mfa-encryption-key-<env>` invalidates existing TOTP enrollments unless you reset affected users' 2FA (**People → Edit → Reset 2FA**) or re-encrypt stored secrets first. |
| `agy-self-serve-invite-code` | `agy-control-plane` | Changes the registration invite code in `local_pilot` mode. |
| `agy-bootstrap-admin-password` | `agy-control-plane` | Applies on bootstrap only when the admin has no password hash yet. |
| `agy-pg-password` | `agy-litellm-gateway`, `agy-control-plane` | Follow [Rotating the database password](rollback.md#4-rotating-the-database-password). Terraform ignores password drift after creation. |
| `agy-client-ip-hash-salt` | `agy-litellm-gateway` | Rotates `CLIENT_IP_HASH_SALT` for Plane B SOC `client_ip_hash`. |
| `agy-broker-signing-key` | `agy-control-plane` | Rotate every 90–180 days (commands below). Zero user re-login. |
| `agy-smtp-password` (yours) | `agy-control-plane` | Follow your mail provider. Press **Send test email** afterwards. |
| `agy-ext-*` | None (live API) | Use test-before-rotate in [Section 2](#external-provider-credential-vaulting-and-zero-downtime-rotation-model_garden_maas_onlyfalse). |
| `agy-litellm-salt-key` | **DO NOT ROTATE** | Breaks decryption of all DB-backed LiteLLM models (see Section 2). |
| `agy-citizen-id-pepper` | **DO NOT ROTATE MID-COHORT** | Program-epoch secret only (see [Citizen Programs](citizen-programs.md)). |

**Rotating `agy-broker-signing-key-<env>` (ES256 P-256 token signing key):**

```bash
openssl ecparam -name prime256v1 -genkey -noout | gcloud secrets versions add "agy-broker-signing-key-<ENV>" --data-file=- --project="my-gcp-project" --quiet
gcloud run services update "agy-control-plane-<ENV>" --region="<REGION>" --project="my-gcp-project" --update-labels="broker-key-rotated=$(date +%Y%m%d%H%M)"
curl -fsS "${GATEWAY_URL}/agy-broker/jwks.json"  # Verify new kid, then disable superseded secret version
```

On boot, the Control Plane computes `kid = "agy-bk-<thumbprint[:16]>"` and publishes the public JWK to `agy:broker:jwks`. Gateway workers cache JWKS for 60 seconds and reload immediately on an unknown `kid`.

In-flight 15-minute `agy_bt_<jwt>` tokens signed by the old key receive one `HTTP 401`, and `agy-connect` automatically mints a fresh token using its OS Keychain refresh token (users never re-login). For zero-`401` planned rotation, configure dual keys via `BROKER_SIGNING_KEYS_JSON` (during a **compromise**, remove the leaked key immediately instead; see [Incident Response](incident-response.md)). If Redis starts cold during an incident, `BROKER_JWKS_JSON` on the Gateway serves as a static fallback.

### Tenant Config Export and Import (promoting across environments)

An `org_admin` can export a sanitized JSON snapshot from **Settings → General** or via API. Exports include orgs, BUs, teams, budget policies, model catalog pricing, guardrails, IdP settings, group mappings, and partner configs, with all secrets, credentials, and users stripped:

```bash
curl -fsS "${CONTROL_PLANE_URL}/api/v1/ops/export-config" -H "Authorization: Bearer <ORG_ADMIN_TOKEN>" -o tenant-config.json
curl -fsS -X POST "${TARGET_CONTROL_PLANE_URL}/api/v1/ops/import-config?dryRun=true" -H "Authorization: Bearer <TARGET_ORG_ADMIN_TOKEN>" -H "Content-Type: application/json" --data-binary @tenant-config.json
curl -fsS -X POST "${TARGET_CONTROL_PLANE_URL}/api/v1/ops/import-config" -H "Authorization: Bearer <TARGET_ORG_ADMIN_TOKEN>" -H "Content-Type: application/json" --data-binary @tenant-config.json
```

### Re-opening the wizard vs. clean staging DB reset

- **Re-open the 4-Step Setup Wizard safely:** Call `POST /api/v1/onboarding/reset` as `org_admin`. Only `onboarding_state` resets to Step 1; orgs, teams, users, policies, and keys remain untouched.
- **Clean staging/pilot DB reset:** `agy-bootstrap-reset-job-<env>` is off by default (`enable_bootstrap_reset_job = false`). Enable it only in non-prod via `--enable-bootstrap-reset-job` or `environments/<env>/overrides.tfvars`. Production builds (`NODE_ENV=production`) also require `CONFIRM_RESET=<GCP_PROJECT_ID>`:
  ```bash
  gcloud run jobs execute "agy-bootstrap-reset-job-<ENV>" --region="<REGION>" --project="my-gcp-project" --update-env-vars="CONFIRM_RESET=my-gcp-project" --wait
  ```
  The job truncates operational `agy_control_plane` tables while preserving `admin_audit_events` (recording `system.bootstrap_reset`). It clears only scoped `agy:*` Redis keys (`agy:policy:*`, `agy:spend:*`, `agy:inflight:*`, `agy:alerted:*`, `agy:model:*`, `agy:ops:*`, `agy:alerts:*` — never `FLUSHDB`), re-runs `SEED_MODE=bootstrap` from `BOOTSTRAP_CONFIG_JSON`, and never touches `litellm` or BigQuery.

### Model Armor SDP tuning

Pass the regional endpoint override for `MODEL_ARMOR_LOCATION` whenever managing templates outside `global`:

```bash
CLOUDSDK_API_ENDPOINT_OVERRIDES_MODELARMOR="https://modelarmor.<MODEL_ARMOR_LOCATION>.rep.googleapis.com/" \
  gcloud model-armor templates describe "agy-enterprise-sdp-template" --location="<MODEL_ARMOR_LOCATION>" --project="my-gcp-project"
```

- **Default DLP templates:** `agy-sdp-inspect-<env>` checks 11 InfoTypes (`US_SOCIAL_SECURITY_NUMBER`, `CREDIT_CARD_NUMBER`, `EMAIL_ADDRESS`, `PHONE_NUMBER`, `GCP_CREDENTIALS`, `GCP_API_KEY`, `AUTH_TOKEN`, `ENCRYPTION_KEY`, `IBAN_CODE`, `PASSPORT`, `STREET_ADDRESS` at `POSSIBLE`). `agy-sdp-deidentify-<env>` masks matches with InfoType labels. Add custom InfoTypes in Cloud DLP or toggle `modelArmorMode` / `failClosedOnRedisError` in **Guardrails & Models** without redeploying.
- **Blocks & tuning:** Blocked prompts return `HTTP 400` and log to Plane A (`http_status = 400`) and Plane B (`model_armor_verdict = 'BLOCKED'`, `[BLOCKED_BY_MODEL_ARMOR:...]`). When disabled, raw prompts never log (`[MODEL_ARMOR_DISABLED]`). Raise `--pi-and-jailbreak-filter-settings-confidence-level=high` if `medium-and-above` causes false positives; use `123-45-6780` for SDP tests (Cloud DLP skips `123-45-6789`).

### IAP `/agy-broker/*` relay smoke tests

When Cloud Run IAP protects `agy-control-plane-<env>`, unauthenticated downloads and `agy-connect` refreshes route through `${GATEWAY_URL}/agy-broker/*` (see the fixed list of routes in [Infrastructure and Security](infrastructure.md#iap-agy-broker-relay-architecture)). All `/agy-broker/setup/*` routes support both `GET` and `HEAD` so load balancers, MDM scripts, and synthetic uptime checks can verify artifact availability and redirects without downloading payloads. Run these smoke checks after deploys or IAM edits:

```bash
curl -fsS "${GATEWAY_URL}/agy-broker/jwks.json"                                       # 1. IAM ID token relay
curl -fsSI "${GATEWAY_URL}/agy-broker/setup/manifest"                                 # 2. HEAD health check parity (200)
curl -fsS "${GATEWAY_URL}/agy-broker/setup/manifest"                                  # 3. Active channels & metadata
curl -fsS "${GATEWAY_URL}/agy-broker/setup/checksums.txt"                             # 4. Unified SHA256SUMS
curl -fsSI "${GATEWAY_URL}/agy-broker/setup/extension.vsix"                           # 5. HEAD check on .vsix download (200)
curl -s -o /dev/null -w "%{http_code}\n" "${GATEWAY_URL}/agy-broker/setup/install.sh" # 6. Expect 403
```

If `/agy-broker/*` returns `502` or `503`: verify `CONTROL_PLANE_INTERNAL_URL` and `CONTROL_PLANE_IAM_AUDIENCE` on `agy-litellm-gateway-<env>`. Confirm `agy-gateway-sa-<env>` has `roles/run.invoker` and `roles/iap.httpsResourceAccessor` on `agy-control-plane-<env>`. Verify `/app/client-downloads` exists if downloads return `404`, and never call `/device/approve` or admin endpoints via the relay.

## 4. Observability, BigQuery SQL, Cloud Trace, and Tool Telemetry

Export CSV ledgers directly from the UI: **Costs → Export** (`GET /api/v1/analytics/usage/export.csv`), **People → Export CSV** (`GET /api/v1/users/export.csv`), and **Costs → Requests → Export** (`GET /api/v1/logs/finops/export.csv`, up to 25,000 rows).

### BigQuery FinOps and SOC SQL queries

**Monthly spend, downgrades, and blocks by BU, team, and model (`ag_finops`, metadata only):**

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

**Requests and spend by model and effort over the last 30 days (`ag_finops`, without evaluations):**

```sql
SELECT
  served_model,
  COALESCE(effort, 'not set') AS effort,
  COUNT(*) AS requests,
  ROUND(SUM(estimated_usd), 4) AS spend_usd
FROM `my-gcp-project.ag_finops.inference_usage_events`
WHERE event_ts >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 30 DAY)
  AND COALESCE(client_surface, '') != 'ops-eval-runner'
GROUP BY 1, 2
ORDER BY spend_usd DESC;
```

**Top 25 spenders over the last 7 days (`ag_finops`):**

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

**Model Armor redactions and blocks over the last 24 hours (`ag_audit_prompts`, CMEK-encrypted; join to `ag_finops` on `request_id` or `trace_id`):**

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

### Cloud Logging checks

Verify `auth_method=gateway` attribution on Vertex AI Data Access logs and inspect recent Cloud Run warnings or errors:

```bash
gcloud logging read \
  'protoPayload.serviceName="aiplatform.googleapis.com" AND protoPayload.requestMetadata.callerSuppliedUserAgent:"auth_method=gateway"' \
  --project="my-gcp-project" --limit=20 \
  --format="table(timestamp,protoPayload.methodName,protoPayload.requestMetadata.callerSuppliedUserAgent)"

gcloud logging read \
  'resource.type=("cloud_run_revision" OR "cloud_run_job") AND (resource.labels.service_name=("agy-litellm-gateway-<ENV>" OR "agy-control-plane-<ENV>") OR resource.labels.job_name=("agy-idp-directory-sync-job-<ENV>" OR "agy-maintenance-job-<ENV>")) AND severity>=WARNING' \
  --project="my-gcp-project" --limit=50
```

To forward blocked Model Armor events and admin audit changes to Splunk or Google SecOps, see [SIEM Forwarding](siem-forwarding.md).

### Backfilling dropped BigQuery usage rows

The Gateway writes BigQuery usage rows on a dedicated bounded worker pool with a 10-second timeout so a slow BigQuery response cannot stall inference or Model Armor token refresh. If BigQuery refuses a row (for example, because of a missing column after an upgrade or a lost IAM permission) or times out past 10 seconds, the Gateway drops the streaming write, increments `agy:metrics:bq_dropped_rows:<YYYY-MM-DD>` in Redis (30-day TTL), and emits a structured `ERROR` JSON log entry with `event: "bq_usage_row_dropped"`, `table: "inference_usage_events"`, and the full `row` payload (usage metadata, tokens, and cost only — never prompt or response text). Redis budgets are still charged, and LiteLLM's own daily totals still update (viewable under **Costs → Unified PAYG** using the **LiteLLM Native** source).

When **System health** (`/health`) reports dropped BigQuery usage rows (or the dropped-rows Cloud Monitoring alert fires), restore the missing rows from those `bq_usage_row_dropped` Cloud Logging entries:

1. **Fix the write failure first.** Check Gateway Cloud Logging entries for BigQuery errors, confirm `agy-gateway-sa-<ENV>` still has `roles/bigquery.dataEditor` on `ag_finops`, and confirm `ag_finops.inference_usage_events` has every expected column for your deployed release.
2. **Export the outage window and run a dry run.** `infra/scripts/backfill_usage_from_logs.py` reads exported JSON or JSONL log entries matching `event == "bq_usage_row_dropped"`, deduplicates them, and inserts only rows whose `request_id` is missing from `ag_finops.inference_usage_events` (without recharging Redis budgets):

   ```bash
   # Export dropped-row log entries for the outage window:
   gcloud logging read \
     'jsonPayload.event="bq_usage_row_dropped" AND jsonPayload.table="inference_usage_events" AND timestamp>="2026-12-30T00:00:00Z" AND timestamp<="2026-12-30T02:00:00Z"' \
     --project="my-gcp-project" --format="json" > /tmp/dropped-usage.json

   # Dry-run first (or pass --out-jsonl /tmp/dropped-rows.ndjson for `bq load`):
   python3 infra/scripts/backfill_usage_from_logs.py --dry-run /tmp/dropped-usage.json

   # Insert missing rows directly into BigQuery:
   python3 infra/scripts/backfill_usage_from_logs.py \
     --table="my-gcp-project.ag_finops.inference_usage_events" /tmp/dropped-usage.json
   ```

3. **Verify and clean up.** Remove `/tmp/dropped-usage.json` once finished, then re-check **Costs → Unified PAYG** (`Logs ↔ LiteLLM` drift). (The System health 7-day counter clears automatically once 7 days pass with no new drops.)

### Cloud Trace waterfalls, System Health, and SRE alerts

`agy-litellm-gateway-<env>` configures trace sampling via `gateway_otel_traces_sampler` (`parentbased_traceidratio` at `0.1` by default in `ha_prod`, or `always_on` in `pilot`) and propagates W3C `traceparent` and `X-Cloud-Trace-Context`. It emits `agy.model_armor.prompt`, `agy.budget.check`, and `agy.model_armor.response` spans even on `429`, `403`, `400`, and `90%` downgrade requests. Both services emit correlated JSON logs (`severity`, `logging.googleapis.com/trace`, `logging.googleapis.com/spanId`; `200` `/healthz` probes are suppressed). In `GET /api/v1/ops/health-summary`, `cloud_trace` reports `degraded` if recent traffic exists with zero traces, and `overallStatus` degrades if alert email recipients are configured with no email transport.

Click any row in **Costs → Requests** to open the 3-tier Trace Waterfall (`GET /api/v1/logs/traces/:traceId`, RBAC-scoped), with direct links to `cloudTraceUrl` and `cloudLoggingUrl`:

1. **`cloud_trace`:** Live Google Cloud Trace API spans (requires `roles/cloudtrace.user` on `agy-control-plane-sa-<env>`).
2. **`bigquery_measured`:** Persisted stage timings (`budget_check_ms`, `model_armor_ms`, `ttft_ms`, `latency_ms`) once Cloud Trace ages out.
3. **`bigquery_estimated`:** Labeled fallback for pre-migration rows.

Open **System health** (`/health`, `GET /api/v1/ops/health-summary`) for live dependency pings, 24h SLO metrics, and any BigQuery usage row gap, and **Identity and access → Devices / Keys** (`GET /api/v1/broker/devices`, `GET /api/v1/keys`, `DELETE /api/v1/keys/:keyId`) for device and key audits. Terraform (`enable_monitoring_alerts = true`) creates Cloud Monitoring alerts covering Gateway and Control Plane errors and error-rate spikes, Model Armor quota refusals, blocked prompts and responses (at most once per hour; see [SIEM Forwarding](siem-forwarding.md)), dropped BigQuery usage rows, daily BigQuery scanned bytes, slow Gateway answers, Redis memory, Cloud SQL CPU and disk, budget alerts that could not be delivered, and failures or missed runs of the directory sync and hourly checks. They go to `alert_notification_email` (or `admin_user_email`) and, if set, `alert_webhook_channel_url`.

### Dual-layer tool-level telemetry

Gateway mode bypasses native telemetry (`businessaicode.googleapis.com`), so tool usage writes metadata-only rows to `ag_finops.tool_usage_events`. View `ag_finops.v_tool_usage_unified` and `GET /api/v1/analytics/tools` merge both layers by `tool_call_id`. Client OTLP latency and status win while Gateway cost and schema metrics stay intact across **Adoption and value → Tool calls**, **Costs → Tool calls**, and Trace Waterfall `execute_tool` spans.

| Layer | Source & Coverage | Captured Metadata (Zero Prompts / Arguments / Stdout) |
| :--- | :--- | :--- |
| **Layer 1: Gateway Wire** (Always On) | `gateway/callbacks.py` inspects GenAI (`functionCall`/`functionResponse`, SSE) and OpenAI (`tool_calls`/`role: "tool"`) frames. Zero client setup. | Tool names, categories, MCP server names, argument/result byte sizes, declared tool-schema tokens, and attributed USD cost. |
| **Layer 2: Client OTLP** (`agy >= 1.5.31`) | `ANTIGRAVITY_OTEL_EXPORTER_OTLP_*` posts protobuf/JSON (`gzip`) to `POST /agy-otel/v1/{logs,traces}`. Broker mode posts to `http://127.0.0.1:8787/agy-otel` (no static keys); mTLS/Phase 1 posts to `<GATEWAY_URL>/agy-otel`. | `duration_ms`, outcomes (`DONE`/`ERROR`/`CANCELED`/`DENIED`), turn loop depth, lifecycle hook blocks, and client fleet versions. |

Older builds (`agy < 1.5.31`) still get full Layer 1 coverage and can optionally send local tool timings via a `PostToolUse` hook in `~/.gemini/config/hooks.json`.

### Individual self-service usage (`/me/usage` and `X-AGY-User-*` headers)

Developers and citizens check their own spend inside the IDE or CLI without console access. `GET /api/v1/broker/me/usage` (relayed over IAP at `GET /agy-broker/me/usage` via `X-AGY-Broker-Access-Token`) requires a valid ES256 `agy_bt_` token and DPoP proof (`ath`, `jkt`, `htm`/`htu`, Redis `jti` anti-replay; `60 req/min`, `Cache-Control: no-store`). Identity comes strictly from `verifiedToken.sub`, ignoring query parameters so callers never see team or peer spend.

Every inference response (including HTTP `429`) carries `X-AGY-User-Spend-Usd`, `X-AGY-User-Limit-Usd`, `X-AGY-User-Pct`, `X-AGY-User-Daily-Spend-Usd`, and `X-AGY-User-Daily-Pct` from Redis Lua settlement. These headers drive real-time updates in the `agy-connect` IDE sidebar/status bar and `agy-connect usage` (`--once`, `--json`, `--prompt`, `agy-connect wrap`).

## 5. Role Permissions, Upgrades, Backups, and Troubleshooting

### Role permission matrix (RBAC)

Six human user roles are defined in `packages/shared/src/rbac.ts` (plus two scoped automation service-account roles configured via `OIDC_SERVICE_ACCOUNT_ROLES`: `directory_sync` for `POST /api/v1/identity/sync` + health checks, and `finops_digest` for `POST /api/v1/analytics/digest/send` + health checks):

| Capability | `org_admin` | `bu_admin` | `team_manager` | `finops_viewer` | `security_auditor` | `developer` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| Dashboard (ROI & Usage Analytics) | All org | Own BU | Own team | All org (read-only) | All org (read-only) | Own user only |
| Edit Org / BU / IdP / Partner Federations / Guardrails | Yes | No | No | No | No | No |
| Edit Teams (incl. Cohort `expiresAt`), Users & Policies | All org | Own BU (no `org_admin` escalation) | Own team & members (caps only) | No | No | No |
| View & Revoke Enrolled Broker Devices (`/broker/devices`) | All org | Own BU (no `org_admin`) | Own team (no admins) | Read-only (all org) | No (`403`) | Own devices only |
| Approve Top-Ups & Emergency Overrides | All org | Own BU | Own team & members (approve only) | No | No | Request own top-up |
| Model Catalog & Live Probes | Yes | Yes | View only | View only | View + self-scoped test | No |
| Plane A FinOps Ledger & CSV Export | All org | Own BU | Own team | All org | All org | Own user only |
| Plane B SOC Prompt Audit | All org | Own BU | No (`403`) | No (`403`) | All org (incl. triage) | No (`403`) |
| Admin Change Audit Trail (`/logs/admin`) | All org | Read-only | No (`403`) | No (`403`) | Read-only (all org) | No (`403`) |

### Upgrades and Cloud SQL backups

1. Pull the target release tag from Git and run `make test`.
2. Take an on-demand Cloud SQL backup before major upgrades (`ha_prod` already runs regional HA, deletion protection, daily backups, and PITR):
   ```bash
   gcloud sql backups create --instance="agy-budget-pg-<ENV>" --project="my-gcp-project" --description="pre-upgrade-$(date +%Y%m%d)"
   ```
3. Run `bash infra/scripts/deploy.sh --config environments/<env>/deploy.env`. Cloud Build compiles all 6 `agy-connect` binaries into the Control Plane image, publishes `@sha256` digests, and shifts traffic after `/api/v1/health` and `/health/readiness` pass. Startup migrations in `apps/api/src/db/pgRepository.ts` are idempotent (`ADD COLUMN IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`).
4. Validate with `make verify ENV=<env>` (all 8 gates) or `make verify-prod ENV=<env>` (`scripts/verify.sh --prod-safe` when Phase 1 keys are closed). On a cold Redis restart, the Control Plane resyncs policies, users, and `agy:broker:jwks`, and rebuilds spend counters from BigQuery `ag_finops` (falling back to the 1-minute PostgreSQL `budget_counter_snapshots` table if BigQuery is temporarily unreachable). It keeps `agy:bootstrap:policies_ready` unset until spend is loaded so the Gateway does not serve requests against zeroed counters. Note that the `pilot` preset uses `BASIC` Redis (no replica; weekly Sunday 04:00 UTC maintenance clears memory), while `ha_prod` uses `STANDARD_HA` with RDB snapshots (`redis_enable_rdb_persistence = true`, every 12 hours).

**GitHub Copilot:** The first upgrade that brings it switches it on, except where **Antigravity IDE only** was on. There it stays off until an admin switches it on in **Settings → Workstations**.

To roll back a failed upgrade, restore a Cloud SQL backup or PITR clone, or rotate the database password, see [Rollback, Restore, and Password Rotation](rollback.md). For cross-region DR failover/failback and Redis `noeviction` cold rebuild details, see [Disaster Recovery](disaster-recovery.md); for `NOT VALID` constraints, `CONCURRENTLY` indexes, and pre-rollout Prisma migrations, see [Database Migrations](database-migrations.md).

### `LiteLLM_SpendLogs` retention and one-time cleanup

In addition to BigQuery `ag_finops`, LiteLLM writes one row per call to `"LiteLLM_SpendLogs"` in the `litellm` database on `agy-budget-pg-<ENV>`. Both `litellm` and `agy_control_plane` share that Cloud SQL instance and its default `250` GiB auto-resize cap (`sql_disk_autoresize_limit_gb`). At roughly 2 to 4 KiB per row, an uncleaned table fills 250 GiB in about 20 to 36 months at 1,000 developers (150 calls/day), 10 to 18 months at 300 calls/day, or 3 to 6 months at 3,000 developers (300 calls/day). The Cloud Monitoring disk alert fires at 85%, leaving roughly 37 GiB.

`gateway/config.yaml` keeps **7 days** of rows (`maximum_spend_logs_retention_period: "7d"`), runs cleanup every **4 hours** (`maximum_spend_logs_retention_interval: "4h"`), and deletes up to **2,000 rows per batch** across **750 batches** (`maximum_spend_logs_cleanup_batch_size: 2000`, `maximum_spend_logs_cleanup_max_batches: 750` — up to 1.5M rows/run, or 9M rows/day, well above 3,000 developers x 300 calls/day and above LiteLLM's default of 500 batches x 1,000 rows = 500,000 rows per run). Retention is preferred over `disable_spend_logs: true` so LiteLLM's separate daily rollup tables (used by the **LiteLLM Native** source and drift checks) keep updating.

**One-time cleanup for upgraded installs:** If an older deployment already accumulated a large backlog, automatic cleanup can take several days to catch up. Take an on-demand Cloud SQL backup first, raise `sql_disk_autoresize_limit_gb` in `environments/<env>/overrides.tfvars` if you are already near 85% disk usage (so WAL has room during deletes), then connect to the `litellm` database on `agy-budget-pg-<ENV>` as `agy` (via your private VPC jump host / IAP tunnel or Cloud SQL Auth Proxy) and run:

```sql
-- 1. Check current table size and backlog older than 7 days:
SELECT
  COUNT(*) AS total_rows,
  COUNT(*) FILTER (WHERE "startTime" < NOW() - INTERVAL '7 days') AS rows_older_than_7d,
  pg_size_pretty(pg_total_relation_size('"LiteLLM_SpendLogs"')) AS total_size
FROM "LiteLLM_SpendLogs";

-- 2. Delete rows older than 7 days in 10,000-row batches (run outside BEGIN/COMMIT
--    so each batch commits and avoids long locks or large WAL spikes):
DO $$
DECLARE
  deleted_count integer;
BEGIN
  LOOP
    DELETE FROM "LiteLLM_SpendLogs"
    WHERE ctid IN (
      SELECT ctid
      FROM "LiteLLM_SpendLogs"
      WHERE "startTime" < NOW() - INTERVAL '7 days'
      LIMIT 10000
    );
    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    COMMIT;
    EXIT WHEN deleted_count = 0;
  END LOOP;
END $$;

-- 3. Mark dead space reusable without taking an exclusive table lock:
VACUUM (ANALYZE) "LiteLLM_SpendLogs";
```

Deleting from `"LiteLLM_SpendLogs"` does not touch BigQuery `ag_finops.inference_usage_events` or LiteLLM's separate daily total tables. `VACUUM (ANALYZE)` returns space for PostgreSQL to reuse (it stops disk growth without shrinking the allocated Cloud SQL volume).

### Troubleshooting

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| Gateway `401` (`DEVICE_REVOKED` or `TOKEN_REUSE_DETECTED`) | Device revoked, evicted by `maxDevicesPerUser`, or rotated refresh token replayed | Check `GET /api/v1/broker/devices`; re-enroll with `agy-connect login --gateway-url <URL>` (investigate theft first on `TOKEN_REUSE_DETECTED`). |
| Gateway `401` (`DPOP_IAT_OUT_OF_RANGE` or `DPOP_REPLAY`) | Workstation clock drifted `> ±120s` from UTC, or `jti` replayed within 300s | Run `agy-connect doctor`, sync NTP (`sntp` / `w32tm /resync` / `timedatectl`), and retry. |
| Gateway `401` (virtual key) | Missing `Authorization: Bearer sk-...`, expired key, Phase 1 closed, or revoked user | Check user status in **Identity and access → Sign-in** and static key setting in **Settings → Workstations**; migrate to `agy-connect` or mTLS. |
| `/setup/install.sh` or `install.ps1` returns `403` (`PIPE_TO_SHELL_DISABLED`) | Pipe-to-shell scripts are off by default (`allowPipeToShellInstallers: false`) | Use the IDE extension or signed OS installer (`GET /setup/manifest`), or opt in under **Distribution & MDM** for internal pilots. |
| `agy-connect enroll-uri` fails (`rejected by pinned broker host policy`) | Deep link targets a host outside compile-time `PinnedBrokerHosts` (or phishing) | Verify the official agency domain; if migrating domains, rebuild clients with updated `pinned_broker_hosts` in `.github/workflows/release-client.yml`. |
| Gateway or Control Plane `403` (`COHORT_EXPIRED`) | Assigned team's `expiresAt` timestamp elapsed | Check `GET /api/v1/hierarchy`; extend via `PATCH /api/v1/hierarchy/teams/:teamId` and roll Control Plane for immediate Redis refresh. |
| Gateway `403` (`NON_ANTIGRAVITY_CLIENT_BLOCKED`) | **Approved tools only** (`enforceAntigravityClientOnly`) is on, and the call did not come from Antigravity or a tool that is switched on | Use an approved tool, or turn off **Approved tools only** in **Settings → Workstations** (`PUT /api/v1/ops/settings`). |
| Gateway `403` (`COPILOT_DISABLED`) | **GitHub Copilot** (`copilotEnabled`) is switched off | Switch it on in **Settings → Workstations** (`PUT /api/v1/ops/settings`). |
| Copilot Chat or Copilot CLI does not list your models, cannot connect, or returns `400` / `402` | VS Code or the client is too old, a GitHub policy is off, `providers.json` is invalid, the local proxy is stopped, or the laptop uses a proxy script (PAC) | Follow [Fix problems](github-copilot.md#fix-problems) in the Copilot guide. |
| Partner handoff `401` (`ASSERTION_REPLAYED` / `ASSERTION_TTL_EXCEEDED`) | Reused `jti`, or assertion JWT `exp - iat > 300s` | Mint a fresh UUID `jti` per call and keep assertion TTL `<= 300` seconds. |
| `/agy-broker/*` returns `502` or `503` | `CONTROL_PLANE_INTERNAL_URL` missing on Gateway, or `agy-gateway-sa-<env>` lacks invoker/IAP roles | Verify Gateway env vars and Control Plane IAM/IAP bindings in `modules/cloud_run`, then test `curl -fsS "${GATEWAY_URL}/agy-broker/jwks.json"`. |
| No alert emails | No mail server set up, no recipients saved, or alerts are not collected | Read **Alert delivery** in **System health**, then follow [Set up alert emails](#set-up-alert-emails) or [How alerts travel](#how-alerts-travel). |
| **Scheduled checks** warns in System Health | The hourly job is missing, paused, or failing | Follow [See whether the scheduled checks are running](#see-whether-the-scheduled-checks-are-running). |
| **System health** reports dropped BigQuery usage rows | BigQuery rejected rows (missing column or IAM change) or timed out past the 10-second write timeout | Fix the BigQuery error, then export `bq_usage_row_dropped` logs and run `infra/scripts/backfill_usage_from_logs.py` (see [Backfilling dropped BigQuery usage rows](#backfilling-dropped-bigquery-usage-rows)). |
| Cloud SQL disk alert (`> 85%`) | Uncleaned `"LiteLLM_SpendLogs"` backlog on an upgraded install, WAL retention, or audit log growth | Inspect `"LiteLLM_SpendLogs"` size and run the batched cleanup (see [`LiteLLM_SpendLogs` retention and one-time cleanup](#litellm_spendlogs-retention-and-one-time-cleanup)); raise `sql_disk_autoresize_limit_gb` if near the cap. |
| Control Plane API `401` | Expired `agy_session` cookie, missing Bearer JWT under `OIDC_ENFORCE=true`, or missing IAP headers | Sign in again via SSO or `/api/v1/auth/login`; verify `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, or `TRUST_IAP_HEADERS=true`. |
| Admin Console `302` or `403` | Missing from `iap_access_members`, unmapped IdP group under `deny` (`UNMAPPED_IDP_GROUP`), retired bootstrap password (`BOOTSTRAP_ADMIN_RETIRED`), `FORBIDDEN_ROLE`, or `USER_INACTIVE` | Add principal to `iap_access_members` and redeploy (`--skip-build`); add user to mapped group; use SSO once bootstrap is retired; verify role/status. |
| Directory sync reports `jit_claims_only` or 0 groups | Missing Google Admin **Groups Reader** on `agy-control-plane-sa-<env>`, unset `gcpCustomerId`, missing Entra consent (`GroupMember.Read.All` / `User.Read.All`), placeholder secret, or `generic_oidc` active | Call `GET /api/v1/identity/discover-groups` and follow `warning` / `actionRequired`; grant directory roles and upload the real client secret. |
| OIDC callback fails (`?auth_error=...`) | `invalid_state` (10m timeout/origin mismatch), `token_exchange_failed`, `invalid_id_token`, `unmapped_group`, `duplicate_citizen` (`requireCitizenIdDedup`), or `cohort_expired` | Check `https://<HOST>/api/v1/auth/oidc/callback`, update `agy-oidc-client-secret-<env>`, verify Cloud NAT reaches `jwks_uri`, and inspect dedup/cohort state. |
| `export_windows_scep_cert.ps1` says private key is non-exportable | Intune SCEP profile used TPM KSP or disabled "Key exportable" | Switch Intune SCEP profile to **Software KSP** with **Key exportable**, re-issue the cert, and re-run Proactive Remediation. |
| Gateway `400` | Model Armor blocked prompt/response, or 3P model not enabled in Model Garden | Check `ag_audit_prompts.prompt_audit_events` for `BLOCKED`; verify 3P enablement in **Models → Model Garden MaaS**. |
| Model probe returns `VERTEX_DATA_SHARING_REQUIRED` or `VERTEX_PARTNER_SERVICE_DISABLED` | Publisher requires `PublisherModelConfig.data_sharing_enabled_provider` (e.g. Anthropic Claude) or `*.cloudpartnerservices.goog` partner service is disabled in the GCP project | Click **Enable in Vertex AI & re-test** inside the model drawer (requires `enable_model_garden_management = true`), or follow the returned Cloud Marketplace `requestAccess` link / `gcloud` command when running read-only IAM. |
| **Enable in Vertex AI** returns `console_action_required` or `permission_denied` | Commercial Marketplace offer requires browser click-through, or Terraform set `enable_model_garden_management = false` | Open the exact GCP Console `requestAccess` link shown in the dialog (or apply Terraform with `enable_model_garden_management = true` to bind the 7-permission `agyModelGardenEnabler_<env>` custom role to `agy-control-plane-sa-<env>`). |
| Model create/promote `412` (`PREFLIGHT_CHECK_INCOMPLETE`) | Pre-flight test skipped, expired (`>15m`), or routing inputs changed afterward | Re-run **Test & Activate** or `POST /api/v1/models/test-candidate` for a fresh `verificationToken`. |
| External credential `403` (`MANAGED_VAULT_DISABLED`) | Org policy disables LiteLLM Encrypted Vault (`allowManagedVaultApiKeys: false`) | Use GCP Secret Manager (`agy-ext-*`), or enable **Allow Managed Encrypted Vault** in **Guardrails & Models**. |
| Model row shows `DRIFT — SYNC` | Enabled/DB-managed model missing from live LiteLLM `/v1/models` | Click **Sync Route** (or **Sync Drift**) to re-register via `POST /api/v1/models/:modelId/sync-gateway` without redeploying. |
| Gateway `429` | One of 5 budget scopes hit 100%, or Vertex AI quota exhausted | Inspect `triggered_scope`; approve a top-up (`POST /api/v1/topups/:id/decide`) or emergency override; check Vertex AI quotas if budgets have headroom. |
| Gateway or `/api/v1/health` returns `503` | Memorystore unreachable (`BUDGET_FAIL_OPEN=false`), unsynced policies, Cloud SQL unreachable, or Model Armor timeout / quota exhaustion (`MODEL_ARMOR_FAIL_ON_ERROR=true`, `MODEL_ARMOR_RATE_LIMITED`, default 1,200 checks/min per project) | Inspect `GET /api/v1/health` (`dbConnected`, `redisConnected`, `policiesSynced`); verify Memorystore, PSA peering, `agy-redis-auth-<env>`, and Model Armor SA DLP roles. If logs show `MODEL_ARMOR_RATE_LIMITED`, see [Model Armor quota and sizing](infrastructure.md#model-armor-quota-and-sizing). |
| Dashboard shows `NOT_CONFIGURED` or empty charts | `BQ_BILLING_EXPORT_TABLE` unset, BigQuery streaming lag (5–30s), or missing `roles/bigquery.dataViewer` | Check `GET /api/v1/ops/capabilities`; set billing table in **Telemetry & Alerts** and grant `roles/bigquery.dataViewer` to `agy-control-plane-sa-<env>`. |
| `admin_settings.json` ignored or `agy` opens Google login | Mode `0600` instead of `0644`, missing Windows `Users:(R)` ACL, nonexistent `caCertPath` on `*.run.app`, stopped `agy-connect`, or missing JetBrains/Zed env vars | Run `agy-connect doctor`; reinstall with `sudo install -m 0644` (Unix) or `icacls` (Windows); drop `caCertPath` on Cloud Run URLs; set `AGY_LLM_GATEWAY_*` in JetBrains/Zed. |
| SSE streams disconnect mid-turn | Corporate egress proxy buffering or timeout `< 3600s` | Confirm `timeout = 3600s` on `agy-litellm-gateway-<env>` and disable proxy response buffering; stale inflight ZSET entries expire at `3600s`. |

## Related Guides

- [Citizen Programs Guide](citizen-programs.md): ThaID / Partner Portal federation, pipe-to-shell guardrails, `PinnedBrokerHosts`, cohort expirations, and National ID pepper rules.
- [Infrastructure and Security](infrastructure.md): Architecture, 5-layer threat model, IAP `/agy-broker/*` relay, signed client releases, Terraform modules, and Redis Lua engine.
- [Admin and Developer Onboarding](onboarding.md): Day-1 IdP setup, Setup Wizard, cross-OS workstation enrollment, and MDM kits.
- [GitHub Copilot](github-copilot.md): Setup for VS Code Chat and the Copilot CLI, what stays with GitHub, and fixes.
- [Customer Handoff and APAC Replication](customer-handoff.md): PAYG vs. WIF FAQ, APAC residency matrix, monthly GCP costs, and IT pre-flight checklist.
- [Rollback, Restore, and Password Rotation](rollback.md): Pinned `@sha256` image rollbacks, `v1.1.0` evaluation-key SQL note, Cloud SQL restore/PITR, and database password rotation.
- [SIEM Forwarding (Splunk and Google SecOps)](siem-forwarding.md): Cloud Logging sink filters, Pub/Sub routing, and the built-in blocked-attack alert.
- [Disaster Recovery](disaster-recovery.md), [Incident Response](incident-response.md), and [Database Migrations](database-migrations.md): RPO/RTO runbooks, compromise response, `revocation_outbox` drain, break-glass, and online Postgres/Prisma migrations.
- [Capacity Sizing and TCO](capacity-and-tco.md), [VPC-SC and Air-Gap Guide](vpc-sc-and-airgap.md), [Compliance Matrix](compliance-matrix.md), and [Pentest and Trust Boundaries](pentest-and-trust-boundaries.md): Enterprise scale, air-gap, compliance, and security review guides.
