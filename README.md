# Antigravity Enterprise Budget Gateway

Pay-As-You-Go Vertex AI avoids fixed Antigravity seat licenses, but teams still need hard spend limits, enterprise SSO, and prompt protection. This gateway sits in front of your models to enforce budgets, keep static API keys off laptops, and redact sensitive data inline.

![FinOps Overview Dashboard](docs/images/hero-dashboard-light.png)

## What it does

- **Hard budget guardrails:** Enforce org, unit, team, and user USD limits with 70%/85% alerts, 90% model downgrade, and a hard cap that stops requests at 100%.
- **No static API keys on laptops:** Authenticate workstations using short-lived `agy-connect` tokens or corporate mTLS certificates instead of storing static keys on disk.
- **Live personal usage in IDE and terminal:** Show every user their daily spend, pool balance, and downgrade status in the VS Code sidebar and `agy-connect` CLI.
- **One gateway for all models:** Route Gemini 4, Model Garden partner and open-weight models, and custom-key external providers without redeploying the gateway.
- **Enterprise and public-sector SSO:** Start with ready-to-use local accounts or connect Google Workspace, Microsoft Entra ID, Okta, Ping, ThaID, or partner portals with periodic directory sync, platform-managed or group-mapped roles, and automatic offboarding.
- **Role-based access control and Segregation of Duties:** Five aligned roles (`org_admin`, `bu_admin`, `team_manager`, `finops_viewer`, `developer`) enforce strict Business Unit and team boundaries, prevent self-cap edits and self-approvals, and display live access rules under **Access -> Roles & Permissions**.
- **Inline PII protection and split analytics:** Redact sensitive prompts with Model Armor and separate metadata-only FinOps usage from encrypted SOC prompt audits in BigQuery.

## Product Tour

Explore the admin console, self-service portal, and IDE usage tools below.

| | |
| :---: | :---: |
| ![IDE Usage Sidebar and CLI Terminal Monitor](docs/images/vsix-usage-sidebar.png)<br>**IDE Usage Sidebar & Terminal Monitor**<br>Developers check personal spend, remaining team budget, and downgrade status inside VS Code or the `agy-connect` terminal monitor. | ![Hierarchical Budgets and User Directory](docs/images/budgets-structure-people.png)<br>**Hierarchical Budgets & User Directory**<br>Admins set organization, unit, team, and individual caps while searching and paging smoothly across thousands of users. |
| ![Model Catalog and Credential Vault](docs/images/models-preflight-vault.png)<br>**Model Catalog & Credential Vault**<br>Onboard Vertex AI or custom-key models through a five-step wizard with live readiness checks and Secret Manager storage. | ![Multi-IdP Setup and Group Rules](docs/images/access-multi-idp-audit.png)<br>**Multi-IdP Setup & Group Rules**<br>Connect corporate directories, ThaID, and partner portals, test live mappings before saving, and review every access change. |
| ![My Workspace Self-Service Portal](docs/images/developer-portal-v110.png)<br>**My Workspace Self-Service Portal**<br>Users track personal quotas in English or Thai, request budget top-ups, and enroll or revert their IDE setup in one click. | ![FinOps Console Dark Theme](docs/images/hero-dashboard-dark.png)<br>**FinOps Console (Dark Theme)**<br>Switch between light, dark, and system themes across FinOps dashboards, chargeback exports, quick search, and activity feeds. |

## How it works

Every request follows the same path from the developer's IDE to your model provider, with budget enforcement and prompt scanning in the middle.

```mermaid
flowchart LR
    IDE["Antigravity IDE / CLI\n(agy-connect or mTLS)"] --> GW["LiteLLM Gateway\n(Auth + Budget Check)"]
    GW --> CP["Control Plane\n(Admin UI, SSO, Token Broker)"]
    BROWSER["Browser\n(Admin & My Workspace)"] --> CP
    CP <--> STORE["Cloud SQL + Redis"]
    GW <--> STORE
    GW --> MA["Model Armor\n(Prompt & PII Scan)"]
    GW --> VTX["Vertex AI / External Models"]
    GW --> BQ["BigQuery\n(FinOps + SOC Audit)"]
```

