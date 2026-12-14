# Architecture Guide

This document describes the runtime topology, atomic budget accounting engine, native Google GenAI (`v1beta`) wire-protocol pipeline, live BigQuery telemetry architecture, live IdP directory sync, and security boundaries of the Antigravity Enterprise Budget Gateway.

---

## 1. Plane Separation: Control Plane, Data Plane, and Private State

The system separates interactive administration, high-throughput LLM inference proxying, and durable state into three independent layers inside a single Google Cloud project.

```mermaid
flowchart LR
    subgraph CTRL["Control Plane (agy-control-plane & Cloud Run Jobs)"]
        UI["React 19 Admin Console, 4-Step Wizard & Dev Portal"]
        API["Fastify API, OIDC PKCE SSO, Directory Sync & Token Broker"]
        SYNCJOB["Cloud Run Job: idp-directory-sync-job (15m)"]
        RESETJOB["Cloud Run Job: bootstrap-reset-job (on-demand)"]
        SCHED["Cloud Scheduler (every 15m)"]
        UI --> API
        SCHED --> SYNCJOB
    end

    subgraph DATA["Data Plane (agy-litellm-gateway)"]
        PROXY["LiteLLM OSS Proxy (UID 65532, 3600s Timeout)"]
        CB1["1. AntigravityCompatCallback"]
        CB2["2. NativeGenAIModelArmorCallback"]
        CB3["3. HierarchicalBudgetCallback"]
        OTEL["4. OTel Collector Sidecar (127.0.0.1:4318)"]
        PROXY --> CB1 --> CB2 --> CB3
        PROXY -->|"OTLP Loopback"| OTEL
    end

    subgraph STATE["Private VPC State (Private IP Only)"]
        SQL["Cloud SQL PostgreSQL 16 (litellm + agy_control_plane)"]
        REDIS["Memorystore Redis 7.2 (TLS + AUTH)"]
        SM["Secret Manager + Cloud KMS CMEK"]
    end

    subgraph IDP["External Identity & Directory APIs"]
        GCI["Google Cloud Identity Groups API v1"]
        ENTRA["Microsoft Entra ID OIDC + Graph API v1.0"]
        GOIDC["Generic OIDC (Okta / Ping / Keycloak)"]
    end

    subgraph EXT["Google Cloud Managed Services"]
        MA["Model Armor Regional REST"]
        VTX["Vertex AI Model Garden"]
        BQ1["BigQuery: ag_finops"]
        BQ2["BigQuery: ag_audit_prompts (CMEK)"]
        BQ3["Optional BigQuery Cloud Billing Export"]
        PS["Pub/Sub: agy-budget-alerts + DLQ"]
        TR["Cloud Trace"]
    end

    API <--> SQL
    API <--> REDIS
    API <-->|"Groups API / OIDC"| GCI
    API <-->|"OIDC PKCE / Graph"| ENTRA
    API <-->|"OIDC PKCE / Claims"| GOIDC
    API -->|"POST /key/generate, /key/delete"| PROXY
    API -->|"REST v2 Queries (bigqueryTelemetry.ts)"| BQ1
    API -. "Optional SOC Viewer" .-> BQ2
    API -. "Optional Reconciliation" .-> BQ3
    SYNCJOB <--> SQL
    SYNCJOB <--> REDIS
    SYNCJOB <-->|"Live Directory Sync"| GCI
    SYNCJOB <-->|"Live Directory Sync"| ENTRA
    SYNCJOB -->|"POST /key/delete"| PROXY
    RESETJOB <--> SQL
    RESETJOB <--> REDIS

    PROXY <--> SQL
    PROXY -. "Secret Mounts" .-> SM
    CB2 <--> MA
    CB3 <-->|"Atomic Lua"| REDIS
    PROXY -->|"ADC (gateway-sa)"| VTX
    CB3 --> BQ1
    CB3 --> BQ2
    CB3 --> PS
    OTEL --> TR
```

### Component Specifications

| Layer | Cloud Run / GCP Resource | Runtime Spec | Network & Timeout Posture |
| :--- | :--- | :--- | :--- |
| **Data Plane** | `agy-litellm-gateway-<env>` | `4 vCPU`, `8 GiB` RAM, `min=1`, `max=20`, `cpu_idle = false`, nonroot UID `65532` (built from `ghcr.io/berriai/litellm:main-stable`) + `otelcol-google:0.166.0` sidecar (`1 vCPU`, `512 MiB`) | `timeout = 3600s` (matches long agentic SSE turns); Direct VPC Egress `PRIVATE_RANGES_ONLY` |
| **Control Plane** | `agy-control-plane-<env>` | `2 vCPU`, `2 GiB` RAM, `min=1`, `max=5`, nonroot UID `1000` (`node:24-slim`), serves Fastify API (`/api/*`, `/healthz`, `/health`), OIDC Auth Code + PKCE SSO, live IdP directory sync, BigQuery telemetry reader, and compiled React SPA (`/`) | `timeout = 300s`; Direct VPC Egress `ALL_TRAFFIC` (reaches internal Gateway via Private Google Access and external OIDC / Microsoft Graph / Cloud Identity / BigQuery REST via Cloud NAT / PGA) |
| **Relational State** | `agy-budget-pg-<env>` | Cloud SQL PostgreSQL 16 (`ENTERPRISE`), two databases: `litellm` (virtual keys) and `agy_control_plane` (hierarchy, policies, IdP config & group mappings, onboarding state, top-ups, catalog, audit metadata) | `ipv4_enabled = false`, PSA peered, `ssl_mode = ENCRYPTED_ONLY`, automated backups + PITR |
| **Real-Time Budget State** | `agy-budget-redis-<env>` | Memorystore for Redis `7.2` (`BASIC` 1 GiB pilot / `STANDARD_HA` 4 GiB prod) | `PRIVATE_SERVICE_ACCESS`, `auth_enabled = true`, `transit_encryption_mode = SERVER_AUTHENTICATION` |
| **Directory Sync** | `agy-idp-directory-sync-<env>` + `agy-idp-directory-sync-job-<env>` | Cloud Scheduler (`*/15 * * * *` UTC, `attempt_deadline = 180s`, `retry_count = 3`). In `multi_device` mode (all 3 auth modes) or whenever IAP is enabled, triggers Cloud Run v2 Job `agy-idp-directory-sync-job-<env>` (`1 vCPU`, `1 GiB`, `node apps/api/dist/idpSyncJob.js`) via `oauth_token`; in `internal_vpc` without IAP, invokes `POST /api/v1/identity/sync` directly via OIDC token | Uses `agy-idp-sync-sa-<env>` for invocation; the Job runs as `agy-control-plane-sa-<env>` over VPC `ALL_TRAFFIC`, mounting `GCP_DIRECTORY_CUSTOMER_ID`, `OIDC_CLIENT_SECRET`, and `BOOTSTRAP_ADMIN_EMAIL` |
| **Bootstrap Reset Job** | `agy-bootstrap-reset-job-<env>` | On-demand Cloud Run v2 Job (`1 vCPU`, `1 GiB`, `300s` timeout, `max_retries = 0`, `node apps/api/dist/bootstrapResetJob.js`) | Runs as `agy-control-plane-sa-<env>` over VPC `ALL_TRAFFIC`; resets only `agy_control_plane` tables and scoped `agy:*` Redis keys |

