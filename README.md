# Antigravity Enterprise Budget Gateway

Antigravity Enterprise Budget Gateway sits between Google Antigravity clients and Vertex AI Model Garden on a **100% Pay-As-You-Go (PAYG)** billing model (no Gemini Enterprise seat licenses required). It enforces hierarchical USD spend caps and native LiteLLM rate limits across users, teams/cohorts, business units, and organizations without patching IDE binaries, eliminates exposed static API keys through either a zero-key-exposure DPoP device broker (`agy-connect`) or corporate mTLS certificates, and scrubs sensitive data from prompts and responses inline with Google Cloud Model Armor.

- **Zero-key-exposure workstation auth (`agy-connect` + RFC 9449 DPoP & corporate mTLS):** Supports three rollout profiles — **`agy-connect` DPoP Broker** (pure Go CLI with `agy-connect doctor` self-diagnostics, OS Keychain/DPAPI/`libsecret` P-256 device key, 15-minute RAM-only `agy_bt_<jwt>`, zero static keys on disk), **Corporate mTLS Workstation Certificates** (GCP ALB `ServerTlsPolicy` + Jamf/Intune/Linux PKI including a Windows SCEP PEM bridge), and **Phase 1 Static Keys (Testing / POC Only)** with a 1-click admin kill-switch (`allowPhase1StaticKeys`) before GA.
- **Citizen-safe zero-terminal distribution, calm Portal & Thai (`th-TH`) i18n:** Onboards citizens and developers without terminal commands via the Antigravity IDE extension (`gov-agy.agy-connect` on Open VSX / `.vsix`), signed OS installers (macOS `.pkg`, Windows per-user WiX v4 `.msi`, Linux `.deb`/`.rpm`) with `agy-connect://` deep links and `winget` / Homebrew manifests, turnkey Jamf / Intune / Linux MDM kits, or an optional hosted Browser Workspace. The Developer Portal offers a restrained, calm interface with an **English (`en`) / Thai (`th-TH`)** language toggle. Pipe-to-shell scripts (`curl | bash` / `irm | iex`) are disabled by default (`HTTP 403 PIPE_TO_SHELL_DISABLED`), and every channel backs up `~/.gemini/config/config.json` automatically before editing.
- **Government-to-Citizen (G2C) & ThaID / Partner Portal federation:** Supports direct National Digital ID / ThaID OIDC (`pid` claim hashed via peppered HMAC-SHA256 into `citizen_id_hash` — raw 13-digit National IDs are never stored) and zero-double-login trusted partner handoffs (`POST /api/v1/auth/partner/handoff` and `GET /api/v1/auth/partner/sso`) with strict 1-citizen = 1-grant deduplication, per-user device limits, and cohort expiration timestamps (`team.expiresAt`).
- **O(1) 2-axis budget & velocity governance:** Enforces hierarchical micro-USD caps in Memorystore Redis via O(1) inflight reservation sums (`org`, `bu`, `team`, `user`, plus `user_daily` loop guardrails) before invoking Model Armor, with 70% and 85% alerts, 90% auto-downgrade to `gemini-4-hydrogen`, per-scope model allowlist intersection (`Org ∩ BU ∩ Team ∩ User`), and 100% fail-closed HTTP 429 hard stops, while syncing optional TPM, RPM, and concurrency limits into LiteLLM OSS.
- **Unified Settings, Tenant Config Export/Import & FinOps (FOCUS 1.2):** Consolidates guardrails, authentication, distribution channels, telemetry, and sanitized **Tenant Config Export / Import** (`GET /api/v1/ops/export-config` and `POST /api/v1/ops/import-config?dryRun=true`) inside **Settings** for clean environment promotion with zero secret leakage. Breaks down every scope (`Org -> BU -> Team -> Engineer`) across **Overview**, **Efficiency & Waste**, **What-If Simulator**, **Tools & Agent** (dual-layer Gateway Wire + `/agy-otel` OTLP tool telemetry), and **Chargeback & FOCUS** (Cost-Center BvA ledger, FOCUS 1.2 CSV exports, Slack/Teams digests).
- **Inline Model Armor SDP, Gateway `/ui` lockdown & split-plane BigQuery:** Scans native Google GenAI prompts and incremental SSE windows regionally using Cloud DLP inspect and de-identify templates, locks down LiteLLM's built-in `/ui` console (`DISABLE_ADMIN_UI=true` -> HTTP 404), and separates metadata-only FinOps usage (`ag_finops`) from CMEK-encrypted, redacted SOC prompt audits (`ag_audit_prompts`).

