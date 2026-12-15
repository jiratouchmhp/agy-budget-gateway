# Infrastructure, Architecture, and Security

Architecture, Terraform modules, IAM boundaries, ingress modes, and runtime budget and Model Armor enforcement for Google Cloud deployments.

## System Topology

A deployment separates administration, inference proxying, private state, and observability inside one GCP project:

- **Control Plane (`agy-control-plane-<env>`):** Cloud Run service (`2 vCPU`, `2 GiB` RAM, min `1`, max `5`, `300s` timeout, VPC egress `ALL_TRAFFIC`). Serves the Fastify API (`/api/*`), compiled React Admin UI and Developer Portal (`/`), OIDC Auth Code with PKCE SSO, live IdP directory sync, and live BigQuery REST queries (`apps/api/src/services/bigqueryTelemetry.ts`).
- **Control Plane Jobs:** Cloud Run v2 Job `agy-bootstrap-reset-job-<env>` handles on-demand clean resets. In `multi_device` mode (or whenever Cloud Run IAP is enabled), `agy-idp-directory-sync-job-<env>` runs the scheduled 15-minute IdP directory sync.
- **LiteLLM Data Plane (`agy-litellm-gateway-<env>`):** Cloud Run service (`4 vCPU`, `8 GiB` RAM, min `1`, max `20`, `cpu_idle = false`, nonroot UID `65532`, `3600s` timeout, VPC egress `PRIVATE_RANGES_ONLY`). The 60-minute timeout prevents Cloud Run from cutting off long agentic SSE turns. An `otelcol-google:0.166.0` sidecar (`1 vCPU`, `512 MiB`, `127.0.0.1:4318`) exports trace-only spans to Cloud Trace.
- **Private VPC state:** Cloud SQL PostgreSQL 16 (`agy-budget-pg-<env>`) and Memorystore Redis 7.2 (`agy-budget-redis-<env>`) sit on a Private Service Access `/16` range with no public IPs. PostgreSQL hosts `litellm` (virtual keys) and `agy_control_plane` (hierarchy, policies, IdP config, top-ups) with `ENCRYPTED_ONLY` SSL and PITR backups. Memorystore requires AUTH and `SERVER_AUTHENTICATION` CA-verified TLS.
- **Split-Plane BigQuery:** FinOps analysts and SOC investigators read separate datasets with distinct IAM, encryption, and retention rules so chargeback reporting never exposes prompt text.

### Split-Plane BigQuery isolation

| Attribute | Plane A: `ag_finops.inference_usage_events` | Plane B: `ag_audit_prompts.prompt_audit_events` |
| :--- | :--- | :--- |
| Contents | Metadata only: timestamps, `request_id`, `trace_id`, hierarchy IDs, `user_email`, `client_surface`, `auth_method`, requested/served model, `budget_action`, `triggered_scope`, token counts, `estimated_usd`, `latency_ms`, `ttft_ms`, `budget_check_ms`, `model_armor_ms`, `tool_call_count`, `tool_names_json`, `declared_tool_count`, `tool_schema_est_tokens`, `http_status`, `error_code`. Companion table `ag_finops.tool_usage_events` (plus coalesced view `ag_finops.v_tool_usage_unified`) stores metadata-only per-tool executions from Layer 1 Gateway wire extraction and Layer 2 `/agy-otel/v1/{logs,traces}` OTLP ingestion | Redacted audit payload: `request_id`, `trace_id`, `user_email`, `bu_id`, `team_id`, `served_model`, `model_armor_verdict` (`PASS`, `MASKED`, `BLOCKED`), `detected_findings`, `redacted_prompt_json`, `redacted_response_text`, `client_ip_hash` |
| Raw prompts or code | Never stored | Never stored raw; written only after Model Armor SDP sanitization |
| Encryption | Google-managed | Cloud KMS CMEK (`agy-soc-prompt-audit-key`, 90-day rotation) |
| Partitioning and clustering | Daily `DATE(event_ts)`; clustered by `org_id, bu_id, team_id, served_model` | Daily `DATE(event_ts)`; clustered by `bu_id, user_email, model_armor_verdict` |
| Retention | Indefinite | Partition expiration (`prompt_audit_retention_days`: `deploy.sh` sets `30` in `pilot`, `90` in `ha_prod`; Terraform default `90`) |
| Readers | `control_plane_sa`, `finops_viewer_group_email`, optional `admin_user_email` | `soc_audit_group_email`, optional `admin_user_email`, and `control_plane_sa` only when `enable_console_soc_audit_viewer = true` |

