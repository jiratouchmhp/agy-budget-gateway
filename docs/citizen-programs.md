# Citizen and Public-Sector Programs (G2C)

Public-sector AI grant programs run on unmanaged personal laptops with no MDM or IT helpdesk. Participants should never paste shell scripts into a terminal, must never hold reusable static API keys on disk, and need strict 1-citizen = 1-grant enforcement without exposing raw National ID numbers.

This platform solves all three constraints:

- **Zero-terminal onboarding:** Citizens install the AI Enterprise Gateway IDE extension (`antigravity-gateway.agy-connect`; legacy `gov-agy.agy-connect` installs auto-prompt for 1-click upgrade) or a signed OS package and enroll with one click via deep link.
- **No static API keys on laptops:** Workstations mint 15-minute `agy_bt_<jwt>` tokens bound to a local P-256 device key in OS Keychain, Windows DPAPI, or VS Code `SecretStorage`.
- **PDPA-safe deduplication:** National ID claims are hashed in memory with a keyed HMAC-SHA256 digest before storage, so raw 13-digit IDs never touch PostgreSQL, Redis, BigQuery, or logs.

**My usage** (`/me`, with legacy `/?mode=portal` redirect) ships with an English (`en`) / Thai (`th-TH`) header switcher so participants can check usage, manage devices, and request extra budget in their preferred language.

| Integration Path | Best When | Citizen Sign-In Experience |
| :--- | :--- | :--- |
| **Path A: Direct ThaID / National Digital ID OIDC** | Citizens visit the Control Plane portal directly to enroll or view quota. | Clicks **Sign in with ThaID** on the Control Plane login or device-approval screen. |
| **Path B: Trusted Partner Portal Handoff** | Citizens already signed in on a ministry portal, university LMS, or ThaID-backed web app. | Zero second login — clicks **Open in Antigravity IDE** or **My usage** inside the partner portal. |

## Path A: Direct ThaID / National Digital ID OIDC Federation

Use Path A when citizens authenticate directly with ThaID (DOPA) or your national digital identity broker on the Control Plane login screen.

### 1. Register the OIDC Client and Configure Identity

1. Register an OIDC Auth Code + PKCE (`S256`) relying party with ThaID (`https://imauth.bora.dopa.go.th`) or your national broker using exact Redirect URI `https://<ADMIN_CONSOLE_HOST>/api/v1/auth/oidc/callback`.
2. Store the client secret in Secret Manager (`agy-oidc-client-secret-<ENV>`) and roll a Control Plane revision (see [Admin and Developer Onboarding](onboarding.md)). Verify `agy-citizen-id-pepper-<ENV>` exists — `infra/scripts/bootstrap_gcp.sh` creates it during Day-0 bootstrap.
3. Configure IdP settings via `PUT /api/v1/identity/config` (or Setup Wizard Step 1):
   ```json
   {
     "activeProvider": "generic_oidc",
     "oidcIssuerUrl": "https://imauth.bora.dopa.go.th",
     "oidcClientId": "<THAID_CLIENT_ID>",
     "oidcScopes": "openid pid name",
     "oidcAcrValues": "ial2",
     "oidcCitizenIdClaim": "pid",
     "unmappedUserPolicy": "jit_default_team",
     "defaultTeamId": "<COHORT_TEAM_ID>"
   }
   ```
4. Enable strict citizen deduplication and close static keys via `PUT /api/v1/ops/settings`:
   ```json
   {
     "deploymentProfile": "government_citizen",
     "zeroExposureBrokerEnabled": true,
     "requireCitizenIdDedup": true,
     "maxDevicesPerUser": 2,
     "allowPhase1StaticKeys": false
   }
   ```

### 2. How PDPA-Safe Deduplication Works

During `/api/v1/auth/oidc/callback`, the Control Plane enforces **1 Citizen = 1 Grant** without saving personal ID numbers:

1. Reads the claim named in `oidcCitizenIdClaim` (default `pid`) from the verified ID token, falling back to `userinfo_endpoint` if omitted.
2. Strips whitespace and hyphens, uppercases the value, and computes `citizen_id_hash = HMAC-SHA256(CITIZEN_ID_PEPPER, normalized_pid)` using `agy-citizen-id-pepper-<env>`.
3. Discards the raw 13-digit National ID immediately — it is never written to PostgreSQL, Redis, BigQuery, or logs.
4. Synthesizes a stable pseudonymous email (`citizen-<citizen_id_hash[:16]>@citizen.gov.local`) whenever the IdP omits an email claim.
5. Looks up users by `citizen_id_hash` **before** email. A second subject or email reusing an already-claimed ID fails with `?auth_error=duplicate_citizen` (when `requireCitizenIdDedup` is `true`). Expired cohorts fail with `?auth_error=cohort_expired`.

## Path B: Zero-Double-Login Trusted Partner Portal Handoff

Use Path B when citizens have already signed in inside an existing government portal, university LMS, or ThaID-backed web app and should launch Antigravity without logging in twice.

### 1. Register the Partner Federation

Create the partner trust via `POST /api/v1/identity/partners` (edit/delete via `PATCH`/`DELETE /api/v1/identity/partners/:partnerId`, or run a pre-save check via `POST /api/v1/identity/partners/test`):

```bash
curl -X POST "${CONTROL_PLANE_URL}/api/v1/identity/partners" \
  -H "Authorization: Bearer <ORG_ADMIN_TOKEN>" -H "Content-Type: application/json" \
  -d '{
    "partnerId": "thaid-citizen-portal", "name": "National AI Citizen Portal", "enabled": true,
    "issuer": "https://portal.agency.go.th", "audience": "agy-control-plane",
    "verificationMethod": "jwks_url", "jwksUrl": "https://portal.agency.go.th/.well-known/jwks.json",
    "citizenIdClaim": "pid", "emailDomainFallback": "citizen.gov.local",
    "defaultTeamId": "team-cohort-2026-q4", "allowAutoProvision": true,
    "defaultMonthlyUsdLimit": 25, "defaultDailyUsdLimit": 5, "maxParallelRequests": 2
  }'
```

| `verificationMethod` | Supported Algorithms | How the Control Plane Verifies Signatures |
| :--- | :--- | :--- |
| `jwks_url` *(recommended)* | `RS256/384/512`, `ES256/384/512`, `PS256`, `EdDSA` | Fetches signing keys from an SSRF-checked public HTTPS JWKS URL. |
| `public_key_pem` | `RS256/384/512`, `ES256/384/512`, `PS256`, `EdDSA` | Verifies asymmetric JWTs against a pinned PEM public key on the partner record. |
| `hmac_secret` | `HS256/384/512` | Reads `secretEnvVar` from `PARTNER_HMAC_SECRETS_JSON` or process env so shared secrets never touch PostgreSQL. |

### 2. Mint a Short-Lived Single-Use Assertion JWT

Whenever a logged-in citizen requests access, your partner backend signs a short-lived assertion JWT:

```json
{
  "iss": "https://portal.agency.go.th", "aud": "agy-control-plane",
  "iat": 1797410000, "exp": 1797410180,
  "jti": "9c2e8b40-1b8f-4e6d-a18f-3f0b0e7c12a4",
  "pid": "1100100123456", "name": "Somchai Prasert", "team_id": "team-cohort-2026-q4"
}
```

- **Short lifetime:** `exp - iat` must be `<= 300` seconds.
- **Single-use `jti`:** Every `jti` is atomically consumed in PostgreSQL (`partner_consumed_jtis`) and Redis (`agy:dpop:jti:partner:<partnerId>:<jti>`). Any replay fails with `HTTP 401 ASSERTION_REPLAYED`.
- **Overrides & hashing:** Optional `email` and `team_id` claims override partner defaults. `pid` is hashed into `citizen_id_hash` immediately and discarded.

### 3. Flow B1: Backchannel Deep-Link Handoff (`POST /api/v1/auth/partner/handoff`)

Post the assertion server-to-server (in JSON body `assertion` or `Authorization: Bearer <JWT>`):

```bash
curl -X POST "${CONTROL_PLANE_URL}/api/v1/auth/partner/handoff" \
  -H "Content-Type: application/json" \
  -d '{"partnerId":"thaid-citizen-portal","assertion":"<SIGNED_PARTNER_JWT>"}'
```

