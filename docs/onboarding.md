# Admin and Developer Onboarding (Day 1)

Use this guide after deploying to GCP to configure your identity provider, budgets, and models in the Admin Console, then connect developer workstations across macOS, Windows, and Linux.

> **Running a public-sector or citizen AI grant program?** Complete Part 1 for core platform setup, then see [Citizen and Public-Sector Programs](citizen-programs.md) for ThaID OIDC, Partner Portal zero-double-login handoff, cohort expirations, and public distribution guardrails.

## Part 1: Admin Setup

### 1. Choose Your Identity Mode (Standalone Local vs. Corporate IdP)

You do not need an external identity provider to start operating the platform. Choose either path below and switch anytime without redeploying:

- **Path 1: Start with Ready Admin (Standalone Local, Zero Mock Data):** Deploy with `./setup.sh --starter` (or run `make start-local` locally). Admins land directly in the Admin Console with zero forced wizard lockout and zero synthetic spend. Add local users under **Budgets -> People -> Provision User** with an initial password (min 10 characters, with built-in secure generator and copy button), or reset a local user's password anytime in **Edit User**. A dismissible Quick Start strip stays at the top until you finish setup or connect an IdP.
- **Path 2: Connect Corporate IdP (Google Cloud Identity / Entra ID / Okta / OIDC):** Configure during `./setup.sh` or add later from **Access -> Identity & SSO** (or **Setup Wizard** in the sidebar). All OIDC providers (Entra ID, Okta, Ping, Keycloak) use Auth Code with PKCE (`S256`) and this exact Web Redirect URI: `https://<ADMIN_CONSOLE_HOST>/api/v1/auth/oidc/callback`.

#### Google Cloud Identity (`gcp_cloud_identity`)

The Control Plane reads Google Groups through `https://cloudidentity.googleapis.com/v1` using GCE Metadata Server tokens scoped to `cloud-identity.groups.readonly`, with no static service account keys needed.

1. Look up your directory customer ID (`C0xxxxxxx`) and Control Plane service account email:
   ```bash
   gcloud organizations list --format='value(owner.directoryCustomerId)'
   terraform -chdir=infra/terraform output -raw control_plane_sa_email
   # agy-control-plane-sa-<env>@my-gcp-project.iam.gserviceaccount.com
   ```
2. Open `https://admin.google.com` → **Account → Admin roles → Groups Reader** → **Assign admin → Assign service accounts**, add the Control Plane service account email, and click **Assign Role**.

Cloud Run IAP login works immediately. Until **Groups Reader** propagates, directory sync reports `syncMode: "jit_claims_only"`.

#### Microsoft Entra ID (`entra_id`)

Browser SSO uses OIDC Auth Code + PKCE (`S256`), and directory sync reads Microsoft Graph via `client_credentials`.

1. In the Microsoft Entra admin center, open **Identity → Applications → App registrations → New registration** and add the Redirect URI `https://<ADMIN_CONSOLE_HOST>/api/v1/auth/oidc/callback`.
2. Under **Token configuration**, add a **Groups claim** to ID tokens. Under **API permissions**, add Microsoft Graph **Application** permissions `GroupMember.Read.All` and `User.Read.All`, then click **Grant admin consent**.
3. Under **Certificates & secrets**, create a client secret, push it to Secret Manager (never commit it to Git or `tfvars`), and roll a fresh Control Plane revision:
   ```bash
   printf '%s' '<YOUR_ENTRA_CLIENT_SECRET>' | gcloud secrets versions add "agy-oidc-client-secret-<ENV>" --data-file=- --project="my-gcp-project" --quiet
   gcloud run services update "agy-control-plane-<ENV>" --region="<REGION>" --project="my-gcp-project" --update-labels="secret-rev=$(date +%s)"
   ```
4. Record your **Directory (tenant) ID**, **Application (client) ID**, and **Group Object IDs (GUIDs)** for Step 3.

#### Generic OIDC: Okta, Ping Identity, Keycloak (`generic_oidc`)

1. Register an OIDC Auth Code + PKCE (`S256`) web app using Redirect URI `https://<ADMIN_CONSOLE_HOST>/api/v1/auth/oidc/callback`.
2. Expose group memberships in the ID token or `/userinfo` claim matching `oidcGroupsClaim` (default `groups`). Sign-in requests `openid email profile groups` (override via `oidcScopes`).
3. Upload the client secret to `agy-oidc-client-secret-<ENV>` and roll a Control Plane revision using the commands in the Entra ID section.

Because generic OIDC has no standard directory listing API, sync runs in `jit_claims_only` mode: group memberships update on login while the 15-minute job revokes offboarded users.

#### Standalone Local (`standalone_local` / `local_pilot`)

No external IdP setup is required. `infra/scripts/bootstrap_gcp.sh` seeds the session secret, initial admin password, and optional invite code in Secret Manager. Admins can provision local accounts with initial passwords (10+ characters) and rotate/reset local passwords directly in **Budgets -> People**.

#### Role Management Modes & Automatic Periodic Offboarding

When a corporate IdP is connected, choose how roles are governed under **Access -> Identity & SSO**:

- **Platform-Managed Roles (`platform_managed`, IdP Syncs Users & Offboarding Only):** Your corporate IdP handles SSO sign-in, periodic directory sync, and employee departures, while admins assign and change RBAC roles (`org_admin`, `bu_admin`, `team_manager`, `finops_viewer`, `developer`) inside the Admin Console (**Budgets -> People**). Scheduled IdP syncs preserve platform-assigned roles and never overwrite them.
- **IdP Group-Mapped Roles (`idp_group_mapped`):** Corporate IdP groups map directly to teams and RBAC roles using priority rules (lowest integer priority wins when a user belongs to multiple groups).
- **Automatic Periodic Directory Sync & Automatic Offboarding:** The scheduled sync job runs periodically (default every 15 minutes, configurable) when `autoOffboardEnabled` is on. If an employee leaves the company or is disabled/removed in the corporate IdP, the platform automatically marks the user `offboarded`, revokes all active virtual keys and enrolled DPoP devices, clears Redis budget and auth caches immediately, and writes a `user.idp_offboarded` admin audit event.

### 2. First Sign-In and Bootstrap Admin Handoff

Fetch your Admin Console URL (and, for non-IAP modes, your Day-0 bootstrap password):

```bash
terraform -chdir=infra/terraform output -raw admin_console_url
gcloud secrets versions access latest --secret="agy-bootstrap-admin-password-<ENV>" --project="my-gcp-project"
```

