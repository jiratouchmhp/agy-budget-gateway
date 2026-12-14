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
3. Optional: enter your BigQuery Standard Cloud Billing Export table (`<BILLING_PROJECT>.<DATASET>.gcp_billing_export_v1_<ID>`) and click **Test BigQuery Table**. If the table lives in another project, grant `roles/bigquery.dataViewer` on that dataset to `agy-control-plane-sa-<env>@my-gcp-project.iam.gserviceaccount.com`. Leave blank if not ready; Overview reconciliation reports `NOT_CONFIGURED` instead of fabricating values.
4. Save Step 2. Org, BU, and Team budget policies push immediately to Memorystore Redis.

#### Step 3: Role Mapping, RBAC Matrix & Unmapped Policy

Endpoint: `POST /api/v1/onboarding/role-mappings`

1. Map IdP groups (`idpGroupId`: Google Group email, Entra Group Object ID, or OIDC group name) to a `teamId`, `assignedRole`, and integer `priority` (`1` to `1000`). When a user belongs to multiple mapped groups, the lowest integer priority wins (for example, `10` for `org_admin` beats `40` for `developer`).
2. Select the `unmappedUserPolicy` for authenticated users who match no group rule:
   - **`deny` (recommended for production):** Blocks unmapped users (`HTTP 403` `UNMAPPED_IDP_GROUP` in IAP; `?auth_error=unmapped_group` in OIDC SSO) until an admin adds them to an authorized group.
   - **`jit_default_team`:** Auto-provisions unmapped authenticated users as `developer` in `defaultTeamId` (or enables self-enrollment in IAP mode) with default personal caps (`$100/month`, `$25/day`). Useful for open pilots.
3. Save Step 3.

| Role | Overview | Token Analytics | Hierarchy CRUD | Budgets | Approve Top-Ups | Models & Ops | Onboarding Wizard | FinOps Logs | SOC Audit | Dev Portal |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `org_admin` | Yes | All scopes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| `bu_admin` | Yes | All scopes | Yes | Yes | Yes | Yes | No* | Yes | Yes | Yes |
| `team_manager` | Yes | Own team† | No | Own team† | Own team† | Read-only Models | No | Yes | No | Yes |
| `finops_viewer` | Yes | All scopes (CSV) | No | Read-only | Read-only | Read-only Models | No | Yes (CSV) | No | Yes |
| `developer` | No | Self (Dev Portal) | No | No | No | No | No | No | No | Yes |

\* `bu_admin` can run day-to-day identity sync, group discovery, mappings, and key revocation (`/api/v1/identity/*`), while the Setup Wizard (`/api/v1/onboarding/*`) is restricted to `org_admin`.
† Both API routes and Admin UI strictly enforce role isolation: `team_manager` budget edits, analytics queries, and top-up decisions are scoped to their own team and team members (attempting cross-team access returns `HTTP 403`), `finops_viewer` receives read-only views plus chargeback/FinOps CSV exports and alert acknowledgement, and `developer` accounts are locked to **Dev Portal** (`/api/v1/portal/me` and their own `user` token breakdown).

#### Step 4: Sync Users from IdP & Activate

Endpoints: `POST /api/v1/onboarding/sync-idp-users`, `POST /api/v1/onboarding/users`, `POST /api/v1/onboarding/complete`

1. Click **Sync Users from IdP Now** (`gcp_cloud_identity` or `entra_id`) to import members from mapped groups with their assigned team, role, and default personal budget caps. For `standalone_local` (or exception accounts), bulk-add up to 100 users inline with optional temporary passwords (`>= 10` characters).
2. Complete the Bootstrap Admin handoff (keep **Retire temporary bootstrap password upon activation** checked in `oidc_sso` once an SSO `org_admin` exists, or set a permanent password in `local_pilot`) and click **Complete Setup & Activate Platform**.
3. Open **Model Catalog & Pricing**, click **Test Live** on `gemini-4-hydrogen`, and confirm a real Vertex AI response (`executionMode: "live_gateway"`) before inviting developers.