The Control Plane deduplicates or auto-provisions the citizen with the partner's monthly/daily/concurrency caps, mints a 5-minute single-use `boot_...` code (stored SHA-256 hashed), and returns 1-click deep links plus verified package URLs:

```json
{
  "bootstrapCode": "boot_...",
  "expiresAt": "2026-12-16T08:45:00.000Z",
  "userId": "usr-...",
  "userEmail": "citizen-4f8a9c12e0b71a3d@citizen.gov.local",
  "teamId": "team-cohort-2026-q4",
  "teamName": "2026 Q4 Citizen Cohort",
  "isNewCitizen": true,
  "ssoLaunchUrl": "https://ai-portal.agency.go.th/?mode=portal",
  "primaryDistributionChannel": "ide_extension",
  "pipeToShellAllowed": false,
  "deepLinks": {
    "antigravityIde": "antigravity://antigravity-gateway.agy-connect/enroll?code=boot_...&broker=https%3A%2F%2Fagy-gateway.agency.go.th%2Fagy-broker&gateway=https%3A%2F%2Fagy-gateway.agency.go.th&controlPlane=https%3A%2F%2Fai-portal.agency.go.th",
    "desktopApp": "agy-connect://enroll?code=boot_...&broker=https%3A%2F%2Fagy-gateway.agency.go.th%2Fagy-broker&gateway=https%3A%2F%2Fagy-gateway.agency.go.th&controlPlane=https%3A%2F%2Fai-portal.agency.go.th"
  },
  "downloads": {
    "vsixUrl": "https://downloads.agency.go.th/agy-broker/setup/extension.vsix",
    "macosPkgUrl": "https://downloads.agency.go.th/agy-broker/setup/package/macos-pkg",
    "windowsMsiUrl": "https://downloads.agency.go.th/agy-broker/setup/package/windows-msi",
    "linuxDebUrl": "https://downloads.agency.go.th/agy-broker/setup/package/linux-deb",
    "linuxRpmUrl": "https://downloads.agency.go.th/agy-broker/setup/package/linux-rpm",
    "checksumsUrl": "https://downloads.agency.go.th/agy-broker/setup/checksums.txt",
    "manifestUrl": "https://downloads.agency.go.th/agy-broker/setup/manifest"
  },
  "installCommands": null
}
```

**Recommended Partner Portal buttons (zero terminal, zero second login):**

- **Primary — Open in Antigravity IDE:** Bind to `handoff.deepLinks.antigravityIde`, paired with an Open VSX or `handoff.downloads.vsixUrl` link for first-time setup.
- **Secondary — Connect Desktop App:** Bind to `handoff.deepLinks.desktopApp` alongside the OS-appropriate installer from `handoff.downloads`.
- **Fallback — Copy Enrollment Code:** Show `handoff.bootstrapCode` (valid 5 minutes) if the browser blocks custom protocol handlers.

When the citizen clicks either link and confirms the broker host, the IDE extension or `agy-connect` generates a local P-256 keypair in OS Keychain / `SecretStorage` and calls `POST <brokerUrl>/device/complete-bootstrap` with an ES256 DPoP proof.

### 4. Flow B2: Web Portal SSO Launch (`GET /api/v1/auth/partner/sso`)

To open **My usage** (`/me`, also reachable via `/?mode=portal`) directly from your partner portal without a login screen, redirect the citizen's browser to:

```text
https://<ADMIN_CONSOLE_HOST>/api/v1/auth/partner/sso?partnerId=thaid-citizen-portal&assertion=<SIGNED_PARTNER_JWT>
```

This endpoint mints an HTTP-only `agy_session` cookie and redirects `302` to `/?mode=portal`. Append `&enrollmentId=<ID>` to jump straight to `/?mode=approve-device&enrollmentId=<ID>` for interactive CLI approval.

## Distribution Guardrails and Anti-Phishing Controls

### Keep Pipe-to-Shell Installers Disabled (`allowPipeToShellInstallers: false`)

By default, `allowPipeToShellInstallers` is `false`, blocking `GET /api/v1/setup/install.sh`, `install.ps1`, `uninstall.sh`, and `uninstall.ps1` (and their `/agy-broker/setup/*` relay paths) with `HTTP 403 PIPE_TO_SHELL_DISABLED`. Every `403` response includes `"manifestUrl"` pointing to enabled GUI channels, and `partner/handoff` keeps `pipeToShellAllowed: false` and `installCommands: null`.