## How It Works

```mermaid
flowchart LR
    CLIENT["Antigravity App / CLI / IDEs"] -->|"127.0.0.1:8787 (agy-connect)\nor mTLS Client Cert"| GW["LiteLLM Gateway\n(/v1beta/*, /agy-otel/*, /agy-broker/*)"]
    GW -->|"IAP Relay (IAM ID Token)\nfor /agy-broker/*"| CP["Control Plane\n(Admin UI, SSO, ES256 Broker)"]
    BROWSER["Browser\n(Workspace / Entra / Okta / ThaID)"] --> CP
    CP <--> SQL["Cloud SQL"]
    CP <--> REDIS["Memorystore Redis"]
    GW <--> SQL
    GW <--> REDIS
    GW --> MA["Model Armor"]
    GW --> VTX["Vertex AI"]
    GW --> BQ["BigQuery\n(ag_finops + CMEK ag_audit_prompts)"]
```

In **Zero-Key-Exposure Broker mode**, developers or citizens enroll once with `agy-connect` (via browser SSO or a 5-minute Partner Portal bootstrap code). `agy-connect` keeps a device P-256 key and rotating refresh token in the OS Keychain, mints 15-minute RAM-only `agy_bt_<jwt>` tokens, signs per-request RFC 9449 DPoP proofs for both inference and OTLP telemetry (`127.0.0.1:8787/agy-otel`), and never writes a static `sk-...` key to disk. On every inference call, the Gateway verifies the DPoP proof and instant Redis revocation state, checks and reserves budget atomically in Redis Lua, runs Model Armor inline, forwards approved requests to Vertex AI with Gemini Enterprise attribution headers, and streams telemetry to BigQuery.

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

Container images build remotely in Cloud Build (including all 6 cross-compiled `agy-connect` Go binaries, the zero-dependency `agy-connect.vsix` IDE extension, and Linux `.deb`/`.rpm` packages baked into the Control Plane container with unified `SHA256SUMS`), so Docker and Go are not required locally. Install `gcloud`, `terraform >= 1.7`, `python3 >= 3.10`, and `openssl`, then check your workstation:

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
| `make doctor` | Check local deployment prerequisites (`setup.sh --doctor`) |
| `make init` | Run the interactive environment setup wizard (`setup.sh`) |
| `make deploy ENV=pilot` | Build images remotely and deploy the GCP Terraform stack with isolated env state |
| `make verify ENV=pilot` | Run the full 8-gate live HTTPS end-to-end verification suite |
| `make verify-prod ENV=prod` | Run read-only `--prod-safe` verification (Gates 1, 2, 3, 7, 8; safe after closing Phase 1) |
| `make destroy ENV=pilot` | Remove Terraform-managed `agy-*` resources while keeping the project |
| `make dev` | Start the local SQLite Control Plane API and React UI |
| `make test` | Run TypeScript (Vitest) and Python (`unittest`) test suites |
| `make docker-up` | Start local PostgreSQL, Redis, LiteLLM Gateway, and Control Plane |

## Deployment Modes and Sizing

