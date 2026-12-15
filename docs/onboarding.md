# Admin and Developer Onboarding (Day 1)

Configure a deployed environment in the Admin Console (Part 1) and connect developer workstations across macOS, Linux, and Windows (Part 2).

## Part 1: Admin Setup

### 1. Identity provider prerequisites

Complete the prerequisite for your chosen provider before walking through Steps 1 and 4 of the Setup Wizard.

#### Google Cloud Identity (`gcp_cloud_identity`)

The Control Plane calls `https://cloudidentity.googleapis.com/v1` keylessly with GCE Metadata Server tokens scoped to `cloud-identity.groups.readonly`, so no static service account keys are needed.

1. Look up your directory customer ID (`C0xxxxxxx`):
   ```bash
   gcloud organizations list --format='value(owner.directoryCustomerId)'
   ```
2. Get your Control Plane service account email:
   ```bash
   terraform -chdir=infra/terraform output -raw control_plane_sa_email
   # agy-control-plane-sa-<env>@my-gcp-project.iam.gserviceaccount.com
   ```
3. Open `https://admin.google.com`, go to **Account** > **Admin roles** > **Groups Reader**, click **Assign admin** > **Assign service accounts**, add `agy-control-plane-sa-<env>@my-gcp-project.iam.gserviceaccount.com`, and click **Assign Role**.

Cloud Run IAP sign-in works before **Groups Reader** propagates. Until propagation completes, group discovery reports `syncMode: "jit_claims_only"`.

#### Microsoft Entra ID (`entra_id`)

Browser SSO uses OIDC Auth Code with PKCE (`S256`), and directory sync reads Microsoft Graph via `client_credentials`.

1. In the Microsoft Entra admin center, open **Identity** > **Applications** > **App registrations** > **New registration**.
2. Add the exact Web **Redirect URI**:
   ```text
   https://<ADMIN_CONSOLE_HOST>/api/v1/auth/oidc/callback
   ```
3. Under **Token configuration**, add a **Groups claim** to ID tokens so JIT group claims work on sign-in.
4. Under **API permissions**, add Microsoft Graph **Application** permissions `GroupMember.Read.All` and `User.Read.All`, then click **Grant admin consent**.
5. Under **Certificates & secrets**, create a client secret and upload it to Secret Manager (never commit it to Git or `terraform.tfvars`):
   ```bash
   printf '%s' '<YOUR_ENTRA_CLIENT_SECRET>' | \
     gcloud secrets versions add "agy-oidc-client-secret-<ENV>" \
       --data-file=- \
       --project="my-gcp-project" \
       --quiet
   ```
6. Record the **Directory (tenant) ID**, **Application (client) ID**, and Entra **Group Object IDs (GUIDs)** for Step 3 mappings.

#### Generic OIDC (Okta, Ping Identity, Keycloak — `generic_oidc`)

1. Create an OIDC Auth Code with PKCE (`S256`) web application using the exact **Redirect URI**:
   ```text
   https://<ADMIN_CONSOLE_HOST>/api/v1/auth/oidc/callback
   ```
2. Include group memberships in the ID token or `/userinfo` claim matching `oidcGroupsClaim` (default `groups`). The sign-in flow requests scopes `openid email profile groups`.
3. Upload the client secret to `agy-oidc-client-secret-<ENV>` with the `gcloud secrets versions add` command shown in the Microsoft Entra ID section.

Because generic OIDC has no standard directory listing API, sync runs in `jit_claims_only` mode: group memberships reconcile on each sign-in, while the 15-minute job revokes keys for suspended or offboarded users.

#### Standalone Local (`standalone_local` / `local_pilot`)

No external IdP setup is required. `infra/scripts/bootstrap_gcp.sh` already seeded the session secret, initial admin password, and optional invite code in Secret Manager.

### 2. First sign-in and Day-0 Bootstrap Admin handoff

Get the Admin Console URL from the `make deploy` summary or run:

```bash
terraform -chdir=infra/terraform output -raw admin_console_url
```

- **`gcp_identity` mode:** Open the URL in Chrome signed in as `ADMIN_USER_EMAIL` (listed in `iap_access_members`). Cloud Run IAP authenticates you with no password screen and opens Step 1 of the Setup Wizard.
- **`oidc_sso` mode:** Read the one-time Day-0 password from Secret Manager (never printed during deploy):
  ```bash
  gcloud secrets versions access latest \
    --secret="agy-bootstrap-admin-password-<ENV>" \
    --project="my-gcp-project"
  ```
  Sign in with `ADMIN_USER_EMAIL` and this password (`POST /api/v1/auth/login`). Complete Steps 1 through 4, then select **Retire temporary bootstrap password upon activation** on Step 4 (`retireBootstrapAdmin: true`). Once retired, local password login is blocked (`HTTP 403` `BOOTSTRAP_ADMIN_RETIRED`) and all users sign in via corporate SSO.
- **`local_pilot` mode:** Read the initial admin password from `agy-bootstrap-admin-password-<ENV>`, sign in, and rotate to a permanent local admin password (minimum 10 characters) on Step 4. If `SELF_SERVE_REQUIRE_INVITE_CODE="true"`, also read `agy-self-serve-invite-code-<ENV>` to share with developers.

### 3. Walking through the 4-Step Setup Wizard

Until onboarding completes, `org_admin` users land in the 4-Step Setup Wizard (`/api/v1/onboarding/*`). Non-admins receive `HTTP 403` on onboarding writes.

#### Step 1: Connect IdP & Discover Groups

Endpoints: `POST /api/v1/onboarding/test-idp`, `POST /api/v1/onboarding/idp`

1. Confirm `activeProvider` and provider fields (`gcpDomain`/`gcpCustomerId`, `entraTenantId`/`entraClientId`, `oidcIssuerUrl`/`oidcClientId`, or `allowLocalSelfRegistration` for `standalone_local`).
2. Click **Test IdP & Discover Live Groups**. The backend validates `<issuer>/.well-known/openid-configuration` through an SSRF guard (HTTPS only, no private or metadata IPs) and queries live groups from Cloud Identity or Microsoft Graph.
3. Confirm the sync interval (default `15` minutes) and `autoOffboardEnabled` (`true` recommended), then save to advance to Step 2.

#### Step 2: Organization, Teams & Budgets

Endpoints: `POST /api/v1/onboarding/test-billing`, `POST /api/v1/onboarding/billing`

Create all target teams here so they are available for group mapping in Step 3.

1. Review or update your organization name, cost center, monthly cap, business units, and teams, or add new teams inline.
2. Adjust progressive thresholds (defaults: `70%` / `85%` / `90%` / `100%`, non-decreasing).
3. Optional: enter your BigQuery Standard Cloud Billing Export table (`<BILLING_PROJECT>.<DATASET>.gcp_billing_export_v1_<ID>`) and click **Test BigQuery Table**. If the table lives in another project, grant `roles/bigquery.dataViewer` on that dataset to `agy-control-plane-sa-<env>@my-gcp-project.iam.gserviceaccount.com`. Leave blank if not ready; Dashboard reconciliation reports `NOT_CONFIGURED` instead of fabricating values.
4. Save Step 2. Org, BU, and Team budget policies push immediately to Memorystore Redis.

#### Step 3: Role Mapping, RBAC Matrix & Unmapped Policy

Endpoint: `POST /api/v1/onboarding/role-mappings`

