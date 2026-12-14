# Developer Onboarding Guide

This guide explains how developers sign in to the Antigravity Enterprise Budget Gateway (under `--auth-mode gcp_identity`, `--auth-mode oidc_sso`, or `--auth-mode local_pilot`), mint personal virtual keys, and configure macOS, Windows, and Linux workstations across all supported Antigravity surfaces. It also covers enterprise MDM rollout (Phase 1 personal keys and Phase 2 OIDC PKCE loopback without static keys on disk).

---

## Prerequisites

- **Portal Access (depends on your organization's deployed `--auth-mode`):**
  - **`gcp_identity` mode (Google Cloud Identity / IAP):** Your corporate Google account must be authorized in Cloud Run IAP (`roles/iap.httpsResourceAccessor`) or your corporate VPN for `internal_vpc` deployments, and (under Strict Deny) belong to a mapped Google Group.
  - **`oidc_sso` mode (Enterprise OIDC SSO — Microsoft Entra ID, Okta, Ping, Keycloak, or Google OAuth2):** Reachable from any modern browser; you sign in with your corporate IdP credentials (and MFA / Conditional Access policies) and belong to a mapped IdP group unless your admin enabled JIT Default Team onboarding.
  - **`local_pilot` mode (Standalone Local; alias `self_serve`):** Reachable from any modern browser. If your platform team enabled self-registration, register with an allowed email domain (`--allowed-domains`) and obtain the invite code if `--require-invite-code` is enforced; otherwise use the credentials provisioned by your administrator.
- **Client Versions:**
  - **Antigravity CLI (`agy`):** `>= 1.2.15` (the macOS/Linux setup script installs it automatically from `https://antigravity.google/cli/install.sh` if absent).
  - **Antigravity Desktop App:** `>= 2.15`.
  - **IDE Extensions:** VS Code, Visual Studio, or JetBrains / Zed (ACP `>= 1.3.0`).
- **Gateway Endpoint & Portal URLs:** Provided by your platform team (printed at the end of `infra/scripts/deploy.sh`; see the [Deployment Guide](deployment-guide.md)).

> **Note:** Antigravity Web does not support Enterprise Gateway mode. Governed enterprise usage requires the CLI, Desktop App, or IDE extensions.

---

## Step 1: Sign In and Mint a Personal Virtual Key

Open the **Admin Console & Developer Portal** URL provided by your platform team:

```text
https://agy-control-plane-<ENV>-<PROJECT_NUMBER>.<REGION>.run.app
```

*(Or your organization's custom portal URL, such as `https://ai-portal.your-company.com`.)*

Follow the sign-in flow matching your deployment's authentication topology:

### Option 1A: Google Cloud Identity / IAP (`--auth-mode gcp_identity`)

1. Sign in with your corporate Google SSO credentials when prompted by Identity-Aware Proxy (IAP). There is no local password screen.
2. **Automatic Group Provisioning:** On first visit, the Control Plane looks up your Google Group memberships live via Cloud Identity (`searchDirectGroups`). If you belong to a mapped group, your profile, team, role, and default personal quota (`$100/month`, `$25/day`) are created automatically and you enter the **Developer Portal** directly.
3. **If You Are Not in a Mapped Group:**
   - **Strict Deny (`unmappedUserPolicy: "deny"`):** Access is denied with `UNMAPPED_IDP_GROUP`. Ask your team lead or platform admin to add your corporate Google account to your team's mapped Google Group.
   - **JIT Default Team (`unmappedUserPolicy: "jit_default_team"`):** A **Self-Serve Developer Enrollment** banner displays your verified IAP email (`POST /api/v1/portal/self-enroll`). Select your team and click **Enroll My Account** to create your `developer` profile bound strictly to your IAP identity.
4. For admin or manager roles who land in **Ops Console**, click **Dev Portal** in the left sidebar (or open the URL with `?mode=portal`) to view your personal keys.

### Option 1B: Enterprise OIDC SSO (`--auth-mode oidc_sso`)

1. On the sign-in screen, click the **Sign in with Enterprise SSO** button (labeled **Microsoft Entra ID**, **Google Workspace**, or **Corporate SSO** according to your configured provider).
2. Your browser navigates to `GET /api/v1/auth/oidc/start`, redirects to your corporate IdP for OIDC Authorization Code + PKCE (`S256`) login (enforcing corporate MFA and Conditional Access), and returns to `GET /api/v1/auth/oidc/callback`.
3. The Control Plane cryptographically verifies your ID token, resolves your IdP group memberships (from the configured `groups` claim, `/userinfo`, or Cloud Identity lookup), assigns your mapped team and role (or provisions you into `defaultTeamId` when `unmappedUserPolicy` is `jit_default_team`), sets a signed 12-hour `HttpOnly` `agy_session` cookie, and opens the **Developer Portal**.
   - If you are redirected with `?auth_error=unmapped_group`, your organization enforces Strict Deny (`unmappedUserPolicy: "deny"`); ask your administrator to add you to an authorized security group.
   - If you are redirected with `?auth_error=account_inactive`, your account is currently `suspended` or `offboarded`.
4. Use **Sign Out** (`POST /api/v1/auth/logout`) when finished on shared workstations to clear the `agy_session` cookie immediately.

### Option 1C: Standalone Local Account (`--auth-mode local_pilot` / `self_serve`)

1. **New Developers (When Self-Registration Is Enabled):**
   - On the sign-in page, open **Create Developer Account** (loads active teams from `GET /api/v1/auth/teams` and submits to `POST /api/v1/auth/register`).
   - Enter your email address, display name, password (minimum 10 characters; hashed server-side with `scrypt`), target team, and registration invite code (shown when `--require-invite-code` is enabled).
   - Submitting creates your active `developer` profile with the default personal guardrail (`$100/month`, `$25/day`), issues a signed `HttpOnly` `agy_session` cookie (12-hour TTL), and opens the **Developer Portal**.
   - *(If your administrator disabled `allowLocalSelfRegistration`, registration returns `HTTP 403` `SELF_REGISTRATION_DISABLED`; ask your admin to provision your account in the console.)*
2. **Returning or Admin-Provisioned Developers (Sign In):**
   - Enter your email and password (`POST /api/v1/auth/login`) to start a signed 12-hour browser session.
   - Use **Sign Out** (`POST /api/v1/auth/logout`) on shared machines to clear the session cookie immediately.

### Mint a Personal Virtual Key (All Topologies)

1. In the **Developer Portal**, locate **Phase 1: Generate Expiring Personal Key (30d)**.
2. Enter a descriptive **Workstation / Key Alias** (for example, `macbook-pro-antigravity`).
3. Select an **Expiry TTL** (`7`, `14`, `30`, `60`, or `90` days) and click **Generate Key** (`POST /api/v1/portal/keys/issue`).
4. Click **Copy** immediately. The raw `sk-...` key is shown only once and is stored hashed in the Control Plane.

---

## Step 2: Configure Your Laptop

### Option A: Automated Setup (macOS & Linux)

Run [`client/setup/setup_laptop_unix.sh`](../client/setup/setup_laptop_unix.sh). In default `env` mode, it ensures `agy` is installed, writes an owner-only (`chmod 600`) config file at `~/.config/antigravity/gateway.env`, optionally adds a `source` line to your shell profile, and runs a live `agy models` + prompt smoke test.

```bash
bash client/setup/setup_laptop_unix.sh \
  --gateway-url "https://agy-litellm-gateway-<ENV>-<PROJECT_NUMBER>.<REGION>.run.app" \
  --api-key "<PASTE_YOUR_VIRTUAL_KEY>" \
  --profile ~/.zshrc
```

Use `--profile ~/.bashrc` on Bash shells. Activate immediately in your open terminal:

```bash
source ~/.config/antigravity/gateway.env
```

To install system-wide root-owned MDM settings (`0644`) locally on a developer machine while keeping the personal API key private in `~/.config/antigravity/gateway.env` (`chmod 600`), pass `--mode mdm` (and `--ca-cert /path/to/corp-ca.pem` **only** for private `internal_vpc` deployments; omit `--ca-cert` for public Cloud Run `*.run.app` URLs):

```bash
bash client/setup/setup_laptop_unix.sh \
  --mode mdm \
  --gateway-url "https://agy-litellm-gateway-<ENV>-<PROJECT_NUMBER>.<REGION>.run.app" \
  --api-key "<PASTE_YOUR_VIRTUAL_KEY>" \
  --profile ~/.zshrc
```

| Flag | Default | Description |
| :--- | :--- | :--- |
| `--gateway-url <URL>` | *(required)* | HTTPS URL of the Enterprise Gateway. |
| `--api-key <KEY>` | *(required in `env` mode)* | Personal LiteLLM virtual API key (`sk-...`). |
| `--mode <env\|mdm>` | `env` | `env` writes `~/.config/antigravity/gateway.env` (`0600`); `mdm` installs root-owned `0644` `admin_settings.json` via `sudo install`. |
| `--profile <path>` | *(none)* | Shell rc file (`~/.zshrc` or `~/.bashrc`) to update idempotently. |
| `--ca-cert <path>` | *(omitted)* | Optional corporate Root CA PEM path for `internal_vpc` TLS. |
| `--skip-test` | `false` | Skips `agy models` and live prompt connectivity verification. |

### Option B: Automated Setup (Windows PowerShell)

Run [`client/setup/setup_laptop_windows.ps1`](../client/setup/setup_laptop_windows.ps1). Default `-Mode env` persists User-scoped `AGY_LLM_GATEWAY_*` environment variables with no Administrator elevation required:

```powershell
.\client\setup\setup_laptop_windows.ps1 `
  -GatewayUrl "https://agy-litellm-gateway-<ENV>-<PROJECT_NUMBER>.<REGION>.run.app" `
  -ApiKey "<PASTE_YOUR_VIRTUAL_KEY>"
```

To install system-wide MDM configuration (`%ProgramData%\Antigravity\admin_settings.json`) with locked NTFS ACLs, run from an **elevated Administrator PowerShell** prompt:

```powershell
.\client\setup\setup_laptop_windows.ps1 `
  -Mode mdm `
  -GatewayUrl "https://agy-litellm-gateway-<ENV>-<PROJECT_NUMBER>.<REGION>.run.app" `
  -ApiKey "<PASTE_YOUR_VIRTUAL_KEY>"
```

Pass `-CaCertPath "C:\ProgramData\Antigravity\corp-ca.pem"` only for private internal PKI endpoints, and `-SkipTest` to skip the post-setup CLI check.

### Option C: Manual Environment Setup

If you prefer not to run the setup scripts (or are copying snippets directly from the Developer Portal):

**macOS / Linux (`~/.zshrc` or `~/.bashrc`):**

```bash
export AGY_LLM_GATEWAY_URL="https://agy-litellm-gateway-<ENV>-<PROJECT_NUMBER>.<REGION>.run.app"
export AGY_LLM_GATEWAY_API_KEY="<PASTE_YOUR_VIRTUAL_KEY>"
export AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai"
export AGY_LLM_GATEWAY_MODELS="gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon"
export AGY_LLM_GATEWAY_TIER_FLASH_LITE="gemini-4-hydrogen"
export AGY_LLM_GATEWAY_TIER_FLASH="gemini-4-hydrogen"
export AGY_LLM_GATEWAY_TIER_PRO="gemini-4-neon"
```

**Windows PowerShell:**

```powershell
[Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_URL", "https://agy-litellm-gateway-<ENV>-<PROJECT_NUMBER>.<REGION>.run.app", "User")
[Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_API_KEY", "<PASTE_YOUR_VIRTUAL_KEY>", "User")
[Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_WIRE_PROTOCOL", "genai", "User")
[Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_MODELS", "gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon", "User")
[Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_TIER_FLASH_LITE", "gemini-4-hydrogen", "User")
[Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_TIER_FLASH", "gemini-4-hydrogen", "User")
[Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_TIER_PRO", "gemini-4-neon", "User")
```

Open a new terminal window after setting Windows User environment variables.

---

## Step 3: Surface-Specific Configuration

### Antigravity CLI (`agy`)

`agy` automatically reads OS-level `admin_settings.json` (when deployed via MDM) and falls back to `AGY_LLM_GATEWAY_*` environment variables. In MDM Phase 1 mode, `admin_settings.json` pins the gateway URL, `wireProtocol`, model catalog, and `disableConsumerLogin: true`, while `AGY_LLM_GATEWAY_API_KEY` supplies your personal key.

### Antigravity Desktop App (`>= 2.15`)

The Desktop App reads the OS-managed `admin_settings.json` from:
- **macOS:** `/Library/Application Support/Antigravity/admin_settings.json`
- **Linux:** `/etc/antigravity/admin_settings.json`
- **Windows:** `%ProgramData%\Antigravity\admin_settings.json`

In Phase 1, supply your personal virtual key via `AGY_LLM_GATEWAY_API_KEY` (or `~/.antigravity/settings.json`). On macOS GUI launches that do not inherit interactive shell profiles, either export `AGY_LLM_GATEWAY_API_KEY` via `launchctl setenv` or configure Phase 2 loopback SSO (see below).

### VS Code & Visual Studio

Both IDE extensions read the OS-level `admin_settings.json` automatically and resolve `AGY_LLM_GATEWAY_API_KEY` from the user environment. On macOS/Linux, if you do not use MDM `admin_settings.json`, start VS Code from a configured terminal (`code .`) so the IDE inherits `gateway.env`. On Windows, User-scoped environment variables set by `setup_laptop_windows.ps1` apply automatically to newly opened VS Code and Visual Studio windows.

### JetBrains IDEs & Zed (ACP `>= 1.3.0`)

> **Important:** JetBrains and Zed ACP clients **ignore `~/.antigravity/settings.json`** and require `"wireProtocol": "genai"`.

Configure gateway settings directly in the IDE Agent Server environment variables (for example, **JetBrains Settings -> Tools -> AI / ACP Agents -> Antigravity -> Environment Variables**):

```text
AGY_LLM_GATEWAY_URL=https://agy-litellm-gateway-<ENV>-<PROJECT_NUMBER>.<REGION>.run.app
AGY_LLM_GATEWAY_API_KEY=<PASTE_YOUR_VIRTUAL_KEY>
AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai
AGY_LLM_GATEWAY_MODELS=gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon
AGY_LLM_GATEWAY_TIER_FLASH_LITE=gemini-4-hydrogen
AGY_LLM_GATEWAY_TIER_FLASH=gemini-4-hydrogen
AGY_LLM_GATEWAY_TIER_PRO=gemini-4-neon
```

When MDM `admin_settings.json` is present on the host, `"wireProtocol": "genai"` is already enforced; only `AGY_LLM_GATEWAY_API_KEY` is needed in the IDE environment (Phase 1) or no key at all when using the Phase 2 loopback helper.

---

## Enterprise MDM Rollout (Phase 1 vs. Phase 2)

IT and Endpoint Engineering teams can fetch environment-specific `admin_settings.json` payloads directly from the Control Plane (`GET /api/v1/ops/mdm-config/phase1` or `GET /api/v1/ops/mdm-config/phase2`) or click **Download admin_settings.json** in the Developer Portal (downloads `phase1`). Static reference templates also live in [`client/mdm/admin_settings.phase1.json`](../client/mdm/admin_settings.phase1.json) and [`client/mdm/admin_settings.phase2.json`](../client/mdm/admin_settings.phase2.json); these static files are prefilled for `internal_vpc` (`https://agy-gateway.corp.internal` with `caCertPath`), whereas the Control Plane API endpoints inject the active deployment URL and omit `caCertPath` in `multi_device` mode.

| Rollout Phase | Gateway URL in `admin_settings.json` | Authentication Flow | Credential Posture |
| :--- | :--- | :--- | :--- |
| **Phase 1: Personal Virtual Keys** | Direct HTTPS Gateway URL (`https://...`) | `gateway.apiKey` is **omitted** from `admin_settings.json`. Developers mint a 30-day key from the Developer Portal (signed in via `gcp_identity` IAP, `oidc_sso` browser PKCE, or `local_pilot` session) and export `AGY_LLM_GATEWAY_API_KEY`. | Expiring personal key on disk (`chmod 600` / User env); instantly revocable |
| **Phase 2: OIDC PKCE Loopback** | `http://127.0.0.1:8787` | MDM deploys [`client/loopback_helper/agy_auth_helper.py`](../client/loopback_helper/agy_auth_helper.py) as a user daemon (LaunchAgent / systemd user unit / Windows Service) alongside `admin_settings.phase2.json`. The helper runs OIDC Authorization Code + PKCE in the OS browser against Entra ID, Google Cloud Identity, or Generic OIDC and exchanges the JWT at `POST /api/v1/auth/exchange` for a **4-hour RAM-only ephemeral key** (refreshed 5 minutes before expiry; cleared immediately on `HTTP 401`). | No static API keys on disk; enforces corporate MFA and Conditional Access |

### Mandatory File Permission Requirements

> **Warning:** Antigravity silently ignores `admin_settings.json` and falls back to consumer Google login if permissions are too restrictive (for example, `0600` created by `sudo cp`) or if the file is writable by non-administrators. Always use `install -m 0644` on Unix and explicit `icacls` on Windows, and **never** put a personal API key inside world-readable `admin_settings.json`.

**macOS (Jamf Pro / Kandji / MDM):**

```bash
sudo install -d -m 0755 -o root -g wheel "/Library/Application Support/Antigravity"
sudo install -m 0644 -o root -g wheel \
  admin_settings.json \
  "/Library/Application Support/Antigravity/admin_settings.json"
```

**Linux (Ansible / Puppet / Bash):**

```bash
sudo install -d -m 0755 -o root -g root /etc/antigravity
sudo install -m 0644 -o root -g root \
  admin_settings.json \
  /etc/antigravity/admin_settings.json
```

**Windows (Microsoft Intune / PowerShell as Administrator):**

```powershell
$TargetDir = Join-Path $env:ProgramData "Antigravity"
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
$TargetFile = Join-Path $TargetDir "admin_settings.json"
Copy-Item -Force "admin_settings.json" $TargetFile
icacls $TargetFile /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)" "Users:(R)"
```

> **TLS Note:** Omit `caCertPath` in `admin_settings.json` when targeting public Cloud Run `*.run.app` endpoints (system trust store validates Google-managed TLS). Include `"caCertPath": "/etc/antigravity/corp-ca.pem"` only when connecting to an `internal_vpc` load balancer using a private corporate Root CA.

### Running the Phase 2 Loopback Helper (`127.0.0.1:8787`)

Install dependencies (`pip install fastapi uvicorn httpx`) and configure the daemon environment variables before launching `python3 client/loopback_helper/agy_auth_helper.py`:

| Environment Variable | Example Value | Purpose |
| :--- | :--- | :--- |
| `AGY_REMOTE_GATEWAY_URL` | `https://agy-gateway.your-company.com` | Upstream LiteLLM Gateway HTTPS URL |
| `AGY_CONTROL_PLANE_URL` | `https://ai-portal.your-company.com` | Control Plane Token Broker URL (`/api/v1/auth/exchange`) |
| `OIDC_AUTH_ENDPOINT` | `https://accounts.google.com/o/oauth2/v2/auth`, Entra `/oauth2/v2.0/authorize`, or Okta `/v1/authorize` | IdP authorization endpoint |
| `OIDC_TOKEN_ENDPOINT` | `https://oauth2.googleapis.com/token`, Entra `/oauth2/v2.0/token`, or Okta `/v1/token` | IdP token exchange endpoint |
| `OIDC_CLIENT_ID` | `<PUBLIC_DESKTOP_OIDC_CLIENT_ID>` | Public PKCE OAuth client ID registered with redirect URI `http://127.0.0.1:8788/callback` |
| `AGY_LISTEN_PORT` | `8787` | Loopback proxy listen port (binds only to `127.0.0.1`) |
| `AGY_OIDC_CALLBACK_PORT` | `8788` | Local OIDC PKCE callback port |
| `AGY_CORP_CA_BUNDLE` | `true` or `/etc/antigravity/corp-ca.pem` | TLS CA bundle for `httpx` (`true` for public Cloud Run TLS) |

The helper automatically enforces a loopback-only `Host` allowlist (blocking DNS rebinding), cross-origin CSRF rejection (`Origin` / `Sec-Fetch-Site`), path-traversal blocking, and immediate `200 OK` acknowledgement of `/v1internal:*` and `/v1beta:*` background telemetry paths.

---

## Step 4: Verify Your Workstation

### 1. Test Model Discovery and Live Inference

```bash
agy --version
agy models
agy --model gemini-4-hydrogen -p "Reply with exactly LAPTOP_GATEWAY_OK"
```

Expected result: `agy models` prints the configured Gemini 4 models (`gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`), and the prompt returns `LAPTOP_GATEWAY_OK` without a browser sign-in prompt.

### 2. Inspect Live Spend in the Developer Portal

Open the **Dev Portal** tab in your browser and verify that your recent request incremented:
- **My Daily Guardrail** (`user_daily`)
- **My Monthly Quota** (`user_monthly`)
- **Team Pool** (`team_monthly`) and **BU Pool** (`bu_monthly`)

*(Spend bars combine live Memorystore Redis counters and BigQuery `ag_finops` telemetry.)*

### 3. Observe 90% Auto-Downgrade Response Headers

When any of your 5 scopes reaches `90%` utilization, Pro and Frontier requests (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`, and 3P partner models) automatically downgrade to `gemini-4-hydrogen` instead of failing. Inspect the response headers with `curl`:

```bash
curl -i -N \
  -X POST "${AGY_LLM_GATEWAY_URL}/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse" \
  -H "Authorization: Bearer ${AGY_LLM_GATEWAY_API_KEY}" \
  -H "Content-Type: application/json" \
  -H "User-Agent: antigravity/1.5.30 (aidev_client; auth_method=gateway)" \
  -d '{"contents":[{"role":"user","parts":[{"text":"Reply with OK"}]}]}'
```

During a downgrade, the HTTP `200` response includes:

```text
X-AGY-Budget-Action: downgraded
X-AGY-Served-Model: gemini-4-hydrogen
X-AGY-Triggered-Scope: user_monthly
```

### 4. Request a Temporary Budget Top-Up or Rotate Keys

- **Budget Exhausted (`HTTP 429`):** At `100%` utilization, the gateway returns `HTTP 429` containing a direct link to `<PORTAL_URL>/topup`. Open the **Dev Portal**, click **Request Top-Up**, enter the requested USD amount, duration (`1–31` days), and business justification. Once your team manager or ops admin approves, your next `agy` command succeeds immediately.
- **Key Rotation / Compromise:** Under **Your Issued Keys** in the Dev Portal, click **Revoke** on any lost or old key (`DELETE /api/v1/portal/keys/:keyId`) and mint a replacement. Revocation propagates to LiteLLM immediately.

---

## Related Guides

- [Repository Overview](../README.md)
- [Admin Onboarding Guide](admin-onboarding.md)
- [Architecture Guide](architecture.md)
- [Deployment Guide](deployment-guide.md)
- [Operations Runbook](operations-runbook.md) (for top-up approvals and error triage)
