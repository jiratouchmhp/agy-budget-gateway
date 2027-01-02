# AI Enterprise Gateway

Pay-As-You-Go Vertex AI avoids fixed Antigravity seat licenses, but teams still need hard spend limits, enterprise SSO, and prompt protection. This gateway sits in front of your models to enforce budgets, keep static API keys off laptops, and redact sensitive data inline.

![Home — Budget Status and Attention Queue](docs/images/hero-dashboard-light.png)

## What it does

- **One Home screen and one Inbox:** Open **Home** to see spend against cap, team tiles, month-over-month drivers, savings gauge, and 90-day activity, and clear budget requests (including approving a different amount in one step), limit alerts, unusual spend, security findings (with bulk clear for routine redactions), and sign-in conflicts from one **Inbox**.
- **Deep-dive analytics and dual-layer tool diagnostics:** Every data screen (Adoption, Tools, People, Models, Health, Guardrails, Audit, and **My usage**) opens with custom date-range charts and a **See the numbers** table toggle, backed by push-down BigQuery/PostgreSQL analytics, FOCUS 1.2 chargeback exports, and dual-layer tool diagnostics combining gateway wire-level tool calls with client OTLP tool spans and workspace attribution.
- **Air-gapped web console and strict CSP (`v2.0.0`):** Bundles `@fontsource/*` `.woff2` fonts directly into the console with zero external CDN requests, enforces `font-src 'self'` CSP, sandboxes exported HTML reports, and scales to 1,000-10,000+ users with server-side inbox/alert filtering, searchable pickers, and code-split routes.
- **Clean Day-0 bootstrap guarantee:** Production PostgreSQL deployments enforce `SEED_MODE=bootstrap` at startup so customer environments never boot with synthetic users or mock spend (`SEED_MODE=demo` is blocked unless `ALLOW_DEMO_SEED_IN_PROD=true` is set for an isolated evaluation stack).
- **Hard budget guardrails:** Enforce org, unit, team, and user USD limits with 70%/85% alerts, 90% model downgrade, and a hard cap that stops requests at 100%.
- **No static API keys on laptops (`v2.0.0`):** Authenticate workstations using short-lived ES256 `agy-connect` tokens with RFC 9449 DPoP proofs (or corporate mTLS certificates) instead of storing static keys on disk. Client updates verify offline Ed25519 signatures over `SHA256SUMS`, the `.vsix` is served immutable, and MDM delivers host pinning via `managed_extension_settings.json`.
- **GitHub Copilot (VS Code Chat and CLI):** The same sign-in adds your models to Copilot Chat in VS Code and the Copilot CLI, with the same budgets, safety checks, and reports. See [GitHub Copilot](docs/github-copilot.md).
- **Claude Code (CLI and editor extensions):** Turn on Claude Code to configure `~/.claude/settings.json` with zero static keys, Model Armor scanning, budgets, and per-tool reporting. See [Claude Code](docs/claude-code.md).
- **OpenAI Codex (CLI, VS Code, and Desktop):** Turn on Codex to configure `~/.codex/config.toml` over stateless `/v1/responses` with zero static keys, Model Armor scanning, budgets, and optional MDM lock-down policies. See [OpenAI Codex](docs/codex.md).
- **Model Evaluations (`eval-runner/`):** Compare candidate models and effort levels on coding tasks inside an optional, zero-IAM, namespace-isolated Cloud Run Gen2 job with hidden tests and per-run spend caps. See [Day-2 Operations](docs/operations.md#evaluation-runner).
- **Live personal usage in IDE and terminal:** Show every user their daily spend, pool balance, and downgrade status in the VS Code sidebar, the `agy-connect` CLI, and **My usage** (`/me`).
- **Five default 1P Google models + dynamic Vertex AI Model Garden MaaS:** Ship Day 0 with five active first-party Google Gemini models (`gemini-helium`, `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`), then dynamically discover every Model Garden publisher and MaaS model live via a single wildcard call (`publishers/*/models?filter=is_hf_wildcard(false)`) with live LiteLLM pricing hints, GCP enablement status, 1-click **Enable in Vertex AI** (EULA, partner Service Usage, and Anthropic data-sharing consent via a least-privilege 7-permission custom IAM role), and 1-click **Test & Activate** — with optional `MODEL_GARDEN_MAAS_ONLY=false` opt-in for external API keys or Vertex Dedicated Endpoints.
- **3-stage enterprise identity lifecycle (OIDC, SAML 2.0, and optional IAP):** Deploy Day 0 with Platform Auth (zero IdP/IAP setup required, forced first-login password rotation, and TOTP 2FA with recovery codes), connect Google Workspace, Microsoft Entra ID, Okta, Ping, ThaID, or SAML 2.0 in-place with zero redeploy and real interactive SSO login tests, then enforce IdP-Only with anti-lockout verification, Email-First Home Realm Discovery, automatic periodic offboarding, and audited SRE break-glass recovery.
- **Role-based access control and Segregation of Duties:** Six aligned roles (`org_admin`, `bu_admin`, `team_manager`, `finops_viewer`, `security_auditor`, `developer`) enforce strict Business Unit and team boundaries, prevent self-cap edits and self-approvals, and display live access rules under **Identity and access → Roles**.
- **Inline PII protection and split analytics:** Redact sensitive prompts with Model Armor and separate metadata-only FinOps usage from encrypted SOC prompt audits in BigQuery.

## Product Tour

Explore the admin console, unified decision Inbox, self-service portal, and IDE usage tools below.

| | |
| :---: | :---: |
| ![Unified Decision Inbox](docs/images/inbox-decisions.png)<br>**Unified Inbox**<br>Approve full or adjusted budget requests with live impact gauges, clear routine redactions in bulk, acknowledge cap alerts, and resolve unusual spend or security findings from one queue. | ![Hierarchical Budgets Table](docs/images/budgets-structure-people.png)<br>**Hierarchical Budgets**<br>See org, business unit, and team allocations on a budget map and expandable table across dozens of teams and thousands of users. |
| ![Model Catalog and Model Garden MaaS](docs/images/models-preflight-vault.png)<br>**Active Catalog & Model Garden MaaS**<br>Browse all live-discovered Vertex AI Model Garden MaaS models with dynamic LiteLLM pricing hints and live GCP enablement status, enable partner EULAs/data sharing in one click, and **Test & Activate** into the live gateway without redeploying (plus optional external keys via `MODEL_GARDEN_MAAS_ONLY=false`). | ![Split-Plane Audit Log](docs/images/access-multi-idp-audit.png)<br>**Security Findings & Audit Log**<br>Track daily security findings, limit alerts, budget requests, and admin changes with filterable charts and timelines separate from FinOps billing data. |
| ![My Usage Self-Service Portal](docs/images/developer-portal-v110.png)<br>**My Usage (`/me`)**<br>Engineers check personal quotas as four live gauges in English or Thai, review 14-day spend and model mix, request extra budget, and connect or revert their IDE in one click. | ![IDE Usage Sidebar and CLI Terminal Monitor](docs/images/vsix-usage-sidebar.png)<br>**IDE Usage Sidebar & Terminal Monitor**<br>Developers track personal spend, remaining team budget, and downgrade status inside VS Code or the `agy-connect` terminal monitor. |
| ![Home Console Dark Theme](docs/images/hero-dashboard-dark.png)<br>**Dark Theme**<br>Switch between light, dark, and system themes across Home, Inbox, FinOps reports, and administration screens. | |

## How it works

Every request follows the same path from the developer's IDE to your model provider, with budget enforcement and prompt scanning in the middle.

```mermaid
flowchart LR
    IDE["Antigravity IDE / CLI\n(agy-connect or mTLS)"] --> GW["LiteLLM Gateway\n(Auth + Budget Check)"]
    GW --> CP["Control Plane\n(Admin UI, SSO, Token Broker)"]
    BROWSER["Browser\n(Admin & My usage)"] --> CP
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

- **Admin Console:** `http://localhost:5173` (opens **Home** at `/home`)
- **Admin Login:** `admin@local.dev` / `local-admin-password-change-me`
- **My usage:** `http://localhost:5173/me` (legacy `/?mode=portal` also redirects here)
- **API Health:** `http://localhost:8080/healthz`

From the Admin Console, add local users with generated passwords under **People**, review the 6-role matrix under **Identity and access → Roles**, or connect a corporate IdP anytime under **Identity and access → Sign-in**.

### Option 2: Try the 2-minute seeded local demo (no GCP required)

Want pre-populated charts and sample teams first? Launch with the seeded `Acme Global Financial` dataset:

```bash
make demo-local
```

Run `make clean` to reset `.data/control-plane.db`. To run the full local stack with PostgreSQL, Redis, LiteLLM Gateway, and Control Plane, run `make docker-up` and sign in at `http://localhost:8080` with `admin@local.dev` and `local-admin-password-change-me`. See [Local Development](docs/local-development.md) for dev overrides and tests.

### Deploy to Google Cloud

Container images and client packages build remotely in Cloud Build, so you do not need Docker or Go locally. Install `gcloud`, `terraform >= 1.11`, `python3 >= 3.10`, and `openssl`.

Choose either deployment path:

1. **Platform Auth First (Default, Zero IdP/IAP Prerequisites):** Start with local admin authentication (`AUTH_MODE=local_pilot`, `IDP_PROVIDER=standalone_local`, `ENABLE_CONTROL_PLANE_IAP=false`, `allowLocalSelfRegistration=false`). First sign-in rotates the one-time Secret Manager password and offers TOTP 2FA + backup recovery codes. Connect OIDC or SAML 2.0 IdPs later under **Identity and access → Sign-in** with zero redeploy, then switch to **IdP-Only**:

   ```bash
   make doctor
   ./setup.sh --starter
   make deploy ENV=pilot
   make verify ENV=pilot
   ```

2. **Opt-In Day-0 Cloud Run IAP or OIDC:** Run `./setup.sh` and pick `gcp_identity` (`--gcp-identity` enables `enable_control_plane_iap = true` for Google-Workspace-native IAP) or `oidc_sso` (`--oidc`).

After rotating the Day-0 password or switching to **IdP-Only**, pass a Scoped Admin API Token (`AGY_PAT="pat_agy_..."`) to `make verify-prod ENV=prod` so automated checks keep working without password logins. `./setup.sh` creates gitignored settings under `environments/pilot/`, and `make deploy` applies Terraform in an isolated environment workspace. See [Getting Started](docs/getting-started.md) for non-interactive and GitOps deployments.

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
| **Identity & Offboarding** | 3-stage lifecycle: Day-0 Platform Auth (forced password rotation + TOTP 2FA) → Hybrid OIDC/SAML 2.0 (Google Workspace, Entra ID, Okta, ThaID, SAML 2.0, zero redeploy) → IdP-Only (anti-lockout checks, Email-First HRD, optional auto-redirect, SRE break-glass); optional Google Cloud Run IAP opt-in (`enable_control_plane_iap = true`) | [Corporate Onboarding](docs/onboarding.md), [Citizen Programs](docs/citizen-programs.md) |
| **RBAC & Governance** | 6 aligned roles (`org_admin`, `bu_admin`, `team_manager`, `finops_viewer`, `security_auditor`, `developer`) with Segregation of Duties and a live **Identity and access → Roles** matrix | [Corporate Onboarding](docs/onboarding.md) |
| **Model Garden MaaS** | 5 default 1P Google models (`gemini-helium`, `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`), live wildcard discovery (`publishers/*/models?filter=is_hf_wildcard(false)`), dynamic LiteLLM pricing hints, 1-click **Enable in Vertex AI** (opt-in 7-permission `agyModelGardenEnabler_<env>` custom role via `enable_model_garden_management`, or read-only viewer opt-out), and streamlined MaaS UI (`model_garden_maas_only = true` default; set `false` for external keys / Dedicated Endpoints) | [Corporate Onboarding](docs/onboarding.md), [Infrastructure & Security](docs/infrastructure.md) |
| **Analytics & Tool Diagnostics** | Enterprise deep-dive dashboards across Adoption, Tools, People, Models, Health, Guardrails, Audit, and **My usage** with custom date ranges and dual-layer OTLP + gateway wire tool diagnostics | [Day-2 Operations](docs/operations.md), [Infrastructure & Security](docs/infrastructure.md) |
| **Client Rollout** | Immutable VS Code extension (`agy-connect.vsix` `v2.0.0`, also for GitHub Copilot, Claude Code, and Codex), optional always-on `agy-connect` background service (`agy-connect service install`), Ed25519-verified signed macOS/Windows/Linux installers, `managed_extension_settings.json` MDM kits (Jamf/Intune/Linux), corporate mTLS, or hosted browser IDE | [Corporate Onboarding](docs/onboarding.md), [GitHub Copilot](docs/github-copilot.md), [Claude Code](docs/claude-code.md), [OpenAI Codex](docs/codex.md), [Citizen Programs](docs/citizen-programs.md) |
| **Shell-Script Safety** | Hosted `curl \| bash` and `irm \| iex` endpoints return HTTP 403 by default to prevent phishing; admins can opt in for internal pilots | [Citizen Programs](docs/citizen-programs.md), [Day-2 Operations](docs/operations.md) |

## Project structure

```text
setup.sh        Prerequisite check (--doctor) and environment setup wizard
apps/           Fastify Control Plane API (api/) and React UI (web/)
packages/       Shared TypeScript types, Zod schemas, and pricing math
gateway/        LiteLLM proxy, auth hooks, Redis budgets, OTLP relay
eval-runner/    Optional sandboxed Cloud Run Gen2 evaluation job (tasks, harness, tests)
client/         Go 1.25 CLI (agy-connect/), VS Code extension, conformance fixtures, MDM kits
packaging/      Native macOS, Windows, Linux, winget, and Homebrew installers
config/         Starter bootstrap JSON and identity provider templates
environments/   Example deploy config and gitignored per-environment settings
db/             PostgreSQL DDL schema and BigQuery SQL views (provisioned by Terraform)
infra/          Terraform modules (>= 1.11) and deploy, bootstrap, and teardown scripts
scripts/        Live 8-gate E2E verifier, CI Terraform/text parity guards, and dev mTLS cert generator
docs/           Setup, onboarding, operations, compliance, DR, IR, sizing, and handoff guides
```

## Documentation

Choose the guide that matches your role.

| Role | Guide | What it covers |
| :--- | :--- | :--- |
| **Evaluators & Sellers** | [Demo Guide](DEMOGUIDE.md) | 2-minute local demo flow, talk tracks, and feature walkthroughs |
| **Platform Engineers** | [Getting Started](docs/getting-started.md) | Prerequisites, interactive and GitOps setup, deploy, verify, and teardown |
| **Corporate IT & Admins** | [Corporate Onboarding](docs/onboarding.md) | Multi-IdP SSO, 5-step model onboarding, client rollout, and MDM kits |
| **GitHub Copilot Admins** | [GitHub Copilot](docs/github-copilot.md) | Setup for VS Code Chat and the Copilot CLI, what stays with GitHub, and fixes |
| **Claude Code Admins** | [Claude Code](docs/claude-code.md) | Setup for Claude Code CLI and editor extensions, model mapping, terminal agent, and troubleshooting |
| **Codex Admins** | [OpenAI Codex](docs/codex.md) | Setup for Codex CLI, VS Code, and Desktop, stateless Responses API, MDM policy templates, and troubleshooting |
| **Public-Sector Leads** | [Citizen Programs](docs/citizen-programs.md) | ThaID deduplication, Partner Portal handoffs, and safe distribution guardrails |
| **SRE & FinOps Teams** | [Day-2 Operations](docs/operations.md), [Rollback & Restore](docs/rollback.md), [Database Migrations](docs/database-migrations.md) | Budget tuning, device revocation, secret rotation, BigQuery SQL, pinned digest rollbacks, PITR, and online Postgres/Prisma migrations |
| **Continuity & Incident Leads** | [Disaster Recovery](docs/disaster-recovery.md), [Incident Response](docs/incident-response.md), [SIEM Forwarding](docs/siem-forwarding.md) | RPO/RTO targets, SQL DR replica failover/failback, Redis `noeviction` cold rebuild, compromise runbooks, break-glass, and SIEM routing |
| **Capacity & Finance Leads** | [Capacity & TCO](docs/capacity-and-tco.md), [Project Budgets](docs/project-budgets.md) | 500 / 2,000 / 10,000 developer sizing, Cloud SQL connection math, Model Armor quotas, monthly TCO, and `.agy-project` / team budgets |
| **Security & Cloud Architects** | [Infrastructure & Security](docs/infrastructure.md), [VPC-SC & Air-Gap](docs/vpc-sc-and-airgap.md), [Pentest & Trust Boundaries](docs/pentest-and-trust-boundaries.md), [Laptop Safety](docs/laptop-safety.md) | GCP topology, Terraform, IAM, threat model, IAP relay, Ed25519 signed releases, air-gapped console/CSP, VPC-SC, trust boundaries, and endpoint safety |
| **Compliance & Risk Teams** | [Compliance Matrix](docs/compliance-matrix.md) | Control mappings supporting customer alignment with SOC 2 Type II, ISO/IEC 27001, ISO/IEC 42001, GDPR, and PDPA |
| **Account & Delivery Teams** | [Customer Handoff](docs/customer-handoff.md) | Pay-As-You-Go vs WIF FAQ, APAC residency, monthly costs, IT checklist, 15-min POV |
| **Contributors** | [Local Development](docs/local-development.md), [Contributing](CONTRIBUTING.md), [Changelog](CHANGELOG.md) | Local dev servers, Docker Compose, test suites, PR standards, and `v2.0.0` release notes |
| **Security & Legal Contacts** | [Security Policy](SECURITY.md), [License](LICENSE), [Third-Party Notices](THIRD_PARTY_NOTICES.md) | Security boundaries, hardening checklist, vulnerability SLAs, Apache 2.0 license, and bundled OSS/trademark notices |