### Schema, Seeding (`SEED_MODE`), and Startup Lifecycle

- **Gateway (`gateway/entrypoint.sh`):** Builds `DATABASE_URL` from `PG*` environment variables, writes the Memorystore TLS CA certificate to `/tmp/redis-ca.pem` (`0600`), runs a single-process Prisma schema pre-flight (`litellm --config /app/config.yaml --skip_server_startup`) to prevent multi-worker race conditions, then launches `litellm` with `LITELLM_WORKERS` (default `2`).
- **Control Plane (`apps/api/src/server.ts`):** Acquires a PostgreSQL bootstrap lock (`withBootstrapLock`), executes idempotent DDL matching [`db/schema.sql`](../db/schema.sql), executes seeding based on `SEED_MODE`, syncs `GATEWAY_PUBLIC_HOST`, `CONTROL_PLANE_HOST`, and initial `BQ_BILLING_EXPORT_TABLE` into `ops_settings` when `SYNC_PUBLIC_HOSTS_FROM_ENV=true`, loads `gateway/redis_budget.lua` into Redis, syncs all `agy:policy:*` hashes alongside live model pricing/downgrade metadata and Ops Guardrails into Memorystore Redis, and warms current-period spend counters from SQL.
- **Database Seeding Modes (`SEED_MODE`):**
  - `bootstrap` *(default in production Cloud Run and `deploy.sh`)*: Executes `bootstrapProductionData` (`apps/api/src/db/bootstrap.ts`). Loads declarative starter config from `BOOTSTRAP_CONFIG_JSON` (injected by Terraform from `bootstrap_config_file`, default [`config/starter-bootstrap.json`](../config/starter-bootstrap.json), or one of the 4 customer IdP templates `config/starter-bootstrap.*.example.json`), falling back to `BOOTSTRAP_CONFIG_PATH` or the built-in neutral default. Seeds the 11-model latest-generation Vertex AI catalog (4 first-party Gemini 4 models enabled: `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`; 7 latest 3P partner models disabled until enabled in Vertex AI Model Garden), automatically prunes deprecated built-in legacy rows (`gemini-2.5-flash`, `gemini-2.5-pro`, `gemini-3.1-flash-lite`, `gemini-3.1-pro-preview`, `gemini-3.8-flash`, `gpt-6-2-astra`) while preserving custom admin-added models, migrates legacy policy downgrade targets to `gemini-4-hydrogen`, and initializes clean `ops_settings`, `idp_config` (merging `starter.idp` with `IDP_PROVIDER`, `GCP_DIRECTORY_CUSTOMER_ID`, `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`), starter Org -> BUs -> Teams with policies, `starter.roleMappings`, `initialAdmins` + `BOOTSTRAP_ADMIN_EMAIL` as active `org_admin` (hashing `BOOTSTRAP_ADMIN_PASSWORD` with `scrypt` if unset), and `onboarding_state` (`completed: false`, `currentStep: 1`). Guarantees `$0` mock spend and zero synthetic users, events, alerts, or top-ups.
  - `demo` *(default in local `NODE_ENV=development`, e.g., `pnpm dev`)*: Runs `seedIfEmpty` (`apps/api/src/db/seed.ts`) to populate synthetic evaluation organizations, users, spend history, alerts, and traces in local SQLite alongside `ENABLE_GATEWAY_SIMULATOR=true` (always `false` on Cloud Run).
  - `none`: Initializes schema tables only without inserting starter or demo rows.

### Ingress (`access_mode`) and Authentication (`auth_mode`) Topologies

1. **`multi_device` + `gcp_identity` (Cloud Run Built-in IAP + Google Cloud Identity Groups API):**
   - Both Cloud Run services use `INGRESS_TRAFFIC_ALL` and deterministic `https://<service>-<project_number>.<region>.run.app` URLs (or custom domains via `gateway_public_url` / `control_plane_public_url`).
   - Control Plane enables `iap_enabled = true`, `invoker_iam_disabled = false`, and `TRUST_IAP_HEADERS=true`. Only principals granted `roles/iap.httpsResourceAccessor` (`iap_access_members`, plus `user:<admin_user_email>` when set) can reach the UI or API. Local password routes (`/api/v1/auth/login`, `/api/v1/auth/register`) return `HTTP 403` (`SELF_SERVE_DISABLED`).
   - On first IAP sign-in for a user not yet in `users`, `tryAutoProvisionIapUser` (`apps/api/src/routes/context.ts`) queries Cloud Identity `groups/-/memberships:searchDirectGroups` live and auto-provisions the user into their highest-priority mapped BU/Team/Role. Unmapped users follow `idp_config.unmappedUserPolicy` (`deny` -> `HTTP 403` `UNMAPPED_IDP_GROUP`, or `jit_default_team` -> self-enroll via `POST /api/v1/portal/self-enroll`).
   - Gateway sets `invoker_iam_disabled = true` (zero `allUsers` IAM bindings; compatible with Domain Restricted Sharing org policies) and authenticates every inference request with revocable LiteLLM virtual keys (`Authorization: Bearer sk-...`).

2. **`multi_device` + `oidc_sso` (Browser OIDC Authorization Code + PKCE SSO):**
   - Control Plane sets `enable_control_plane_iap = false`, `iap_enabled = false`, `invoker_iam_disabled = true` (zero `allUsers` IAM bindings), and `TRUST_IAP_HEADERS=false`. Works across any email domain or corporate IdP (`entra_id`, `generic_oidc` for Okta/Ping/Keycloak, or `gcp_cloud_identity` Google OAuth2) without IAP domain constraints.
   - Public `/api/v1/auth/register` is blocked (`HTTP 403` `SELF_SERVE_DISABLED`). Browser users click Enterprise SSO (`GET /api/v1/auth/oidc/start` -> IdP Auth Code + PKCE `S256` -> `GET /api/v1/auth/oidc/callback`), which cryptographically verifies the `id_token` against `jwks_uri`, reconciles mapped groups (from ID token claim -> `/userinfo` fallback -> Cloud Identity `lookupUserGroups`), applies `unmappedUserPolicy`, and issues an HS256-signed 12-hour `agy_session` cookie.
   - Day-0 bootstrap admin authenticates once using `agy-bootstrap-admin-password-<env>` via `POST /api/v1/auth/login` to complete the 4-Step Setup Wizard, then retires local password login on Step 4 (`retireBootstrapAdmin: true` -> `bootstrapAdminRetired: true`, causing `POST /api/v1/auth/login` to return `HTTP 403` `BOOTSTRAP_ADMIN_RETIRED`).