Set `enable_console_soc_audit_viewer = false` for air-gapped SOC setups where the Control Plane service account must hold zero BigQuery or KMS read access on `ag_audit_prompts`.

## Terraform Modules

`infra/terraform/main.tf` composes five core modules and one opt-in module:

| Module | Resources provisioned |
| :--- | :--- |
| `modules/networking` | VPC `agy-gateway-vpc-<env>`, subnet `10.42.0.0/20` (Private Google Access), `/16` PSA range `agy-psa-range-<env>`, Cloud Router + Cloud NAT (`ERRORS_ONLY`), IAP SSH firewall (`35.235.240.0/20`). With `enable_internal_alb = true`, adds `/23` proxy-only subnet (`10.42.240.0/23`), Serverless NEGs, Regional Internal HTTPS ALB (`INTERNAL_MANAGED`, TLS 1.2 `MODERN`), and optional self-signed CA + Private Cloud DNS `corp.internal`. |
| `modules/security` | Dedicated service accounts, project IAM roles, Cloud KMS keyring `agy-governance-kr-<env>` and crypto key `agy-soc-prompt-audit-key` (`7776000s` rotation), and 7 Secret Manager secret shells with per-secret accessors. |
| `modules/data` | Cloud SQL PostgreSQL 16 (`agy-budget-pg-<env>`, `litellm` and `agy_control_plane` DBs, `agy` user) and Memorystore Redis 7.2 (`agy-budget-redis-<env>`). |
| `modules/observability` | BigQuery datasets and tables (`ag_finops` and `ag_audit_prompts`), dataset IAM bindings, Pub/Sub topic `agy-budget-alerts-<env>`, subscription `agy-budget-alerts-sub-<env>` (7-day retention, 5 delivery attempts), DLQ `agy-budget-alerts-dlq-<env>`, and 4 Cloud Monitoring SRE alert policies (`enable_monitoring_alerts = true`: Gateway 5xx, Control Plane 5xx, DLQ backlog, IdP Sync Job failure) with optional email notification channel. |
| `modules/cloud_run` | Cloud Run services (`agy-litellm-gateway-<env>`, `agy-control-plane-<env>`), runtime secrets (`agy-redis-auth-<env>`, `agy-otel-config-<env>`), Cloud Scheduler job `agy-idp-directory-sync-<env>` (`*/15 * * * *`), Cloud Run Job `agy-idp-directory-sync-job-<env>` (in `multi_device` or IAP mode), and on-demand job `agy-bootstrap-reset-job-<env>`. |
| `modules/test_vm` *(opt-in)* | Shielded Debian 12 VM `agy-cli-test-vm-<env>` (`enable_test_vm = true`) with no public IP, IAP SSH, preinstalled `agy` CLI, and `agy-loopback-proxy.service` loopback helper. |

## Service Accounts, Secrets, and KMS

Every workload runs under a dedicated, non-default service account:

| Service account | Project-level roles | Resource-scoped grants | Secret Manager access |
| :--- | :--- | :--- | :--- |
| `agy-gateway-sa-<env>` | `roles/aiplatform.user`, `roles/modelarmor.user`, `roles/cloudsql.client`, `roles/cloudtrace.agent`, `roles/logging.logWriter` | BigQuery `WRITER` on `ag_finops` and `ag_audit_prompts` only; Pub/Sub `roles/pubsub.publisher` on `agy-budget-alerts-<env>` | `agy-litellm-master-key`, `agy-litellm-salt-key`, `agy-pg-password`, `agy-redis-auth`, `agy-otel-config` |
| `agy-control-plane-sa-<env>` | `roles/cloudsql.client`, `roles/logging.logWriter`, `roles/bigquery.jobUser`, `roles/cloudtrace.user` | BigQuery `READER` on `ag_finops`; optional `READER` on `ag_audit_prompts` + KMS `cryptoKeyDecrypter` when `enable_console_soc_audit_viewer = true`; Pub/Sub publisher on `agy-budget-alerts-<env>`; `roles/run.invoker` on Gateway | `agy-litellm-master-key`, `agy-pg-password`, `agy-oidc-client-secret`, `agy-session-secret`, `agy-bootstrap-admin-password`, `agy-self-serve-invite-code`, `agy-redis-auth` |
| `agy-idp-sync-sa-<env>` | `roles/logging.logWriter` | `roles/run.invoker` on `agy-idp-directory-sync-job-<env>` and Control Plane; `roles/iap.httpsResourceAccessor` when IAP is enabled; Cloud Scheduler SA holds `serviceAccountTokenCreator` on it | None |
| `agy-cloudbuild-sa-<env>` | `roles/cloudbuild.builds.builder`, `roles/artifactregistry.writer`, `roles/logging.logWriter`, `roles/storage.objectUser` | Created by `deploy.sh` for remote container builds only | None |
| `agy-test-vm-sa-<env>` *(optional)* | `roles/logging.logWriter`, `roles/monitoring.metricWriter` | `roles/run.invoker` on Gateway and Control Plane | None |

Google-managed service agents receive narrow grants:

- `service-<PROJECT_NUMBER>@gcp-sa-iap.iam.gserviceaccount.com` holds `roles/run.invoker` on the Control Plane when Cloud Run IAP is enabled.
- `service-<PROJECT_NUMBER>@gcp-sa-modelarmor.iam.gserviceaccount.com` holds `roles/dlp.reader` and `roles/dlp.user` so Model Armor can invoke the regional Cloud DLP templates.
- The BigQuery default encryption service account holds `roles/cloudkms.cryptoKeyEncrypterDecrypter` on `agy-soc-prompt-audit-key`.
- The Pub/Sub service agent holds publisher on the DLQ topic and subscriber on the alerts subscription.

### Secret Manager layout

`infra/scripts/bootstrap_gcp.sh` creates and populates 7 secrets out of band so plaintext credentials never enter Terraform HCL or `terraform.tfvars` (each suffixed with `-<env>`): `agy-litellm-master-key`, `agy-litellm-salt-key`, `agy-pg-password`, `agy-oidc-client-secret`, `agy-session-secret`, `agy-bootstrap-admin-password`, and `agy-self-serve-invite-code`.

Terraform provisions 2 additional runtime secrets (`agy-redis-auth-<env>` and `agy-otel-config-<env>`) and mounts all secrets into Cloud Run via `secret_key_ref` or secret volumes.

## Sizing Profiles, Ingress Modes, and Org Policies

### Sizing profiles (`pilot` vs `ha_prod`)

Pick `pilot` to keep spend low during trials and staging. Pick `ha_prod` for production teams where a single-zone database or Redis outage cannot interrupt developer workflows.

| Setting | `pilot` | `ha_prod` | Terraform variable |
| :--- | :--- | :--- | :--- |
| Cloud SQL availability | `ZONAL` | `REGIONAL` | `pg_availability_type` |
| Cloud SQL machine tier | `db-custom-2-7680` (2 vCPU / 7.5 GiB) | `db-custom-4-15360` (4 vCPU / 15 GiB) | `pg_tier` |
| Cloud SQL deletion protection | `false` | `true` | `pg_deletion_protection` |
| Memorystore Redis tier | `BASIC` | `STANDARD_HA` | `redis_tier` |
| Memorystore Redis capacity | `1` GiB | `4` GiB | `redis_memory_size_gb` |
| SOC prompt audit retention | `30` days | `90` days | `prompt_audit_retention_days` |
| Control Plane strict OIDC guard | `false` | `true` | `oidc_enforce` |

