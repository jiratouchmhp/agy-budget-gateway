# Antigravity Enterprise Budget Gateway

Antigravity Enterprise Budget Gateway sits between Google Antigravity clients and Vertex AI Model Garden (plus optional external LLM providers) on a **100% Pay-As-You-Go (PAYG)** billing model, with no Gemini Enterprise seat licenses required. It enforces hierarchical USD spend caps and native LiteLLM rate limits across organizations, business units, teams/cohorts, and users without patching IDE binaries, eliminates static API keys on disk via an ES256 + RFC 9449 DPoP device broker (`agy-connect` v1.1.0) or corporate mTLS certificates, and inspects or redacts sensitive data inline with Google Cloud Model Armor.

![Antigravity Enterprise Budget Gateway — FinOps Overview](docs/images/hero-dashboard-light.png)

- **Zero-key-exposure workstation auth & citizen-safe distribution (`agy-connect` v1.1.0):** Supports three profiles — **`agy-connect` v1.1.0 DPoP Broker** (pure-Go CLI and zero-dependency `agy-connect.vsix` extension using OS Keychain/DPAPI/`libsecret` or VS Code `SecretStorage` P-256 device keys and 15-minute RAM-only `agy_bt_<jwt>` tokens), **Corporate mTLS Workstation Certificates** (GCP ALB `ServerTlsPolicy` + Jamf/Intune/Linux PKI with a Windows SCEP PEM bridge), and **Phase 1 Static Keys (Testing / POC Only)** gated by an instant admin kill-switch (`allowPhase1StaticKeys`). Delivers zero-terminal rollout via Open VSX / `.vsix`, signed OS installers (macOS `.pkg`, Windows per-user WiX v4 `.msi`, Linux `.deb`/`.rpm` with `agy-connect://` deep links), MDM kits, or hosted Browser Workspace, with automatic `~/.gemini/config/config.json` backup/revert and pipe-to-shell scripts blocked by default (`HTTP 403 PIPE_TO_SHELL_DISABLED`).
- **Individual usage monitoring in IDE and terminal (`agy-connect` v1.1.0):** Shows every developer and citizen their live personal daily/monthly spend, team/BU pool remaining, token breakdown, and 90% downgrade state with zero static keys on disk. Ships with the `agy-connect.vsix` v1.1.0 Activity Bar **Antigravity Usage** sidebar and adaptive status bar meter alongside the pure-Go CLI (`agy-connect usage` / `monitor` / `top` TUI, `--prompt`, `wrap`, and `shell-init`), backed by self-only DPoP-bound `GET /api/v1/broker/me/usage`.
- **5-step Model Onboarding & Provider Credential Vault (`Gateway → Models & Vault`):** Adds Vertex AI Model Garden routes and external providers (Anthropic, OpenAI, xAI) with zero gateway redeploy through **Model Catalog**, **Provider Credentials**, and the `+ Onboard Model` 5-step wizard. Enforces pre-flight readiness gates (LiteLLM router, Redis policy sync, Vertex ADC, Model Armor, vault status), live drift sync, and raw-key-free storage in GCP Secret Manager (`agy-ext-*`) or the LiteLLM encrypted vault.
- **Multi-IdP Setup Wizard with Live Test-Before-Apply (`Access → Identity & SSO`):** Configures and reconciles Google Cloud Identity/IAP, Microsoft Entra ID, Okta/Ping/Generic OIDC, ThaID / National Digital ID (`pid` hashed via peppered HMAC-SHA256 into `citizen_id_hash`; raw National IDs are never stored), and Partner Portal handoffs (`POST /api/v1/auth/partner/handoff`, `GET /api/v1/auth/partner/sso`). Runs live JWKS and directory checks before applying changes, enforces deterministic priority group mappings and cross-source offboarding, and guarantees 1-citizen = 1-grant deduplication with cohort expiration (`team.expiresAt`).
- **O(1) 4-scope Redis budget enforcement & Preline v5 Pro FinOps UI:** Enforces atomic micro-USD caps in Memorystore Redis (`org`, `bu`, `team`, `user`, plus `user_daily` loop guardrails) and optional LiteLLM TPM/RPM/concurrency limits before Model Armor runs — with 70%/85% alerts, 90% auto-downgrade to `gemini-4-hydrogen`, per-scope allowlist intersection (`Org ∩ BU ∩ Team ∩ User`), and 100% fail-closed HTTP 429 hard stops. The Preline v5 Pro UI (Light/Dark/System themes, `⌘K` search, Activity Drawer, EN/`th-TH` **My Workspace** portal) covers `Dashboard` (`Overview`, `Efficiency & Waste`, `Tools & Agent` dual-layer wire + `/agy-otel` OTLP, `What-If Simulator`, `Chargeback & FOCUS` 1.2 CSV exports, 3-source PAYG telemetry & ROI benchmark) and sanitized Tenant Config Export/Import under **Gateway → Guardrails & Settings**.
- **Inline regional Model Armor SDP & split-plane BigQuery:** Scans native Google GenAI prompts and incremental SSE windows regionally with Cloud DLP inspect and de-identify templates, disables LiteLLM's built-in `/ui` console (`DISABLE_ADMIN_UI=true` → HTTP 404), and separates metadata-only FinOps usage (`ag_finops`) from CMEK-encrypted, redacted SOC prompt audits (`ag_audit_prompts`).