- **`local_pilot` / Quick Starter (`--starter`):** Sign in with `ADMIN_USER_EMAIL` and the bootstrap password. You land directly in the Admin Console (no forced full-screen wizard lockout). Use the Quick Start strip to add local users, connect a corporate IdP, or open the Setup Wizard anytime. If `SELF_SERVE_REQUIRE_INVITE_CODE="true"`, also fetch `agy-self-serve-invite-code-<ENV>` for pilot self-registration.
- **`gcp_identity`:** Open the URL in Chrome signed in as `ADMIN_USER_EMAIL` (listed in `iap_access_members`). Cloud Run IAP signs you in directly to the Admin Console with no password prompt.
- **`oidc_sso`:** Sign in with `ADMIN_USER_EMAIL` and the bootstrap password (`POST /api/v1/auth/login`). Finish connecting your IdP, verify SSO login, and check **Retire temporary bootstrap password upon activation** (`retireBootstrapAdmin: true`). Local password login is then blocked (`HTTP 403 BOOTSTRAP_ADMIN_RETIRED`) and all users sign in through SSO.

### 3. Optional 4-Step Setup Wizard

Admins land directly in the Admin Console on first sign-in. Open **Setup Wizard** anytime from the sidebar, the Quick Start strip, or **Gateway -> Guardrails & Settings** (`/api/v1/onboarding/*`). Non-org-admins receive `HTTP 403` on onboarding writes.

| Step | Endpoints | What You Configure |
| :--- | :--- | :--- |
| **1. Connect IdP & Discover Groups** | `POST /api/v1/onboarding/test-idp`, `POST /api/v1/onboarding/idp` | Confirm provider fields (`gcpDomain`/`gcpCustomerId`, `entraTenantId`/`entraClientId`, `oidcIssuerUrl`/`oidcClientId`, or `allowLocalSelfRegistration`), click **Test IdP & Discover Live Groups** (SSRF-checked HTTPS discovery + JWKS, `AUTH_MODE` check, live group probe, admin-lockout check), set sync interval (default `15` min) and `autoOffboardEnabled: true`. |
| **2. Organization, Teams & Budgets** | `POST /api/v1/onboarding/test-billing`, `POST /api/v1/onboarding/billing` | Create BUs and teams (optional ISO-8601 `expiresAt` per team), set org/BU/team caps and thresholds (`70%` / `85%` / `90%` / `100%`), and optionally test your BigQuery Billing Export table (`<BILLING_PROJECT>.<DATASET>.gcp_billing_export_v1_<ID>`). Cross-project tables need `roles/bigquery.dataViewer` for `agy-control-plane-sa-<env>`; leaving it blank reports `NOT_CONFIGURED`. Policies push to Redis immediately. |
| **3. Role Mappings & Unmapped Policy** | `POST /api/v1/onboarding/role-mappings` | Starter templates (`config/templates/gcp-identity.json`, `entra-id.json`, `oidc.json`) ship with `"roleMappings": []`. Map each `idpGroupId` (Google Group email, Entra GUID, or OIDC group name) to `teamId`, `assignedRole`, and integer `priority` (`1`–`1000`, lowest wins). Set `unmappedUserPolicy` to `deny` (enterprise default: `HTTP 403 UNMAPPED_IDP_GROUP` / `?auth_error=unmapped_group`) or `jit_default_team` (auto-provisions as `developer` in `defaultTeamId` at `$100/month`, `$25/day`). |
| **4. Sync Users, Auth Mode & Activate** | `POST /api/v1/onboarding/sync-idp-users`, `/users`, `/complete` | Click **Sync Users from IdP Now** (or bulk-add up to 100 local users with `>= 10`-char passwords), pick your workstation auth mode (Local Broker `agy-connect`, Corporate mTLS which sets `allowPhase1StaticKeys: false`, or temporary Phase 1 Static Keys for 2–5 laptop POCs), download OS MDM config, complete bootstrap handoff, and activate. |

After activation, open **Gateway → Models & Vault**, click **Test Live** on `gemini-4-hydrogen`, and confirm a live Vertex AI reply (`executionMode: "live_gateway"`) before inviting developers.

#### 5-Role Permissions Matrix (`Access -> Roles & Permissions`)

Every backend API route and frontend control uses the same canonical 5-role capability matrix (`packages/shared/src/rbac.ts`). Open **Access -> Roles & Permissions** in the Admin Console to inspect active user counts per role, auth posture, role management mode, and Segregation of Duties rules, or click any role card to open **Budgets -> People** pre-filtered to that role.

| Role | Scope | Org/BU Structure & Caps | Teams, Users & Member Caps | Top-Ups & Emergency Overrides | Models & Credential Vault | Simulator & System Health | Guardrails & Settings | Identity, Roles & Devices | Audit & Activity |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `org_admin` | Full Organization | Full CRUD & Caps | Full CRUD & Caps | Approve all + Emergency (all scopes) | Full CRUD + Vault | Simulator + Health | Full Read/Write + Setup Wizard | Full IdP Sync + Roles + Devices/Keys | FinOps, Tools, SOC Prompt, Admin Audit |
| `bu_admin` | Own Business Unit | View only | Own BU teams/users/caps (no self cap, no `org_admin` edits) | Approve own BU (non-self) + Emergency (own BU teams & non-self/non-`org_admin` users only) | Read-only Models (no Vault) | Simulator + Health | Read-only Settings (can download BU MDM kits) | Read-only IdP + Roles + Own BU Devices/Keys | Own BU FinOps, Tools, SOC Prompt, Admin Audit |
| `team_manager` | Own Team | View only | Edit own team member caps (no own team cap or personal cap) | Approve own team user requests (non-self); request team top-ups | Read-only Models | Simulator only (no System Health) | No | Roles + Own Team Devices/Keys (no IdP) | Own Team FinOps & Tools (no SOC, no Admin Audit) |
| `finops_viewer` | Full Organization (Read-Only) | View only | View only (+ CSV export) | View only (no Approve, Reject, Request, or Emergency) | Read-only Models | System Health only (no Simulator) | No | Roles only (no IdP, no Devices/Keys) | Org-wide FinOps, Tools, Alerts (+ CSV/FOCUS; no SOC, no Admin Audit) |
| `developer` | Own Account | None | None | Request own top-ups in **My Workspace** | View available models in Portal | None | None | Own Devices/Keys in **My Workspace** | Own usage in **My Workspace** |

**Segregation of Duties (enforced in both API and UI):**