### Ingress modes (`multi_device` vs `internal_vpc`)

**`multi_device` (default):** Both Cloud Run services use `INGRESS_TRAFFIC_ALL` and deterministic `*.run.app` HTTPS URLs, so macOS, Windows, and Linux laptops connect directly without a VPN or internal CA certificate.
- The Gateway sets `invoker_iam_disabled = true` and authenticates every call with a revocable virtual API key (`Authorization: Bearer sk-...`).
- The Control Plane enables Cloud Run built-in IAP in `gcp_identity` mode, or sets `invoker_iam_disabled = true` and enforces browser OIDC PKCE (`oidc_sso`) or signed session cookies (`local_pilot`).

**`internal_vpc`:** Both Cloud Run services enforce `INGRESS_TRAFFIC_INTERNAL_ONLY` behind the Regional Internal HTTPS ALB (`INTERNAL_MANAGED`) for workstations reaching GCP over Cloud VPN or Cloud Interconnect.
- Attach a corporate PKI certificate via `internal_alb_ssl_certificate_id` (with SANs for both hostnames), or set `create_self_signed_internal_cert = true` for evaluation.
- The ALB routes `/v1beta/`, `/v1beta1/`, `/v1beta:`, `/v1/`, `/models`, `/chat/`, `/key/`, `/v1internal:`, and `/agy-otel/` to the Gateway, and `/api/`, `/healthz`, and `/` to the Control Plane.

### Custom domains and Cloud Armor

To expose `multi_device` endpoints on corporate hostnames (such as `https://agy-gateway.company.com` and `https://ai-portal.company.com`) or add WAF and IP allowlists:

1. Place a Global External Application Load Balancer with Serverless NEGs in front of both Cloud Run services using Google-managed TLS certificates.
2. Attach a Google Cloud Armor security policy to the Gateway backend service (for example, rate limiting or corporate egress IP allowlisting).
3. Set `GATEWAY_URL` and `PORTAL_URL` in `environments/<env>/deploy.env` and re-run `bash infra/scripts/deploy.sh --config environments/<env>/deploy.env --skip-build` so CORS allowlists, OIDC redirect URIs, MDM configs, and HTTP 429 `/?mode=portal&action=topup` links use your custom hostnames.

### GCP organization policies

The Terraform modules deploy under strict enterprise org policies without exceptions:

- **Domain Restricted Sharing (`constraints/iam.allowedPolicyMemberDomains` and `constraints/iam.managed.allowedPolicyMembers`):** Neither `deploy.sh` nor Terraform creates `allUsers` or `allAuthenticatedUsers` bindings. Cloud Run `invoker_iam_disabled = true` skips Cloud Run IAM without adding a public IAM member, while application auth enforces virtual keys or OIDC sessions. In `gcp_identity` mode, every entry in `iap_access_members` must belong to an allowlisted domain; for cross-domain access, use `oidc_sso` or `local_pilot`.
- **No external VM IPs (`constraints/compute.vmExternalIpAccess`):** Cloud Run and PSA data stores have no VM external IPs. The optional test VM uses IAP SSH and Cloud NAT only.
- **Restricted Cloud Run ingress (`constraints/run.allowedIngress`):** Set `MODE="internal_vpc"` when your organization blocks `INGRESS_TRAFFIC_ALL`.
- **VPC Service Controls:** For strict perimeters, enroll the project in a VPC-SC perimeter covering `aiplatform.googleapis.com`, `modelarmor.googleapis.com`, `bigquery.googleapis.com`, `secretmanager.googleapis.com`, and `sqladmin.googleapis.com`.

## How Runtime Enforcement Works

### 5-scope micro-USD Redis Lua engine