## Product Tour

| | |
| :---: | :---: |
| ![IDE Usage Sidebar & CLI Terminal Monitor v1.1.0](docs/images/vsix-usage-sidebar.png)<br>**IDE Usage Sidebar & CLI Terminal Monitor (`v1.1.0`)**<br>Light/Dark `agy-connect.vsix` Activity Bar **Antigravity Usage** sidebar and `agy-connect usage` / `wrap` / `--prompt` CLI backed by self-only DPoP-bound `GET /api/v1/broker/me/usage`. | ![Hierarchical 4-Scope Budgets & 1,000+ User Directory](docs/images/budgets-structure-people.png)<br>**Hierarchical 4-Scope Budgets & 1,000+ User Directory**<br>`Budgets` (`Org & BU Structure`, `People Directory`, `Approvals`) manages Org, BU, Team, and Engineer ceilings with threshold pacing and server-paginated directories. |
| ![Model Garden Catalog, Pre-Flight Gate & Credential Vault](docs/images/models-preflight-vault.png)<br>**Model Garden Catalog, Pre-Flight Gate & Credential Vault**<br>`Gateway → Models & Vault` combines the 5-step `+ Onboard Model` wizard, live pre-flight readiness checks, and GCP Secret Manager (`agy-ext-*`) / LiteLLM credential storage. | ![Multi-IdP Setup Wizard & Live Group Mappings](docs/images/access-multi-idp-audit.png)<br>**Multi-IdP Setup Wizard & Live Group Mappings**<br>`Access → Identity & SSO` connects Cloud Identity, Entra ID, Okta/Ping, and ThaID with Live Test-Before-Apply, priority group rules, and Partner Portal handoffs. |
| ![My Workspace Self-Service Portal — EN / Thai](docs/images/developer-portal-v110.png)<br>**My Workspace Self-Service Portal (`EN` / `th-TH`)**<br>`My Workspace` (`/?mode=portal`) surfaces personal daily/monthly and team/BU quotas, top-up requests, and 1-click `agy-connect.vsix` enrollment and config revert. | ![Preline v5 Pro Dark Theme](docs/images/hero-dashboard-dark.png)<br>**Preline v5 Pro Dark Theme**<br>Light, Dark, and System themes across `Dashboard`, `Budgets`, `Gateway`, and `Access`, paired with `⌘K` global search and the live Activity Drawer. |

## How It Works