1. **Authenticate on the laptop:** The IDE or CLI routes through the local `agy-connect` proxy or a corporate mTLS certificate, keeping static API keys off disk.
2. **Check budgets in Redis:** The gateway verifies identity and checks org, unit, team, and personal limits in Redis, downgrading to `gemini-4-hydrogen` at 90% or stopping requests at 100%.
3. **Scan prompts and call the model:** Model Armor inspects and redacts sensitive data inline before the gateway forwards approved calls to Vertex AI or an onboarded external provider.
4. **Record split-plane telemetry:** Usage counts and spend write to the FinOps BigQuery dataset, while redacted security events write to a separate KMS-encrypted SOC audit dataset.

## Quick start

Run a clean starter workspace locally, explore a seeded local demo, or deploy directly to Google Cloud with Terraform.

### Option 1: Start locally with ready admin (zero mock data)

Launch the Control Plane API on `:8080` and web UI on `:5173` against a clean SQLite database (`SEED_MODE=bootstrap`, zero fake spend or sample users) and land directly in the Admin Console:

```bash
git clone https://github.com/cloud-gtm/antigravity-enterprise-budget-gateway.git
cd antigravity-enterprise-budget-gateway
make start-local
```

- **Admin Console:** `http://localhost:5173`
- **Admin Login:** `admin@local.dev` / `local-admin-password-change-me`
- **My Workspace:** `http://localhost:5173/?mode=portal`
- **API Health:** `http://localhost:8080/healthz`

From the Admin Console, add local users with generated passwords under **Budgets -> People**, review the 5-role matrix under **Access -> Roles & Permissions**, or connect a corporate IdP anytime under **Access -> Identity & SSO**.

### Option 2: Try the 2-minute seeded local demo (no GCP required)

Want pre-populated charts and sample teams first? Launch with the seeded `Acme Global Financial` dataset:

```bash
make demo-local
```

Run `make clean` to reset `.data/control-plane.db`. To run the full local stack with PostgreSQL, Redis, LiteLLM Gateway, and Control Plane, run `make docker-up` and sign in at `http://localhost:8080` with `admin@local.dev` and `local-admin-password-change-me`. See [Local Development](docs/local-development.md) for dev overrides and tests.

### Deploy to Google Cloud

Container images and client packages build remotely in Cloud Build, so you do not need Docker or Go locally. Install `gcloud`, `terraform >= 1.7`, `python3 >= 3.10`, and `openssl`.

Choose either deployment path:

1. **Quick Starter (Ready Admin, Zero Mock Data):** Asks only for GCP Project ID, Region, and Admin Email (`AUTH_MODE=local_pilot`, `SEED_MODE=bootstrap`, `BOOTSTRAP_SKIP_WIZARD=true`, `MODE=multi_device`), with no Google Workspace Admin Console setup required up front:

   ```bash
   make doctor
   ./setup.sh --starter
   make deploy ENV=pilot
   make verify ENV=pilot
   ```

2. **Connect Corporate IdP on Day 0 (Google Cloud Identity / Entra ID / Okta / OIDC):** Run `./setup.sh` interactively and choose your IdP mode (or pass `--gcp-identity` / `--oidc`), or start with `--starter` and connect your corporate IdP later in the UI under **Access -> Identity & SSO**.

`./setup.sh` creates gitignored settings under `environments/pilot/`, and `make deploy` applies Terraform in an isolated environment workspace. See [Getting Started](docs/getting-started.md) for non-interactive and GitOps deployments.

| Target | Purpose |
| :--- | :--- |
| `make start-local` | Launch a clean local starter with zero mock data and a ready admin login |
| `make demo-local` | Launch the 2-minute local demo with seeded Acme Global Financial data |
| `make dev` | Run the local SQLite Control Plane API (`:8080`) and React UI (`:5173`) |
| `make test` | Run TypeScript (Vitest) and Python (`unittest`) test suites |
| `make test-all` | Run all 4 test suites (TypeScript, Python, VS Code extension, and Go `-race`) |
| `make docker-up` | Start local PostgreSQL, Redis, LiteLLM Gateway, and Control Plane |
| `make doctor` | Check local deployment prerequisites (`setup.sh --doctor`) |
| `make init` | Run the interactive environment setup wizard (`setup.sh`) |
| `make deploy ENV=pilot` | Build images in Cloud Build and deploy the Terraform stack to GCP |
| `make verify ENV=pilot` | Run the 8-gate live HTTPS end-to-end verification suite |
| `make verify-prod ENV=prod` | Run read-only `--prod-safe` verification after closing Phase 1 static keys |
| `make destroy ENV=pilot` | Remove Terraform-managed `agy-*` resources while keeping the GCP project |

## Deployment options at a glance

