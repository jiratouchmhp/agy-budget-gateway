# Antigravity Enterprise Budget Gateway

Enterprise FinOps, identity, and inline security gateway for running **Google Antigravity** (CLI, Desktop App, VS Code, Visual Studio, JetBrains, and Zed) against **Vertex AI Model Garden** on Google Cloud.

## Capabilities

This repository deploys a self-hosted governance gateway on Google Cloud for per-developer USD budgets, enterprise IdP authentication with live directory sync, and inline prompt DLP without commercial gateway licenses or IDE client modifications:

- **Hierarchical 5-Scope USD Budgets & Live Redis Config Propagation:** Enforces atomic micro-USD limits (`$1.00 = 1,000,000` micro-USD) in Memorystore Redis across `user_daily -> user_monthly -> team_monthly -> bu_monthly -> org_monthly`. Threshold checks publish deduplicated Pub/Sub alerts at `70%`, `85%`, `90%`, and `100%`, downgrade Pro and Frontier requests (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`, and 3P partner models) to `gemini-4-hydrogen` at `90%`, and reject requests with `HTTP 429` plus a Top-Up link at `100%`. Control Plane updates to model pricing, downgrade targets, and Ops Guardrails (`PUT /api/v1/ops/settings`) propagate live into Redis so running gateway revisions pick up changes without a container redeploy. If Redis is unreachable, the gateway fails closed with `HTTP 503`.
- **LiteLLM OSS Data Plane & Live LLM Test Console:** Builds from `ghcr.io/berriai/litellm:main-stable` (nonroot UID `65532`) and pins immutable `@sha256:` Artifact Registry digests on Cloud Run with a `3600s` streaming timeout. Ships with an 11-model latest-generation catalog (4 first-party **Gemini 4** models enabled by default plus 7 latest 3P partner models across Anthropic, OpenAI, and xAI ready for 1-click toggle). Custom callbacks preserve Gemini Enterprise attribution headers (`User-Agent`, `X-Goog-Api-Client`, `X-Goog-Ext-525006001-bin`) and normalize Go `protojson` schemas over the native Google GenAI (`v1beta`) wire protocol. Admins can probe any enabled model directly from **Model Catalog & Pricing** via the Live LLM Test Console (`POST /api/v1/models/:modelId/test`), executing live Vertex AI calls through the gateway (`executionMode: "live_gateway"`).
- **3-Topology Authentication & Live IdP Directory Sync:** Supports `--auth-mode gcp_identity` (Cloud Run built-in IAP + keyless Google Cloud Identity Groups API sync), `--auth-mode oidc_sso` (browser OIDC Authorization Code + PKCE for Microsoft Entra ID with Microsoft Graph sync, Okta/Ping/Keycloak Generic OIDC, or Google OAuth2), and `--auth-mode local_pilot` (No-IdP Standalone local email/password with signed `agy_session` cookies; backwards-compatible alias `self_serve`) with zero `allUsers` IAM bindings. Production deployments default to zero-mock `SEED_MODE=bootstrap` using declarative starter templates under `config/` and a 4-step Admin Onboarding Wizard (`/api/v1/onboarding/*`). Developers mint expiring personal virtual keys (Phase 1) or run an OIDC PKCE loopback helper on `127.0.0.1:8787` holding 4-hour ephemeral keys in RAM only (Phase 2). Cloud Scheduler reconciles directory memberships and offboarding every 15 minutes.
- **Inline Model Armor SDP, Live BigQuery Telemetry & Cloud Trace Deep Linking:** Scans native Google GenAI prompts and Server-Sent Events (SSE) streams fail-closed through regional **Google Cloud Model Armor** with Advanced Cloud DLP de-identification. Cost and token metadata write to `ag_finops` (FinOps IAM), while SDP-redacted prompts and responses write to CMEK-encrypted `ag_audit_prompts` (SOC IAM). The Control Plane (`apps/api/src/services/bigqueryTelemetry.ts`) queries live BigQuery `ag_finops`, optional `ag_audit_prompts` (controlled by `enable_console_soc_audit_viewer`), and optional Cloud Billing export (`BQ_BILLING_EXPORT_TABLE`) over BigQuery REST v2. Selecting any event row calls `GET /api/v1/logs/traces/:traceId`, returning `source: "bigquery"` telemetry and a direct `cloudTraceUrl` link into Google Cloud Trace Explorer. Raw message logging to Cloud Trace is disabled.

## Architecture Overview

The stack supports two GCP ingress profiles controlled by `access_mode` (**`multi_device`** vs. **`internal_vpc`**) and three Control Plane authentication topologies controlled by `auth_mode` (**`gcp_identity`**, **`oidc_sso`**, and **`local_pilot`**).

```mermaid
flowchart TD
    subgraph DEV["Developer Workstations (macOS, Windows, Linux)"]
        AGY["Antigravity CLI, Desktop App, VS Code, Visual Studio, JetBrains/Zed ACP"]
        HELPER["Optional Phase 2 Loopback Helper (127.0.0.1:8787)"]
        AGY -. "Phase 2 OIDC PKCE" .-> HELPER
    end

    subgraph IDP["Enterprise IdP & Directory APIs"]
        GCI["Google Cloud Identity (IAP + Groups API v1)"]
        ENTRA["Microsoft Entra ID (OIDC PKCE + Graph API v1.0)"]
        GOIDC["Generic OIDC (Okta / Ping / Keycloak)"]
    end

    HELPER -. "OIDC Auth Code + PKCE" .-> GCI
    HELPER -. "OIDC Auth Code + PKCE" .-> ENTRA
    HELPER -. "OIDC Auth Code + PKCE" .-> GOIDC

    subgraph GCP["Google Cloud Project"]
        subgraph EDGE["Ingress & Auth Topologies"]
            IAP["gcp_identity: Cloud Run Built-in IAP"]
            OIDCGATE["oidc_sso: Direct Cloud Run HTTPS + OIDC Auth Code PKCE"]
            LOCALGATE["local_pilot: Direct Cloud Run HTTPS + Signed Session Cookie"]
            DIRECT["multi_device Gateway: Direct Cloud Run HTTPS"]
            ALB["internal_vpc: Regional Internal HTTPS ALB + Private DNS"]
        end

        subgraph RUN["Cloud Run Services & Jobs"]
            CP["Control Plane (agy-control-plane: Fastify API + React UI)"]
            GW["Data Plane (agy-litellm-gateway: LiteLLM OSS + OTel Sidecar)"]
            JOBS["Cloud Run Jobs: idp-directory-sync-job (15m) & bootstrap-reset-job"]
            SCHED["Cloud Scheduler (every 15m)"]
            SCHED --> JOBS
        end

        subgraph STATE["Private VPC State (PSA Peered, Private IP Only)"]
            REDIS["Memorystore Redis 7.2 (TLS + AUTH, Atomic Lua)"]
            PG["Cloud SQL PostgreSQL 16 (litellm + agy_control_plane)"]
            SM["Secret Manager (7 Base + 2 Runtime) & Cloud KMS CMEK (90d)"]
        end

        subgraph UP["Inline Security & Model Inference"]
            MA["Google Cloud Model Armor (Regional SDP + PI/Jailbreak)"]
            MG["Vertex AI Model Garden (1P Gemini 4 + 3P Partner Models)"]
        end

        subgraph OBS["Live Split-Plane BigQuery & Observability"]
            BQ_FIN["BigQuery: ag_finops (Metadata Only)"]
            BQ_SOC["BigQuery: ag_audit_prompts (CMEK, SDP-Redacted)"]
            BQ_BILL["Optional BigQuery Cloud Billing Export"]
            TRACE["Cloud Trace (OTLP Spans, No Prompt Bodies)"]
            PUBSUB["Pub/Sub: agy-budget-alerts + DLQ"]
        end

        AGY -->|"Google SSO (gcp_identity)"| IAP
        AGY -->|"Browser OIDC PKCE (oidc_sso)"| OIDCGATE
        AGY -->|"Local Sign In (local_pilot)"| LOCALGATE
        AGY -->|"HTTPS + Virtual Key"| DIRECT
        HELPER -->|"HTTPS + 4h Ephemeral Key"| DIRECT
        AGY -->|"Corporate VPN / Interconnect"| ALB
        HELPER -->|"Corporate VPN / Interconnect"| ALB

        IAP --> CP
        OIDCGATE --> CP
        LOCALGATE --> CP
        DIRECT --> GW
        ALB -->|"/api/*, /"| CP
        ALB -->|"/v1beta/*, /v1/*"| GW

        CP <-->|"Groups API v1"| GCI
        CP <-->|"OIDC + Graph v1.0"| ENTRA
        CP <-->|"OIDC + Claims"| GOIDC
        CP <--> PG
        CP <-->|"Policies, Pricing & Guardrails"| REDIS
        CP -->|"Mint / Revoke Keys"| GW
        CP -->|"Live Telemetry Queries"| BQ_FIN
        CP -. "Optional SOC Viewer" .-> BQ_SOC
        CP -. "Optional Reconciliation" .-> BQ_BILL
        JOBS <--> PG
        JOBS <-->|"Live Directory Sync"| GCI
        JOBS <-->|"Live Directory Sync"| ENTRA
        JOBS -->|"Revoke Offboarded Keys"| GW

        GW <-->|"5-Scope Atomic Lua"| REDIS
        GW <--> PG
        GW -. "Secrets" .-> SM
        GW <-->|"Pre/Post & SSE SDP"| MA
        GW -->|"ADC (gateway-sa)"| MG

        GW -->|"Metadata"| BQ_FIN
        GW -->|"Redacted Audit"| BQ_SOC
        GW -->|"70/85/90/100% Alerts"| PUBSUB
        GW --> TRACE
    end
```

## Supported Model Catalog (December 2026)

Production deployments (`SEED_MODE=bootstrap`) initialize an 11-model latest-generation catalog. All 4 first-party **Gemini 4** models start enabled; the 7 latest 3P partner models ship with standard December 2026 rates and start disabled until enabled in Vertex AI Model Garden and toggled on in **Model Catalog & Pricing** (and uncommented in [`gateway/config.yaml`](gateway/config.yaml)). Deprecated legacy rows (`gemini-2.5-*`, `gemini-3.1-*`, `gemini-3.8-flash`, `gpt-6-2-astra`) are pruned automatically on startup while keeping transparent backwards-compatible router aliases in LiteLLM.

| Model ID | Display Name | Provider | Tier | Input / 1M | Output & Thinking / 1M | Cached Input / 1M | Long Context Rule | 90% Downgrade Target | Default Enabled |
| :--- | :--- | :--- | :--- | ---: | ---: | ---: | :--- | :--- | :---: |
| `gemini-4-hydrogen` | Gemini 4 Hydrogen | `google` | `flash` | `$1.50` | `$7.50` | `$0.075` | 1M ctx (`1.0x`) | `null` *(Economy floor)* | `true` |
| `gemini-4-neon` | Gemini 4 Neon | `google` | `pro` | `$3.00` | `$15.00` | `$0.15` | 1M ctx (`1.0x`) | `gemini-4-hydrogen` | `true` |
| `gemini-4-carbon` | Gemini 4 Carbon | `google` | `frontier` | `$4.00` | `$20.00` | `$0.20` | 1M ctx (`1.0x`) | `gemini-4-hydrogen` | `true` |
| `gemini-4-argon` | Gemini 4 Argon | `google` | `frontier` | `$4.00` | `$20.00` | `$0.20` | 1M ctx (`1.0x`) | `gemini-4-hydrogen` | `true` |
| `claude-haiku-5-5` | Claude Haiku 5.5 | `anthropic` | `flash_lite` | `$0.10` | `$0.50` | `$0.01` | `>100K` (`5.0x`) | `null` *(Economy floor)* | `false` |
| `claude-sonnet-5-5` | Claude Sonnet 5.5 | `anthropic` | `pro` | `$2.00` | `$10.00` | `$0.10` | 1M ctx (`1.0x`) | `gemini-4-hydrogen` | `false` |
| `claude-opus-5-5` | Claude Opus 5.5 | `anthropic` | `frontier` | `$4.00` | `$20.00` | `$0.20` | 1M ctx (`1.0x`) | `gemini-4-hydrogen` | `false` |
| `claude-fable-5-2` | Claude Fable 5.2 | `anthropic` | `frontier` | `$8.00` | `$40.00` | `$0.20` | 1M ctx (`1.0x`) | `gemini-4-hydrogen` | `false` |
| `gpt-6.2-sol` | GPT-6.2 Sol | `openai` | `pro` | `$2.00` | `$10.00` | `$0.10` | `>272K` (`2.0x`) | `gemini-4-hydrogen` | `false` |
| `gpt-6.3-astra` | GPT-6.3 Astra | `openai` | `frontier` | `$8.00` | `$40.00` | `$0.40` | `>272K` (`2.0x`) | `gemini-4-hydrogen` | `false` |
| `grok-4.7` | Grok 4.7 | `xai` | `pro` | `$2.00` | `$6.00` | `$0.50` | `>200K` (`2.0x`) | `gemini-4-hydrogen` | `false` |

## Authentication Topologies

All GCP deployments default to `SEED_MODE=bootstrap` (`$0` mock spend), live BigQuery telemetry, and zero `allUsers` IAM bindings. Choose the authentication topology (`--auth-mode` / `auth_mode`) that matches your identity stack:

| Topology (`auth_mode`) | Supported IdPs (`idp_provider`) | Browser Sign-In Mechanism | Live Directory Sync | Day-0 Bootstrap Admin Handoff | Best Fit |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`gcp_identity`** *(default)* | Google Cloud Identity / Workspace (`gcp_cloud_identity`) | Cloud Run built-in IAP (`roles/iap.httpsResourceAccessor`); zero password login screen | Keyless Cloud Identity Groups API v1 (`cloudidentity.googleapis.com/v1`) via `agy-control-plane-sa-<env>` with Google Admin **Groups Reader** role (`--gcp-customer-id C0xxxxxxx`) | **Zero temporary password.** Admin opens the IAP-protected URL signed in as `admin_user_email` and enters Step 1 directly. Password routes return `HTTP 403`. | Organizations standardized on Google Workspace or Cloud Identity |
| **`oidc_sso`** | Microsoft Entra ID (`entra_id`), Generic OIDC such as Okta / Ping / Keycloak (`generic_oidc`), or Google OAuth2 (`gcp_cloud_identity`) | Browser OIDC Authorization Code + PKCE (`S256`) via `GET /api/v1/auth/oidc/start` and `/api/v1/auth/oidc/callback`; issues signed `agy_session` cookie (12h TTL); public `/api/v1/auth/register` blocked (`HTTP 403`) | Entra ID: live Microsoft Graph API (`GroupMember.Read.All` + `User.Read.All` via `agy-oidc-client-secret-<env>`). Generic OIDC: live JIT group claims (`oidcGroupsClaim`, default `groups`, with `/userinfo` fallback). | One-time setup password from Secret Manager (`agy-bootstrap-admin-password-<env>`) unlocks Steps 1–4. On Step 4 (`retireBootstrapAdmin: true`), `bootstrapAdminRetired` is set to `true` and `POST /api/v1/auth/login` permanently rejects local passwords with `HTTP 403` (`BOOTSTRAP_ADMIN_RETIRED`). | Enterprises using Entra ID, Okta, Ping, Keycloak, or cross-domain OIDC without IAP |
| **`local_pilot`** *(alias: `self_serve`)* | No-IdP Standalone (`standalone_local`, legacy alias `self_serve`) | Signed HTTP-only `agy_session` cookie (`scrypt` passwords, 12h TTL) with optional self-registration (`allowLocalSelfRegistration`, `--allowed-domains`, `--require-invite-code`) | None (`standalone_local`); admins provision users in Step 4 or enable gated self-registration | Setup admin signs in with `agy-bootstrap-admin-password-<env>`, completes Steps 1–4, and optionally sets a permanent local admin password (`newAdminPassword`) on Step 4. | Rapid evaluations, partner sandboxes, or teams without external IdP integration |

**Ingress Profiles (`access_mode`):**
- **`multi_device` (default):** Direct Cloud Run HTTPS with Google-managed TLS for macOS, Windows, and Linux laptops (zero jump VM, zero Internal ALB, zero custom CA cert). Compatible with `gcp_identity`, `oidc_sso`, and `local_pilot`.
- **`internal_vpc`:** `INGRESS_TRAFFIC_INTERNAL_ONLY` on both Cloud Run services behind a Regional Internal HTTPS ALB + corporate PKI TLS + Private Cloud DNS (`corp.internal`). Compatible with `gcp_identity`, `oidc_sso`, and `local_pilot`.
- **Local Evaluation (`pnpm dev` / Docker):** Localhost (`:5173` UI, `:8080` API, optional `:4000` LiteLLM) using `AUTH_MODE=dev_open` and `SEED_MODE=demo` (SQLite synthetic dataset + local SSE simulator).

### Day-0 Bootstrap Admin Handoff

- **In `gcp_identity` (IAP) mode:** No temporary password is used or needed. `bootstrapProductionData` provisions `BOOTSTRAP_ADMIN_EMAIL` (`admin_user_email`) as an active `org_admin`. Opening `admin_console_url` authenticates through Google IAP and launches the 4-Step Setup Wizard directly. Local password login (`POST /api/v1/auth/login`) is disabled (`HTTP 403`).
- **In `oidc_sso` mode:** `infra/scripts/bootstrap_gcp.sh` generates a random Day-0 password stored only in Secret Manager (`agy-bootstrap-admin-password-<env>`, never printed to stdout). The platform admin retrieves it once via `gcloud secrets versions access`, completes Steps 1–4 (connecting Entra ID, Okta, or Google OAuth2 and syncing mapped groups), and checks **Retire Bootstrap Admin** on Step 4 (`POST /api/v1/onboarding/complete` with `retireBootstrapAdmin: true`). Once retired, local password login is permanently blocked (`HTTP 403` `BOOTSTRAP_ADMIN_RETIRED`) and all sign-ins flow exclusively through Enterprise OIDC SSO.
- **In `local_pilot` mode:** The platform admin retrieves `agy-bootstrap-admin-password-<env>` from Secret Manager, completes Steps 1–4, optionally configures developer self-registration (`allowLocalSelfRegistration`, `--allowed-domains`, `--require-invite-code`), and sets a permanent local admin password (`newAdminPassword`) on Step 4.

## Repository Structure

```text
agy-budget-gateway/
├── README.md                                            # Overview, 3-topology auth matrix, quickstarts & doc index
├── Makefile                                             # Shortcuts: setup, dev, build, test, docker-up, gcp-bootstrap, tf-apply
├── docker-compose.yml                                   # Local container stack (PostgreSQL 16, Redis 7, LiteLLM, Control Plane)
├── config/
│   ├── starter-bootstrap.json                           # Neutral Day-1 starter org/BU/team hierarchy & default policies ($0 mock)
│   ├── starter-bootstrap.gcp-identity.example.json      # Google Cloud Identity / Workspace starter template + group mappings
│   ├── starter-bootstrap.entra-id.example.json          # Microsoft Entra ID starter template + security group GUID mappings
│   ├── starter-bootstrap.oidc.example.json              # Generic OIDC (Okta / Ping / Keycloak) starter template + claim mappings
│   └── starter-bootstrap.standalone.example.json        # No-IdP Standalone Local starter template (local_pilot)
├── docs/
│   ├── admin-onboarding.md                              # Day-0/Day-1 starter templates, IdP grants, 4-step wizard, RBAC & reset job
│   ├── architecture.md                                  # System design, 3 auth topologies, Redis Lua engine, live directory sync & IAM
│   ├── deployment-guide.md                              # GCP rollout (multi_device, internal_vpc, 3 auth modes, sizing, verification)
│   ├── developer-onboarding.md                          # Laptop setup (IAP, OIDC SSO & local_pilot), IDE surfaces & MDM rollout
│   └── operations-runbook.md                            # Day-2 budgets, top-ups, reconciliation, IdP sync/offboarding & triage
├── gateway/                                             # Data Plane: LiteLLM OSS Dockerfile, config.yaml, callbacks.py, redis_budget.lua
├── apps/
│   ├── api/                                             # Control Plane: Fastify API, OIDC PKCE SSO, live IdP sync, BigQuery telemetry & Jobs
│   └── web/                                             # Admin Console, 4-Step Onboarding Wizard & Developer Portal (React 19 + Vite)
├── packages/shared/                                     # Shared TypeScript domain types, Zod schemas & canonical pricing math
├── client/
│   ├── setup/                                           # Workstation setup scripts (setup_laptop_unix.sh, setup_laptop_windows.ps1)
│   ├── mdm/                                             # Managed workstation templates (admin_settings.phase1.json, phase2.json)
│   └── loopback_helper/                                 # Phase 2 OIDC PKCE loopback proxy (127.0.0.1:8787) + unit tests
├── db/
│   ├── schema.sql                                       # Cloud SQL PostgreSQL 16 Control Plane schema reference
│   └── bigquery_views.sql                               # Split-plane BigQuery DDL, monthly rollup & billing reconciliation views
├── infra/
│   ├── scripts/                                         # deploy.sh (unified deployer), bootstrap_gcp.sh, deploy_argolis.sh, destroy_argolis.sh
│   └── terraform/                                       # Modular Terraform (networking, security, data, observability, cloud_run, test_vm)
└── scripts/                                             # Verification suites (verify_multi_device_gateway.sh, verify_gateway.sh, verify_argolis_agy_cli.sh)
```

## Quickstart

### 1. Local Evaluation (`SEED_MODE=demo`)

Requires Node.js `>= 24.0.0` (built-in `node:sqlite`) and `pnpm >= 10.0.0`.

```bash
pnpm install
pnpm dev
```

In `NODE_ENV=development`, the Control Plane API (`http://localhost:8080`) defaults to `SEED_MODE=demo` and `AUTH_MODE=dev_open`, loading a synthetic SQLite ledger, a local SSE gateway simulator (`/gateway/v1beta/...`), and the React Ops Console + Developer Portal (`http://localhost:5173`). To run the full local container stack with PostgreSQL 16, Redis 7, and LiteLLM OSS, run `docker compose up --build`. Run tests with `make test`.

### 2. Day-0 Google Cloud Deployment (`SEED_MODE=bootstrap`)

Requires `gcloud` (logged in with ADC), `terraform >= 1.7.0`, `python3 >= 3.10`, and `openssl`. Container images build remotely via Cloud Build; no local Docker daemon is needed.

First, pick and customize one of the 5 starter templates under `config/` (or keep the default [`config/starter-bootstrap.json`](config/starter-bootstrap.json)):
- [`config/starter-bootstrap.gcp-identity.example.json`](config/starter-bootstrap.gcp-identity.example.json) — Google Cloud Identity / Workspace
- [`config/starter-bootstrap.entra-id.example.json`](config/starter-bootstrap.entra-id.example.json) — Microsoft Entra ID
- [`config/starter-bootstrap.oidc.example.json`](config/starter-bootstrap.oidc.example.json) — Generic OIDC (Okta / Ping / Keycloak)
- [`config/starter-bootstrap.standalone.example.json`](config/starter-bootstrap.standalone.example.json) — No-IdP Standalone Local
- [`config/starter-bootstrap.json`](config/starter-bootstrap.json) — Neutral default starter

**Option A — Google Cloud Identity SSO via Cloud Run IAP (`--auth-mode gcp_identity`):**

```bash
cp config/starter-bootstrap.gcp-identity.example.json /tmp/my-bootstrap.json
# Edit org, teams, gcpDomain, gcpCustomerId, and roleMappings in /tmp/my-bootstrap.json

bash infra/scripts/deploy.sh \
  --project <PROJECT_ID> \
  --region us-central1 \
  --env pilot \
  --mode multi_device \
  --auth-mode gcp_identity \
  --gcp-customer-id C0xxxxxxx \
  --bootstrap-config /tmp/my-bootstrap.json \
  --iap-members "user:admin@your-company.com,domain:your-company.com" \
  --yes
```

**Option B — Enterprise OIDC Auth Code + PKCE (`--auth-mode oidc_sso`, Entra ID / Okta / Google OAuth2):**

```bash
cp config/starter-bootstrap.entra-id.example.json /tmp/my-bootstrap.json
# Or copy config/starter-bootstrap.oidc.example.json for Okta / Ping / Keycloak

export OIDC_ISSUER_URL="https://login.microsoftonline.com/<TENANT_ID>/v2.0"
export OIDC_CLIENT_ID="<APP_CLIENT_ID>"

bash infra/scripts/deploy.sh \
  --project <PROJECT_ID> \
  --region us-central1 \
  --env pilot \
  --mode multi_device \
  --auth-mode oidc_sso \
  --bootstrap-config /tmp/my-bootstrap.json \
  --yes
```

**Option C — No-IdP Standalone Local Pilot (`--auth-mode local_pilot`):**

```bash
cp config/starter-bootstrap.standalone.example.json /tmp/my-bootstrap.json

bash infra/scripts/deploy.sh \
  --project <PROJECT_ID> \
  --region us-central1 \
  --env pilot \
  --mode multi_device \
  --auth-mode local_pilot \
  --bootstrap-config /tmp/my-bootstrap.json \
  --allowed-domains "your-company.com,partner.org" \
  --require-invite-code \
  --yes
```

After deployment finishes, run the 8-gate end-to-end verification suite directly from your workstation:

```bash
bash scripts/verify_multi_device_gateway.sh \
  --project <PROJECT_ID> \
  --region us-central1 \
  --env pilot \
  --auth-mode gcp_identity
```

*(Pass `--auth-mode oidc_sso` or `--auth-mode local_pilot` to match your deployed topology.)*

## Documentation

| Guide | Audience | Covers |
| :--- | :--- | :--- |
| [Admin Onboarding Guide](docs/admin-onboarding.md) | Platform Admins (`org_admin`) | Choosing starter templates under `config/`, prerequisite IdP grants (Cloud Identity Groups Reader, Entra Graph consent, Generic OIDC), reordered 4-step Setup Wizard, unmapped user policy, bootstrap admin retirement, RBAC, and `agy-bootstrap-reset-job-<env>` |
| [Architecture Guide](docs/architecture.md) | Cloud & Security Architects | Plane separation, 3-topology auth & OIDC PKCE flow, live IdP directory sync, atomic 5-scope Redis Lua engine, `v1beta` GenAI callbacks, live BigQuery telemetry, IAM, and KMS |
| [Deployment Guide](docs/deployment-guide.md) | Platform & Infrastructure Engineers | GCP prerequisites, `multi_device` vs. `internal_vpc`, `gcp_identity` / `oidc_sso` / `local_pilot`, `--gcp-customer-id`, `SEED_MODE=bootstrap`, `pilot` vs. `ha_prod` sizing, manual Terraform, verification, and teardown |
| [Developer Onboarding Guide](docs/developer-onboarding.md) | Developers & Endpoint / MDM Admins | Google IAP, Enterprise OIDC SSO button, and Standalone Local sign-in flows, virtual key minting, macOS/Windows/Linux setup scripts, IDE surfaces, and Phase 1/2 MDM rollout |
| [Operations Runbook](docs/operations-runbook.md) | Platform Ops, FinOps & SecOps | Budget management, top-up approvals & emergency overrides, live Redis pricing/guardrail propagation, Live LLM Test Console, BigQuery -> Cloud Trace deep linking, billing reconciliation, IdP sync/offboarding, and triage |