- **No self-cap editing:** `bu_admin` cannot edit their own Business Unit cap or personal user cap; `team_manager` cannot edit their own team cap or personal user cap.
- **No self-approval or self-emergency top-ups:** No user can approve a top-up they requested or targeting their own user account, and `bu_admin` cannot issue emergency top-ups to Org, own BU, self, or `org_admin` accounts.
- **Last Org Admin protection:** The final active `org_admin` cannot be demoted, suspended, or offboarded.
- **Anti-escalation & BU boundary:** `bu_admin` cannot create, edit, reset passwords for, or offboard `org_admin` users or users outside their own Business Unit.

#### Day-2 Multi-IdP Setup Wizard (`Access → Identity & SSO`)

After initial setup, **Access** shows a live IdP health indicator (`Connected`, `Action Required`, `Local Mode`, or `Not Configured`). Click **Set Up IdP** or **+ Connect IdP** to run the 5-step guided wizard:

1. **Provider & Priority:** Pick Google Cloud Identity, Microsoft Entra ID, Generic OIDC, or Standalone Local, then assign a name, priority rank (lower number = higher authority), and optional allowed email domains.
2. **Connection Details:** Fill only the fields required by that provider alongside copyable Service Account email or OIDC Redirect URI instructions.
3. **Live Pre-Flight Test (Required):** Calls `POST /api/v1/identity/test-connection` against unsaved settings (zero DB writes) to verify `AUTH_MODE`, SSRF-guarded OIDC discovery, live JWKS keys, server secrets, live group discovery, and admin-lockout safety. Critical failures block apply; soft warnings require acknowledgement.
4. **Group Mappings & Dry-Run Sync:** Map discovered groups and preview creates, updates, offboards, or unlinks via `POST /api/v1/identity/sync?dryRun=true`.
5. **Review Diff & Apply:** Commit the source and mappings, and optionally trigger a live sync. Partner Portals also support pre-save checks via `POST /api/v1/identity/partners/test`.

When running multiple IdPs, configure cross-source reconciliation via **Edit Multi-IdP Rules** (`PUT /api/v1/identity/policies`) and review conflicts in **Users & Multi-IdP Links**:

| Policy Field | Default | Options |
| :--- | :--- | :--- |
| `accountLinkingPolicy` | `verified_email` | `verified_email` links matching verified emails across IdPs to one user and budget cap; `strict_per_source` isolates each IdP unless linked manually. |
| `multiIdpConflictPolicy` | `source_priority` | `source_priority` lets the lowest rank govern team and role; `highest_privilege` keeps the higher RBAC role; `manual_review` holds access and queues conflicts for Org Admin review. |
| `crossSourceOffboardPolicy` | `primary_authoritative` | `primary_authoritative` offboards and revokes keys when removed from the Primary IdP (secondary removal only unlinks that identity); `all_sources_absent` waits until absent from every active IdP. |

### 4. Configuring Distribution Channels (`Gateway → Guardrails & Settings`)

Review **Gateway → Guardrails & Settings → Distribution & MDM** before sharing **My Workspace** (`/?mode=portal`). Changes persist via `PUT /api/v1/ops/settings` and publish immediately to `GET /api/v1/setup/manifest`. **My Workspace** includes an English (`en`) / Thai (`th-TH`) header switcher, and **Guardrails & Settings** also houses **Guardrails & Models**, **Workstation Access**, **Telemetry & Alerts**, and **Tenant Config Export / Import** (`GET /api/v1/ops/export-config`, `POST /api/v1/ops/import-config?dryRun=true`).

| Setting (`PUT /api/v1/ops/settings`) | Default | Purpose |
| :--- | :--- | :--- |
| `primaryDistributionChannel` | `ide_extension` | Default highlighted card in **My Workspace** and partner handoff (`ide_extension`, `desktop_installer`, `browser_workspace`, or `pipe_to_shell`). |
| `distIdeExtensionEnabled` | `true` | Shows the IDE extension card (`antigravity://<publisher>/enroll?...`, Open VSX link, and `<SETUP_BASE>/extension.vsix`). |
| `distDesktopInstallerEnabled` | `true` | Shows signed desktop installers (`.pkg`, `.msi`, `.deb`, `.rpm`), Winget/Homebrew commands, and `agy-connect://enroll?...`. |
| `distMdmKitsEnabled` | `true` | Exposes Jamf Pro, Microsoft Intune, and Linux Ansible/systemd MDM bundle downloads. |
| `distBrowserWorkspaceEnabled` | `false` | Enables a **Launch Browser Workspace** button pointing to `hostedCloudIdeUrl` (for example, Cloud Workstations). |
| `allowPipeToShellInstallers` | `false` | Server-side kill switch for `install.sh`, `install.ps1`, `uninstall.sh`, and `uninstall.ps1` (returns `HTTP 403 PIPE_TO_SHELL_DISABLED` when `false`). |
| `extensionPublisherId` | `gov-agy.agy-connect` | Publisher and extension ID (`<publisher>.<name>`) used to build `antigravity://<publisherId>/enroll?...` links. |
| `extensionMarketplaceUrl` | `null` | Optional Open VSX listing URL shown beside the direct `.vsix` download. |
| `officialDownloadDomain` | `null` | Optional branded `https://` download origin replacing the default host in manifests and portal links. |
| `hostedCloudIdeUrl` | `null` | Required `https://` URL when `distBrowserWorkspaceEnabled` is `true`. |
| `allowManagedVaultApiKeys` | `true` | Allows storing external model keys in LiteLLM's encrypted vault (**Guardrails & Models**). Set `false` to enforce GCP Secret Manager (`agy-ext-*`) only. |

Use **Artifact Availability** (or `curl -fsS "<SETUP_BASE>/manifest"`) to confirm packaged files. Every Control Plane image bundles `agy-connect.vsix`, 6 Go binaries, and Linux `.deb`/`.rpm` packages in `/app/client-downloads`; signed macOS `.pkg` and Windows `.msi` packages come from `.github/workflows/release-client.yml`.

### 5. Adding Models and External Provider Keys (`Gateway → Models & Vault`)

Four Gemini 4 models ship active via `gateway/config.yaml`. With `general_settings.store_model_in_db: true`, Org Admins can add Vertex Model Garden partner models, private Vertex Dedicated Endpoints, or external API models with zero Cloud Run redeploys.