Pick the ingress, sizing, identity, and rollout profile that fits your organization, then follow the linked guide for setup details.

| Area | Options | Guide |
| :--- | :--- | :--- |
| **Ingress** | `multi_device` (public Cloud Run HTTPS with optional IAP) or `internal_vpc` (private Internal HTTPS ALB over VPN/Interconnect) | [Infrastructure & Security](docs/infrastructure.md) |
| **Sizing** | `pilot` (zonal SQL, 1 GiB Redis, 30-day SOC retention) or `ha_prod` (regional HA SQL, 4 GiB HA Redis, 90-day SOC retention) | [Infrastructure & Security](docs/infrastructure.md) |
| **Identity & Offboarding** | Start standalone (`--starter`) or connect Google Cloud Identity/IAP, Entra ID, Okta/Ping/OIDC, ThaID, and Partner Portals; choose Platform-Managed or IdP Group-Mapped roles with automatic periodic offboarding | [Corporate Onboarding](docs/onboarding.md), [Citizen Programs](docs/citizen-programs.md) |
| **RBAC & Governance** | 5 aligned roles (`org_admin`, `bu_admin`, `team_manager`, `finops_viewer`, `developer`) with Segregation of Duties and a live **Access -> Roles & Permissions** matrix | [Corporate Onboarding](docs/onboarding.md) |
| **Client Rollout** | VS Code extension (`agy-connect.vsix`), signed macOS/Windows/Linux installers, Jamf/Intune/Linux MDM, corporate mTLS, or hosted browser IDE | [Corporate Onboarding](docs/onboarding.md), [Citizen Programs](docs/citizen-programs.md) |
| **Shell-Script Safety** | Hosted `curl \| bash` and `irm \| iex` endpoints return HTTP 403 by default to prevent phishing; admins can opt in for internal pilots | [Citizen Programs](docs/citizen-programs.md), [Day-2 Operations](docs/operations.md) |

## Project structure

```text
setup.sh        Prerequisite check (--doctor) and environment setup wizard
apps/           Fastify Control Plane API (api/) and React UI (web/)
packages/       Shared TypeScript types, Zod schemas, and pricing math
gateway/        LiteLLM proxy, auth hooks, Redis budgets, OTLP relay
client/         Go CLI, VS Code extension, laptop scripts, MDM kits
packaging/      Native macOS, Windows, Linux, winget, and Homebrew installers
config/         Starter bootstrap JSON and identity provider templates
environments/   Example deploy config and gitignored per-environment settings
db/             PostgreSQL DDL migrations and optional BigQuery SQL views
infra/          Terraform modules and deploy, bootstrap, and teardown scripts
scripts/        Live 8-gate E2E verifier and dev mTLS cert generator
docs/           Setup, onboarding, operations, and handoff guides plus screenshots
```

## Documentation

Choose the guide that matches your role.

| Role | Guide | What it covers |
| :--- | :--- | :--- |
| **Evaluators & Sellers** | [Demo Guide](DEMOGUIDE.md) | 2-minute local demo flow, talk tracks, and feature walkthroughs |
| **Platform Engineers** | [Getting Started](docs/getting-started.md) | Prerequisites, interactive and GitOps setup, deploy, verify, and teardown |
| **Corporate IT & Admins** | [Corporate Onboarding](docs/onboarding.md) | Multi-IdP SSO, 5-step model onboarding, client rollout, and MDM kits |
| **Public-Sector Leads** | [Citizen Programs](docs/citizen-programs.md) | ThaID deduplication, Partner Portal handoffs, and safe distribution guardrails |
| **SRE & FinOps Teams** | [Day-2 Operations](docs/operations.md) | Budget tuning, device revocation, secret rotation, BigQuery SQL, troubleshooting |
| **Security & Cloud Architects** | [Infrastructure & Security](docs/infrastructure.md) | GCP topology, Terraform, IAM, threat model, IAP relay, signed release pipeline |
| **Account & Delivery Teams** | [Customer Handoff](docs/customer-handoff.md) | Pay-As-You-Go vs WIF FAQ, APAC residency, monthly costs, IT checklist, 15-min POV |
| **Contributors** | [Local Development](docs/local-development.md), [Contributing](CONTRIBUTING.md) | Local dev servers, Docker Compose, 4 test suites, and PR standards |
| **Security Contacts** | [Security Policy](SECURITY.md), [License](LICENSE) | Security boundaries, hardening checklist, vulnerability reporting, Apache 2.0 license |