```bash
curl -i "${GATEWAY_URL}/agy-broker/setup/install.sh"   # Expect HTTP 403 {"code":"PIPE_TO_SHELL_DISABLED",...}
curl -fsS "${GATEWAY_URL}/agy-broker/setup/manifest"   # Inspect active channels and SHA-256 checksums
```

### Staged Rollout Settings (`PUT /api/v1/ops/settings`)

Org Admins adjust channels live in **Settings → Installers** or via `PUT /api/v1/ops/settings` (syncs `allow_pipe_to_shell_installers` and `primary_distribution_channel` to Redis `agy:ops:settings` with zero restart):

| Rollout Stage | Recommended Settings | Goal |
| :--- | :--- | :--- |
| **1. Internal pilot** | `primaryDistributionChannel: "ide_extension"`, `distIdeExtensionEnabled: true`, `distDesktopInstallerEnabled: true`, `distMdmKitsEnabled: true`, `allowPipeToShellInstallers: true` *(temporary)* | Let engineers test IDE, desktop packages, and CLI scripts before publishing signed installers. Reset `allowPipeToShellInstallers` to `false` before external launch. |
| **2. Citizen soft launch** | `primaryDistributionChannel: "ide_extension"`, `distIdeExtensionEnabled: true`, `distDesktopInstallerEnabled: true`, `distMdmKitsEnabled: false`, `allowPipeToShellInstallers: false`, `officialDownloadDomain: "https://downloads.agency.go.th"` | Zero terminal commands; serve IDE extension and signed `.pkg`/`.msi`/`.deb`/`.rpm` packages from an agency-owned domain. |
| **3. Public GA** | Soft launch settings plus Open VSX (`extensionMarketplaceUrl`), Winget (`ThailandGov.AgyConnect`), Homebrew (`agy-connect.rb`), and binaries built with `PinnedBrokerHosts` | Minimize Gatekeeper/SmartScreen warnings and lock deep links to official agency hosts. |
| **4. Browser workspace** | `primaryDistributionChannel: "browser_workspace"`, `distBrowserWorkspaceEnabled: true`, `hostedCloudIdeUrl: "https://workstations.agency.go.th"`, disable local installers as needed, `allowPipeToShellInstallers: false` | Keep source code and broker credentials completely off unmanaged personal laptops. |

```bash
curl -X PUT "${CONTROL_PLANE_URL}/api/v1/ops/settings" \
  -H "Authorization: Bearer <ORG_ADMIN_TOKEN>" -H "Content-Type: application/json" \
  -d '{
    "primaryDistributionChannel": "ide_extension", "distIdeExtensionEnabled": true, "distDesktopInstallerEnabled": true,
    "distMdmKitsEnabled": false, "distBrowserWorkspaceEnabled": false, "allowPipeToShellInstallers": false,
    "extensionPublisherId": "antigravity-gateway.agy-connect", "extensionMarketplaceUrl": "https://open-vsx.org/extension/antigravity-gateway/agy-connect",
    "officialDownloadDomain": "https://downloads.agency.go.th"
  }'
```

### Preventing Deep-Link Phishing (`PinnedBrokerHosts` and `trustedBrokerHosts`)

Without host pinning, a phishing page could craft an `agy-connect://` or `antigravity://` link pointing `broker=` or `gateway=` to an attacker's domain. Two controls close that gap:

- **Compile-time pinning in `agy-connect`:** Pass `pinned_broker_hosts` (such as `ai.agency.go.th,*.go.th`) to `.github/workflows/release-client.yml` or Docker build arg `PINNED_BROKER_HOSTS` (`-X main.PinnedBrokerHosts=...`).
- **Strict URI and response validation:** `client/agy-connect/uri_handler.go` requires `https://`, rejects `user:pass@`, shell metacharacters, and path traversal, checks `broker`, `gateway`, and `controlPlane` in both the clicked URI and the `complete-bootstrap` JSON response against exact hosts or `*.suffix` rules (blocking `evil-go.th` and `go.th.attacker.example`), and prompts the user to confirm the exact hostname.
- **IDE extension allowlist:** Configure `agyConnect.trustedBrokerHosts` with exact hostnames or `*.go.th` wildcards. The extension verifies incoming deep links against this allowlist and displays a modal confirmation naming the exact broker host before writing `~/.gemini/config/config.json`.