```mermaid
flowchart LR
    CLIENT["Antigravity App / CLI / IDEs\n(agy-connect v1.1.0)"] -->|"127.0.0.1:8787 (DPoP)\nor mTLS Client Cert"| GW["LiteLLM Gateway\n(/v1beta/*, /agy-otel/*, /agy-broker/*)"]
    GW -->|"IAP Relay (IAM ID Token)\nfor /agy-broker/*"| CP["Control Plane\n(Admin UI, SSO, ES256 Broker)"]
    BROWSER["Browser\n(Workspace / Entra / Okta / ThaID)"] --> CP
    CP <--> SQL["Cloud SQL"]
    CP <--> REDIS["Memorystore Redis"]
    GW <--> SQL
    GW <--> REDIS
    GW --> MA["Model Armor"]
    GW --> VTX["Vertex AI / External Vault"]
    GW --> BQ["BigQuery\n(ag_finops + CMEK ag_audit_prompts)"]
```

In **Zero-Key-Exposure Broker mode**, developers or citizens enroll once with `agy-connect` v1.1.0 (via browser SSO or a 5-minute Partner Portal bootstrap code). `agy-connect` stores a device P-256 key and rotating refresh token in the OS Keychain or VS Code `SecretStorage`, mints 15-minute RAM-only `agy_bt_<jwt>` tokens, signs per-request RFC 9449 DPoP proofs for inference, OTLP telemetry (`127.0.0.1:8787/agy-otel`), and self-only personal usage queries (`GET /api/v1/broker/me/usage`), and never writes a static `sk-...` key to disk. On every inference call, the Gateway verifies the DPoP proof and instant Redis revocation state, checks and reserves budget atomically across all scopes in Redis Lua, runs Model Armor inline, forwards approved requests to Vertex AI (or an onboarded external model via Secret Manager/LiteLLM vault) with Gemini Enterprise attribution headers, and streams telemetry to BigQuery.

## Quick Start

### 2-minute local demo (zero GCP required)

Run the full Control Plane API (`:8080`) and Preline v5 Pro UI (`:5173`) locally against a seeded SQLite database (**Acme Global Financial**, `AUTH_MODE=dev_open`, gateway simulator enabled — no GCP account or Docker required):

```bash
make demo-local
```

Open:
- **Admin Console:** `http://localhost:5173`
- **My Workspace (Self-Service Portal):** `http://localhost:5173/?mode=portal`
- **API Health:** `http://localhost:8080/healthz`

Run `make clean` at any time to reset `.data/control-plane.db`. To start a standard local dev session without demo overrides, run `make setup && make dev`.

To run the full containerized stack (PostgreSQL, Redis, LiteLLM Gateway on `:4000`, and Control Plane on `:8080` in `local_pilot` mode):

```bash
make docker-up
```

For the Docker Compose stack, sign in at `http://localhost:8080` with `admin@local.dev` and `local-admin-password-change-me`. See [Local Development](docs/local-development.md) for test commands and environment overrides.

### Deploy to Google Cloud

Container images build remotely in Cloud Build (including all 6 cross-compiled `agy-connect` v1.1.0 Go binaries, the zero-dependency `agy-connect.vsix` v1.1.0 IDE extension, and Linux `.deb`/`.rpm` packages baked into the Control Plane image with unified `SHA256SUMS`), so Docker and Go are not required locally. Install `gcloud`, `terraform >= 1.7`, `python3 >= 3.10`, and `openssl`, then check your workstation:

```bash
make doctor
```

Generate environment config with the interactive wizard, deploy the Terraform stack, and run the live 8-gate check:

```bash
./setup.sh
make deploy ENV=pilot
make verify ENV=pilot
```