## Part 2: Developer Rollout

### Prerequisites

- **Antigravity CLI (`agy`):** `>= 1.2.15` (installed automatically by the Unix setup script if absent).
- **Antigravity Desktop App:** `>= 2.15`.
- **IDE extensions:** VS Code, Visual Studio, or JetBrains / Zed (ACP `>= 1.3.0`).
- **Portal and Gateway URLs:** Provided by your platform team.

Antigravity Web does not support Enterprise Gateway mode. Governed access requires the CLI, Desktop App, or IDE extensions.

### 1. Sign in and mint a virtual key

Open the **Admin Console & Developer Portal** URL (`https://agy-control-plane-<ENV>-123456789012.<REGION>.run.app` or your corporate hostname):

- **`gcp_identity`:** Sign in via Google IAP. Mapped group members open **Dev Portal** directly. Under `jit_default_team`, click **Enroll My Account** to bind your profile to your IAP email.
- **`oidc_sso`:** Click **Sign in with Microsoft Entra ID**, **Sign in with Google Workspace**, or **Sign in with Corporate SSO** (depending on your configured provider). Your browser completes OIDC Auth Code with PKCE and returns with a 12-hour signed `agy_session` cookie.
- **`local_pilot`:** Sign in with admin-provisioned credentials, or select **Create Developer Account** if self-registration is enabled (entering the invite code when required).

Admins and managers can switch between **Ops Console** and **Dev Portal** in the sidebar (or append `?mode=portal`).

To mint a personal key:

1. In **Dev Portal**, enter a **Workstation / Key Alias** (for example, `macbook-work`).
2. Select an **Expiry TTL** (`7`, `14`, `30`, `60`, or `90` days) and click **Generate Key** (`POST /api/v1/portal/keys/issue`).
3. Copy the `sk-...` key immediately. The plaintext key is shown once and stored hashed.

### 2. Configure your laptop

#### Option A: macOS and Linux (1-command script)

Run `client/setup/setup_laptop_unix.sh`. Default `env` mode installs `agy` if missing, writes `~/.config/antigravity/gateway.env` (`chmod 600`), updates your shell profile when `--profile` is passed, and runs a live smoke test:

```bash
bash client/setup/setup_laptop_unix.sh \
  --gateway-url "https://agy-litellm-gateway-pilot-123456789012.us-central1.run.app" \
  --api-key "<PASTE_YOUR_VIRTUAL_KEY>" \
  --profile ~/.zshrc
```

Use `--profile ~/.bashrc` for Bash, then load the file in your current terminal:

```bash
source ~/.config/antigravity/gateway.env
```

Optional flags:

- `--mode mdm`: Installs system-wide `admin_settings.json` (`0644`) while keeping your personal key in `~/.config/antigravity/gateway.env` (`0600`).
- `--ca-cert /path/to/corp-ca.pem`: Embeds a private corporate CA path (use only for `internal_vpc` deployments).
- `--skip-test`: Skips the post-setup `agy` check.

#### Option B: Windows PowerShell (1-command script)

Default `-Mode env` persists User-scoped `AGY_LLM_GATEWAY_*` environment variables without Administrator privileges:

```powershell
.\client\setup\setup_laptop_windows.ps1 `
  -GatewayUrl "https://agy-litellm-gateway-pilot-123456789012.us-central1.run.app" `
  -ApiKey "<PASTE_YOUR_VIRTUAL_KEY>"
```

Pass `-Mode mdm` from an elevated Administrator PowerShell prompt to write `%ProgramData%\Antigravity\admin_settings.json` and lock NTFS ACLs. Pass `-CaCertPath` only for internal PKI endpoints, and `-SkipTest` to skip the live check.

#### Option C: Manual environment variables

macOS / Linux (`~/.zshrc` or `~/.bashrc`):