1. Map IdP groups (`idpGroupId`: Google Group email, Entra Group Object ID, or OIDC group name) to a `teamId`, `assignedRole`, and integer `priority` (`1` to `1000`). When a user belongs to multiple mapped groups, the lowest integer priority wins (for example, `10` for `org_admin` beats `40` for `developer`).
2. Select the `unmappedUserPolicy` for authenticated users who match no group rule:
   - **`deny` (recommended for production):** Blocks unmapped users (`HTTP 403` `UNMAPPED_IDP_GROUP` in IAP; `?auth_error=unmapped_group` in OIDC SSO) until an admin adds them to an authorized group.
   - **`jit_default_team`:** Auto-provisions unmapped authenticated users as `developer` in `defaultTeamId` (or enables self-enrollment in IAP mode) with default personal caps (`$100/month`, `$25/day`). Useful for open pilots.
3. Save Step 3.

| Role | Dashboard (ROI & Usage) | Hierarchy CRUD | Budgets | Approve Top-Ups | Models & Settings | Onboarding Wizard | FinOps Logs | SOC Audit | My Workspace |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `org_admin` | All scopes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| `bu_admin` | Own BU | Own BU* | Own BU | Own BU | Models only* | No | Own BU | Own BU | Yes |
| `team_manager` | Own team† | No | Own team† | Own team† | Read-only Models | No | Own team† | No | Yes |
| `finops_viewer` | All scopes (CSV) | No | Read-only | Read-only | Read-only Models | No | Yes (CSV) | No | Yes |
| `developer` | Self (Portal) | No | No | No | No | No | No | No | Yes |

\* `bu_admin` manages teams, users, budgets, top-ups, and models inside their assigned Business Unit without `org_admin` privilege escalation; org-wide IdP configuration, group mappings, Guardrails & Settings, and the Setup Wizard (`/api/v1/onboarding/*`) are restricted to `org_admin`.
† Both API routes and Admin UI strictly enforce role isolation: `team_manager` budget edits, analytics queries, FinOps logs, alerts, and top-up decisions are scoped to their own team and team members (attempting cross-team access returns `HTTP 403`), `finops_viewer` receives read-only views plus chargeback/FinOps CSV exports and alert acknowledgement, and `developer` accounts are locked to **My Workspace** (`/api/v1/portal/me` and their own `user` token breakdown).

#### Step 4: Sync Users, Choose Workstation Auth Mode & Activate

Endpoints: `POST /api/v1/onboarding/sync-idp-users`, `POST /api/v1/onboarding/users`, `POST /api/v1/onboarding/complete`

1. Click **Sync Users from IdP Now** (`gcp_cloud_identity` or `entra_id`) to import members from mapped groups with their assigned team, role, and default personal budget caps. For `standalone_local` (or exception accounts), bulk-add up to 100 users inline with optional temporary passwords (`>= 10` characters).
2. Choose your **Workstation Auth Mode** right in Step 4:
   - **Corporate mTLS Certificate (Recommended Production):** Zero static API keys and zero login on laptops; automatically closes Phase 1 static key issuance (`allowPhase1StaticKeys: false`) on activation.
   - **Phase 1 Static Keys (Testing / POC Only):** Keeps temporary personal keys open for quick 2–5 laptop pilot testing; close anytime in **Gateway → Guardrails & Settings → Workstation Auth & MDM**.
3. Pick `macOS`, `Linux`, or `Windows` to download a pre-filled `admin_settings.json` or copy the 1-command workstation install script, complete the Bootstrap Admin handoff, and click **Complete Setup & Activate Platform**.
4. Open **Gateway → Models**, click **Test Live** on `gemini-4-hydrogen`, and confirm a real Vertex AI response (`executionMode: "live_gateway"`) before rolling out to developers.

## Part 2: Developer Rollout

### How Pay-As-You-Go Billing and Antigravity Sign-In Work

If your team is reading the public Antigravity setup docs (`https://antigravity.google/docs/install/` and `https://antigravity.google/docs/pay-as-you-go/`), note how **Enterprise Gateway Mode** (this platform) differs from **Direct Google Cloud / BYOID Sign-In**:

- **100% Pay-As-You-Go (PAYG), zero seat licenses:** All traffic through this gateway is billed per token on **Vertex AI / Gemini Enterprise Agent Platform (`aiplatform.googleapis.com`)** under the central GCP project's Cloud Billing account using one service account (`agy-gateway-sa`). You do **not** need Gemini Enterprise Standard/Plus seat licenses, Google Workspace AI Credits, or per-developer `roles/aiplatform.user` IAM grants.
- **Skip Antigravity's built-in Google Cloud / WIF sign-in screens:** Per Google's Antigravity Enterprise Gateway specification, **you cannot use Enterprise Gateway mode and interactive Google Cloud / BYOID WIF sign-in at the same time**. Once your workstation has `~/.gemini/config/config.json` or MDM `admin_settings.json` configured, Antigravity App, CLI (`agy`), VS Code, and Visual Studio skip **Continue with Google Cloud**, **Use Advanced SSO Config / WIF Config**, and **Select Billing Model** completely.
- **Standard Google Cloud and BYOID (Entra ID / Okta / Ping) without GCP WIF pools:** Corporate authentication happens in **this Control Plane / Developer Portal** (via Google Cloud Identity IAP or native OIDC PKCE for Entra ID, Okta, and Ping) — or via the Phase 2 Loopback Helper (`127.0.0.1:8787`). External IdP customers do **not** need to configure Google Cloud Workforce Identity Federation (WIF) pools for Governed Gateway PAYG mode.