`./setup.sh` writes gitignored configuration under `environments/pilot/`, and `make deploy` writes generated Terraform variables to `environments/pilot/generated.auto.tfvars` while preserving any custom `environments/pilot/overrides.tfvars` inside an isolated Terraform workspace (or per-env GCS backend prefix `agy/<PROJECT_ID>/<ENV>`). For non-interactive runs, config-file workflows, or GitOps Terraform pipelines, see [Getting Started](docs/getting-started.md#path-b-config-file-and-gitops-setup).

### Common Make targets

| Target | Purpose |
| :--- | :--- |
| `make demo-local` | Launch the 2-minute zero-GCP local demo with seeded Acme Global Financial data |
| `make dev` | Start the local SQLite Control Plane API (`:8080`) and React UI (`:5173`) |
| `make test` | Run TypeScript (Vitest) and Python (`unittest`) test suites |
| `make test-all` | Run all 4 test suites (TypeScript, Python, VS Code VSIX, and Go CLI `-race`) |
| `make docker-up` | Start local PostgreSQL, Redis, LiteLLM Gateway, and Control Plane |
| `make doctor` | Check local deployment prerequisites (`setup.sh --doctor`) |
| `make init` | Run the interactive environment setup wizard (`setup.sh`) |
| `make deploy ENV=pilot` | Build images remotely and deploy the GCP Terraform stack with isolated env state |
| `make verify ENV=pilot` | Run the full 8-gate live HTTPS end-to-end verification suite |
| `make verify-prod ENV=prod` | Run read-only `--prod-safe` verification (Gates 1, 2, 3, 7, 8; safe after closing Phase 1) |
| `make destroy ENV=pilot` | Remove Terraform-managed `agy-*` resources while keeping the project |

## Deployment Modes and Sizing

| Option | Default (`multi_device` / `pilot`) | Private or HA (`internal_vpc` / `ha_prod`) |
| :--- | :--- | :--- |
| Ingress (`MODE`) | `multi_device`: Public `*.run.app` Cloud Run HTTPS with optional Cloud Run IAP + Gateway `/agy-broker/*` relay; no VPN or custom CA needed | `internal_vpc`: `INGRESS_TRAFFIC_INTERNAL_ONLY` behind a Regional Internal HTTPS ALB (`*.corp.internal`) for VPN or Interconnect access |
| Sizing (`SIZING`) | `pilot`: Zonal Cloud SQL (`db-custom-2-7680`), 1 GiB Basic Redis, 30-day SOC retention (`OIDC_ENFORCE=true` by default for `gcp_identity` and `oidc_sso`) | `ha_prod`: Regional HA Cloud SQL (`db-custom-4-15360`) with deletion protection, 4 GiB Standard HA Redis, 90-day SOC retention, `OIDC_ENFORCE=true` |

See [Infrastructure and Security](docs/infrastructure.md#sizing-profiles-ingress-modes-and-org-policies) for custom domains, Cloud Armor, and GCP organization policy compatibility.

## Day-1 Onboarding (Citizen-Safe Zero-Terminal Distribution)

After `make deploy` finishes, open the **Admin Console URL**, complete the 4-step Setup Wizard, configure identity providers in **Access → Identity & SSO**, onboard any extra models in **Gateway → Models & Vault**, and pick your active distribution channels in **Gateway → Guardrails & Settings → Distribution & MDM** (or promote a sanitized config bundle via **Gateway → Guardrails & Settings** Tenant Config Export / Import):

1. **Antigravity IDE Extension (Default Primary Channel — Zero Terminal):**
   Install `gov-agy.agy-connect` (`v1.1.0`) from Open VSX (or download `agy-connect.vsix` from **My Workspace**) and click the portal's 1-click `antigravity://gov-agy.agy-connect/enroll?...` deep link. The extension confirms the exact broker hostname before enrolling, runs an in-process `127.0.0.1:8787` ES256 DPoP proxy backed by VS Code `SecretStorage`, renders live personal quotas in the **Antigravity Usage** Activity Bar sidebar and status bar, snapshots `~/.gemini/config/config.json` automatically, and reverts in one click via **Antigravity Connect: Disconnect & Restore Original Config**.
2. **Signed OS Desktop Installers & Package Managers (`agy-connect://` Deep Link — Zero Terminal):**
   For `agy` CLI, Antigravity Desktop App, and multi-IDE users, distribute signed native packages (`v1.1.0`) — macOS universal `.pkg` (`AgyConnect.app`), Windows per-user WiX v4 `.msi` (no Admin UAC prompt), and Linux `.deb` / `.rpm` — or publish to `winget` (`winget install ThailandGov.AgyConnect`) and Homebrew (`brew install agy-connect`). Each installer registers the `agy-connect://` URI handler, enforces HTTPS and compile-time `PinnedBrokerHosts` against deep-link phishing, ships `agy-connect usage` / `monitor` / `top` / `--prompt` / `wrap` / `shell-init`, and runs a clean config revert on uninstall (or `agy-connect revert --yes`).
3. **Enterprise MDM Kits (Managed Corporate Fleets):**
   Push system-level `admin_settings.json` + `/usr/local/bin/agy-connect` (Broker mode) or corporate X.509 certificates (mTLS mode with `enable_gateway_mtls = true` in Terraform) via Jamf Pro, Microsoft Intune (including `export_windows_scep_cert.ps1`), or Linux `systemd` + Ansible.
4. **Hosted Browser Workspace (Optional Tier-0 Zero-Local-Footprint):**
   Enable the Browser Workspace channel (`hostedCloudIdeUrl`) in **Gateway → Guardrails & Settings → Distribution & MDM** to route citizens directly to a managed Cloud Workstations or browser IDE environment when policy disallows local installs on personal laptops.
5. **Why `curl | bash` and `irm | iex` are disabled by default:**
   Hosted pipe-to-shell endpoints (`/setup/install.sh`, `install.ps1`, `uninstall.sh`, `uninstall.ps1`) return `HTTP 403 PIPE_TO_SHELL_DISABLED` unless an `org_admin` explicitly turns on `allowPipeToShellInstallers`. Telling public citizens to paste web URLs into a shell normalizes copy-paste malware and makes lookalike-domain phishing easy. Engineering teams that want one-line shell installs for internal technical pilots can still opt in explicitly under **Gateway → Guardrails & Settings → Distribution & MDM** (or use `client/setup/setup_laptop_unix.sh` / `setup_laptop_windows.ps1` from a local clone).
6. **Phase 1 Static Keys (15-Minute Testing / POC Only):**
   For quick Day-0 smoke tests before rolling out `agy-connect` or mTLS, mint an expiring personal key from **My Workspace** and run `client/setup/setup_laptop_unix.sh` or `setup_laptop_windows.ps1` (`--reset` / `-Reset` restores original config cleanly). Close Phase 1 in **Gateway → Guardrails & Settings → Workstation Access** before production GA.

All profiles skip Antigravity's Google Cloud / WIF / Billing Model prompts completely and route Antigravity App, `agy` CLI, VS Code, and Visual Studio directly through Governed Vertex AI PAYG. OTLP client tool telemetry routes through the local loopback DPoP proxy (`http://127.0.0.1:8787/agy-otel` with zero static keys) or directly to `<GATEWAY_URL>/agy-otel` in mTLS/Phase 1 modes. Full cross-OS setup, channel controls, ThaID / Partner deep-link handoff, and MDM kit guides live in [Admin and Developer Onboarding](docs/onboarding.md).

## Authentication Options

Configure single or multi-IdP authentication with Live Test-Before-Apply, group mappings, and Partner Portals under **Access → Identity & SSO** (and inspect enrolled workstations or audit trails under **Access → Devices & Keys** and **Access → Audit & Traces**):

| Mode / Integration | Provider | How it works |
| :--- | :--- | :--- |
| `gcp_identity` | Google Cloud Identity / Workspace | Cloud Run built-in IAP signs users in with no password screen and syncs groups via the Cloud Identity API; headless CLI installers and `agy-connect` route through the Gateway's allowlisted `/agy-broker/*` IAP relay. |
| `oidc_sso` | Microsoft Entra ID | Browser OIDC Auth Code with PKCE handles sign-in; Microsoft Graph syncs nested security groups every 15 minutes. |
| `oidc_sso` | Okta / Ping / Generic OIDC | Browser OIDC Auth Code with PKCE maps roles from token `groups` claims on login; the scheduled job revokes suspended keys. |
| `oidc_sso` (Path A) | ThaID / National Digital ID | Direct OIDC federation extracting `pid` (configurable via `oidcCitizenIdClaim`) into a PDPA-safe peppered HMAC-SHA256 `citizen_id_hash` for strict 1-citizen = 1-grant deduplication; raw National IDs are never stored. |
| Partner Handoff (Path B) | Third-Party Citizen Portals | Signed short-lived (`<= 300s`, single-use `jti`) partner assertions hit `POST /api/v1/auth/partner/handoff` (returns 1-click `deepLinks.antigravityIde` / `deepLinks.desktopApp`, signed artifact `downloads`, and optional `installCommands` when opted in) or `GET /api/v1/auth/partner/sso` (browser session launch with zero second login). |
| `local_pilot` | Standalone Local | Uses scrypt-hashed local accounts, signed session cookies, and optional domain- or invite-code-gated self-registration. |

Provider and ThaID / Partner setup steps live in [Admin and Developer Onboarding](docs/onboarding.md#1-identity-provider-prerequisites).

## Project Layout

```text
setup.sh        Day-0 preflight check (--doctor) and environment setup wizard
apps/           Fastify Control Plane API (api/) and Preline v5 Pro React UI (web/)
packages/       Shared TypeScript types, Zod schemas, and pricing math
gateway/        LiteLLM proxy config, DPoP/mTLS custom_auth, /agy-otel + /agy-broker relay, Redis Lua engine
client/         Zero-dep Go CLI v1.1.0 (agy-connect/), IDE extension v1.1.0 (agy-connect-vscode/), cross-OS scripts (setup/), MDM kits (mdm/{jamf,intune,linux}/), and legacy Python helper
packaging/      Native OS installer packaging (macos/ .pkg, windows/ WiX v4 .msi, linux/ .deb+.rpm+nfpm, winget/, homebrew/)
config/         Starter bootstrap JSON and IdP templates under config/templates/
environments/   example.env and gitignored per-environment deploy configs
db/             PostgreSQL DDL and optional BigQuery SQL views
infra/          Modular Terraform stack and deploy, bootstrap, and destroy scripts
scripts/        8-gate live E2E verification script (verify.sh) and dev mTLS cert generator
docs/           Setup, infrastructure, onboarding, operations, local dev guides, and UI screenshots (docs/images/)
```

## Documentation

- [Demo Guide & Seller Walkthrough](DEMOGUIDE.md): End-to-end 2-minute local demo flow, talk tracks, and feature walkthroughs across FinOps, Budgets, Models & Vault, Multi-IdP, and `My Workspace`.
- [Getting Started](docs/getting-started.md): Prerequisites, interactive and GitOps setup, bootstrap config schema, deploy, verify, and safe teardown.
- [Customer Handoff & APAC Replication](docs/customer-handoff.md): APAC region/Model Armor residency matrix, monthly GCP cost estimate, IT/InfoSec pre-flight checklist, and 15-minute POV runbook.
- [Infrastructure and Security](docs/infrastructure.md): GCP topology, Terraform modules, IAM, Zero-Key-Exposure G2C architecture, signed multi-OS release pipeline (`.github/workflows/release-client.yml`), 5-layer threat model, IAP `/agy-broker/*` relay, and runtime enforcement internals.
- [Admin and Developer Onboarding](docs/onboarding.md): Day-1 Multi-IdP setup, ThaID & Partner Portal deep-link federation, 5-step Model Onboarding & Credential Vault, distribution channels, zero-terminal IDE/installer onboarding, personal usage monitoring, 1-click revert, and Jamf/Intune/Linux MDM kits.
- [Day-2 Operations](docs/operations.md): Budget policies, `allowPipeToShellInstallers` guardrail, channel rollout toggles, `PinnedBrokerHosts` anti-phishing, device revocation (`<1s` Redis kill-switch), broker key & pepper rotation, cohort expiration, BigQuery SQL, and troubleshooting.
- [Local Development](docs/local-development.md): Local SQLite dev server, Docker Compose stack, test suites, and code layout.
- [Contributing](CONTRIBUTING.md): Prerequisites, 4-language test suite (`make test-all`), security conventions, and pull request checklist.
- [Security Policy](SECURITY.md) and [License (Apache 2.0)](LICENSE).