```bash
export AGY_LLM_GATEWAY_URL="https://agy-litellm-gateway-pilot-123456789012.us-central1.run.app"
export AGY_LLM_GATEWAY_API_KEY="<PASTE_YOUR_VIRTUAL_KEY>"
export AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai"
export AGY_LLM_GATEWAY_MODELS="gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon"
export AGY_LLM_GATEWAY_TIER_FLASH_LITE="gemini-4-hydrogen"
export AGY_LLM_GATEWAY_TIER_FLASH="gemini-4-hydrogen"
export AGY_LLM_GATEWAY_TIER_PRO="gemini-4-neon"
```

Windows PowerShell (open a new terminal afterward):

```powershell
[Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_URL", "https://agy-litellm-gateway-pilot-123456789012.us-central1.run.app", "User")
[Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_API_KEY", "<PASTE_YOUR_VIRTUAL_KEY>", "User")
[Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_WIRE_PROTOCOL", "genai", "User")
[Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_MODELS", "gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon", "User")
[Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_TIER_FLASH_LITE", "gemini-4-hydrogen", "User")
[Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_TIER_FLASH", "gemini-4-hydrogen", "User")
[Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_TIER_PRO", "gemini-4-neon", "User")
```

Verify connectivity from your terminal:

```bash
agy models
agy --model gemini-4-hydrogen -p "What is 2 + 2? Answer with only the digit 4."
```

`agy models` lists the four Gemini 4 models, and the prompt returns `4` without opening a Google sign-in window.

### 3. Client surface notes

- **Antigravity CLI (`agy`):** Reads OS-level `admin_settings.json` first and falls back to `AGY_LLM_GATEWAY_*` environment variables.
- **Antigravity Desktop App (`>= 2.15`):** Reads OS-level `admin_settings.json` (`/Library/Application Support/Antigravity/admin_settings.json` on macOS, `/etc/antigravity/admin_settings.json` on Linux, `%ProgramData%\Antigravity\admin_settings.json` on Windows). On macOS, GUI apps do not inherit shell profiles, so export `AGY_LLM_GATEWAY_API_KEY` via `launchctl setenv` in Phase 1 or deploy the Phase 2 loopback helper.
- **VS Code and Visual Studio:** Read OS-level `admin_settings.json` and user environment variables. Without MDM on macOS or Linux, launch VS Code from a configured shell (`code .`) so it inherits `gateway.env`.
- **JetBrains IDEs and Zed (ACP `>= 1.3.0`):** Both ignore `~/.antigravity/settings.json` and require `"wireProtocol": "genai"`. Without host-level MDM `admin_settings.json`, set all seven `AGY_LLM_GATEWAY_*` variables inside the IDE's Agent Server settings (in JetBrains: **Settings** > **Tools** > **AI / ACP Agents** > **Antigravity** > **Environment Variables**).

### 4. Enterprise MDM rollout (Phase 1 vs. Phase 2)

Endpoint teams can fetch environment-ready JSON from `GET /api/v1/ops/mdm-config/phase1` and `GET /api/v1/ops/mdm-config/phase2` (both inject your deployed Gateway URL and omit `caCertPath` in `multi_device` mode). Static `internal_vpc` templates live in `client/mdm/admin_settings.phase1.json` and `client/mdm/admin_settings.phase2.json`.

| Rollout phase | `gateway.url` in `admin_settings.json` | Authentication and credential posture |
| :--- | :--- | :--- |
| **Phase 1: Personal virtual keys** | Direct HTTPS Gateway URL | `gateway.apiKey` is omitted from `admin_settings.json`. Developers mint expiring 30-day keys in Dev Portal and export `AGY_LLM_GATEWAY_API_KEY` (`chmod 600` or User env). Fastest rollout; instantly revocable. |
| **Phase 2: Loopback OIDC PKCE helper** | `http://127.0.0.1:8787` | MDM deploys `client/loopback_helper/agy_auth_helper.py` as a user daemon (LaunchAgent, systemd user service, or Windows Service). The helper runs OIDC Auth Code + PKCE in the OS browser and exchanges the JWT at `POST /api/v1/auth/exchange` for a 4-hour RAM-only key. Zero static keys on disk; enforces corporate MFA and Conditional Access. |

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