| Backend | Egress Boundary | Upstream Auth | Billing Reconciliation | Wire Protocol | When to Use |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Vertex AI Model Garden (MaaS)** | `in_perimeter_gcp` | Keyless GCP ADC (`agy-gateway-sa`) | `gcp_billing_export` | `genai`, `anthropic`, `openai` | Default for Gemini 4 and Vertex-hosted partner models (Claude, GPT, Grok, Llama 4, DeepSeek R1, Mistral) under one Cloud Billing invoice. |
| **Vertex AI Dedicated Endpoint** | `in_perimeter_gcp` | Keyless GCP ADC (`agy-gateway-sa`) | `gcp_billing_export` | `genai`, `openai` | Fine-tuned models or private GPU/TPU endpoints at `projects/<project>/locations/<region>/endpoints/<id>`. |
| **External Provider / OpenAI-Compatible** | `external_egress` | GCP Secret Manager (`agy-ext-*`, recommended) or LiteLLM Vault | `gateway_estimated_only` | `openai`, `anthropic`, `genai` | Direct OpenAI, Anthropic, xAI, Azure OpenAI, DeepSeek, Mistral, or an internal HTTPS OpenAI-compatible gateway. |

Open **Gateway → Models & Vault**, check the **Executive Readiness** strip (`GET /api/v1/models/onboarding-readiness`), and click **+ Onboard Model**:

1. **Source & Boundary:** Choose Model Garden MaaS (`GET /api/v1/models/discover-model-garden`), Dedicated Endpoint, or External Provider API Key.
2. **Endpoint & Credential:** Set alias (`modelId`), display name, upstream ID/endpoint, wire protocol, and external credential if needed. Raw keys are never saved in Control Plane PostgreSQL or returned by GET APIs.
3. **Pricing & Guardrails:** Set USD per 1M token rates (input, output, cached input, thinking output), long-context thresholds, and the 90% auto-downgrade fallback (typically `gemini-4-hydrogen`).
4. **Pre-Flight Completion Gate:** Run `POST /api/v1/models/test-candidate` against unsaved settings. Passing issues a single-use, 15-minute HMAC `verificationToken` bound to those exact fields (edits to Steps 1–3 invalidate it; publishing without it fails with `HTTP 412 PREFLIGHT_CHECK_INCOMPLETE`). You can also save an unready model as an inactive `draft` and verify later via **Promote to GA**.
5. **Rollout & Publish:** Launch in **Pilot** (adds `modelId` to selected teams' `allowedModelIds`), then click **Promote to GA** (`POST /api/v1/models/:modelId/promote`). Publishing registers the route via LiteLLM `/model/new`, syncs pricing to Redis `agy:model:<modelId>`, and updates MDM bundles. External models require an egress acknowledgement.

#### Setting Up GCP Secret Manager (`agy-ext-*`) Keys

For production, store external API keys in GCP Secret Manager using the mandatory `agy-ext-` prefix (platform secrets like `agy-pg-password-*` are blocked by Control Plane and `gateway/callbacks.py`):

```bash
gcloud secrets create "agy-ext-openai-prod" --replication-policy="automatic" --project="my-gcp-project"
printf '%s' '<YOUR_PROVIDER_API_KEY>' | gcloud secrets versions add "agy-ext-openai-prod" --data-file=- --project="my-gcp-project" --quiet
```

List the secret in `environments/<env>/overrides.tfvars` and apply Terraform so `agy-gateway-sa-<env>` receives `roles/secretmanager.secretAccessor` (also grant `roles/secretmanager.viewer` to `agy-control-plane-sa-<env>` for metadata checks):

```hcl
external_provider_secret_ids = [
  "agy-ext-openai-prod",
]
```

Register `projects/my-gcp-project/secrets/agy-ext-openai-prod/versions/latest` under **Provider Credentials → + Add External Credential** and click **Test Connectivity**. Optionally set `allowManagedVaultApiKeys: false` in **Guardrails & Models** to enforce Secret Manager references only.

> **Critical Warning: Never rotate `LITELLM_SALT_KEY` (`agy-litellm-salt-key-<env>`) after DB-backed models exist.**
> LiteLLM encrypts vault credentials (`storageMode: "litellm_encrypted_vault"`) with `LITELLM_SALT_KEY`. Rotating it permanently breaks decryption for all existing DB-backed routes. See [Day-2 Operations](operations.md) before rotating gateway secrets.

---

## Part 2: Rolling Out to Developers (macOS, Windows, Linux)

### 1. Governed Gateway PAYG vs. Direct GCP PAYG / WIF

All traffic through this gateway is billed Pay-As-You-Go on Vertex AI (`aiplatform.googleapis.com`) under one central service account (`agy-gateway-sa`). You do not need Gemini Enterprise seats, Workspace AI Credits, per-developer `roles/aiplatform.user` IAM grants, or GCP Workforce Identity Federation (WIF) pools.

Once `~/.gemini/config/config.json` or MDM `admin_settings.json` points to the gateway, Antigravity App, `agy` CLI, VS Code, and Visual Studio skip **Continue with Google Cloud**, **Use Advanced SSO / WIF Config**, and **Select Billing Model** automatically.

| Deployment Pattern | Billing Model | Sign-In Inside Antigravity | Per-Dev GCP IAM? | Real-Time USD Caps, 90% Downgrade & Model Armor | Supported Surfaces |
| :--- | :--- | :--- | :---: | :---: | :--- |
| **Governed PAYG via Gateway (Recommended)** | Vertex AI PAYG (`agy-gateway-sa`) | **None** (skips Google Cloud / WIF / Billing screens) | **No** | **Yes** | App, CLI, VS Code, Visual Studio, JetBrains, Zed |
| **Direct GCP PAYG (Standard)** | Vertex AI PAYG (user Google identity) | **Continue with Google Cloud** → **Pay As You Go** | Yes (`roles/aiplatform.user`) | **No** (Cloud Billing alerts only) | App, CLI, IDE extensions, **Web** |
| **Direct GCP PAYG (BYOID / WIF)** | Vertex AI PAYG (federated WIF principal) | **Use Advanced SSO Config** → **WIF Config** → **Pay As You Go** | Yes (`roles/aiplatform.user` on WIF) | **No** (Cloud Billing alerts only) | App, CLI, IDE extensions, **Web** |

```mermaid
flowchart LR
    USER["Developer"] --> PORTAL["Control Plane\n(Workspace IAP / Entra / Okta)"]
    USER -->|"Local Broker (Recommended)\n127.0.0.1:8787 (agy-connect + DPoP)"| CLIENT["Antigravity App / CLI / IDEs\n(Skips Google Cloud & WIF prompts)"]
    USER -->|"Corporate mTLS Mode\nX.509 Workstation Cert"| CLIENT
    CLIENT -->|"Short-lived agy_bt_ + DPoP\nor Corporate mTLS"| GW["LiteLLM Budget Gateway\n(USD Caps + TPM/RPM + Model Armor)"]
    GW -->|"Single SA: agy-gateway-sa\n(Vertex AI PAYG)"| VTX["Vertex AI Model Garden\n(Cloud Billing)"]
```

**Prerequisites:** Antigravity CLI `agy >= 1.2.15` (`>= 1.5.31` for native OTLP tool telemetry), Desktop App `>= 2.15`, and VS Code, Visual Studio, JetBrains, or Zed (ACP `>= 1.3.0`). Antigravity Web does not support Enterprise Gateway mode; for hybrid teams needing Web or direct WIF, export a `direct_paygo` MDM profile (`GET /api/v1/ops/mdm-bundle/:os?mode=direct_paygo`) from **Distribution & MDM** to lock `licenseType: "paygo"` and your `wifProvider`.

### 2. Self-Serve vs. Enterprise MDM and Cross-OS File Paths

Use **Manual Self-Serve** for BYOD laptops and fast pilots (no admin elevation). Use **Enterprise MDM** for corporate fleets where IT manages `admin_settings.json` system-wide and blocks consumer login.

| Dimension | Manual Self-Serve (`agy-connect`) | Enterprise MDM (Broker Mode) | Enterprise MDM (Corporate mTLS) | Manual Pilot (Phase 1 Static Key) |
| :--- | :--- | :--- | :--- | :--- |
| **Target fleet** | Unmanaged BYOD, fast self-serve onboarding | Managed laptops with Entra / Okta / Workspace SSO | Managed laptops with ADCS / SCEP / Vault X.509 certs | 2–5 laptop Day-0 POC only |
| **Admin / `sudo`?** | **No** (IDE extension / Windows per-user `.msi`; `.pkg`/`.deb`/`.rpm` use standard OS prompt) | **Yes (IT pushes via MDM)**; user login is non-admin | **Yes (IT pushes via MDM)**; zero user steps | **No** (optional `sudo` only for `--mode mdm`) |
| **Developer action** | Install IDE extension or OS package, click deep link, confirm broker host | One-time `agy-connect login --gateway-url <URL>` | **None** (open Antigravity and start coding) | Mint `sk-...` key, run `setup_laptop_* --api-key` |
| **Static keys on disk?** | **No** (P-256 key + refresh token in OS Keychain / `SecretStorage`; 15m `agy_bt_` in RAM) | **No** | **No** (mTLS cert + `"mtls-workstation-managed"`) | Yes (expiring `sk-...` in `0600` config) |
| **OTLP telemetry** | `http://127.0.0.1:8787/agy-otel` | `http://127.0.0.1:8787/agy-otel` | Direct `<GATEWAY_URL>/agy-otel` (mTLS) | Direct `<GATEWAY_URL>/agy-otel` (`sk-...`) |
| **Backup & revert** | Auto backup; 1-click IDE revert, OS uninstall, or `agy-connect revert --yes` | IT removes MDM pkg; user runs `agy-connect revert --yes` | IT removes MDM pkg and SCEP profile | Auto backup; `setup_laptop_* --reset` / `-Reset` |

| Component | macOS | Windows | Linux |
| :--- | :--- | :--- | :--- |
| **User config** (`0600`) | `~/.gemini/config/config.json` | `%USERPROFILE%\.gemini\config\config.json` | `~/.gemini/config/config.json` |
| **Pre-install backup** (`0600`) | `~/.config/antigravity/backups/original-config.json` (+ `metadata.json`) | `%USERPROFILE%\.config\antigravity\backups\original-config.json` (`agy-connect`/IDE) & `%LOCALAPPDATA%\Antigravity\backups\original-config.json` (PS1) | `~/.config/antigravity/backups/original-config.json` (+ `metadata.json`) |
| **Shell / env config** | `~/.config/antigravity/gateway.env` (`0600`, sourced by `~/.zshrc`) | User env vars (`AGY_LLM_GATEWAY_*`, `ANTIGRAVITY_OTEL_*`) | `~/.config/antigravity/gateway.env` (`0600`, sourced by `~/.bashrc`) |
| **Signed desktop pkg** | `/Applications/AgyConnect.app` + `/usr/local/bin/agy-connect` | `%LOCALAPPDATA%\Antigravity\bin\agy-connect.exe` + `HKCU\Software\Classes\agy-connect` | `/usr/bin/agy-connect` + `/usr/share/applications/agy-connect-url-handler.desktop` |
| **MDM binary** | `/usr/local/bin/agy-connect` (`0755`) | `%ProgramFiles%\Antigravity\agy-connect.exe` (Intune) or `C:\ProgramData\Antigravity\bin\agy-connect.exe` (API bundle) | `/usr/local/bin/agy-connect` (`0755`) |
| **OS Credential Store** | macOS Keychain (`com.antigravity.connect`) or `SecretStorage` | Windows CurrentUser DPAPI (`%LOCALAPPDATA%\Antigravity\agy-connect\credentials.dpapi`) or `SecretStorage` | `libsecret`, `SecretStorage`, or AES-256-GCM fallback (`~/.config/antigravity/credentials.enc` `0600`) |
| **Auto-start service** | `~/Library/LaunchAgents/com.antigravity.connect.plist` (or `/Library/LaunchAgents/...` Jamf) | Scheduled Task `AntigravityConnect` (on logon, `PT0S`) | `~/.config/systemd/user/agy-connect.service` (or `/etc/systemd/user/...` MDM) |
| **System MDM config** | `/Library/Application Support/Antigravity/admin_settings.json` (`root:wheel`, `0644`) | `C:\ProgramData\Antigravity\admin_settings.json` (`SYSTEM:F`, `Administrators:F`, `Users:R`) | `/etc/antigravity/admin_settings.json` (`root:root`, `0644`) |
| **mTLS cert & key** | `/Library/Application Support/Antigravity/certs/client.{pem,key}` | `C:\ProgramData\Antigravity\certs\client.{pem,key}` | `/etc/antigravity/certs/client.{pem,key}` |

### 3. Zero-Terminal Rollout and `agy-connect` CLI

Determine `<SETUP_BASE>` from your deployment: `https://<OFFICIAL_DOWNLOAD_DOMAIN>/agy-broker/setup` (or `/api/v1/setup` without IAP) when `officialDownloadDomain` is set, `https://<GATEWAY_HOST>/agy-broker/setup` when Cloud Run IAP is enabled, or `https://<CONTROL_PLANE_HOST>/api/v1/setup` when IAP is disabled.

#### Option A: Antigravity IDE Extension (`gov-agy.agy-connect`, Default)

Best for Antigravity IDE or VS Code users who want zero terminal commands and no separate binary. See [client/agy-connect-vscode/README.md](../client/agy-connect-vscode/README.md) for settings.

1. Install **Antigravity Zero-Key Connect** (`gov-agy.agy-connect`) from Open VSX, or download `<SETUP_BASE>/extension.vsix` and choose **Extensions → `...` → Install from VSIX...**.
2. Sign in to **My Workspace** (calls `POST /api/v1/broker/self-bootstrap`) and click **Open in Antigravity IDE** to launch `antigravity://gov-agy.agy-connect/enroll?code=...&broker=...&gateway=...&controlPlane=...`. If custom links are blocked, run **Antigravity Connect: Connect with Enrollment Code** (`agyConnect.connectWithCode`) from the Command Palette.
3. Confirm the broker hostname in the modal prompt (validated against `https://` and `agyConnect.trustedBrokerHosts`).

The extension backs up `config.json`, creates a P-256 keypair inside VS Code `SecretStorage`, starts a loopback proxy on `127.0.0.1:8787` (`agyConnect.localPort`), keeps 15-minute `agy_bt_<jwt>` tokens in RAM, and signs inference and `/agy-otel/*` traffic with DPoP proofs.

#### Option B: Signed Desktop Installers and Package Managers (`agy-connect://`)

Best for developers using the `agy` CLI, Antigravity Desktop App, or multiple IDEs without shell scripts.

1. Install the signed package for your OS:
   - **macOS:** Download `<SETUP_BASE>/package/macos-pkg` (`agy-connect-macos-universal.pkg`) or run `brew install agy-connect`.
   - **Windows (no UAC):** Download `<SETUP_BASE>/package/windows-msi` (`windows-amd64` / `windows-arm64`) or run `winget install ThailandGov.AgyConnect`.
   - **Linux:** Download `<SETUP_BASE>/package/linux-deb` (`linux-arm64-deb`) or `linux-rpm` (`linux-arm64-rpm`) and install via Software Center, `apt`, or `dnf`.
2. Click **Connect Desktop App** in **My Workspace** (`agy-connect://enroll?...`) and confirm the broker hostname.

`agy-connect enroll-uri` checks HTTPS and compile-time `PinnedBrokerHosts`, backs up `config.json`, saves the P-256 keypair, rotating refresh token, and 32-byte `localSecret` in OS Keychain / DPAPI / `libsecret`, writes `config.json` (`http://127.0.0.1:8787`, `apiKey: "local-broker-managed"`, `X-AGY-Local-Secret`) and `gateway.env` (`ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:8787/agy-otel`), and starts the background service.

#### Option C: Opt-In CLI Scripts (Technical Pilots Only)

Hosted shell scripts return `HTTP 403 PIPE_TO_SHELL_DISABLED` unless `allowPipeToShellInstallers` is enabled in **Distribution & MDM**. Local scripts from `https://github.com/cloud-gtm/antigravity-enterprise-budget-gateway` work regardless:

```bash
# macOS / Linux: hosted (requires allowPipeToShellInstallers = true) or local git clone (no sudo):
curl -fsSL "<SETUP_BASE>/install.sh" | bash                                       # optional ?code=<BOOTSTRAP_CODE>
bash client/setup/setup_laptop_unix.sh --mode broker --gateway-url "https://agy-gateway.company.com" [--code "<BOOTSTRAP_CODE>"] [--profile ~/.zshrc]
```

```powershell
# Windows PowerShell: hosted (requires allowPipeToShellInstallers = true) or local git clone (no Admin):
irm "<SETUP_BASE>/install.ps1" | iex                                              # optional ?code=<BOOTSTRAP_CODE>
.\client\setup\setup_laptop_windows.ps1 -Mode broker -GatewayUrl "https://agy-gateway.company.com" [-Code "<BOOTSTRAP_CODE>"]
```

| Command | Purpose |
| :--- | :--- |
| `agy-connect enroll-uri "<agy-connect://enroll?...>" [--yes] [--port 8787]` | Validate HTTPS and `PinnedBrokerHosts`, confirm host, back up config, enroll via code, and start proxy. |
| `agy-connect login --gateway-url <URL> [--code <BOOT>] [--port 8787] [--no-browser] [--no-service] [--no-otel]` | Back up config, enroll via PKCE browser approval (`/?mode=approve-device`) or code, save credentials, and start proxy. |
| `agy-connect serve [--port 8787]` | Run the `127.0.0.1` loopback DPoP proxy in the foreground. |
| `agy-connect status [--json]` | Show proxy health (`/_agy_connect/health`), spend/cap %, cache hit rate, RAM token TTL, device ID, credential backend, backup status, and `agy` path. |
| `agy-connect usage [--once \| --json \| --prompt] [--period today\|month\|14d]` | Launch live usage TUI (`monitor`, `top`), print one-shot summary (`--once`), dump JSON (`--json`), or output a 1-line prompt segment (`--prompt`). |
| `agy-connect wrap [--no-footer] -- <agy args...>` | Run `agy` with exact exit-code passthrough and print a dim 1-line usage footer to `stderr` on TTYs. |
| `agy-connect shell-init <zsh\|bash\|powershell> [--with-prompt]` | Print opt-in shell wrapper code for `agy` without modifying rc files automatically. |
| `agy-connect doctor [--json] [--port 8787]` | Check local proxy reachability, credential store, NTP clock drift, `config.json`, and `agy` CLI version. |
| `agy-connect env [--format shell\|jetbrains]` | Print copy-ready env vars (including `X-AGY-Local-Secret` for JetBrains / Zed ACP). |
| `agy-connect logout` | Revoke device on Control Plane and wipe OS Keychain without altering `config.json`. |
| `agy-connect revert --yes` | Revoke device, stop service, clear Keychain, restore original `config.json`, and clean shell profiles. |
| `agy-connect uninstall --yes` | Alias for `revert --yes` that also prints the binary path to delete manually. |
| `agy-connect version` | Print CLI version and `GOOS/GOARCH`. |

### 4. Monitoring Personal Usage in VS Code and Terminal

Both the IDE extension and `agy-connect` reuse your workstation's DPoP session against `GET /agy-broker/me/usage` (strictly scoped to your account; zero prompt/response text stored). Whichever process owns `127.0.0.1:8787` keeps one passive 50-call SSE tap and adaptive poller (`5m` idle down to `30s`, plus `2s` post-call debounce), serving both IDE and CLI from `http://127.0.0.1:8787/_agy_connect/usage` (`X-AGY-Local-Secret`) in `<5ms`.

#### In VS Code / Antigravity IDE

- **Status Bar meter:** Displays `AGY $spend/$cap (pct) · tok/s`, shows Daily/Monthly/Team/cache bars on hover, and switches to warning/error colors at 85% and 100%. Adjust density with `agyConnect.statusBarFormat` (`detailed`, `compact`, `minimal`).
- **Activity Bar panel:** Open **Antigravity Usage** (**Antigravity Connect: Open Usage Monitor**) for `Today / Month / 14d` views, 4-segment token anatomy (Uncached Input, Cached Input, Thinking, Output), budget bars with reset countdown, 14-day burn chart, top models/tools, recent calls, enrolled devices, and 1-click **Request Top-Up**.
- **Threshold alerts:** Fires once per scope and cycle at **70%**, **85%**, **90%**, and **100%** (`agyConnect.usageAlertsEnabled`, `agyConnect.usageRefreshSeconds`).

#### In Terminal and `agy` CLI

```bash
agy-connect usage                                # Live TUI (←/→ or 1/2/3 period, r refresh, c compact, q quit)
agy-connect usage --period month --refresh 5     # Live TUI locked to monthly view
agy-connect usage --once                         # Quick snapshot (also used when stdout is not a TTY)
agy-connect usage --json                         # Raw JSON for scripts
agy-connect usage --prompt                       # 1-line prompt segment (e.g. AGY $2.27/$200 1.1% · 37% cache)
agy-connect wrap -- --model gemini-4-hydrogen -p "Summarize this diff"
eval "$(agy-connect shell-init zsh)"             # Opt-in wrapper for ~/.zshrc or ~/.bashrc (add --with-prompt for prompt)
AGY_USAGE_FOOTER=0 agy --model gemini-4-hydrogen -p "Quick check"
```

On Windows PowerShell, add `agy-connect shell-init powershell | Invoke-Expression` (optionally `--with-prompt`) to `$PROFILE` and mute anytime with `$env:AGY_USAGE_FOOTER = '0'`.

### 5. Automatic Pre-Install Backup and Clean Revert

Before the first write, every installer copies `~/.gemini/config/config.json` to `~/.config/antigravity/backups/original-config.json` (`0600`) and writes `metadata.json` (`existedBefore`, `originalConfigSha256`, `writtenConfigSha256`). Repeated logins never overwrite this baseline.

When reverting, if you modified other keys in `config.json` after enrolling (`sha256(current) != writtenConfigSha256`), revert strips only `gateway` and `models` to keep your themes, MCP servers, and hooks. Otherwise it restores the byte-for-byte backup (or removes `config.json` if `existedBefore: false`), revokes the device server-side, stops the proxy/service, clears Keychain/DPAPI/`libsecret`/`SecretStorage`, deletes `gateway.env`, and strips only the `# >>> agy-connect initialize >>>` shell block.

- **IDE Extension:** Click **Antigravity Connect** in the status bar → **Disconnect & Restore Original Config** (`agyConnect.revert`).
- **Windows MSI:** Uninstall **Antigravity Connect** in **Settings → Apps → Installed apps** (automatically invokes `agy-connect.exe revert --yes` via `RunAgyConnectRevertOnUninstall`).
- **CLI / Package Removal:** Run the revert command for your OS, then restart Antigravity:

```bash
agy-connect revert --yes                             # macOS / Linux CLI (Windows: agy-connect.exe revert --yes)
bash packaging/macos/uninstall.sh                    # Full macOS .pkg removal + revert
sudo apt remove agy-connect                          # Debian/Ubuntu (Fedora/RHEL: sudo dnf remove agy-connect; preremove.sh stops service)
bash client/setup/setup_laptop_unix.sh --reset       # From local git clone (Windows: .\client\setup\setup_laptop_windows.ps1 -Reset)
```

If `allowPipeToShellInstallers` is enabled, hosted `curl -fsSL "<SETUP_BASE>/uninstall.sh" | bash` and `irm "<SETUP_BASE>/uninstall.ps1" | iex` also run a full revert.

### 6. Enterprise MDM Kits, Corporate mTLS, and Troubleshooting

Download BU/Team-scoped bundles from **Distribution & MDM** (`GET /api/v1/ops/mdm-bundle/:os?mode=broker|mtls|direct_paygo[&buId=...&teamId=...]`) or build from `client/mdm/`. Every kit enforces strict OS permissions on `admin_settings.json`, sets `authControls.disableConsumerLogin: true`, and never embeds personal keys.

#### Jamf Pro (`client/mdm/jamf/`)

Build a signed universal `.pkg` on macOS (use `--stage-only` on Linux CI or `--binary ./dist/agy-connect-darwin-universal` offline), notarize/staple (`xcrun notarytool submit ... --wait && xcrun stapler staple ...`), and deploy via a Jamf `Once per computer` policy:

```bash
bash client/mdm/jamf/build_macos_pkg.sh --gateway-url "https://agy-gateway.company.com" --mode broker --version "1.1.0" --sign "Developer ID Installer: Example Corp (TEAMID1234)"
bash client/mdm/jamf/build_macos_pkg.sh --gateway-url "https://agy-gateway.company.com" --mode mtls --ca-cert ./certs/corp-root-ca.pem --version "1.1.0" --sign "Developer ID Installer: Example Corp (TEAMID1234)"
```

Broker mode installs `/usr/local/bin/agy-connect`, `/Library/LaunchAgents/com.antigravity.connect.plist`, and `/Library/Application Support/Antigravity/admin_settings.json`. Expose a Jamf Self Service action running as console user (`sudo -u "$(stat -f%Su /dev/console)" /usr/local/bin/agy-connect login --gateway-url "https://agy-gateway.company.com"`). See [client/mdm/jamf/README.md](../client/mdm/jamf/README.md).

#### Microsoft Intune and SCEP PEM Bridge (`client/mdm/intune/`)

Package with `IntuneWinAppUtil.exe -c .\client\mdm\intune -s install_antigravity_intune.ps1 -o .\dist\intune` (see [client/mdm/intune/README.md](../client/mdm/intune/README.md)):

- **Broker Mode:** Deploy in `System` context with `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install_antigravity_intune.ps1 -Mode broker -GatewayUrl "https://agy-gateway.company.com" -Version "1.1.0"`, uninstall `-Uninstall`, and 64-bit custom detection script `detect_antigravity_intune.ps1`. Users run `agy-connect.exe login --gateway-url "https://agy-gateway.company.com"` once without admin elevation.
- **Corporate mTLS + SCEP PEM Bridge:** Configure an Intune SCEP **User** cert profile with SAN email `{{EmailAddress}}`, EKU `Client Authentication (1.3.6.1.5.5.7.3.2)`, and **Software KSP** (**Key exportable** enabled), then deploy `install_antigravity_intune.ps1 -Mode mtls` in `System` context.
- **Daily PEM export:** Schedule `export_windows_scep_cert.ps1 -StoreLocation CurrentUser -SanEmailDomain "company.com"` as an Intune Proactive Remediation in logged-on user context. This pure-.NET script checks thumbprints and exports `client.pem` (`SYSTEM:F`, `Administrators:F`, `Users:R`) and PKCS#8 `client.key` (`SYSTEM:F`, `Administrators:F`, `<logged-on-user>:R`) only on renewal, logging to `%ProgramData%\Antigravity\logs\intune-install.log`.

#### Linux systemd and Ansible (`client/mdm/linux/`)

```bash
sudo bash client/mdm/linux/install_antigravity_linux.sh --mode broker --gateway-url "https://agy-gateway.company.com"
ansible-playbook -i inventory.ini client/mdm/linux/ansible/antigravity_playbook.yml -e agy_mode=broker -e agy_gateway_url="https://agy-gateway.company.com"
ansible-playbook -i inventory.ini client/mdm/linux/ansible/antigravity_playbook.yml -e agy_mode=mtls -e agy_gateway_url="https://agy-gateway.company.com" -e agy_ca_cert_src="./certs/corp-root-ca.pem"
```

Broker mode installs `/usr/local/bin/agy-connect`, `/etc/antigravity/admin_settings.json`, and enables `/etc/systemd/user/agy-connect.service` globally (`systemctl --global enable`). Roll back with `--uninstall`. See [client/mdm/linux/README.md](../client/mdm/linux/README.md).

#### Optional Corporate mTLS Infrastructure Setup

Add these variables to `environments/<env>/overrides.tfvars` so future `make deploy` runs preserve them:

```hcl
enable_gateway_mtls        = true
mtls_alb_scheme            = "external"                 # or "internal" for VPN/Interconnect
mtls_trust_anchor_pem_file = "../../certs/corp-root-ca.pem"
mtls_gateway_domain        = "agy-gateway.company.com"
allow_phase1_static_keys   = false
```

Terraform provisions a GCP Certificate Manager `TrustConfig` + `ServerTlsPolicy` (`REJECT_INVALID`), restricts Cloud Run Gateway ingress to `INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCING`, and shares `X-AGY-LB-Edge-Secret` (`agy-mtls-edge-secret-<env>`) with `gateway/custom_auth.py`. For a quick pilot before connecting corporate PKI, generate test certs and install on one laptop, then click **Close Phase 1 & Revoke Keys** in **Workstation Access**:

```bash
bash scripts/generate-dev-mtls-cert.sh --email "alice@company.com" --out-dir "./certs/pilot-mtls"
sudo bash client/setup/setup_laptop_unix.sh --mode mtls --gateway-url "https://agy-gateway.company.com" --cert ./client.pem --key ./client.key
# Windows (Admin PowerShell): .\client\setup\setup_laptop_windows.ps1 -Mode mtls -GatewayUrl "https://agy-gateway.company.com" -ClientCertPath .\client.pem -ClientKeyPath .\client.key
```

#### Temporary Phase 1 Static Keys (POC Only)

Keep **Allow Phase 1 Static Virtual Keys** enabled in **Workstation Access** for a 15-minute POC. Sign in to **My Workspace**, mint an expiring `sk-...` key (`7`, `14`, `30`, `60`, or `90` days via `POST /api/v1/portal/keys/issue`), configure a laptop (or save downloaded `config.json` to `~/.gemini/config/config.json` with `chmod 600`), and test (`--reset` / `-Reset` reverts cleanly):

```bash
bash client/setup/setup_laptop_unix.sh --gateway-url "https://agy-litellm-gateway-pilot-123456789012.us-central1.run.app" --api-key "<VIRTUAL_KEY>" --profile ~/.zshrc
# Windows PowerShell: .\client\setup\setup_laptop_windows.ps1 -GatewayUrl "https://agy-litellm-gateway-pilot-123456789012.us-central1.run.app" -ApiKey "<VIRTUAL_KEY>"
agy models && agy --model gemini-4-hydrogen -p "What is 2 + 2? Answer with only the digit 4."
```

#### Client Surface Precedence, Permissions, and Troubleshooting

Antigravity merges config field-by-field in strict order: **(1) OS MDM `admin_settings.json`** (highest) → **(2) `AGY_LLM_GATEWAY_*` env vars** → **(3) `~/.gemini/config/config.json`** (lowest).

- **App, `agy` CLI, VS Code, Visual Studio:** Read `~/.gemini/config/config.json` and MDM `admin_settings.json` natively, including from Dock / Start Menu launches.
- **JetBrains & Zed (ACP `>= 1.3.0`):** Ignore user `config.json` and require `"wireProtocol": "genai"`. Deploy MDM `admin_settings.json` or paste `agy-connect env --format jetbrains` output (including `AGY_LLM_GATEWAY_HEADERS=X-AGY-Local-Secret:<secret>`) into **Settings → Tools → AI / ACP Agents → Antigravity → Environment Variables**.
- **`admin_settings.json` permissions:** Antigravity skips `admin_settings.json` if permissions are `0600` or writable by non-admins. Always set `sudo install -m 0644` (Unix) or `icacls ... /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)" "Users:(R)"` (Windows), and omit `caCertPath` on public HTTPS endpoints.
- **App prompts for "Continue with Google Cloud" or "Select Billing Model":** Antigravity did not find `gateway.url`. Run `agy-connect doctor`, verify `config.json` has `"gateway": { "enabled": true, "url": "..." }` and MDM mode is `0644` / `Users:(R)`, then restart the app.
- **Legacy Python helper (`client/loopback_helper/agy_auth_helper.py`):** Superseded by `agy-connect`. Keep it only for existing environments wired to `POST /api/v1/auth/exchange` (`AGY_REMOTE_GATEWAY_URL`, `AGY_CONTROL_PLANE_URL`, `OIDC_AUTH_ENDPOINT`, `OIDC_TOKEN_ENDPOINT`, `OIDC_CLIENT_ID`).

## Related Guides

- [Getting Started](getting-started.md): Day-0 deployment and smoke verification.
- [Citizen and Public-Sector Programs](citizen-programs.md): ThaID OIDC, Partner Portal handoff, distribution guardrails, and cohort lifecycles.
- [Day-2 Operations](operations.md): Instant device revocation, key rotation, model ops, and troubleshooting.
- [Infrastructure and Security](infrastructure.md): Architecture, threat model, IAP relay, signed release pipeline, and Terraform modules.
- [Customer Handoff and APAC Replication](customer-handoff.md): PAYG vs. WIF FAQ, APAC residency, monthly costs, and IT checklist.