3. **`multi_device` + `local_pilot` (No-IdP Standalone Mode; backwards-compatible alias `self_serve`):**
   - Control Plane disables IAP (`invoker_iam_disabled = true`, zero `allUsers` IAM bindings), serves the Sign-In / Registration SPA at `/`, and enforces signed HTTP-only `agy_session` cookies (`scrypt` passwords, 12h TTL) across all protected `/api/v1/*` routes (`HTTP 401` when unauthenticated).
   - Developer self-registration (`POST /api/v1/auth/register`) requires `onboardingCompleted === true`, `activeProvider` in `standalone_local` / `self_serve`, and `idp_config.allowLocalSelfRegistration === true`, plus optional `SELF_SERVE_ALLOWED_DOMAINS` and constant-time `SELF_SERVE_INVITE_CODE` checks.

4. **`internal_vpc` (Private Corporate ALB):**
   - Both Cloud Run services enforce `INGRESS_TRAFFIC_INTERNAL_ONLY` (compatible with `gcp_identity`, `oidc_sso`, or `local_pilot`).
   - `modules/networking` provisions a Regional Internal HTTPS ALB (`INTERNAL_MANAGED`), `/23` `REGIONAL_MANAGED_PROXY` subnet, Serverless NEGs for both services, a `MODERN` SSL policy (`min_tls_version = TLS_1_2`), and host/path routing:
     - `/v1beta/`, `/v1beta1/`, `/v1beta:`, `/v1/`, `/models`, `/chat/`, `/key/`, `/v1internal:` (plus `/health/` on the dedicated gateway host matcher) -> `agy-gateway-backend-<env>`
     - `/api/`, `/healthz`, `/` -> `agy-control-plane-backend-<env>`
   - Corporate clients reach the private ALB IP over Cloud VPN or Cloud Interconnect using internal PKI TLS and Private Cloud DNS (`corp.internal` or corporate domain).

---

## 2. Atomic 5-Scope Micro-USD Redis Lua Budget Engine

Budget enforcement executes inside a single atomic Redis Lua script ([`gateway/redis_budget.lua`](../gateway/redis_budget.lua)) invoked via `EVALSHA` on every pre-call and post-call lifecycle event.

### Micro-USD Representation & Scope Order

All limits, top-ups, reservations, and charges are stored as 64-bit integer **micro-USD** (`$1.00 = 1,000,000` micro-USD) to prevent IEEE-754 rounding drift. Every request is checked sequentially from narrowest to broadest scope:

1. `user_daily` (`YYYY-MM-DD` UTC) — runaway agent loop guardrail
2. `user_monthly` (`YYYY-MM` UTC)
3. `team_monthly` (`YYYY-MM` UTC)
4. `bu_monthly` (`YYYY-MM` UTC)
5. `org_monthly` (`YYYY-MM` UTC)

If any scope reaches its hard-stop threshold, evaluation short-circuits immediately and returns `BLOCK`.

### Redis Key Schema

| Key Pattern | Redis Type | TTL | Purpose |
| :--- | :--- | :--- | :--- |
| `agy:policy:<policy_scope>:<entity_id>` | Hash | Persistent (synced by Control Plane) | Stores `limit_micro_usd`, `topup_micro_usd`, `topup_expires_epoch`, `alert1_pct`, `alert2_pct`, `downgrade_pct`, `hard_stop_pct`. `<policy_scope>` is `org`, `bu`, `team`, `user` (monthly policies), or `user_daily` (daily user guardrail). |
| `agy:spend:<scope>:<entity_id>:<period>` | String (Int) | `172800s` (48h daily) / `3888000s` (45d monthly) | Authoritative settled spend in micro-USD for `<scope>` in `user_daily`, `user_monthly`, `team_monthly`, `bu_monthly`, `org_monthly`. |
| `agy:inflight:<scope>:<entity_id>:<period>:z` | Sorted Set (ZSET) | `reservation_ttl + 300s` (default `3900s`) | Per-request inflight reservations. Members are `<request_id>:<est_micro>`, scored by `now_epoch + reservation_ttl_seconds`. |
| `agy:inflight:<scope>:<entity_id>:<period>` | String (Int) | `reservation_ttl + 300s` (`3900s` on `SETTLE`) | Mirrored sum of active ZSET reservations so Control Plane `MGET` snapshots observe live inflight spend without `WRONGTYPE` errors. |
| `agy:alerted:<scope>:<entity_id>:<period>:<pct>` | String (`"1"`) | `3888000s` (45d) | `SET NX EX` deduplication marker ensuring each threshold fires at most once per scope and period. |
| `agy:model:<model_id>` & Ops Guardrails Redis hash | Hash | Persistent (synced on startup & Control Plane writes; 15s gateway cache) | Propagates Model Catalog pricing, long-context rules, downgrade targets, and Ops Guardrails (`autoDowngradeEnabled`, `modelArmorMode`, `failClosedOnRedisError`, webhook URLs) from Control Plane CRUD (`POST`/`PATCH`/`DELETE /api/v1/models`, `PUT /api/v1/ops/settings`) directly to running LiteLLM gateway workers without redeployment. |

### Expiring ZSET Reservations & Idempotent Settlement

Simple counter increments (`INCRBY` / `DECRBY`) leak budget whenever a worker crashes or a client drops mid-stream, and extending a shared key's TTL keeps leaked values alive indefinitely. To avoid both defects:

1. **Pre-Call (`CHECK_AND_RESERVE`):**
   - For each of the 5 scopes, the Lua script purges expired members (`ZREMRANGEBYSCORE zset_key -inf now_sec`), sums active reservations, and computes:
     `projected = spend + inflight + est_micro`
     `pct = floor((projected * 100) / effective_limit)`
     where `effective_limit = limit_micro_usd + active_topup_micro_usd` (ignoring `topup_micro_usd` once `now_sec > topup_expires_epoch`).
   - Default pre-call reservation is `$0.25` (`BUDGET_EST_RESERVATION_MICRO_USD=250000`) with a `3600s` TTL (`BUDGET_RESERVATION_TTL_SEC=3600`) aligned to the Cloud Run streaming timeout.
   - If the request is admitted (`ALLOW` or `DOWNGRADE`), the script atomically adds `<request_id>:<est_micro>` to all 5 scope ZSETs and updates the string mirror keys.

2. **Post-Call (`SETTLE`):**
   - On completion (`async_log_success_event`), actual micro-USD cost is computed from reported tokens and added to all 5 `agy:spend:*` keys via `INCRBY`, while the exact `<request_id>:<est_micro>` member is removed via `ZREM`.
   - On upstream failure or cancellation (`async_post_call_failure_hook` and `async_log_failure_event`), `SETTLE` runs with `actual_micro_usd = 0` to release the reservation immediately.
   - A per-request `_settled` flag in request metadata guarantees `_settle_once()` executes at most once across all hooks.

