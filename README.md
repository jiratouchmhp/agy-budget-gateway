# Antigravity Enterprise Budget Gateway

Antigravity Enterprise Budget Gateway sits between Google Antigravity clients and Vertex AI Model Garden on a **100% Pay-As-You-Go (PAYG)** billing model (no Gemini Enterprise seat licenses required). It enforces hierarchical USD spend caps and native LiteLLM rate limits across users, teams, business units, and organizations without patching IDE binaries, ties developer keys to corporate SSO (Google Cloud Identity, Microsoft Entra ID, or Okta — no GCP WIF pools needed in gateway mode), and scrubs sensitive data from prompts and responses inline with Google Cloud Model Armor.

- **Zero-key enterprise workstation auth (mTLS) + Phase 1 testing toggle:** Supports two clear rollout stages — fast **Phase 1 static keys (Testing / POC Only)** for Day-0 pilot laptops, and **Enterprise mTLS Workstation Certificates** (Antigravity `clientCertPath` / `clientKeyPath` verified by GCP ALB `ServerTlsPolicy` + `gateway/custom_auth.py`) with a 1-click admin kill-switch (`allowPhase1StaticKeys`) to close Phase 1 and revoke all pilot keys before production GA.
- **2-axis budget & velocity governance:** Enforces hierarchical micro-USD caps in Memorystore Redis (`org`, `bu`, `team`, `user`, plus `user_daily` loop guardrails) with 70% and 85% alerts, 90% auto-downgrade to `gemini-4-hydrogen`, and 100% fail-closed HTTP 429 hard stops, while syncing optional TPM, RPM, and concurrency limits natively into LiteLLM OSS Teams and Virtual Keys.
- **FinOps for AI Coding Tools & FOCUS 1.2:** Breaks down every scope (`Org -> BU -> Team -> Engineer`) across four unified Dashboard tabs — **Overview** (Burn-Up Runway & 4-way Token Cost Anatomy), **Efficiency & Waste** (blended `$/1M` tokens, hidden thinking tax, missed prompt cache opportunity, long-context cliffs, Pareto concentration, runaway agent burst watch, and deterministic optimization playbook), **What-If Simulator** (live policy & routing scenario modeling), and **Chargeback & FOCUS** (Cost-Center BvA ledger, FinOps Foundation FOCUS 1.2 CSV exports, and Slack/Teams Executive Digests) — plus personal burn pacing and cost coaching in **My Workspace**.
- **Corporate identity and offboarding:** Connects to Google Cloud Identity, Microsoft Entra ID, generic OIDC providers, or standalone local accounts. Revokes virtual keys automatically on offboarding.
- **Inline Model Armor SDP:** Scans native Google GenAI prompts and SSE streams regionally using Cloud DLP inspect and de-identify templates.
- **Split-plane BigQuery telemetry:** Separates metadata-only FinOps usage (`ag_finops`) from CMEK-encrypted, redacted SOC prompt audits (`ag_audit_prompts`).

## How It Works

```mermaid
flowchart LR
    WS["Workstation"] --> CP["Control Plane"]
    WS --> GW["LiteLLM Gateway"]
    CP <--> SQL["Cloud SQL"]
    CP <--> REDIS["Memorystore Redis"]
    GW <--> SQL
    GW <--> REDIS
    GW --> MA["Model Armor"]
    GW --> VTX["Vertex AI"]
    GW --> BQ["BigQuery"]
```

Developers sign in to the Control Plane to mint an expiring virtual key (or run the Phase 2 OIDC loopback helper) and point their Antigravity client at the LiteLLM Gateway. On each inference call, the Gateway checks and reserves budget atomically in Redis, runs Model Armor inline, forwards approved requests to Vertex AI with Gemini Enterprise attribution headers, and streams telemetry to BigQuery.

## Quick Start

### Run locally

Start the Control Plane API (`:8080`) and React Admin UI (`:5173`) against a local SQLite database seeded with sample data and `AUTH_MODE=dev_open` (no login required):

```bash
pnpm install && pnpm dev
```

To test the full container stack (PostgreSQL, Redis, LiteLLM Gateway on `:4000`, and Control Plane on `:8080` in `local_pilot` mode), run:

```bash
make docker-up
```

For the Docker Compose stack, sign in at `http://localhost:8080` with `admin@local.dev` and `local-admin-password-change-me`. See [Local Development](docs/local-development.md) for test commands and overrides.

### Deploy to Google Cloud

Container images build remotely in Cloud Build, so Docker is not required locally. Install `gcloud`, `terraform >= 1.7`, `python3 >= 3.10`, and `openssl`, then check your workstation:

```bash
make doctor
```

Generate environment config with the interactive wizard, deploy the Terraform stack, and run the live 8-gate check:

```bash
./setup.sh
make deploy ENV=pilot
make verify ENV=pilot
```