| Option | Default (`multi_device` / `pilot`) | Private or HA (`internal_vpc` / `ha_prod`) |
| :--- | :--- | :--- |
| Ingress (`MODE`) | `multi_device`: Public `*.run.app` Cloud Run HTTPS with optional Cloud Run IAP + Gateway `/agy-broker/*` relay; no VPN or custom CA needed | `internal_vpc`: `INGRESS_TRAFFIC_INTERNAL_ONLY` behind a Regional Internal HTTPS ALB (`*.corp.internal`) for VPN or Interconnect access |
| Sizing (`SIZING`) | `pilot`: Zonal Cloud SQL (`db-custom-2-7680`), 1 GiB Basic Redis, 30-day SOC retention (`OIDC_ENFORCE=true` by default for `gcp_identity` and `oidc_sso`) | `ha_prod`: Regional HA Cloud SQL (`db-custom-4-15360`) with deletion protection, 4 GiB Standard HA Redis, 90-day SOC retention, `OIDC_ENFORCE=true` |

See [Infrastructure and Security](docs/infrastructure.md#sizing-profiles-ingress-modes-and-org-policies) for custom domains, Cloud Armor, and GCP organization policy compatibility.

## Day-1 Onboarding (Citizen-Safe Zero-Terminal Distribution)

After `make deploy` finishes, open the **Admin Console URL**, complete the 4-step Setup Wizard, and pick your active distribution channels in **Settings → Client Distribution** (or promote a sanitized config bundle via **Settings → Import / Export**):

1. **Antigravity IDE Extension (Default Primary Channel — Zero Terminal):**
   Install `gov-agy.agy-connect` from Open VSX (or download `agy-connect.vsix` from your portal) and click the portal's 1-click `antigravity://gov-agy.agy-connect/enroll?...` deep link. The extension confirms the exact broker hostname before enrolling, runs an in-process `127.0.0.1:8787` ES256 DPoP proxy backed by VS Code `SecretStorage`, snapshots `~/.gemini/config/config.json` automatically, and reverts in one click via **Antigravity Connect: Disconnect & Restore Original Config**.
2. **Signed OS Desktop Installers & Package Managers (`agy-connect://` Deep Link — Zero Terminal):**
   For `agy` CLI, Antigravity Desktop App, and multi-IDE users, distribute signed native packages — macOS universal `.pkg` (`AgyConnect.app`), Windows per-user WiX v4 `.msi` (no Admin UAC prompt), and Linux `.deb` / `.rpm` — or publish to `winget` (`winget install ThailandGov.AgyConnect`) and Homebrew (`brew install agy-connect`). Each installer registers the `agy-connect://` URI handler, enforces HTTPS and compile-time `PinnedBrokerHosts` against deep-link phishing, and runs a clean config revert on uninstall (or `agy-connect revert --yes`).
3. **Enterprise MDM Kits (Managed Corporate Fleets):**
   Push system-level `admin_settings.json` + `/usr/local/bin/agy-connect` (Broker mode) or corporate X.509 certificates (mTLS mode with `enable_gateway_mtls = true` in Terraform) via Jamf Pro, Microsoft Intune (including `export_windows_scep_cert.ps1`), or Linux `systemd` + Ansible.
4. **Hosted Browser Workspace (Optional Tier-0 Zero-Local-Footprint):**
   Enable the Browser Workspace channel (`hostedCloudIdeUrl`) to route citizens directly to a managed Cloud Workstations or browser IDE environment when policy disallows local installs on personal laptops.
5. **Why `curl | bash` and `irm | iex` are disabled by default:**
   Hosted pipe-to-shell endpoints (`/setup/install.sh`, `install.ps1`, `uninstall.sh`, `uninstall.ps1`) return `HTTP 403 PIPE_TO_SHELL_DISABLED` unless an `org_admin` explicitly turns on `allowPipeToShellInstallers`. Telling public citizens to paste web URLs into a shell normalizes copy-paste malware and makes lookalike-domain phishing easy. Engineering teams that want one-line shell installs for internal technical pilots can still opt in explicitly under **Gateway → Operations → Client Distribution Channels** (or use `client/setup/setup_laptop_unix.sh` / `setup_laptop_windows.ps1` from a local clone).
6. **Phase 1 Static Keys (15-Minute Testing / POC Only):**
   For quick Day-0 smoke tests before rolling out `agy-connect` or mTLS, mint an expiring personal key from **Dev Portal** and run `client/setup/setup_laptop_unix.sh` or `setup_laptop_windows.ps1` (`--reset` / `-Reset` restores original config cleanly). Close Phase 1 in **Gateway → Operations** before production GA.

All profiles skip Antigravity's Google Cloud / WIF / Billing Model prompts completely and route Antigravity App, `agy` CLI, VS Code, and Visual Studio directly through Governed Vertex AI PAYG. OTLP client tool telemetry routes through the local loopback DPoP proxy (`http://127.0.0.1:8787/agy-otel` with zero static keys) or directly to `<GATEWAY_URL>/agy-otel` in mTLS/Phase 1 modes. Full cross-OS setup, channel controls, ThaID / Partner deep-link handoff, and MDM kit guides live in [Admin and Developer Onboarding](docs/onboarding.md).

## Authentication Options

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
apps/           Fastify Control Plane API (api/) and React Admin UI (web/)
packages/       Shared TypeScript types, Zod schemas, and pricing math
gateway/        LiteLLM proxy config, DPoP/mTLS custom_auth, /agy-otel + /agy-broker relay, Redis Lua engine
client/         Zero-dep Go CLI (agy-connect/), VS Code/Antigravity extension (agy-connect-vscode/), cross-OS scripts (setup/), MDM kits (mdm/{jamf,intune,linux}/), and legacy Python helper
packaging/      Native OS installer packaging (macos/ .pkg, windows/ WiX v4 .msi, linux/ .deb+.rpm+nfpm, winget/, homebrew/)
config/         Starter bootstrap JSON and IdP templates under config/templates/
environments/   example.env and gitignored per-environment deploy configs
db/             PostgreSQL DDL and optional BigQuery SQL views
infra/          Modular Terraform stack and deploy, bootstrap, and destroy scripts
scripts/        8-gate live E2E verification script (verify.sh) and dev mTLS cert generator
docs/           Setup, infrastructure, onboarding, operations, and local dev guides
```

## Documentation

- [Getting Started](docs/getting-started.md): Prerequisites, interactive and GitOps setup, bootstrap config schema, deploy, verify, and safe teardown.
- [Customer Handoff & APAC Replication](docs/customer-handoff.md): APAC region/Model Armor residency matrix, monthly GCP cost estimate, IT/InfoSec pre-flight checklist, and 15-minute POV runbook.
- [Infrastructure and Security](docs/infrastructure.md): GCP topology, Terraform modules, IAM, Zero-Key-Exposure G2C architecture, signed multi-OS release pipeline (`.github/workflows/release-client.yml`), honest 5-layer threat model, IAP `/agy-broker/*` relay, and runtime enforcement internals.
- [Admin and Developer Onboarding](docs/onboarding.md): Day-1 IdP setup, ThaID & Partner Portal deep-link federation, Admin Client Distribution Channels, zero-terminal IDE/installer onboarding & 1-click revert, and Jamf/Intune/Linux MDM kits.
- [Day-2 Operations](docs/operations.md): Budget policies, `allowPipeToShellInstallers` guardrail, channel rollout toggles, `PinnedBrokerHosts` anti-phishing, device revocation (`<1s` Redis kill-switch), broker key & pepper rotation, cohort expiration, BigQuery SQL, and troubleshooting.
- [Local Development](docs/local-development.md): Local SQLite dev server, Docker Compose stack, test suites, and code layout.
- [Security Policy](SECURITY.md) and [License (Apache 2.0)](LICENSE).