`gateway/redis_budget.lua` executes atomically via `EVALSHA` on every request. All monetary figures use 64-bit integer micro-USD (`$1.00 = 1,000,000` micro-USD) to avoid floating-point drift.

Pre-call `CHECK_AND_RESERVE` evaluates five scopes from narrowest to broadest:

1. `user_daily` (`YYYY-MM-DD` in org reset timezone) — stops runaway agent loops before monthly quota drains
2. `user_monthly` (`YYYY-MM` in org reset timezone)
3. `team_monthly` (`YYYY-MM` in org reset timezone)
4. `bu_monthly` (`YYYY-MM` in org reset timezone)
5. `org_monthly` (`YYYY-MM` in org reset timezone)

Instead of `INCRBY`/`DECRBY` counters that leak budget when a worker crashes mid-stream, inflight reservations live in per-scope Redis Sorted Sets (`agy:inflight:<scope>:<entity_id>:<period>:z`). Each member is `<request_id>:<est_micro>` scored by expiration epoch (`now + 3600s` and `$0.25` default reservation).

Each pre-call purges expired members, sums `projected = spend + inflight + est_micro` against `limit_micro_usd + active_topup_micro_usd`, mirrors the active inflight sum to a plain string key for Control Plane `MGET` snapshots, and enforces:

- **70% (`alert_pct_1`) and 85% (`alert_pct_2`):** Request proceeds. `SET NX EX` dedup keys (`agy:alerted:*`) ensure each threshold emits one alert to Pub/Sub and Redis `agy:alerts:recent`.
- **90% (`downgrade_pct`):** When `autoDowngradeEnabled` is true, Pro and Frontier models downgrade to `gemini-4-hydrogen` (or the model's configured downgrade target) and return `X-AGY-Budget-Action: downgraded`, `X-AGY-Served-Model`, and `X-AGY-Triggered-Scope`. Economy floor models (`gemini-4-hydrogen`, `claude-haiku-5-5`) are never downgraded.
- **100% (`hard_stop_pct`):** Short-circuits before calling Vertex AI and returns HTTP 429 citing the triggered scope, utilization percentage, and `<CONTROL_PLANE_PORTAL_URL>/?mode=portal&action=topup`. Setting a monthly cap to `$0` (without checking **Uncapped**) acts as an immediate hard-stop freeze.

Post-call `SETTLE` removes the exact `<request_id>` member from all five ZSETs and increments `agy:spend:*` by actual token cost (or `0` on failure/cancellation). `HierarchicalBudgetCallback` reloads the Lua script automatically on `NOSCRIPT` errors and fails closed with HTTP 503 if Memorystore is unreachable (`BUDGET_FAIL_OPEN=false`).

### Live Redis configuration sync

When an admin updates budgets, model pricing, or guardrail settings in PostgreSQL, `BudgetEngine` (`apps/api/src/services/budgetEngine.ts`) writes them immediately to Redis:

- `agy:policy:<scope>:<entity_id>` (and `agy:policy:user_daily:<user_id>`): Limits, active temporary top-ups, and threshold percentages.
- `agy:model:<model_id>`: Per-1M token rates, long-context thresholds and multipliers, enablement flag, and `downgrade_target_model_id`.
- `agy:ops:settings`: `model_armor_mode`, `model_armor_template_id`, `auto_downgrade_enabled`, `fail_closed_on_redis_error`, `allow_phase1_static_keys`, `default_reset_timezone`, `slack_webhook_url`, and `teams_webhook_url`.
- `agy:alerts:recent` and `agy:alerts:acked`: Recent threshold alerts written by the Gateway (`LTRIM 0 199`) and operator acknowledgement state (90-day TTL).

Running Gateway workers cache `agy:model:*` and `agy:ops:settings` for 15 seconds in memory, so pricing and guardrail updates apply without restarting Cloud Run.

### Native Google GenAI callback chain and Model Armor SDP

Antigravity clients speak the native Google GenAI REST/SSE protocol (`/v1beta/models/{model}:generateContent` and `:streamGenerateContent?alt=sse`). `gateway/config.yaml` runs four callbacks in order:

1. **`callbacks.antigravity_compat` (`AntigravityCompatCallback`):**
   - Copies `User-Agent` (containing `auth_method=gateway`), `X-Goog-Api-Client`, and `X-Goog-Ext-525006001-bin` upstream so Vertex AI Data Access logs credit your Gemini Enterprise agreement.
   - Joins multi-part `systemInstruction` text while preserving binary parts, and normalizes Go `protojson` quirks for 3P partner models (stripping `propertyOrdering` and `nullable`, lowercasing schema types, converting string integers, mapping `thinkingLevel` to `thinkingBudget`, and synthesizing missing tool call IDs).
2. **`callbacks.native_model_armor` (`NativeGenAIModelArmorCallback`):**
   - LiteLLM's built-in `model_armor` guardrail does not inspect native GenAI `contents` arrays and classifies Gemini SSE streams as `OPAQUE_SSE` (failing with HTTP 500 when `default_on: true`). The built-in `gcp-model-armor-sdp` guardrail therefore stays opt-in (`default_on: false`).
   - This callback invokes regional Model Armor REST (`https://modelarmor.<location>.rep.googleapis.com/v1/...:sanitizeUserPrompt` and `:sanitizeModelResponse`) directly on native GenAI prompts and SSE chunks.
   - It fails closed with HTTP 400 on prompt injection, jailbreak, RAI, malicious URI, or unmasked SDP hits, and HTTP 503 on Model Armor API errors.
   - It masks 11 Cloud DLP InfoTypes in place and forwards sanitized snapshots to Plane B SOC audit, while `turn_off_message_logging: true` keeps prompt text out of LiteLLM logs and Cloud Trace.
3. **`callbacks.hierarchical_budget` (`HierarchicalBudgetCallback`):** Runs the Redis Lua reserve/settle cycle, injects downgrade response headers, publishes threshold alerts, and streams metadata and redacted audit rows to BigQuery asynchronously.
4. **`otel`:** Sends trace-only spans to the local `otelcol-google` sidecar for Google Cloud Trace.

#### Regional Model Armor filters and APAC endpoint mapping

`infra/scripts/bootstrap_gcp.sh` enables Prompt Injection/Jailbreak and Advanced Cloud DLP SDP in every supported region. It adds the Malicious URI filter in full-support regions (`us-central1`, `us-east1`, `us-east4`, `us-west1`, `europe-west1`, `europe-west3`, `europe-west4`, `europe-west9`, `europe-southwest1`, `us`, `eu`, `global`) and omits it in limited-support regions such as `asia-southeast1`.

Model Armor hosts APAC Regional Endpoints in `asia-southeast1` (Singapore), `asia-northeast1` (Tokyo), `asia-northeast3` (Seoul), `asia-south1` (Mumbai), and `australia-southeast2` (Melbourne). When deploying Cloud Run to APAC regions without a local Model Armor REP (`australia-southeast1`, `asia-southeast2`, `asia-east1`, `asia-east2`, `asia-northeast2`), `setup.sh`, `deploy.sh`, and `bootstrap_gcp.sh` automatically map `MODEL_ARMOR_LOCATION` to the nearest supported APAC REP unless overridden with `--model-armor-location`. See [Customer Handoff and APAC Replication](customer-handoff.md#1-apac-region-and-data-residency-matrix) for the full residency matrix.

## Related Guides

- [Getting Started](getting-started.md): Day-0 environment setup, deploy, and verify.
- [Customer Handoff and APAC Replication](customer-handoff.md): APAC residency matrix, monthly GCP cost estimate, and IT/InfoSec checklist.
- [Admin and Developer Onboarding](onboarding.md): IdP setup, Setup Wizard, and client rollout.
- [Day-2 Operations](operations.md): Budget operations, model catalog, sync jobs, and troubleshooting.