3. **Script, Config & Failover Resilience:**
   - `HierarchicalBudgetCallback._eval_lua()` detects Redis `NOSCRIPT` errors (for example, after a Memorystore failover or `SCRIPT FLUSH`), reloads `redis_budget.lua` under an asyncio lock, and retries once automatically.
   - On reconnect, the Control Plane `BudgetEngine.handleRedisReady()` reloads the Lua script, re-syncs every `agy:policy:*` hash, model pricing/downgrade configuration, and Ops Guardrails from Cloud SQL, and warms current-period spend counters.
   - Gateway workers refresh live model pricing, downgrade mappings, and Ops Guardrails from Memorystore Redis with a short in-memory cache and fall back cleanly to compiled defaults in [`gateway/callbacks.py`](../gateway/callbacks.py) if a key is absent.

### Progressive Threshold Actions

| Threshold (Default) | Policy Field | Action Taken by Gateway | Downstream Signal |
| :--- | :--- | :--- | :--- |
| **70%** | `alert_pct_1` | Request proceeds (`ALLOW`) | Deduplicated `BUDGET_THRESHOLD_CROSSED` JSON published to Pub/Sub `agy-budget-alerts-<env>` |
| **85%** | `alert_pct_2` | Request proceeds (`ALLOW`) | Deduplicated Pub/Sub alert (warning escalation) |
| **90%** | `downgrade_pct` | When `autoDowngradeEnabled` is true, rewrites `data["model"]` to `gemini-4-hydrogen` for eligible Pro and Frontier models (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`, `claude-sonnet-5-5`, `claude-opus-5-5`, `claude-fable-5-2`, `gpt-6.2-sol`, `gpt-6.3-astra`, and `grok-4.7`) or custom Redis-synced `downgradeTargetModelId`. Economy floor models (`gemini-4-hydrogen`, `claude-haiku-5-5`) are not downgraded. | Response headers: `X-AGY-Budget-Action: downgraded`, `X-AGY-Served-Model: gemini-4-hydrogen`, `X-AGY-Triggered-Scope` + deduplicated Pub/Sub alert |
| **100%** | `hard_stop_pct` | Blocks request before calling Vertex AI; writes `BLOCK` row (`http_status = 429`) to `ag_finops` | `HTTP 429` error body citing triggered scope, percent used, and `<CONTROL_PLANE_PORTAL_URL>/topup` link + deduplicated Pub/Sub alert |

### Cost Accounting Formula & Model Catalog Matrix

Both [`gateway/callbacks.py`](../gateway/callbacks.py) and [`packages/shared/src/pricing.ts`](../packages/shared/src/pricing.ts) compute identical integer micro-USD charges (with live overrides propagated from PostgreSQL `model_catalog` through Memorystore Redis):

- Token extraction supports OpenAI `usage`, native GenAI camelCase `usageMetadata`, snake_case `usage_metadata`, and stream-captured usage from the final Gemini SSE frame.
- `billable_input = max(input_tokens - cached_tokens, 0)`
- Long-context multiplier: Configured per model via `longContextThreshold` and `longContextMultiplier` (`1.0x` across the full 1M context window for Gemini 4 and Claude Sonnet/Opus/Fable; `5.0x` above `100,000` tokens for `claude-haiku-5-5`; `2.0x` above `272,000` tokens for `gpt-6.2-sol` and `gpt-6.3-astra`; `2.0x` above `200,000` tokens for `grok-4.7`).
- `micro_usd = round(billable_input * in_rate * mult + cached_tokens * cache_rate + (output_tokens + thinking_tokens) * out_rate * mult)` where rates are USD per 1M tokens.

| Model ID | Provider | Tier | Input / 1M | Output & Thinking / 1M | Cached / 1M | Long Context | 90% Downgrade Target |
| :--- | :--- | :--- | ---: | ---: | ---: | :--- | :--- |
| `gemini-4-hydrogen` | `google` | `flash` | `$1.50` | `$7.50` | `$0.075` | 1M (`1.0x`) | `null` *(Economy floor)* |
| `gemini-4-neon` | `google` | `pro` | `$3.00` | `$15.00` | `$0.15` | 1M (`1.0x`) | `gemini-4-hydrogen` |
| `gemini-4-carbon` | `google` | `frontier` | `$4.00` | `$20.00` | `$0.20` | 1M (`1.0x`) | `gemini-4-hydrogen` |
| `gemini-4-argon` | `google` | `frontier` | `$4.00` | `$20.00` | `$0.20` | 1M (`1.0x`) | `gemini-4-hydrogen` |
| `claude-haiku-5-5` | `anthropic` | `flash_lite` | `$0.10` | `$0.50` | `$0.01` | `>100K` (`5.0x`) | `null` *(Economy floor)* |
| `claude-sonnet-5-5` | `anthropic` | `pro` | `$2.00` | `$10.00` | `$0.10` | 1M (`1.0x`) | `gemini-4-hydrogen` |
| `claude-opus-5-5` | `anthropic` | `frontier` | `$4.00` | `$20.00` | `$0.20` | 1M (`1.0x`) | `gemini-4-hydrogen` |
| `claude-fable-5-2` | `anthropic` | `frontier` | `$8.00` | `$40.00` | `$0.20` | 1M (`1.0x`) | `gemini-4-hydrogen` |
| `gpt-6.2-sol` | `openai` | `pro` | `$2.00` | `$10.00` | `$0.10` | `>272K` (`2.0x`) | `gemini-4-hydrogen` |
| `gpt-6.3-astra` | `openai` | `frontier` | `$8.00` | `$40.00` | `$0.40` | `>272K` (`2.0x`) | `gemini-4-hydrogen` |
| `grok-4.7` | `xai` | `pro` | `$2.00` | `$6.00` | `$0.50` | `>200K` (`2.0x`) | `gemini-4-hydrogen` |

### Fail-Closed Posture

- **Data Plane:** `BUDGET_FAIL_OPEN` is pinned to `"false"` in Terraform. If Memorystore Redis cannot be reached during `CHECK_AND_RESERVE`, the gateway rejects the request with `HTTP 503` (`Enterprise AI budget service temporarily unavailable (fail-closed)`) rather than allowing unbounded spend.
- **Control Plane:** `GET /healthz`, `GET /health`, and `GET /api/v1/health` actively ping PostgreSQL and Redis (2s timeout each) and verify `policiesSynced === true`. When `failClosedOnRedisError` is enabled and Redis is unavailable or unsynced, health checks return `HTTP 503` (`status: "degraded"`). Healthy responses also expose `authMode`, `seedMode`, and `telemetrySource` (`"bigquery"` or `"sql"`).

---

## 3. Native Google GenAI (`v1beta`) Wire-Protocol Pipeline

All Antigravity clients (App, CLI, VS Code, Visual Studio, JetBrains, and Zed ACP) communicate with the gateway over the native Google GenAI REST/SSE protocol (`/v1beta/models/{model}:generateContent` and `/v1beta/models/{model}:streamGenerateContent?alt=sse`).

[`gateway/config.yaml`](../gateway/config.yaml) registers four callbacks in execution order:

```yaml
litellm_settings:
  drop_params: true
  modify_params: true
  set_verbose: false
  callbacks:
    - callbacks.antigravity_compat
    - callbacks.native_model_armor
    - callbacks.hierarchical_budget
    - otel
  turn_off_message_logging: true
```

### 1. `AntigravityCompatCallback`

Handles client attribution and schema compatibility before guardrails or upstream routing run:

- **Gemini Enterprise Billing Attribution:** Copies incoming `User-Agent` (containing `auth_method=gateway`), `X-Goog-Api-Client`, and `X-Goog-Ext-525006001-bin` into `data["extra_headers"]` so Vertex AI Data Access audit logs credit usage against the customer's Gemini Enterprise agreement.
- **System Instruction Normalization:** Joins multi-part text segments in `systemInstruction.parts` with `\n` while preserving non-text parts (`inlineData`, `fileData`).
- **3P Model Garden `protojson` Normalization:** For non-Gemini models (Claude, OpenAI), Antigravity's Go `protojson` serializer emits constructs that strict 3P APIs reject. The callback recursively:
  - Strips Gemini-only schema keys (`propertyOrdering`, `nullable`).
  - Lowercases `type` enums (`"OBJECT"` -> `"object"`, `"STRING"` -> `"string"`).
  - Converts string-encoded integer bounds (`minItems`, `maxItems`, `minLength`, `maxLength`, `minProperties`, `maxProperties`, `minimum`, `maximum`) to JSON integers.
  - Translates `generationConfig.thinkingConfig.thinkingLevel` (`XHIGH`/`HIGH`/`MEDIUM`/`LOW`/`MINIMAL`) into `thinkingBudget` (`32768`/`16384`/`8192`/`2048`/`1024`, defaulting to `4096`).
  - Synthesizes deterministic `call_<tool_name>_<index>` IDs when tool calls or responses omit IDs (supporting both GenAI `functionCall`/`functionResponse` and OpenAI `tool_calls`/`tool` messages).
- **Model Aliases & Backwards Compatibility:** `router_settings.model_group_alias` in [`gateway/config.yaml`](../gateway/config.yaml) maps Gemini 4 effort suffixes (`-low`, `-medium`, `-high`, `-xhigh`) across `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, and `gemini-4-argon`, plus silent backwards-compatible aliases (`gemini-3.8-flash*`, `gemini-3.1-flash-lite*`, `gemini-2.5-flash*` -> `gemini-4-hydrogen`; `gemini-3.1-pro-preview*`, `gemini-2.5-pro*` -> `gemini-4-neon`) so existing client profiles keep functioning during transitions.
- **Live LLM Test Console (`POST /api/v1/models/:modelId/test`):** Admin-gated endpoint (`org_admin` or `bu_admin`) that dispatches a prompt from **Model Catalog & Pricing** through the live LiteLLM Gateway (`executionMode: "live_gateway"`) to Vertex AI Model Garden, returning `ok`, `servedModel`, live `responseText`, `budgetAction`, `modelArmorVerdict`, `usage` (tokens and estimated USD), and `latencyMs` without requiring a developer CLI. (In local `SEED_MODE=demo`, runs in `executionMode: "local_dev"` against the built-in simulator.)

### 2. `NativeGenAIModelArmorCallback`

> **Design Note:** LiteLLM's built-in `model_armor` guardrail does not inspect native Google GenAI `contents` arrays on `pre_call` and classifies raw Gemini SSE streams as `OPAQUE_SSE`, failing closed with `HTTP 500` when `default_on: true`. For that reason, built-in `gcp-model-armor-sdp` is kept opt-in (`default_on: false`) for OpenAI/Anthropic routes, while `NativeGenAIModelArmorCallback` handles all native Google GenAI requests directly.

- **Pre-Call Prompt Inspection (`async_pre_call_hook`):** Extracts text parts from `systemInstruction` and `contents`, then calls the regional Model Armor REST API (`https://modelarmor.<location>.rep.googleapis.com/v1/projects/<project>/locations/<location>/templates/<template>:sanitizeUserPrompt`) using Cloud Run ADC.
- **Post-Call & Streaming Response Inspection:**
  - Non-streaming responses pass through `async_post_call_success_hook` -> `:sanitizeModelResponse`.
  - Streaming SSE responses pass through `async_post_call_streaming_iterator_hook`, which buffers bytes into complete SSE events delimited by blank lines, parses each `data:` JSON frame, captures `usageMetadata` for accurate billing, sanitizes `candidates[*].content.parts[*].text` in-place via `:sanitizeModelResponse`, and yields re-serialized SSE frames without buffering the full turn.
- **Verdict Handling:**
  - `BLOCKED`: Any non-SDP filter match (prompt injection, jailbreak, RAI, malicious URI) or unmasked SDP inspection hit raises `HTTP 400`.
  - `MASKED`: Cloud DLP Advanced SDP replaces sensitive strings (SSN, credit card, email, phone, GCP credentials/API keys, auth tokens, encryption keys, IBAN, passport, street address) with their infoType label in-place.
  - `PASS`: No filters matched.
  - **Fail-Closed API Errors:** If Model Armor is unreachable or returns an error (`MODEL_ARMOR_FAIL_ON_ERROR=true`), the gateway aborts with `HTTP 503`.
- **Audit Hand-Off:** Stores only the verdict (`PASS`/`MASKED`/`BLOCKED`) and SDP-sanitized prompt/response snapshots in request metadata (`_agy_model_armor`) so Plane B SOC audit stays populated even though `turn_off_message_logging: true` prevents raw payloads from reaching LiteLLM logs or Cloud Trace.

### 3. `HierarchicalBudgetCallback`

Executes the Redis Lua `CHECK_AND_RESERVE` pre-call hook, attaches `X-AGY-*` headers in `async_post_call_response_headers_hook` when downgraded, settles actual token spend in `async_log_success_event` (or releases reservations on failure), and writes isolated non-blocking BigQuery rows to Plane A (`ag_finops`) and Plane B (`ag_audit_prompts`).

### 4. `otel` Sidecar Export

Exports OpenTelemetry trace spans over loopback OTLP/HTTP (`http://127.0.0.1:4318`) to the `otelcol-google` sidecar, which batches and forwards trace-only telemetry to **Google Cloud Trace**. Because `turn_off_message_logging: true` is set, prompt and completion text never enters Cloud Trace.

---

## 4. Live BigQuery Telemetry (`bigqueryTelemetry.ts`)

In Cloud Run deployments, [`apps/api/src/services/bigqueryTelemetry.ts`](../apps/api/src/services/bigqueryTelemetry.ts) (`BigQueryTelemetryService`) reads live gateway telemetry directly via BigQuery REST API v2 without adding SDK bloat:

- **Token Management & SQL Safety:** Fetches GCE Metadata Server OAuth2 tokens as `agy-control-plane-sa-<env>`, caches them for 45 minutes, retries once on `HTTP 401`, validates all table FQNs against `isValidBigQueryTableFqn` (`project.dataset.table`), and passes every query filter via `parameterMode: "NAMED"` typed parameters (`STRING`, `INT64`, `TIMESTAMP`, `DATE`).
- **Plane A FinOps (`BQ_FINOPS_TABLE`):** When configured (`<project>.ag_finops.inference_usage_events`), drives:
  - `GET /api/v1/overview`: 14-day daily spend series (`getDailySpendSeries`) and monthly model mix (`getModelSpendBreakdown`).
  - `GET /api/v1/hierarchy`: scope spend rollups (`getScopeSpendSummary`) merged via `Math.max` with PostgreSQL aggregates and live Memorystore Redis spend/inflight counters (`buildHierarchyTree`).
  - `GET /api/v1/logs/finops`: filterable FinOps event ledger (`listFinOpsEvents`).
- **Plane B SOC Audit (`BQ_SOC_AUDIT_TABLE`):** Configured when `enable_console_soc_audit_viewer = true` (`<project>.ag_audit_prompts.prompt_audit_events`). Drives `GET /api/v1/logs/soc` (`listSocAuditEvents`) for `org_admin` and `bu_admin` roles only. When `enable_console_soc_audit_viewer = false`, `BQ_SOC_AUDIT_TABLE` is unset and `agy-control-plane-sa-<env>` receives zero BigQuery or KMS access to Plane B.
- **Optional Cloud Billing Reconciliation (`BQ_BILLING_EXPORT_TABLE`):** Configured at deploy time via `--bq-billing-export-table` / `bq_billing_export_table` or updated in Step 2 of the Admin Onboarding Wizard (`ops_settings.bqBillingExportTable`). Queries net Vertex AI spend (`service.description LIKE '%Vertex AI%'`) over the last 7 days (`getBillingReconciliation`) and validates read access via `testTableAccess` (`POST /api/v1/onboarding/test-billing`). When unconfigured, `/api/v1/overview` reports `reconciliationStatus: "NOT_CONFIGURED"` and `gcpBilledNetUsd: null` rather than fabricating reconciliation drift.
- **BigQuery -> Cloud Trace Deep Linking (`GET /api/v1/logs/traces/:traceId`):** When `BQ_FINOPS_TABLE` is enabled, querying any live `traceId` from FinOps or SOC logs reads matching BigQuery event metadata (`source: "bigquery"`), reconstructs request timing details, and returns a validated `cloudTraceUrl` deep link into Google Cloud Trace Explorer for that project and trace ID so operators can jump directly to full OTLP spans from the `otelcol-google` sidecar. (In local `SEED_MODE=demo`, returns `source: "sql"` from SQLite simulator spans.)
- **Runtime Introspection:** Both `GET /api/v1/health` and `GET /api/v1/ops/capabilities` report `telemetrySource: "bigquery"` when `BQ_FINOPS_TABLE` is active (falling back to `"sql"` in local SQLite/Docker development).

---

## 5. Live IdP Directory Sync (`idpDirectorySync.ts` & `idpAdapter.ts`)

[`apps/api/src/services/idpDirectorySync.ts`](../apps/api/src/services/idpDirectorySync.ts) (`IdpDirectorySyncService`) implements pluggable real directory synchronization using Node 24 built-in `fetch` (no external SDK dependencies) and is invoked by Step 1 (`POST /api/v1/onboarding/test-idp`), `GET /api/v1/identity/discover-groups`, Step 4 (`POST /api/v1/onboarding/sync-idp-users`), `POST /api/v1/identity/sync`, and the 15-minute `agy-idp-directory-sync-job-<env>` (`apps/api/src/idpSyncJob.ts`):

| Provider (`activeProvider`) | Sync Mode (`IdpSyncMode`) | Auth Mechanism & Endpoints | Live Provisioning & Auto-Offboarding (`autoOffboardEnabled`) |
| :--- | :--- | :--- | :--- |
| **`gcp_cloud_identity`** | `directory_api_live` (or `jit_claims_only` until Groups Reader is assigned) | Keyless GCE Metadata OAuth2 token (`https://www.googleapis.com/auth/cloud-identity.groups.readonly`, 45m cache) as `agy-control-plane-sa-<env>`. Calls `cloudidentity.googleapis.com/v1/groups`, `groups:lookup`, `<group>/memberships?view=FULL`, and `groups/-/memberships:searchDirectGroups`. | Creates active users for all mapped group members with default personal budget policies synced to Redis; updates team/BU/role when group priority changes; marks active `gcp_cloud_identity` users absent from all mapped groups (when `groupsDiscovered > 0`) as `offboarded` and deletes all LiteLLM keys immediately (skipping `BOOTSTRAP_ADMIN_EMAIL`). |
| **`entra_id`** | `directory_api_live` (or `jit_claims_only` if secret/permissions missing) | OAuth2 `client_credentials` at `https://login.microsoftonline.com/<tenantId>/oauth2/v2.0/token` (scope `https://graph.microsoft.com/.default`, 45m cache) using `OIDC_CLIENT_SECRET` (`agy-oidc-client-secret-<env>`). Calls `graph.microsoft.com/v1.0/groups` and `/groups/<id>/transitiveMembers/microsoft.graph.user`. | Resolves transitive nested security groups; offboards users with `accountEnabled === false` (`idp_sync_account_disabled`) or absent from all mapped groups (`idp_sync_removed_from_mapped_groups`) and immediately deletes all LiteLLM virtual keys (skipping `BOOTSTRAP_ADMIN_EMAIL`). |
| **`generic_oidc`** | `jit_claims_only` | No standard directory listing API; groups are read live on SSO login from `oidcGroupsClaim` (default `"groups"`) in the verified ID token or `/userinfo` endpoint. | Reconciles team/BU/role on every OIDC SSO sign-in; 15-minute sync still enforces local revocation for any `suspended` or `offboarded` accounts. |
| **`standalone_local`** / **`self_serve`** | `standalone_local` | Users managed directly in PostgreSQL (`users` table). | 15-minute sync enforces local revocation for `suspended` or `offboarded` accounts. |

---

## 6. Security & IAM Model

### Authentication Architecture

| Surface | Auth Mechanism | Identity Binding & Enforcement |
| :--- | :--- | :--- |
| **Control Plane UI & API (`auth_mode = gcp_identity`)** | Cloud Run Built-in IAP (Google SSO) + keyless Cloud Identity `searchDirectGroups` | Google IAP validates principals holding `roles/iap.httpsResourceAccessor` and injects verified `X-Goog-Authenticated-User-Email` and `X-Goog-Authenticated-User-Id` headers (`TRUST_IAP_HEADERS=true`). First-time users are auto-provisioned if a live Cloud Identity group matches `idp_group_mappings`; unmapped users follow `unmappedUserPolicy` (`deny` -> `HTTP 403` `UNMAPPED_IDP_GROUP`, or `jit_default_team` -> `POST /api/v1/portal/self-enroll` strictly bound to the IAP email header). Password routes (`/api/v1/auth/login`, `/api/v1/auth/register`) return `HTTP 403` (`SELF_SERVE_DISABLED`). |
| **Control Plane UI & API (`auth_mode = oidc_sso`)** | Browser OIDC Authorization Code + PKCE (`S256`) -> signed `agy_session` cookie | `GET /api/v1/auth/oidc/start` validates `<issuer>/.well-known/openid-configuration` (SSRF guard `isSafeHttpsIssuerUrl`), sets HS256-signed `agy_oidc_state` (`HttpOnly; SameSite=Lax; Secure`, 10m TTL), and redirects to `authorization_endpoint` with `code_challenge_method=S256`. `GET /api/v1/auth/oidc/callback` performs timing-safe `state`/`nonce` validation, exchanges `code` + `code_verifier` (+ `OIDC_CLIENT_SECRET`), verifies `id_token` cryptographically against `jwks_uri`, checks `email_verified` (+ `hd` for Google), resolves groups + `unmappedUserPolicy`, and issues an HS256-signed 12-hour `agy_session` cookie. Public `/api/v1/auth/register` returns `HTTP 403` (`SELF_SERVE_DISABLED`). Day-0 bootstrap admin password login (`POST /api/v1/auth/login`) returns `HTTP 403` (`BOOTSTRAP_ADMIN_RETIRED`) once `bootstrapAdminRetired: true` is set on Step 4. |
| **Control Plane UI & API (`auth_mode = local_pilot` / `self_serve`)** | Signed HTTP-only `agy_session` cookie + `scrypt` passwords | Login (`POST /api/v1/auth/login`) and optional registration (`POST /api/v1/auth/register`) verify or store `scrypt` hashes (`N=16384, r=8, p=1`, 16-byte random salt, 64-byte derived key, constant-time `crypto.timingSafeEqual`) and issue an HS256-signed `agy_session` cookie (`HttpOnly; SameSite=Lax; Secure`, 12-hour TTL, signed by `SESSION_SECRET` >= 16 chars). Registration requires `onboardingCompleted === true` and `allowLocalSelfRegistration === true`, plus optional `SELF_SERVE_ALLOWED_DOMAINS` and constant-time `SELF_SERVE_INVITE_CODE` checks. Public `GET /api/v1/auth/teams` exposes only active team/BU names and IDs. Logout (`POST /api/v1/auth/logout`) clears the cookie immediately. |
| **Control Plane API (Strict OIDC)** | Bearer OIDC JWT (`OIDC_ENFORCE=true`) | Verifies JWT signatures against remote JWKS via `jose` using HTTPS-only, non-private discovery URLs (`isSafeHttpsIssuerUrl`). Validates `issuer`, `audience`, and for Google Cloud Identity checks `email_verified === true` and hosted domain (`hd`). Matches immutable `(idp_provider, idp_subject)` before mutable email. Allowlisted `OIDC_ALLOWED_SERVICE_ACCOUNTS` (including `agy-idp-sync-sa-<env>`) receive `org_admin` scope. |
| **Control Plane RBAC (`getRequiredRolesForRoute`)** | Enforced across `gcp_identity`, `oidc_sso`, `local_pilot`, `self_serve`, and `OIDC_ENFORCE=true` | `org_admin` only: `/api/v1/onboarding/*` mutations and full `/status`. `org_admin` or `bu_admin`: `GET /api/v1/logs/soc`, `/api/v1/identity*` (including `GET /api/v1/identity/discover-groups`), mutations on `/api/v1/hierarchy`, `/api/v1/models` (including `POST /api/v1/models/:modelId/test` and `DELETE /api/v1/models/:modelId`), `/api/v1/ops`, and `POST /api/v1/topups/emergency`. `team_manager`+: `PUT /api/v1/budgets/*` and `POST /api/v1/topups/:id/decide`. `finops_viewer`+: `POST /api/v1/logs/alerts/:alertId/ack`. `developer`: personal Developer Portal (`/api/v1/portal/*`) and scoped top-up requests (`POST /api/v1/topups`). |
| **LiteLLM Gateway Inference (Phase 1)** | Personal Virtual Key (`Authorization: Bearer sk-...`) | Expiring key (default 30 days) minted via LiteLLM `/key/generate` and recorded by key hash (`litellm_key_hash`, or SHA-256 in local mode) in `issued_keys`. Key metadata carries `org_id`, `bu_id`, `team_id`, `user_id`, and `user_email`. Immediately revocable via `/key/delete`. |
| **LiteLLM Gateway Inference (Phase 2)** | OIDC PKCE Loopback Helper (`127.0.0.1:8787`) | Runs Authorization Code + PKCE in the OS browser against Entra ID, Google Cloud Identity, or Generic OIDC, and exchanges the JWT at `POST /api/v1/auth/exchange` for a **4-hour RAM-only ephemeral key** (`auth_phase = phase2_broker`). Never writes keys to disk; invalidates cache immediately on `HTTP 401`; enforces loopback `Host` allowlist (DNS rebinding guard), `Origin`/`Sec-Fetch-Site` CSRF blocking, and path-traversal rejection. |
| **Control Plane -> Gateway Internal Calls** | LiteLLM Master Key + optional Cloud Run IAM | Uses `Authorization: Bearer <LITELLM_MASTER_KEY>` from Secret Manager. When `LITELLM_IAM_AUDIENCE` is set (`internal_vpc` with `argolis_require_invoker_iam = true`), attaches a cached 45-minute GCE Metadata OIDC token in `X-Serverless-Authorization`. |

### Least-Privilege Service Accounts

All workloads run under dedicated, non-default service accounts created in `infra/terraform/modules/security/main.tf` and `infra/scripts/deploy.sh`:

| Service Account | Project-Level Roles | Resource-Scoped & External Grants | Secret Access (`roles/secretmanager.secretAccessor`) |
| :--- | :--- | :--- | :--- |
| `agy-gateway-sa-<env>` | `roles/aiplatform.user`, `roles/modelarmor.user`, `roles/cloudsql.client`, `roles/cloudtrace.agent`, `roles/logging.logWriter` | BigQuery `WRITER` on `ag_finops` and `ag_audit_prompts` only; Pub/Sub `roles/pubsub.publisher` on `agy-budget-alerts-<env>` only | `agy-litellm-master-key-<env>`, `agy-litellm-salt-key-<env>`, `agy-pg-password-<env>`, `agy-redis-auth-<env>`, `agy-otel-config-<env>` |
| `agy-control-plane-sa-<env>` | `roles/cloudsql.client`, `roles/logging.logWriter`, `roles/bigquery.jobUser` | BigQuery `READER` on `ag_finops`; optional BigQuery `READER` on `ag_audit_prompts` + KMS `roles/cloudkms.cryptoKeyDecrypter` on `agy-soc-prompt-audit-key` when `enable_console_soc_audit_viewer = true`; Pub/Sub `roles/pubsub.publisher` on `agy-budget-alerts-<env>`; `roles/run.invoker` on Gateway; optional Google Admin **Groups Reader** role for live Cloud Identity sync | `agy-litellm-master-key-<env>`, `agy-pg-password-<env>`, `agy-oidc-client-secret-<env>`, `agy-session-secret-<env>`, `agy-bootstrap-admin-password-<env>`, `agy-self-serve-invite-code-<env>`, `agy-redis-auth-<env>` |
| `agy-idp-sync-sa-<env>` | `roles/logging.logWriter` | `roles/run.invoker` on `agy-idp-directory-sync-job-<env>` (when provisioned) and Control Plane; `roles/iap.httpsResourceAccessor` when IAP enabled; Cloud Scheduler service agent (and optional `admin_user_email`) granted `roles/iam.serviceAccountTokenCreator` on this SA | None |
| `agy-cloudbuild-sa-<env>` | `roles/cloudbuild.builds.builder`, `roles/artifactregistry.writer`, `roles/logging.logWriter`, `roles/storage.objectUser` | Used only during remote container builds in `deploy.sh` | None |
| `agy-test-vm-sa-<env>` *(optional)* | `roles/logging.logWriter`, `roles/monitoring.metricWriter` | `roles/run.invoker` on Gateway and Control Plane (created only when `enable_test_vm = true`) | None |

Google-managed service agents receive scoped bindings:
- `service-<PROJECT_NUMBER>@gcp-sa-iap.iam.gserviceaccount.com`: `roles/run.invoker` on Control Plane when `enable_control_plane_iap = true`.
- `service-<PROJECT_NUMBER>@gcp-sa-modelarmor.iam.gserviceaccount.com`: `roles/dlp.reader` and `roles/dlp.user` for Advanced SDP de-identification.
- BigQuery default encryption SA (`data.google_bigquery_default_service_account`): `roles/cloudkms.cryptoKeyEncrypterDecrypter` on `agy-soc-prompt-audit-key`.
- Pub/Sub service agent: `roles/pubsub.publisher` on `agy-budget-alerts-dlq-<env>` and `roles/pubsub.subscriber` on `agy-budget-alerts-sub-<env>`.

### Secrets, Encryption, and Private Networking

- **Secret Manager:** Seven base secret shells (`agy-litellm-master-key-<env>`, `agy-litellm-salt-key-<env>`, `agy-pg-password-<env>`, `agy-oidc-client-secret-<env>`, `agy-session-secret-<env>`, `agy-bootstrap-admin-password-<env>`, `agy-self-serve-invite-code-<env>`) are seeded out-of-band by `bootstrap_gcp.sh` so plaintext credentials never appear in Terraform HCL, `terraform.tfvars`, or logs. Two runtime secrets (`agy-redis-auth-<env>`, `agy-otel-config-<env>`) are provisioned by Terraform and mounted into Cloud Run via `secret_key_ref` / secret volumes. In production, store Terraform state in a CMEK-encrypted GCS bucket.
- **Cloud KMS CMEK:** Key ring `agy-governance-kr-<env>` and crypto key `agy-soc-prompt-audit-key` rotate automatically every **90 days** (`7776000s`) and encrypt the entire `ag_audit_prompts` BigQuery dataset and table.
- **Private VPC & PSA:** Cloud SQL and Memorystore Redis sit exclusively on a `/16` Private Service Access range (`agy-psa-range-<env>`) peered to `agy-gateway-vpc-<env>` with no public IP addresses. Both require TLS (`PGSSLMODE=require` / `ENCRYPTED_ONLY` for Postgres; `SERVER_AUTHENTICATION` CA-verified TLS + AUTH for Redis).

### Split-Plane BigQuery Isolation

FinOps analysts and SOC investigators are separated at the dataset, encryption, retention, and IAM layers:

| Attribute | Plane A: `ag_finops.inference_usage_events` | Plane B: `ag_audit_prompts.prompt_audit_events` |
| :--- | :--- | :--- |
| **Contents** | Metadata only: `event_ts`, `request_id`, `trace_id`, `org_id`, `bu_id`, `team_id`, `user_id`, `user_email`, `client_surface`, `requested_model`, `served_model`, `budget_action`, `triggered_scope`, token counts (`input`, `cached_input`, `output`, `thinking`), `estimated_usd`, `latency_ms`, `http_status` | Audit payload: `event_ts`, `request_id`, `trace_id`, `user_email`, `bu_id`, `team_id`, `served_model`, `model_armor_verdict` (`PASS`/`MASKED`/`BLOCKED`), `redacted_prompt_json`, `redacted_response_text`, `client_ip_hash` |
| **Raw Prompts / Code** | Never stored | Never stored raw; written **only** after Model Armor SDP sanitization |
| **Encryption** | Google-managed | Cloud KMS CMEK (`agy-soc-prompt-audit-key`, 90-day rotation) |
| **Partitioning & Clustering** | Daily `DATE(event_ts)`; clustered by `org_id, bu_id, team_id, served_model` | Daily `DATE(event_ts)`; clustered by `bu_id, user_email, model_armor_verdict` |
| **Retention** | Indefinite (supports annual FinOps / chargeback reporting) | Auto-expiring partition TTL (`prompt_audit_retention_days`, default `90` days in prod, `30` days in pilot) |
| **IAM Access** | `OWNER`: `projectOwners`; `WRITER`: `gateway_sa`; `READER`: `control_plane_sa`, `finops_viewer_group_email`, optional `admin_user_email` (supports BU Row-Level Security) | `OWNER`: `projectOwners`; `WRITER`: `gateway_sa`; `READER`: `soc_audit_group_email`, optional `admin_user_email`, and `control_plane_sa` **only** when `enable_console_soc_audit_viewer = true` (set `false` to isolate `control_plane_sa` completely) |

---

## Related Guides

- [Repository Overview](../README.md)
- [Admin Onboarding Guide](admin-onboarding.md)
- [Deployment Guide](deployment-guide.md)
- [Developer Onboarding Guide](developer-onboarding.md)
- [Operations Runbook](operations-runbook.md)