`./setup.sh` writes gitignored configuration under `environments/pilot/`. For non-interactive runs, config-file workflows, or GitOps Terraform pipelines, see [Getting Started](docs/getting-started.md#path-b-config-file-and-gitops-setup).

### Common Make targets

| Target | Purpose |
| :--- | :--- |
| `make doctor` | Check local deployment prerequisites (`setup.sh --doctor`) |
| `make init` | Run the interactive environment setup wizard (`setup.sh`) |
| `make deploy ENV=pilot` | Build images remotely and deploy the GCP Terraform stack |
| `make verify ENV=pilot` | Run the 8-gate live HTTPS end-to-end verification suite |
| `make destroy ENV=pilot` | Remove Terraform-managed `agy-*` resources while keeping the project |
| `make dev` | Start the local SQLite Control Plane API and React UI |
| `make test` | Run TypeScript (Vitest) and Python (`unittest`) test suites |
| `make docker-up` | Start local PostgreSQL, Redis, LiteLLM Gateway, and Control Plane |

## Deployment Modes and Sizing

| Option | Default (`multi_device` / `pilot`) | Private or HA (`internal_vpc` / `ha_prod`) |
| :--- | :--- | :--- |
| Ingress (`MODE`) | `multi_device`: Public `*.run.app` Cloud Run HTTPS with virtual keys and optional Cloud Run IAP; no VPN or custom CA needed | `internal_vpc`: `INGRESS_TRAFFIC_INTERNAL_ONLY` behind a Regional Internal HTTPS ALB (`*.corp.internal`) for VPN or Interconnect access |
| Sizing (`SIZING`) | `pilot`: Zonal Cloud SQL (`db-custom-2-7680`), 1 GiB Basic Redis, 30-day SOC retention (`OIDC_ENFORCE=true` by default for `gcp_identity` and `oidc_sso`) | `ha_prod`: Regional HA Cloud SQL (`db-custom-4-15360`) with deletion protection, 4 GiB Standard HA Redis, 90-day SOC retention, `OIDC_ENFORCE=true` |

See [Infrastructure and Security](docs/infrastructure.md#sizing-profiles-ingress-modes-and-org-policies) for custom domains, Cloud Armor, and GCP organization policy compatibility.

## Day-1 Onboarding (2-Stage Rollout)

After `make deploy` finishes, onboard your team in two straightforward stages:

1. **Stage 1 — 15-Minute Pilot (Phase 1 Testing Keys):** Open the **Admin Console URL**, finish the 4-step Setup Wizard (IdP, budgets, role mappings, and workstation auth choice), and connect 2–5 test laptops with one command (`client/setup/setup_laptop_unix.sh` or `setup_laptop_windows.ps1`).
2. **Stage 2 — Enterprise Production (mTLS Workstation Certs, Zero API Keys):** Enable `enable_gateway_mtls = true` in Terraform with your corporate Root CA PEM, push device certificates + `admin_settings.json` via MDM (or `setup_laptop_unix.sh --mode mtls` / `setup_laptop_windows.ps1 -Mode mtls`), then open **Gateway → Guardrails & Settings → Workstation Auth & MDM** and click **Close Phase 1 & Revoke Keys**.

Both stages skip Antigravity's Google Cloud / WIF / Billing Model prompts completely and route Antigravity App, `agy` CLI, VS Code, and Visual Studio directly through Governed Vertex AI PAYG. Both scripts also configure Antigravity's native metadata-only OTLP/HTTP client telemetry (`ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=<GATEWAY_URL>/agy-otel`, opt-out via `--no-otel`) so **Dashboard → Tools & Agent** and **Access → Audit & Traces → Tools** display coalesced tool invocations, MCP server adoption, schema/result token tax, error/hook-denial rates, and execution latency alongside always-on server-side Gateway Wire extraction. Full admin, mTLS PKI, and MDM instructions live in [Admin and Developer Onboarding](docs/onboarding.md).

## Authentication Options

| Mode | Provider | How it works |
| :--- | :--- | :--- |
| `gcp_identity` | Google Cloud Identity / Workspace | Cloud Run built-in IAP signs users in with no password screen and syncs groups via the Cloud Identity API. |
| `oidc_sso` | Microsoft Entra ID | Browser OIDC Auth Code with PKCE handles sign-in; Microsoft Graph syncs nested security groups every 15 minutes. |
| `oidc_sso` | Okta / Ping / Generic OIDC | Browser OIDC Auth Code with PKCE maps roles from token `groups` claims on login; the scheduled job revokes suspended keys. |
| `local_pilot` | Standalone Local | Uses scrypt-hashed local accounts, signed session cookies, and optional domain- or invite-code-gated self-registration. |

Provider setup steps live in [Admin and Developer Onboarding](docs/onboarding.md#1-identity-provider-prerequisites).

## Project Layout

```text
setup.sh        Day-0 preflight check (--doctor) and environment setup wizard
apps/           Fastify Control Plane API (api/) and React Admin UI (web/)
packages/       Shared TypeScript types, Zod schemas, and pricing math
gateway/        LiteLLM proxy config, native GenAI callbacks, and Redis Lua engine
client/         Laptop setup scripts, MDM templates, and Phase 2 loopback helper
config/         Starter bootstrap JSON and IdP templates under config/templates/
environments/   example.env and gitignored per-environment deploy configs
db/             PostgreSQL DDL and optional BigQuery SQL views
infra/          Modular Terraform stack and deploy, bootstrap, and destroy scripts
scripts/        8-gate live E2E verification script (verify.sh)
docs/           Setup, infrastructure, onboarding, operations, and local dev guides
```

## Documentation

- [Getting Started](docs/getting-started.md): Prerequisites, interactive and GitOps setup, bootstrap config schema, deploy, verify, and safe teardown.
- [Customer Handoff & APAC Replication](docs/customer-handoff.md): APAC region/Model Armor residency matrix, monthly GCP cost estimate, IT/InfoSec pre-flight checklist, and 15-minute POV runbook.
- [Infrastructure and Security](docs/infrastructure.md): GCP topology, Terraform modules, IAM, sizing profiles, ingress modes, and runtime enforcement internals.
- [Admin and Developer Onboarding](docs/onboarding.md): Day-1 IdP setup, 4-step Setup Wizard, laptop scripts, IDE surface notes, and MDM rollout.
- [Day-2 Operations](docs/operations.md): Budget policies, top-ups, model catalog pricing, directory sync, BigQuery SQL, and troubleshooting.
- [Local Development](docs/local-development.md): Local SQLite dev server, Docker Compose stack, test suites, and code layout.
- [Security Policy](SECURITY.md) and [License (Apache 2.0)](LICENSE).