| Deployment Pattern | Billing Model | Developer Sign-In Inside Antigravity | Per-Dev GCP IAM Needed? | Real-Time USD Caps, 90% Downgrade & Model Armor SDP | Supported Surfaces |
| :--- | :--- | :--- | :---: | :---: | :--- |
| **Governed PAYG via Gateway (Recommended)** | Vertex AI PAYG (central `agy-gateway-sa`) | **None** — skips Google Cloud / WIF / Billing screens automatically | **No** | **Yes (full enforcement)** | App, CLI, VS Code, Visual Studio, JetBrains, Zed |
| **Direct GCP PAYG — Standard Google Cloud** | Vertex AI PAYG (user's own Google Cloud identity) | **Continue with Google Cloud** -> **Pay As You Go** (or locked via `direct_paygo` MDM) | Yes (`roles/aiplatform.user`) | **No** (Cloud Billing alerts only) | App, CLI, IDE extensions, **Web** |
| **Direct GCP PAYG — BYOID / WIF** | Vertex AI PAYG (federated WIF principal) | Skip Continue with Google Cloud -> **Use Advanced SSO Config** -> **WIF Config** -> **Pay As You Go** (or locked via `direct_paygo` MDM) | Yes (`roles/aiplatform.user` on WIF `principalSet`) | **No** (Cloud Billing alerts only) | App, CLI, IDE extensions, **Web** |

```mermaid
flowchart LR
    DEV["Developer"] --> PORTAL["Control Plane / Dev Portal\n(Google Workspace IAP or Entra/Okta OIDC)"]
    PORTAL -->|"Phase 1: Personal Key\n(~/.gemini/config/config.json)"| CLIENT["Antigravity App / CLI / IDEs\n(Skips Google Cloud & WIF prompts)"]
    PORTAL -->|"Phase 2: 4h RAM Key\n(127.0.0.1:8787 Loopback SSO)"| CLIENT
    CLIENT --> GW["LiteLLM Budget Gateway\n(USD Caps + TPM/RPM + Model Armor)"]
    GW -->|"Single SA: agy-gateway-sa\n(Vertex AI PAYG)"| VTX["Vertex AI Model Garden\n(Cloud Billing)"]
```

### Prerequisites

- **Antigravity CLI (`agy`):** `>= 1.2.15` (installed automatically by the Unix setup script if absent).
- **Antigravity Desktop App:** `>= 2.15`.
- **IDE extensions:** VS Code, Visual Studio, or JetBrains / Zed (ACP `>= 1.3.0`).
- **Portal and Gateway URLs:** Provided by your platform team.

Antigravity Web does not support Enterprise Gateway mode. If a hybrid team requires Antigravity Web or direct WIF access without a proxy, export a **Direct GCP PAYG / WIF** MDM profile (`GET /api/v1/ops/mdm-config/direct_paygo`) from **Gateway → Guardrails & Settings → Workstation Auth & MDM** to lock `licenseType: "paygo"` and your `wifProvider` cleanly. A canonical mTLS reference template is also checked into `client/mdm/admin_settings.mtls.json`.

### 1. Choose your rollout stage (Production mTLS vs. Pilot Phase 1 Testing)

#### Stage A: Enterprise Production — Corporate mTLS Workstation Certificates (Recommended)

In production, workstations never store static personal API keys and developers never sign in inside Antigravity. Instead, IT pushes a corporate X.509 client certificate (containing the user's corporate email in SAN `rfc822Name`) alongside `admin_settings.json`:

1. **Enable mTLS in Terraform (`infra/terraform/terraform.tfvars`):**
   ```hcl
   enable_gateway_mtls        = true
   mtls_alb_scheme            = "external"                 # or "internal" for VPN/Interconnect
   mtls_trust_anchor_pem_file = "../../certs/corp-root-ca.pem"
   mtls_gateway_domain        = "agy-gateway.company.com"
   allow_phase1_static_keys   = false                      # Closes Phase 1 static keys automatically
   ```
   Terraform provisions a GCP Certificate Manager `TrustConfig` + `ServerTlsPolicy` (`REJECT_INVALID`), locks the Cloud Run Gateway to `INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCING` (preventing direct `*.run.app` header spoofing), and shares an auto-generated `X-AGY-LB-Edge-Secret` between the Load Balancer and `gateway/custom_auth.py`.
2. **(Optional 2-minute pilot test before connecting ADCS/Jamf/Intune PKI):** Generate a local pilot Root CA + test workstation certificate with SAN email:
   ```bash
   bash scripts/generate-dev-mtls-cert.sh --email "alice@company.com" --out-dir "./certs/pilot-mtls"
   ```
3. **Install on a workstation in 1 command (also strips any old Phase 1 key automatically):**
   - **macOS / Linux:**
     ```bash
     sudo bash client/setup/setup_laptop_unix.sh --mode mtls \
       --gateway-url "https://agy-gateway.company.com" \
       --cert ./client.pem --key ./client.key
     ```
   - **Windows (Administrator PowerShell):**
     ```powershell
     .\client\setup\setup_laptop_windows.ps1 -Mode mtls `
       -GatewayUrl "https://agy-gateway.company.com" `
       -ClientCertPath .\client.pem -ClientKeyPath .\client.key
     ```
4. **Close Phase 1 for production:** Open **Gateway → Guardrails & Settings → Workstation Auth & MDM** in the Admin Console and click **Close Phase 1 & Revoke Keys**. The Developer Portal automatically switches to **Managed by Corporate Workstation Certificate (mTLS)**.

#### Stage B: Pilot / POC Testing Only — Phase 1 Expiring Personal Key

For rapid 15-minute evaluation before PKI/MDM is wired up, leave **Allow Phase 1 Static Virtual Keys (Testing / POC Only)** turned ON in **Gateway → Guardrails & Settings → Workstation Auth & MDM**.

Open the **Admin Console & Developer Portal** URL (`https://agy-control-plane-<ENV>-123456789012.<REGION>.run.app` or your corporate hostname):

- **`gcp_identity`:** Sign in via Google IAP. Mapped group members open **Portal** directly. Under `jit_default_team`, click **Enroll My Account** to bind your profile to your IAP email.
- **`oidc_sso`:** Click **Sign in with Microsoft Entra ID**, **Sign in with Google Workspace**, or **Sign in with Corporate SSO**. Your browser completes OIDC Auth Code with PKCE and returns with a 12-hour signed `agy_session` cookie.
- **`local_pilot`:** Sign in with admin-provisioned credentials, or select **Create Developer Account** if self-registration is enabled (entering the invite code when required).

Admins and managers can switch between **Console** and **Portal** at the bottom of the left sidebar (or append `?mode=portal`).

To mint a temporary Phase 1 pilot key:

1. In **Dev Portal**, enter a **Workstation / Key Alias** (for example, `macbook-work`).
2. Select an **Expiry TTL** (`7`, `14`, `30`, `60`, or `90` days) and click **Generate Key** (`POST /api/v1/portal/keys/issue`).
3. Copy the `sk-...` key immediately. The plaintext key is shown once and stored hashed.

### 2. Configure your laptop (App, CLI, and IDEs in 1 command)

#### Option A: macOS and Linux (1-command unified setup — no `sudo` required)

Run `client/setup/setup_laptop_unix.sh`. Default `env` mode installs `agy` if missing, safely merges `gateway` + `models` into Antigravity's unified user config `~/.gemini/config/config.json` (`chmod 600`, preserving any existing preferences), writes `~/.config/antigravity/gateway.env` (`chmod 600`), updates your shell profile when `--profile` is passed, and runs a live smoke test:

```bash
bash client/setup/setup_laptop_unix.sh \
  --gateway-url "https://agy-litellm-gateway-pilot-123456789012.us-central1.run.app" \
  --api-key "<PASTE_YOUR_VIRTUAL_KEY>" \
  --profile ~/.zshrc
```

Use `--profile ~/.bashrc` for Bash. Once finished, launch **Antigravity Desktop App**, **VS Code**, or **`agy`** directly — do **not** click **Continue with Google Cloud**, **WIF Config**, or **Select Billing Model**.

Optional flags:

- `--mode mdm`: Installs system-wide `admin_settings.json` (`0644`, never containing personal keys) while saving your personal key in owner-only `~/.gemini/config/config.json` and `~/.config/antigravity/gateway.env` (`0600`).
- `--ca-cert /path/to/corp-ca.pem`: Embeds a private corporate CA path (use only for `internal_vpc` deployments).
- `--skip-test`: Skips the post-setup `agy` check.
- `--reset`: Removes `gateway` and `models` from `~/.gemini/config/config.json` and deletes `~/.config/antigravity/gateway.env` while preserving all other user settings.

#### Option B: Windows PowerShell (1-command unified setup — no Admin elevation required)

Default `-Mode env` safely merges `gateway` + `models` into `%USERPROFILE%\.gemini\config\config.json` (locked with owner-only NTFS ACLs) AND persists User-scoped `AGY_LLM_GATEWAY_*` environment variables:

```powershell
.\client\setup\setup_laptop_windows.ps1 `
  -GatewayUrl "https://agy-litellm-gateway-pilot-123456789012.us-central1.run.app" `
  -ApiKey "<PASTE_YOUR_VIRTUAL_KEY>"
```

Pass `-Mode mdm` from an elevated Administrator PowerShell prompt to write `%ProgramData%\Antigravity\admin_settings.json` and lock NTFS ACLs. Pass `-CaCertPath` only for internal PKI endpoints, `-SkipTest` to skip the live check, or `-Reset` to remove gateway settings cleanly.

#### Option C: Download User `config.json` directly from Dev Portal (no `git clone`)

If a developer does not have this repository cloned locally, click **Download User `config.json`** in **Dev Portal** right after generating a key and save it to:

- **macOS / Linux:** `~/.gemini/config/config.json` (`chmod 600 ~/.gemini/config/config.json`)
- **Windows:** `%USERPROFILE%\.gemini\config\config.json`

Verify connectivity from your terminal (or open Antigravity Desktop App directly):

```bash
agy models
agy --model gemini-4-hydrogen -p "What is 2 + 2? Answer with only the digit 4."
```

`agy models` lists the four Gemini 4 models, and the prompt returns `4` without opening a Google sign-in window.

### 3. Client surface notes and troubleshooting

Antigravity merges configuration field-by-field in strict precedence order: **(1) OS-level MDM `admin_settings.json`** (highest) > **(2) `AGY_LLM_GATEWAY_*` environment variables** > **(3) `~/.gemini/config/config.json`** (lowest).

- **Antigravity Desktop App (`>= 2.15`), `agy` CLI (`>= 1.2.15`), VS Code, and Visual Studio:** All four surfaces natively read `~/.gemini/config/config.json` (`%USERPROFILE%\.gemini\config\config.json` on Windows) and OS-level MDM `admin_settings.json`. Because `setup_laptop_unix.sh` and `setup_laptop_windows.ps1` populate `~/.gemini/config/config.json`, launching Antigravity App or VS Code from macOS Dock / Windows Start Menu automatically connects to the Gateway without inheriting shell profiles.
- **JetBrains IDEs and Zed (ACP `>= 1.3.0`):** Both ignore user-level config files and require `"wireProtocol": "genai"`. Deploy host-level MDM `admin_settings.json` (recommended) or copy the seven `AGY_LLM_GATEWAY_*` variables from **Dev Portal > JetBrains / Zed (ACP)** into **Settings** > **Tools** > **AI / ACP Agents** > **Antigravity** > **Environment Variables**.
- **Troubleshooting — "Antigravity App asks me to click Continue with Google Cloud or Select Billing Model":** This means Antigravity did not detect a valid `gateway.url` in `admin_settings.json` or `~/.gemini/config/config.json`. Run `setup_laptop_unix.sh` (or `.ps1`), verify `~/.gemini/config/config.json` is valid JSON with `"gateway": { "enabled": true, "url": "https://..." }`, verify any MDM `/Library/Application Support/Antigravity/admin_settings.json` (or `/etc/antigravity/admin_settings.json`) has mode `0644` (not `0600`), and restart the app.

### 4. Enterprise MDM rollout (Phase 1, Phase 2, and Optional Direct GCP PAYG / WIF)

Endpoint teams can generate live, schema-validated `admin_settings.json` profiles in **Ops & Guardrails** (or call `GET /api/v1/ops/mdm-config/:phase`). Static `internal_vpc` templates live in `client/mdm/admin_settings.phase1.json` and `client/mdm/admin_settings.phase2.json`.

| MDM Profile (`:phase`) | `gateway.enabled` / `url` | Auth & Billing Behavior | Recommended Use Case |
| :--- | :--- | :--- | :--- |
| **`mtls`** (Enterprise Workstation Cert — Recommended) | `true` / mTLS Load Balancer HTTPS URL | Sets `clientCertPath`, `clientKeyPath`, `routeWebFetch: true`, and non-secret sentinel `apiKey: "mtls-workstation-managed"`. Zero personal API keys, zero login; GCP ALB validates corporate cert and `gateway/custom_auth.py` resolves hierarchy from Redis `agy:user_email:<email>`. | **Production enterprise rollouts** via Jamf, Intune, Kandji, or Ansible. |
| **`phase1`** (Testing / POC Only + Personal Key) | `true` / Direct HTTPS Gateway URL | `gateway.apiKey` is omitted from root-owned `admin_settings.json`; `authControls.disableConsumerLogin: true`. Developers store temporary keys in `~/.gemini/config/config.json` (`0600`). Close via `allowPhase1StaticKeys: false` before GA. | Fast 15-minute pilot evaluation before corporate PKI is connected. |
| **`phase2`** (Governed PAYG + Loopback SSO) | `true` / `http://127.0.0.1:8787` | MDM deploys `client/loopback_helper/agy_auth_helper.py` as a user daemon (LaunchAgent, systemd user service, or Windows Service). Runs OIDC PKCE directly against Google Workspace, Entra ID, or Okta (**no GCP WIF pool needed**) and rotates 4-hour RAM-only keys via `POST /api/v1/auth/exchange`. | Fleets without device PKI certs that require interactive corporate MFA / Conditional Access. |
| **`direct_paygo`** (Direct GCP PAYG / BYOID WIF) | `false` (no Gateway proxy) | Sets `authControls: { disableConsumerLogin: true, gcpProjectId, gcpLocation, licenseType: "paygo", wifProvider? }`. Locks Standard Google Cloud (`wifProvider` omitted) or BYOID/WIF (`wifProvider` set) straight to Pay-As-You-Go so users cannot pick the wrong tenant or Subscription. **Bypasses Gateway budget caps and Model Armor SDP.** | Optional hybrid cohorts requiring Antigravity Web or direct WIF access without a proxy. |

#### Required `admin_settings.json` file permissions

Antigravity ignores `admin_settings.json` and falls back to consumer Google login if permissions are too restrictive (such as `0600` from `sudo cp`) or writable by non-admins. Never store a personal API key inside world-readable `admin_settings.json`.

macOS (Jamf / Kandji):

```bash
sudo install -d -m 0755 -o root -g wheel "/Library/Application Support/Antigravity"
sudo install -m 0644 -o root -g wheel admin_settings.json "/Library/Application Support/Antigravity/admin_settings.json"
```

Linux (Ansible / Puppet):

```bash
sudo install -d -m 0755 -o root -g root /etc/antigravity
sudo install -m 0644 -o root -g root admin_settings.json /etc/antigravity/admin_settings.json
```

Windows (Intune / elevated PowerShell):

```powershell
$TargetDir = Join-Path $env:ProgramData "Antigravity"
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
$TargetFile = Join-Path $TargetDir "admin_settings.json"
Copy-Item -Force "admin_settings.json" $TargetFile
icacls $TargetFile /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)" "Users:(R)"
```

Omit `caCertPath` when targeting public `*.run.app` endpoints. Include `"caCertPath": "/etc/antigravity/corp-ca.pem"` only for `internal_vpc` endpoints signed by a private corporate Root CA.

#### Phase 2 loopback helper (`127.0.0.1:8787`)

Install dependencies from `client/loopback_helper/requirements.txt` (`python3 -m pip install -r client/loopback_helper/requirements.txt`), set these environment variables, and run `python3 client/loopback_helper/agy_auth_helper.py`:

| Environment variable | Purpose |
| :--- | :--- |
| `AGY_REMOTE_GATEWAY_URL` | Upstream LiteLLM Gateway HTTPS URL |
| `AGY_CONTROL_PLANE_URL` | Control Plane URL hosting `POST /api/v1/auth/exchange` |
| `OIDC_AUTH_ENDPOINT` | IdP authorization URL |
| `OIDC_TOKEN_ENDPOINT` | IdP token exchange URL |
| `OIDC_CLIENT_ID` | Public desktop PKCE client ID with redirect URI `http://127.0.0.1:8788/callback` |
| `AGY_LISTEN_PORT` | Local proxy port (default `8787`, binds only to `127.0.0.1`) |
| `AGY_OIDC_CALLBACK_PORT` | Local OIDC callback port (default `8788`) |
| `AGY_CORP_CA_BUNDLE` | `true` for public TLS or path to corporate Root CA PEM |

The helper enforces a loopback-only `Host` allowlist against DNS rebinding and rejects cross-origin CSRF requests and path traversal. It invalidates its RAM key immediately on upstream HTTP 401 and acknowledges `/v1internal:*` and `/v1beta:*` telemetry pings with HTTP 200.

## Related Guides

- [Getting Started](getting-started.md): Day-0 deploy and verify.
- [Customer Handoff and APAC Replication](customer-handoff.md): IT/InfoSec pre-flight checklist and APAC POV runbook.
- [Day-2 Operations](operations.md): Top-ups, model catalog updates, directory sync, and troubleshooting.