## Cohort Lifecycle and Epoch Secrets

### Managing Cohort Expirations (`team.expiresAt`)

Any team can operate as a time-boxed cohort by setting an ISO-8601 UTC `expiresAt` timestamp (or `null` for no expiration):

```bash
# Create a time-boxed citizen cohort team:
curl -X POST "${CONTROL_PLANE_URL}/api/v1/hierarchy/teams" -H "Authorization: Bearer <TOKEN>" -H "Content-Type: application/json" \
  -d '{"buId":"bu-citizen-programs","teamId":"team-cohort-2026-q4","name":"2026 Q4 Citizen Cohort","monthlyUsdLimit":10000,"expiresAt":"2027-01-31T16:59:59Z"}'

# Extend, shorten, or remove a cohort expiration:
curl -X PATCH "${CONTROL_PLANE_URL}/api/v1/hierarchy/teams/team-cohort-2026-q4" -H "Authorization: Bearer <TOKEN>" -H "Content-Type: application/json" \
  -d '{"expiresAt":"2027-03-31T16:59:59Z"}'
```

- **PostgreSQL gate:** Immediately blocks OIDC login (`?auth_error=cohort_expired`), partner handoff/SSO (`HTTP 403 COHORT_EXPIRED`), and broker enrollment or refresh (`POST /device/approve`, `/complete`, `/complete-bootstrap`, `/token`).
- **Gateway inference gate:** Every `agy_bt_<jwt>` carries `cohort_exp` (Unix epoch), and Redis `agy:user_id:<userId>` mirrors `cohort_expires_at`. `gateway/custom_auth.py` checks both on every request (`HTTP 403 COHORT_EXPIRED`).

> **Retroactive `expiresAt` updates:** Changes take effect immediately for new logins, partner handoffs, and token refreshes (within 15 minutes). Because `PATCH /api/v1/hierarchy/teams/:teamId` does not fan out immediately across every user's Redis key, **roll a Control Plane revision** (runs `syncAllUserIdentitiesToRedis()` at startup) whenever you extend an active cohort and need existing Redis `agy:user_id:*` entries updated right away — or revoke active devices when shortening a cohort early.

### Rotating `agy-citizen-id-pepper-<env>` (Program-Epoch Secret)

> **Critical Warning — Never rotate `agy-citizen-id-pepper-<env>` mid-cohort.**
> Raw National IDs are never stored, so existing `users.citizen_id_hash` values cannot be recomputed. Mid-cohort rotation causes returning citizens to hash to brand-new values, defeating **1 Citizen = 1 Grant** deduplication (or causing `HTTP 409 CITIZEN_ID_CONFLICT` on matching emails).

Rotate `agy-citizen-id-pepper-<env>` only **between independent grant programs** after the previous cohort's `expiresAt` has elapsed and old records are archived or purged:

```bash
openssl rand -hex 32 | tr -d '\n' | gcloud secrets versions add "agy-citizen-id-pepper-<ENV>" --data-file=- --project="my-gcp-project" --quiet
gcloud run services update "agy-control-plane-<ENV>" --region="<REGION>" --project="my-gcp-project" --update-labels="citizen-pepper-rotated=$(date +%Y%m%d%H%M)"
```

## Related Guides

- [Admin and Developer Onboarding](onboarding.md): Core Day-1 admin setup, IdP wizards, model onboarding, and client install paths.
- [Day-2 Operations](operations.md): Instant device revocation (`<1s`), broker key rotation, IAP relay checks, and troubleshooting.
- [Infrastructure and Security](infrastructure.md): Threat model, IAP `/agy-broker/*` relay, and signed client release pipeline.
- [Customer Handoff and APAC Replication](customer-handoff.md): Regional residency, cost estimates, and IT pre-flight checklists.
- [IDE Extension README](../client/agy-connect-vscode/README.md): Extension settings, `trustedBrokerHosts`, and usage monitor options.
