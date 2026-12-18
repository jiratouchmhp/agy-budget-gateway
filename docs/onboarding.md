# Admin and Developer Onboarding (Day 1)

Configure a deployed environment in the Admin Console (Part 1) and connect developer or citizen workstations across macOS, Windows, and Linux via self-serve `agy-connect` or enterprise MDM kits (Part 2).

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
5. Under **Certificates & secrets**, create a client secret, upload it to Secret Manager (never commit it to Git or `tfvars`), and roll a fresh Control Plane revision so Cloud Run mounts `latest`:
   ```bash
   printf '%s' '<YOUR_ENTRA_CLIENT_SECRET>' | \
     gcloud secrets versions add "agy-oidc-client-secret-<ENV>" \
       --data-file=- \
       --project="my-gcp-project" \
       --quiet

   gcloud run services update "agy-control-plane-<ENV>" \
     --region="<REGION>" \
     --project="my-gcp-project" \
     --update-labels="secret-rev=$(date +%s)"
   ```
6. Record the **Directory (tenant) ID**, **Application (client) ID**, and Entra **Group Object IDs (GUIDs)** for Step 3 mappings.

#### Generic OIDC (Okta, Ping Identity, Keycloak — `generic_oidc`)

1. Create an OIDC Auth Code with PKCE (`S256`) web application using the exact **Redirect URI**:
   ```text
   https://<ADMIN_CONSOLE_HOST>/api/v1/auth/oidc/callback
   ```
2. Include group memberships in the ID token or `/userinfo` claim matching `oidcGroupsClaim` (default `groups`). The sign-in flow requests scopes `openid email profile groups` (override via `oidcScopes` when needed).
3. Upload the client secret to `agy-oidc-client-secret-<ENV>` and roll a fresh Control Plane revision with the commands shown in the Microsoft Entra ID section.

Because generic OIDC has no standard directory listing API, sync runs in `jit_claims_only` mode: group memberships reconcile on each sign-in, while the 15-minute job revokes keys for suspended or offboarded users.

#### ThaID / Third-Party Citizen Portal Integration (Government-to-Citizen / G2C)

Public-sector and national developer grant programs can onboard citizens through two supported integration paths — direct OIDC federation with a National Digital ID (Path A) or zero-double-login handoff from an existing government or partner web portal (Path B).

##### Path A: Direct ThaID / National Digital ID OIDC Federation

Use Path A when citizens click **Sign in with ThaID** directly on the Control Plane login or device-approval screen.

1. Register an OIDC Auth Code + PKCE (`S256`) relying party with ThaID (DOPA) or your national identity broker using Redirect URI:
   ```text
   https://<ADMIN_CONSOLE_HOST>/api/v1/auth/oidc/callback
   ```
2. Upload the client secret to `agy-oidc-client-secret-<ENV>` in Secret Manager, and verify `agy-citizen-id-pepper-<ENV>` is seeded (created automatically by `infra/scripts/bootstrap_gcp.sh`).
3. Configure IdP settings via `PUT /api/v1/identity/config` (or Onboarding Step 1):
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
4. Enable strict citizen deduplication in `PUT /api/v1/ops/settings`:
   ```json
   {
     "deploymentProfile": "government_citizen",
     "zeroExposureBrokerEnabled": true,
     "requireCitizenIdDedup": true,
     "maxDevicesPerUser": 2,
     "allowPhase1StaticKeys": false
   }
   ```

**How PDPA-safe deduplication works (`/api/v1/auth/oidc/callback`):**
- The Control Plane reads the claim named in `oidcCitizenIdClaim` (default `pid`) from the verified ID token, falling back to `userinfo_endpoint` if omitted from the ID token.
- It strips whitespace and hyphens, uppercases the value, and computes a deterministic HMAC-SHA256 digest using `CITIZEN_ID_PEPPER` (`agy-citizen-id-pepper-<env>`): `citizen_id_hash = HMAC-SHA256(pepper, normalized_pid)`.
- **The raw 13-digit National ID is never written to PostgreSQL, Redis, BigQuery, or application logs.**
- If the IdP does not provide an email address, the Control Plane synthesizes a stable pseudonymous email `citizen-<citizen_id_hash[:16]>@citizen.gov.local`.
- Lookup matches `citizen_id_hash` **before** email to enforce **1 Citizen = 1 Grant**. If a second IdP subject or email attempts to reuse an already-claimed National ID while `requireCitizenIdDedup` is enabled, login fails with `?auth_error=duplicate_citizen`. If the citizen's assigned cohort team has passed `team.expiresAt`, login fails with `?auth_error=cohort_expired`.

##### Path B: Zero-Double-Login Trusted Partner Handoff

Use Path B when citizens have already authenticated inside an existing government portal (for example, a ministry developer portal, university LMS, or ThaID mobile-backed web app) and you want them to launch Antigravity or view their quota without signing in a second time.

1. **Register the partner federation** (`POST /api/v1/identity/partners`, editable via `PATCH`/`DELETE /api/v1/identity/partners/:partnerId`):
   ```bash
   curl -X POST "${CONTROL_PLANE_URL}/api/v1/identity/partners" \
     -H "Authorization: Bearer <ORG_ADMIN_TOKEN>" \
     -H "Content-Type: application/json" \
     -d '{
       "partnerId": "thaid-citizen-portal",
       "name": "National AI Citizen Portal",
       "enabled": true,
       "issuer": "https://portal.agency.go.th",
       "audience": "agy-control-plane",
       "verificationMethod": "jwks_url",
       "jwksUrl": "https://portal.agency.go.th/.well-known/jwks.json",
       "citizenIdClaim": "pid",
       "emailDomainFallback": "citizen.gov.local",
       "defaultTeamId": "team-cohort-2026-q4",
       "allowAutoProvision": true,
       "defaultMonthlyUsdLimit": 25,
       "defaultDailyUsdLimit": 5,
       "maxParallelRequests": 2
     }'
   ```
   Supported `verificationMethod` values:
   - `jwks_url` (recommended): Verifies asymmetric JWTs (`RS256/384/512`, `ES256/384/512`, `PS256`, `EdDSA`) against an SSRF-checked public HTTPS JWKS endpoint.
   - `public_key_pem`: Verifies asymmetric JWTs against a pinned PEM public key stored in the partner record.
   - `hmac_secret`: Verifies `HS256/384/512` using a key name (`secretEnvVar`) looked up from `PARTNER_HMAC_SECRETS_JSON` or process env so shared secrets never touch PostgreSQL.

2. **Sign a short-lived single-use Partner Assertion JWT** on the partner backend whenever an authenticated citizen requests access:
   ```json
   {
     "iss": "https://portal.agency.go.th",
     "aud": "agy-control-plane",
     "iat": 1797410000,
     "exp": 1797410180,
     "jti": "9c2e8b40-1b8f-4e6d-a18f-3f0b0e7c12a4",
     "pid": "1100100123456",
     "name": "Somchai Prasert",
     "team_id": "team-cohort-2026-q4"
   }
   ```
   Enforcement rules: `exp - iat` must be `<= 300` seconds; `jti` is mandatory and atomically consumed in both PostgreSQL (`partner_consumed_jtis`) and Redis (`agy:dpop:jti:partner:<partnerId>:<jti>`) so replay is rejected with HTTP 401 `ASSERTION_REPLAYED`. Optional `email` and `team_id` claims override the partner defaults; `pid` is hashed immediately into `citizen_id_hash` and discarded.

3. **Flow B1 — Backchannel Zero-Terminal Deep-Link Handoff (`POST /api/v1/auth/partner/handoff`):**
   Your partner server posts the signed assertion server-to-server (in JSON body `assertion` or `Authorization: Bearer <JWT>`):
   ```bash
   curl -X POST "${CONTROL_PLANE_URL}/api/v1/auth/partner/handoff" \
     -H "Content-Type: application/json" \
     -d '{"partnerId":"thaid-citizen-portal","assertion":"<SIGNED_PARTNER_JWT>"}'
   ```
   The Control Plane deduplicates or auto-provisions the citizen with the partner's monthly/daily/concurrency caps, creates a **5-minute single-use `boot_...` bootstrap code** (stored SHA-256 hashed), and returns 1-click deep links plus verified package download URLs:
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
       "antigravityIde": "antigravity://gov-agy.agy-connect/enroll?code=boot_...&broker=https%3A%2F%2Fagy-gateway.agency.go.th%2Fagy-broker&gateway=https%3A%2F%2Fagy-gateway.agency.go.th&controlPlane=https%3A%2F%2Fai-portal.agency.go.th",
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
   **Recommended Partner Portal UI flow (zero terminal, zero second login):**
   - Render a primary **Open in Antigravity IDE** button bound to `handoff.deepLinks.antigravityIde` (with a link to Open VSX or `handoff.downloads.vsixUrl` for first-time installs).
   - Render a secondary **Connect Desktop App** button bound to `handoff.deepLinks.desktopApp` alongside the OS-appropriate signed installer link from `handoff.downloads` (`macosPkgUrl`, `windowsMsiUrl`, `linuxDebUrl`, `linuxRpmUrl`).
   - Offer a **Copy Enrollment Code** fallback displaying `handoff.bootstrapCode` (valid 5 minutes) for citizens whose browser blocks custom protocol handlers.
   - `installCommands` is `null` by default (`pipeToShellAllowed: false`). It only returns `curl | bash` / `irm | iex` commands if an `org_admin` explicitly enables `allowPipeToShellInstallers` in **Gateway → Guardrails & Settings → Distribution & MDM**.
   - When the citizen clicks either deep link and confirms the broker hostname in the modal prompt, the IDE extension or `agy-connect` generates a local P-256 keypair in OS Keychain/SecretStorage and calls `POST <brokerUrl>/device/complete-bootstrap` with a fresh ES256 DPoP proof — **zero terminal and zero second login**.

4. **Flow B2 — Zero-Double-Login Web Portal Launch (`GET /api/v1/auth/partner/sso`):**
   To open **My Workspace** (`/?mode=portal` — quota dashboard, device list, top-up requests) or approve an interactive CLI enrollment directly from the partner portal without a login screen, redirect the citizen's browser to:
   ```text
   https://<ADMIN_CONSOLE_HOST>/api/v1/auth/partner/sso?partnerId=thaid-citizen-portal&assertion=<SIGNED_PARTNER_JWT>
   ```
   Optional `&enrollmentId=<ID>` redirects straight to `/?mode=approve-device&enrollmentId=<ID>` after minting the HTTP-only `agy_session` cookie; otherwise it redirects `302` to `/?mode=portal`.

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
2. Click **Test IdP & Discover Live Groups**. The backend validates `<issuer>/.well-known/openid-configuration` and `jwks_uri` through an SSRF guard (HTTPS only, no private or metadata IPs), checks `AUTH_MODE` compatibility, probes live groups from Cloud Identity or Microsoft Graph, and flags potential admin-lockout issues before saving.
3. Confirm the sync interval (default `15` minutes) and `autoOffboardEnabled` (`true` recommended), then save to advance to Step 2.

#### Day-2 IdP Onboarding & Multi-IdP Setup Wizard (`Access → Identity & SSO`)

After initial onboarding, **Access** displays an always-visible IdP health indicator in the workspace header (`Connected`, `Action Required`, `Local Mode`, or `Not Configured`) alongside a status-first **Identity & SSO** overview. Click **Set Up IdP** or **+ Connect IdP** to open the 5-step **IdP Setup Wizard** without exposing raw multi-provider forms:

1. **Choose Provider & Role:** Select `Google Cloud Identity`, `Microsoft Entra ID`, `Generic OIDC` (Okta / Ping / Keycloak / ThaID Direct), or `Standalone Local`. When connecting multiple identity sources, assign each source a name, priority rank (lower = higher authority), and optional allowed email domains.
2. **Connection & Setup Guide:** Fill only the fields required by the chosen provider alongside copyable Service Account email or OIDC Redirect URI instructions.
3. **Live Pre-Flight Test (Required Before Apply):** Calls `POST /api/v1/identity/test-connection` against the **unsaved candidate settings** (zero database writes). Verifies `AUTH_MODE` compatibility, SSRF-guarded OIDC discovery, live JWKS signing keys, server secret readiness, live Directory API group discovery, admin lockout safety, and an optional user/group access resolution preview. Critical failures block Apply; soft warnings (such as `JIT Claims Only` before `Groups Reader` is granted) require explicit acknowledgement.
4. **Group Mappings, Policy & Candidate Dry-Run:** Map live discovered groups and run a candidate dry-run sync (`POST /api/v1/identity/sync?dryRun=true` with staged config and mappings) to inspect planned creates, updates, offboards, or cross-source unlinks before committing.
5. **Review Diff & Apply:** Review changes, apply the source + staged mappings, and optionally run an initial live directory sync. Third-party citizen portals (**Partner Portals (ThaID)**) also include a pre-save **Test Connection** check (`POST /api/v1/identity/partners/test`) for live JWKS, PEM, or HMAC validation.

When multiple identity sources are enabled, configure cross-source reconciliation via **Edit Multi-IdP Rules** (`PUT /api/v1/identity/policies`) and inspect linked accounts or pending conflicts under **Users & Multi-IdP Links**:

- **Account Linking (`accountLinkingPolicy`):** `verified_email` (default — binds matching verified emails across IdPs to one canonical user and one budget cap) or `strict_per_source` (keeps each source isolated unless explicitly linked).
- **Conflict Precedence (`multiIdpConflictPolicy`):** `source_priority` (default — lowest rank number / Primary IdP governs Team and Role), `highest_privilege` (keeps the higher RBAC role), or `manual_review` (retains current access and flags conflicts in **Users & Multi-IdP Links** for Org Admin approval).
- **Cross-Source Offboarding (`crossSourceOffboardPolicy`):** `primary_authoritative` (default — removal from the Primary IdP offboards the user and revokes keys; removal from a secondary IdP only unlinks that secondary identity) or `all_sources_absent` (offboards only when absent from every enabled IdP).

#### Step 2: Organization, Teams & Budgets

Endpoints: `POST /api/v1/onboarding/test-billing`, `POST /api/v1/onboarding/billing`

Create all target teams (or citizen cohorts — optional `expiresAt` ISO-8601 timestamp can be set per team) here so they are available for group or partner mapping in Step 3.

1. Review or update your organization name, cost center, monthly cap, business units, and teams, or add new teams inline.
2. Adjust progressive thresholds (defaults: `70%` / `85%` / `90%` / `100%`, non-decreasing).
3. Optional: enter your BigQuery Standard Cloud Billing Export table (`<BILLING_PROJECT>.<DATASET>.gcp_billing_export_v1_<ID>`) and click **Test BigQuery Table**. If the table lives in another project, grant `roles/bigquery.dataViewer` on that dataset to `agy-control-plane-sa-<env>@my-gcp-project.iam.gserviceaccount.com`. Leave blank if not ready; Dashboard reconciliation reports `NOT_CONFIGURED` instead of fabricating values.
4. Save Step 2. Org, BU, and Team budget policies push immediately to Memorystore Redis.

#### Step 3: Role Mapping, RBAC Matrix & Unmapped Policy

Endpoint: `POST /api/v1/onboarding/role-mappings`

1. Starter templates (`config/templates/gcp-identity.json`, `entra-id.json`, `oidc.json`) ship with `"roleMappings": []` so placeholder group names never go live automatically. Map your real IdP groups (`idpGroupId`: Google Group email, Entra Group Object ID, or OIDC group name) to a `teamId`, `assignedRole`, and integer `priority` (`1` to `1000`). When a user belongs to multiple mapped groups, the lowest integer priority wins (for example, `10` for `org_admin` beats `40` for `developer`).
2. Select the `unmappedUserPolicy` for authenticated users who match no group rule:
   - **`deny` (recommended for enterprise production):** Blocks unmapped users (`HTTP 403` `UNMAPPED_IDP_GROUP` in IAP; `?auth_error=unmapped_group` in OIDC SSO) until an admin adds them to an authorized group.
   - **`jit_default_team` (recommended for open pilots & ThaID citizen cohorts):** Auto-provisions unmapped authenticated users as `developer` in `defaultTeamId` with default personal caps (`$100/month`, `$25/day`, or custom caps configured in Guardrails & Settings).
3. Save Step 3.

| Role | Dashboard (ROI & Usage) | Hierarchy CRUD | Budgets | Approve Top-Ups | Models & Settings | Onboarding Wizard | FinOps Logs | SOC Audit | My Workspace |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `org_admin` | All scopes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| `bu_admin` | Own BU | Own BU* | Own BU | Own BU | Models only* | No | Own BU | Own BU | Yes |
| `team_manager` | Own team† | No | Own team† | Own team† | Read-only Models | No | Own team† | No | Yes |
| `finops_viewer` | All scopes (CSV) | No | Read-only | Read-only | Read-only Models | No | Yes (CSV) | No | Yes |
| `developer` | Self (Portal) | No | No | No | No | No | No | No | Yes |

\* `bu_admin` manages teams, users, budgets, top-ups, and models inside their assigned Business Unit without `org_admin` privilege escalation; org-wide IdP configuration, partner federations, group mappings, Guardrails & Settings, and the Setup Wizard (`/api/v1/onboarding/*`) are restricted to `org_admin`.
† Both API routes and Admin UI strictly enforce role isolation: `team_manager` budget edits, device revocations, analytics queries, FinOps logs, alerts, and top-up decisions are scoped to their own team and team members (attempting cross-team access returns `HTTP 403`), `finops_viewer` receives read-only views plus chargeback/FinOps CSV exports and alert acknowledgement, and `developer` accounts are locked to **My Workspace** (`/api/v1/portal/me`, their own enrolled devices, and their own `user` token breakdown).

#### Step 4: Sync Users, Choose Workstation Auth Mode & Activate

Endpoints: `POST /api/v1/onboarding/sync-idp-users`, `POST /api/v1/onboarding/users`, `POST /api/v1/onboarding/complete`

1. Click **Sync Users from IdP Now** (`gcp_cloud_identity` or `entra_id`) to import members from mapped groups with their assigned team, role, and default personal budget caps. For `standalone_local` (or exception accounts), bulk-add up to 100 users inline with optional temporary passwords (`>= 10` characters).
2. Choose your **Workstation Auth Mode**:
   - **Zero-Key-Exposure DPoP Broker (`agy-connect`):** Recommended for both enterprise SSO fleets without SCEP PKI and unmanaged BYOD / citizen laptops. Eliminates static keys on disk completely.
   - **Corporate mTLS Certificate:** Zero static API keys and zero login on managed enterprise laptops with corporate X.509 certificates; closes Phase 1 static keys (`allowPhase1StaticKeys: false`) automatically.
   - **Phase 1 Static Keys (Testing / POC Only):** Keeps temporary personal keys open for quick 2–5 laptop pilot testing; close anytime in **Gateway → Guardrails & Settings → Workstation Access**.
3. Pick `macOS`, `Linux`, or `Windows` to download a pre-filled `admin_settings.json` / MDM bundle or copy the 1-command workstation install script, complete the Bootstrap Admin handoff, and click **Complete Setup & Activate Platform**.
4. Open **Gateway → Models & Vault**, click **Test Live** on `gemini-4-hydrogen`, and confirm a real Vertex AI response (`executionMode: "live_gateway"`) before rolling out to users.

### 4. Configuring Client Distribution Channels & Guardrails (`Gateway → Guardrails & Settings`)

Before opening **My Workspace** or connecting a Partner Portal, `org_admin` should review **Gateway → Guardrails & Settings → Distribution & MDM** (persisted via `PUT /api/v1/ops/settings` and exposed to clients via `GET /api/v1/setup/manifest`). **Guardrails & Settings** also houses **Guardrails & Models**, **Workstation Access**, **Telemetry & Alerts**, and **Tenant Config Export / Import** (`GET /api/v1/ops/export-config`, `POST /api/v1/ops/import-config?dryRun=true`).

**My Workspace** (`/?mode=portal`, or **My Workspace (Portal)** in the sidebar) uses a restrained, single-focus layout with an **English (`en`) / Thai (`th-TH`)** language switcher in the header so Thai citizen and enterprise users can enroll devices, check remaining quota, and request top-ups in their preferred language.

| Setting (`PUT /api/v1/ops/settings`) | Default | Purpose |
| :--- | :--- | :--- |
| `primaryDistributionChannel` | `ide_extension` | Sets the default highlighted card in **My Workspace** and `POST /api/v1/auth/partner/handoff` (`ide_extension`, `desktop_installer`, `browser_workspace`, or `pipe_to_shell`). |
| `distIdeExtensionEnabled` | `true` | Shows the zero-terminal Antigravity / VS Code extension card (`antigravity://<publisher>/enroll?...`, Open VSX link, and `<SETUP_BASE>/extension.vsix` download). |
| `distDesktopInstallerEnabled` | `true` | Shows signed native OS installers (`.pkg`, `.msi`, `.deb`, `.rpm`), `winget` / Homebrew commands, and the `agy-connect://enroll?...` deep link. |
| `distMdmKitsEnabled` | `true` | Exposes Jamf Pro, Microsoft Intune, and Linux Ansible/systemd MDM bundle downloads for managed enterprise fleets. |
| `distBrowserWorkspaceEnabled` | `false` | Enables a zero-local-footprint **Launch Browser Workspace** button pointing to `hostedCloudIdeUrl` (for example, Cloud Workstations). |
| `allowPipeToShellInstallers` | `false` | Hard server-side kill-switch for `install.sh`, `install.ps1`, `uninstall.sh`, and `uninstall.ps1`. Leave `false` for citizen programs; requests fail closed with `HTTP 403 PIPE_TO_SHELL_DISABLED`. |
| `extensionPublisherId` | `gov-agy.agy-connect` | Publisher and extension ID (`<publisher>.<name>`) used to construct `antigravity://<publisherId>/enroll?...` deep links. |
| `extensionMarketplaceUrl` | `null` | Optional Open VSX listing URL (for example, `https://open-vsx.org/extension/gov-agy/agy-connect`) shown alongside the direct `.vsix` download. |
| `officialDownloadDomain` | `null` | Optional agency-branded `https://` download origin (for example, `https://downloads.agency.go.th`) that replaces the default Cloud Run / Gateway host in `manifest`, `partner/handoff`, and portal links. |
| `hostedCloudIdeUrl` | `null` | Required `https://` URL when `distBrowserWorkspaceEnabled` is `true`. |
| `allowManagedVaultApiKeys` | `true` | Controls whether Org Admins can store external model keys in LiteLLM's `LITELLM_SALT_KEY` encrypted vault (`Gateway → Guardrails & Settings → Guardrails & Models`). Set `false` to enforce GCP Secret Manager references (`agy-ext-*`) only. |

Use the **Artifact Availability** readout in **Gateway → Guardrails & Settings → Distribution & MDM** (or `curl -fsS "<SETUP_BASE>/manifest"`) to confirm which artifacts are baked into `/app/client-downloads` (`agy-connect.vsix`, 6 Go binaries, and Linux `.deb`/`.rpm` ship in every Control Plane container build; signed macOS `.pkg` and Windows `.msi` are produced by `.github/workflows/release-client.yml`).

### 5. Enterprise Model Onboarding & External Provider Credentials (`Gateway → Models & Vault`)

The four first-party Gemini 4 models ship active out of the box via `gateway/config.yaml`. Because the LiteLLM OSS Gateway runs with `general_settings.store_model_in_db: true`, Org Admins can onboard additional Vertex AI Model Garden partner models, private Vertex Dedicated Endpoints, or external provider API models directly from **Gateway → Models & Vault → + Onboard Model** with **zero Cloud Run redeploys**.

#### Choosing a model deployment backend

| Backend | Egress Boundary | Upstream Auth | Billing Reconciliation | Wire Protocol | When to use |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Vertex AI Model Garden (MaaS)** | `in_perimeter_gcp` | Keyless GCP ADC (`agy-gateway-sa`) | `gcp_billing_export` (BigQuery Cloud Billing) | `genai`, `anthropic`, or `openai` | Default choice for 1P Gemini 4 and 3P partner models (Claude, GPT, Grok, Llama 4, DeepSeek R1, Mistral) hosted inside GCP with unified Cloud Billing. |
| **Vertex AI Dedicated Endpoint** | `in_perimeter_gcp` | Keyless GCP ADC (`agy-gateway-sa`) | `gcp_billing_export` | `genai` or `openai` | Fine-tuned models, private weights, or dedicated GPU/TPU endpoints deployed under `projects/<project>/locations/<region>/endpoints/<id>`. |
| **External Provider / Custom OpenAI-Compatible** | `external_egress` | GCP Secret Manager (`agy-ext-*`, recommended) or LiteLLM Encrypted Vault | `gateway_estimated_only` | `openai`, `anthropic`, or `genai` | Models only available outside GCP (direct OpenAI, Anthropic, xAI, Azure OpenAI, DeepSeek, Mistral, or an internal HTTPS OpenAI-compatible gateway). |

#### Walking through the 5-step Model Onboarding Wizard

Open **Gateway → Models & Vault** (**Model Catalog**), review the **Executive Readiness** strip (catalog egress split, credential vault policy, and live router readiness from `GET /api/v1/models/onboarding-readiness`), and click **+ Onboard Model**:

1. **Source & Boundary:** Choose Vertex AI Model Garden MaaS (supports live project discovery and curated presets via `GET /api/v1/models/discover-model-garden`), Vertex Dedicated Endpoint, or External Provider API Key.
2. **Endpoint & Credential:** Set the alias (`modelId`), display name, upstream model ID or endpoint ID, wire protocol, and (for external models) select or register a credential under **Provider Credentials**. Raw API keys are never stored in Control Plane PostgreSQL or returned by any GET API.
3. **Pricing & Guardrails:** Enter USD per 1M token rates (input, output, cached input, thinking output), long-context threshold/multiplier, and the 90% auto-downgrade fallback target (typically `gemini-4-hydrogen`). Verify sample charges in the inline estimator.
4. **Status Check & Mandatory Pre-Flight Completion Gate:** Runs `POST /api/v1/models/test-candidate` against the unsaved candidate configuration (validating Gateway router readiness, credential access, SSRF/interpolation safety, pricing, and a real completion probe). Passing issues a single-use, 15-minute HMAC-signed `verificationToken` bound to the exact candidate fields.
   - Any edit to Steps 1–3 invalidates the token and requires re-running the check.
   - Publishing a `pilot` or `active` model without a completed pre-flight token is blocked server-side with `HTTP 412 PREFLIGHT_CHECK_INCOMPLETE`.
   - If upstream provisioning is not ready yet, you may save the entry as an inactive **`draft`** (not routed in LiteLLM) and run verification later via **Promote to GA**.
5. **Rollout & Publish:**
   - **Pilot (Recommended first):** Scopes the new model to selected pilot teams by appending `modelId` to those teams' `allowedModelIds` policies in PostgreSQL and Redis. Once validated, click **Promote to GA** on the model row (`POST /api/v1/models/:modelId/promote`) to clear pilot restrictions and open access org-wide.
   - **Active (Org-Wide GA):** Registers the model immediately via LiteLLM `/model/new` (`store_model_in_db: true`), pushes pricing to Redis `agy:model:<modelId>`, and includes it in generated MDM `admin_settings.json` bundles.
   - **External Egress Acknowledgement:** External-key models require explicit compliance acknowledgement confirming prompts exit the GCP VPC perimeter and spend tracks as `gateway_estimated_only`.

#### Setting up GCP Secret Manager (`agy-ext-*`) credentials for external models

For production deployments, keep external provider keys in GCP Secret Manager rather than uploading raw keys through the browser:

1. Create a secret in the deployment GCP project with the mandatory `agy-ext-` prefix (platform secrets such as `agy-pg-password-*` are blocked fail-closed by both the Control Plane and `gateway/callbacks.py`):
   ```bash
   gcloud secrets create "agy-ext-openai-prod" \
     --replication-policy="automatic" \
     --project="my-gcp-project"

   printf '%s' '<YOUR_PROVIDER_API_KEY>' | \
     gcloud secrets versions add "agy-ext-openai-prod" \
       --data-file=- \
       --project="my-gcp-project" \
       --quiet
   ```
2. Grant least-privilege access to `agy-gateway-sa-<env>` by listing the secret ID in `environments/<env>/overrides.tfvars` and applying Terraform (or binding `roles/secretmanager.secretAccessor` directly on that secret):
   ```hcl
   external_provider_secret_ids = [
     "agy-ext-openai-prod",
   ]
   ```
   Also grant `roles/secretmanager.viewer` on the secret to `agy-control-plane-sa-<env>` if you want the Control Plane pre-flight check to verify secret metadata existence.
3. Register `projects/my-gcp-project/secrets/agy-ext-openai-prod/versions/latest` under **Gateway → Models & Vault → Provider Credentials → + Add External Credential** (or inline during Wizard Step 2) and click **Test Connectivity**.
4. *(Recommended for hardened environments)* Turn **Allow Managed Encrypted Vault for External Model API Keys** **OFF** (`allowManagedVaultApiKeys: false`) in **Gateway → Guardrails & Settings → Guardrails & Models** to enforce strict `agy-ext-*` Secret Manager references only.

> **Critical Warning — Never rotate `LITELLM_SALT_KEY` (`agy-litellm-salt-key-<env>`) after DB-backed models exist.**
> If you use LiteLLM's encrypted vault mode (`storageMode: "litellm_encrypted_vault"`), LiteLLM encrypts stored provider credentials with `LITELLM_SALT_KEY`. Rotating that secret permanently breaks decryption of all existing DB-backed model routes. See [Day-2 Operations — External Provider Credential Vaulting](operations.md#external-provider-credential-vaulting-and-zero-downtime-rotation) before rotating any gateway secret.

---

## Part 2: Cross-OS Developer & Citizen Rollout

### How Pay-As-You-Go Billing and Antigravity Sign-In Work

If your team is reading the public Antigravity setup docs (`https://antigravity.google/docs/install/` and `https://antigravity.google/docs/pay-as-you-go/`), note how **Enterprise Gateway Mode** (this platform) differs from **Direct Google Cloud / BYOID Sign-In**:

- **100% Pay-As-You-Go (PAYG), zero seat licenses:** All traffic through this gateway is billed per token on **Vertex AI / Gemini Enterprise Agent Platform (`aiplatform.googleapis.com`)** under the central GCP project's Cloud Billing account using one service account (`agy-gateway-sa`). You do **not** need Gemini Enterprise Standard/Plus seat licenses, Google Workspace AI Credits, or per-developer `roles/aiplatform.user` IAM grants.
- **Skip Antigravity's built-in Google Cloud / WIF sign-in screens:** Per Google's Antigravity Enterprise Gateway specification, **you cannot use Enterprise Gateway mode and interactive Google Cloud / BYOID WIF sign-in at the same time**. Once your workstation has `~/.gemini/config/config.json` or MDM `admin_settings.json` configured, Antigravity App, CLI (`agy`), VS Code, and Visual Studio skip **Continue with Google Cloud**, **Use Advanced SSO Config / WIF Config**, and **Select Billing Model** completely.
- **Corporate & Citizen SSO without GCP WIF pools:** Authentication happens in **this Control Plane** (Google Workspace IAP, Entra ID, Okta, ThaID OIDC, or Partner Portal handoff). External IdP customers do **not** need Google Cloud Workforce Identity Federation (WIF) pools for Governed Gateway PAYG mode.

| Deployment Pattern | Billing Model | Developer Sign-In Inside Antigravity | Per-Dev GCP IAM Needed? | Real-Time USD Caps, 90% Downgrade & Model Armor SDP | Supported Surfaces |
| :--- | :--- | :--- | :---: | :---: | :--- |
| **Governed PAYG via Gateway (Recommended)** | Vertex AI PAYG (central `agy-gateway-sa`) | **None** — skips Google Cloud / WIF / Billing screens automatically | **No** | **Yes (full enforcement)** | App, CLI, VS Code, Visual Studio, JetBrains, Zed |
| **Direct GCP PAYG — Standard Google Cloud** | Vertex AI PAYG (user's own Google Cloud identity) | **Continue with Google Cloud** -> **Pay As You Go** (or locked via `direct_paygo` MDM) | Yes (`roles/aiplatform.user`) | **No** (Cloud Billing alerts only) | App, CLI, IDE extensions, **Web** |
| **Direct GCP PAYG — BYOID / WIF** | Vertex AI PAYG (federated WIF principal) | Skip Continue with Google Cloud -> **Use Advanced SSO Config** -> **WIF Config** -> **Pay As You Go** (or locked via `direct_paygo` MDM) | Yes (`roles/aiplatform.user` on WIF `principalSet`) | **No** (Cloud Billing alerts only) | App, CLI, IDE extensions, **Web** |

```mermaid
flowchart LR
    USER["Developer / Citizen"] --> PORTAL["Control Plane\n(Workspace IAP / Entra / Okta / ThaID / Partner)"]
    USER -->|"Broker Mode (Recommended)\n127.0.0.1:8787 (agy-connect + DPoP)"| CLIENT["Antigravity App / CLI / IDEs\n(Skips Google Cloud & WIF prompts)"]
    USER -->|"Enterprise mTLS Mode\nX.509 Workstation Cert"| CLIENT
    CLIENT -->|"ES256 agy_bt_ + RFC 9449 DPoP\nor Corporate mTLS"| GW["LiteLLM Budget Gateway\n(USD Caps + TPM/RPM + Model Armor)"]
    GW -->|"Single SA: agy-gateway-sa\n(Vertex AI PAYG)"| VTX["Vertex AI Model Garden\n(Cloud Billing)"]
```

### Prerequisites

- **Antigravity CLI (`agy`):** `>= 1.2.15` (`>= 1.5.31` for native client OTLP tool latency telemetry; installed automatically by `install.sh` / `setup_laptop_unix.sh` when `npm` is present).
- **Antigravity Desktop App:** `>= 2.15`.
- **IDE extensions:** VS Code, Visual Studio, or JetBrains / Zed (ACP `>= 1.3.0`).
- **Gateway / Portal URLs:** Provided by your platform team (or Partner Portal).

Antigravity Web does not support Enterprise Gateway mode. If a hybrid team requires Antigravity Web or direct WIF access without a proxy, export a **Direct GCP PAYG / WIF** MDM profile (`GET /api/v1/ops/mdm-bundle/:os?mode=direct_paygo`) from **Gateway → Guardrails & Settings → Distribution & MDM** to lock `licenseType: "paygo"` and your `wifProvider` cleanly.

---

### 1. Cross-OS Setup: Manual Self-Serve vs. Enterprise MDM Responsibility Matrix

Choose **Manual Self-Serve** for unmanaged/BYOD laptops, citizen cohorts, and rapid pilots (zero `sudo` / Admin elevation). Choose **Enterprise MDM** for managed corporate fleets where IT controls `admin_settings.json` system-wide and disables consumer login.

| Dimension | Manual Self-Serve (`agy-connect` Broker) | Enterprise MDM — Broker Mode (Jamf / Intune / Ansible) | Enterprise MDM — Corporate mTLS (Jamf / Intune SCEP / Linux PKI) | Manual Pilot — Phase 1 Static Key (POC Only) |
| :--- | :--- | :--- | :--- | :--- |
| **Target fleet** | Unmanaged BYOD, G2C citizen laptops, fast self-serve onboarding | Managed corporate laptops using Entra ID / Okta / Google Workspace SSO without PKI | Managed corporate fleets with existing ADCS / SCEP / Smallstep / Vault X.509 certs | 2–5 laptop Day-0 evaluation before closing Phase 1 |
| **Admin / `sudo` required?** | **No** (IDE extension or per-user `.msi` / user Keychain; macOS `.pkg` and Linux `.deb`/`.rpm` use standard OS installer prompt) | **Yes — IT pushes via MDM** (`root` / `SYSTEM`); user login is non-admin | **Yes — IT pushes via MDM** (`root` / `SYSTEM`); zero user steps | **No** (optional `sudo` only for `--mode mdm`) |
| **What IT / Platform Admin owns** | Deploy Control Plane + Gateway, configure IdP or Partner Federation, select channels in **Gateway → Guardrails & Settings → Distribution & MDM**, enforce budgets/cohorts, revoke lost devices (`<1s` Redis) | Build/upload Jamf `.pkg`, Intune `.intunewin`, or run Ansible playbook (`admin_settings.json` + `/usr/local/bin/agy-connect` + auto-start service) | Enable `enable_gateway_mtls = true` with Root CA PEM, push SCEP cert profile (+ Windows PEM bridge) + `admin_settings.json`, close Phase 1 | Enable `allowPhase1StaticKeys`, share Portal URL, close Phase 1 before GA |
| **What Developer / Citizen runs** | **Zero terminal:** install IDE extension (`gov-agy.agy-connect`) or signed OS installer (`.pkg`/`.msi`/`.deb`/`.rpm`), click 1-click deep link, confirm broker host | One-time non-admin `agy-connect login --gateway-url <URL>` (or Jamf Self Service button) | **Nothing** — open Antigravity App / `agy` / VS Code and start coding | Mint `sk-...` key in Portal, run `setup_laptop_* --api-key` |
| **Static API keys on disk?** | **Zero** (P-256 key + rotating refresh token in VS Code `SecretStorage` / OS Keychain; 15m `agy_bt_` in RAM only) | **Zero** | **Zero** (mTLS cert + non-secret sentinel `"mtls-workstation-managed"`) | Yes (expiring `sk-...` in `0600` user config) |
| **OTLP telemetry auth** | Automatic via `http://127.0.0.1:8787/agy-otel` (IDE extension & `agy-connect` share default port `8787`) | Automatic via `http://127.0.0.1:8787/agy-otel` | Direct `<GATEWAY_URL>/agy-otel` with mTLS client cert | Direct `<GATEWAY_URL>/agy-otel` with `sk-...` |
| **Pre-install backup & clean revert** | Automatic pre-install snapshot; 1-click IDE extension revert, standard OS uninstall, or `agy-connect revert --yes` | IT removes MDM pkg/app; user runs `agy-connect revert --yes` for personal config | IT removes MDM pkg/app & SCEP profile | Automatic pre-install snapshot; `setup_laptop_* --reset` / `-Reset` |

#### Exact Cross-OS File Paths

| Component | macOS | Windows | Linux |
| :--- | :--- | :--- | :--- |
| **User Antigravity config** (`0600` / owner ACL) | `~/.gemini/config/config.json` | `%USERPROFILE%\.gemini\config\config.json` | `~/.gemini/config/config.json` |
| **Pre-install config backup** (`0600` / owner ACL) | `~/.config/antigravity/backups/original-config.json` (+ `metadata.json`) | `%USERPROFILE%\.config\antigravity\backups\original-config.json` (IDE ext & `agy-connect`) & `%LOCALAPPDATA%\Antigravity\backups\original-config.json` (`setup_laptop_windows.ps1`) | `~/.config/antigravity/backups/original-config.json` (+ `metadata.json`) |
| **Shell / user env config** | `~/.config/antigravity/gateway.env` (`0600`, sourced from `~/.zshrc`) | User-scoped env vars (`AGY_LLM_GATEWAY_*`, `ANTIGRAVITY_OTEL_*`) | `~/.config/antigravity/gateway.env` (`0600`, sourced from `~/.bashrc`) |
| **Signed Desktop Installer (`agy-connect`)** | `/Applications/AgyConnect.app` + `/usr/local/bin/agy-connect` symlink (`.pkg`) | `%LOCALAPPDATA%\Antigravity\bin\agy-connect.exe` (per-user WiX v4 `.msi`, zero UAC) + `HKCU\Software\Classes\agy-connect` | `/usr/bin/agy-connect` + `/usr/share/applications/agy-connect-url-handler.desktop` (`.deb`/`.rpm`) |
| **Enterprise MDM `agy-connect` binary** | `/usr/local/bin/agy-connect` (`0755`) | `%ProgramFiles%\Antigravity\agy-connect.exe` (Intune kit) or `C:\ProgramData\Antigravity\bin\agy-connect.exe` (API bundle) | `/usr/local/bin/agy-connect` (`0755`) |
| **OS Credential Store (zero static keys)** | macOS Keychain (`service: com.antigravity.connect`) or VS Code `SecretStorage` (`127.0.0.1:8787`) | Windows CurrentUser DPAPI (`%LOCALAPPDATA%\Antigravity\agy-connect\credentials.dpapi`) or VS Code `SecretStorage` | `libsecret` (`secret-tool`), VS Code `SecretStorage`, or AES-256-GCM fallback (`~/.config/antigravity/credentials.enc` `0600`) |
| **Background auto-start service** | `~/Library/LaunchAgents/com.antigravity.connect.plist` (self-serve) or `/Library/LaunchAgents/com.antigravity.connect.plist` (Jamf) | Windows Scheduled Task `AntigravityConnect` (on logon, `PT0S` no timeout) | `~/.config/systemd/user/agy-connect.service` (self-serve) or `/etc/systemd/user/agy-connect.service` (fleet MDM) |
| **System MDM `admin_settings.json`** | `/Library/Application Support/Antigravity/admin_settings.json` (`root:wheel`, `0644`) | `C:\ProgramData\Antigravity\admin_settings.json` (`SYSTEM:F`, `Administrators:F`, `Users:R`) | `/etc/antigravity/admin_settings.json` (`root:root`, `0644`) |
| **mTLS workstation cert & key** | `/Library/Application Support/Antigravity/certs/client.{pem,key}` | `C:\ProgramData\Antigravity\certs\client.{pem,key}` | `/etc/antigravity/certs/client.{pem,key}` |

---

### 2. Zero-Terminal Citizen & Developer Onboarding (Zero Static Keys)

Every Control Plane deployment automatically packages and serves the IDE extension (`agy-connect.vsix`), Linux `.deb`/`.rpm` installers, and all 6 cross-compiled `agy-connect` binaries with unified `SHA256SUMS`. Signed macOS `.pkg` and Windows `.msi` installers are built by `.github/workflows/release-client.yml`.

Determine your `<SETUP_BASE>` URL:
- **When `officialDownloadDomain` is set:** `https://<OFFICIAL_DOWNLOAD_DOMAIN>/agy-broker/setup` (with IAP) or `https://<OFFICIAL_DOWNLOAD_DOMAIN>/api/v1/setup` (without IAP).
- **When Cloud Run IAP is enabled (`gcp_identity` mode):** `https://<GATEWAY_HOST>/agy-broker/setup` (routed through the Gateway's allowlisted IAP relay).
- **When IAP is disabled (`oidc_sso` / `local_pilot` mode):** `https://<CONTROL_PLANE_HOST>/api/v1/setup` (or `<GATEWAY_HOST>/agy-broker/setup`).

#### 2A. Antigravity IDE Extension (`gov-agy.agy-connect` — Default Primary Channel)

Best for citizens and developers working inside Antigravity IDE or VS Code: zero terminal commands, zero admin privileges, and zero native binary installation.

1. **Install the extension:** Search for **Antigravity Zero-Key Connect** (`gov-agy.agy-connect`) on Open VSX inside your IDE's Extensions panel, or download `<SETUP_BASE>/extension.vsix` and select **Extensions → `...` → Install from VSIX...**.
2. **Connect in 1 click (Portal Deep Link):**
   - Sign in to **My Workspace** (which calls `POST /api/v1/broker/self-bootstrap`) or your ThaID Partner Portal (`POST /api/v1/auth/partner/handoff`), and click **Open in Antigravity IDE**.
   - The browser opens:
     ```text
     antigravity://gov-agy.agy-connect/enroll?code=<boot_...>&broker=<https://...>&gateway=<https://...>&controlPlane=<https://...>
     ```
   - The extension validates `https://` URLs (rejecting embedded credentials or unpinned hosts when `agyConnect.trustedBrokerHosts` is configured) and pops up a **modal confirmation dialog showing the exact broker hostname** before touching any config file.
   - *Manual fallback (if browser deep links are blocked):* Open the Command Palette (`Cmd/Ctrl+Shift+P`), run **Antigravity Connect: Connect with Enrollment Code** (`agyConnect.connectWithCode`), and paste the 5-minute code and broker URL.
3. **What runs locally:** The extension snapshots `~/.gemini/config/config.json` once to `~/.config/antigravity/backups/original-config.json`, generates an EC P-256 keypair inside VS Code `SecretStorage`, starts a hardened in-process loopback proxy on `127.0.0.1:8787` (configurable via `agyConnect.localPort`, automatically detecting any running `agy-connect` daemon on the same port), keeps 15-minute `agy_bt_<jwt>` tokens strictly in RAM, and routes both inference and `/agy-otel/*` telemetry with RFC 9449 DPoP proofs.
4. **1-click revert:** Click **Antigravity Connect** in the IDE status bar or run **Antigravity Connect: Disconnect & Restore Original Config** (`agyConnect.revert`). The extension revokes the device server-side, stops the local proxy, clears `SecretStorage`, and restores the original `config.json` cleanly.

#### 2B. Signed OS Desktop Installers & Package Managers (`agy-connect://` Deep Link)

Best for users who need `agy` CLI, Antigravity Desktop App, or multiple IDEs without running shell scripts.

1. **Install the signed package (choose OS or package manager):**
   - **macOS (Apple Silicon & Intel):** Download `<SETUP_BASE>/package/macos-pkg` (`agy-connect-macos-universal.pkg`) and double-click. Installs `/Applications/AgyConnect.app`, symlinks `/usr/local/bin/agy-connect`, and registers the `agy-connect://` protocol via LaunchServices. Alternatively, with Homebrew:
     ```bash
     brew install agy-connect
     ```
   - **Windows (x64 & ARM64 — zero Admin UAC):** Download `<SETUP_BASE>/package/windows-msi` (`agy-connect-windows-amd64.msi`) or `windows-arm64-msi` and double-click. The per-user WiX v4 MSI installs `%LOCALAPPDATA%\Antigravity\bin\agy-connect.exe`, adds it to user `PATH`, and registers `HKCU\Software\Classes\agy-connect` without Administrator elevation. Alternatively, with Winget:
     ```powershell
     winget install ThailandGov.AgyConnect
     ```
   - **Linux (Debian/Ubuntu & Fedora/RHEL):** Download `<SETUP_BASE>/package/linux-deb` (`linux-arm64-deb`) or `linux-rpm` (`linux-arm64-rpm`) and open with Software Center (or install via `sudo apt install ./agy-connect-linux-amd64.deb` / `sudo dnf install ./agy-connect-linux-amd64.rpm`). Installs `/usr/bin/agy-connect` and registers `agy-connect://` via `/usr/share/applications/agy-connect-url-handler.desktop`.
2. **Connect in 1 click (`agy-connect://` deep link):**
   - Click **Connect Desktop App** in **My Workspace** or the ThaID Partner Portal. The browser invokes:
     ```text
     agy-connect://enroll?code=<boot_...>&broker=<https://...>&gateway=<https://...>&controlPlane=<https://...>
     ```
   - `agy-connect enroll-uri` verifies strict `https://` URLs, rejects shell metacharacters or userinfo, enforces compile-time `PinnedBrokerHosts`, displays a confirmation prompt naming the exact broker hostname, backs up `~/.gemini/config/config.json`, stores the P-256 keypair and rotating refresh token in OS Keychain / DPAPI / `libsecret`, configures Antigravity to use `http://127.0.0.1:8787`, and starts the background auto-start service.
3. **1-click revert & clean OS uninstall:**
   - **Windows:** Open **Settings → Apps → Installed apps** and uninstall **Antigravity Connect**. The MSI automatically runs `agy-connect.exe revert --yes` (`RunAgyConnectRevertOnUninstall`) before removing the binary, restoring your pre-install `config.json` and clearing Windows DPAPI.
   - **macOS:** Run `bash packaging/macos/uninstall.sh` (from a release bundle or repo) or run `agy-connect revert --yes` and drag `/Applications/AgyConnect.app` to Trash.
   - **Linux:** Run `agy-connect revert --yes` to revoke the device and restore `config.json`, then remove the package via Software Center, `sudo apt remove agy-connect`, or `sudo dnf remove agy-connect` (`preremove.sh` stops `agy-connect.service` automatically).

#### 2C. Opt-In CLI & Pipe-to-Shell Installers (Technical Pilots Only)

Hosted pipe-to-shell routes (`install.sh`, `install.ps1`, `uninstall.sh`, `uninstall.ps1`) are **disabled by default** (`HTTP 403 PIPE_TO_SHELL_DISABLED`). Only enable `allowPipeToShellInstallers` in **Gateway → Guardrails & Settings → Distribution & MDM** for internal technical pilots where engineers expect terminal scripts:

```bash
# macOS / Linux (requires allowPipeToShellInstallers = true):
curl -fsSL "<SETUP_BASE>/install.sh" | bash

# Seamless Partner Portal / ThaID 1-step enrollment (requires allowPipeToShellInstallers = true):
curl -fsSL "<SETUP_BASE>/install.sh?code=<BOOTSTRAP_CODE>" | bash
```

```powershell
# Windows PowerShell (requires allowPipeToShellInstallers = true):
irm "<SETUP_BASE>/install.ps1" | iex

# Seamless Partner Portal / ThaID 1-step enrollment:
irm "<SETUP_BASE>/install.ps1?code=<BOOTSTRAP_CODE>" | iex
```

From a local clone of this repository (works regardless of `allowPipeToShellInstallers`):

```bash
# macOS / Linux (zero sudo):
bash client/setup/setup_laptop_unix.sh \
  --mode broker \
  --gateway-url "https://agy-gateway.company.com" \
  [--code "<BOOTSTRAP_CODE>"] \
  [--profile ~/.zshrc]
```

```powershell
# Windows PowerShell (no Admin elevation required):
.\client\setup\setup_laptop_windows.ps1 `
  -Mode broker `
  -GatewayUrl "https://agy-gateway.company.com" `
  [-Code "<BOOTSTRAP_CODE>"]
```

#### What `agy-connect` enrollment does under the hood

1. Takes an **idempotent pre-install backup** of `~/.gemini/config/config.json` (and `gateway.env`) before modifying anything.
2. Generates an EC P-256 keypair locally on the device (the private key never leaves the workstation) and enrolls via a 5-minute single-use bootstrap code (`enroll-uri` / `login --code`) or interactive PKCE S256 + browser approval (`/?mode=approve-device`).
3. Saves the P-256 private key, rotating refresh token, and a random 32-byte `localSecret` inside OS Keychain / Windows CurrentUser DPAPI / Linux `libsecret` (or AES-256-GCM encrypted file on headless Linux). Short-lived 15-minute `agy_bt_<jwt>` access tokens live **strictly in RAM**.
4. Merges `gateway` (pointing to `http://127.0.0.1:8787` with `apiKey: "local-broker-managed"` and `X-AGY-Local-Secret`) + `models` into `~/.gemini/config/config.json` (`0600`), writes `~/.config/antigravity/gateway.env` (`0600`) with `ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:8787/agy-otel` (opt-out via `--no-otel`), and appends a guarded `# >>> agy-connect initialize >>>` block to `~/.zshrc` or `~/.bashrc` (or sets User env vars on Windows).
5. Installs and starts the OS-native background auto-start service (`launchd` LaunchAgent, Windows Scheduled Task `AntigravityConnect`, or `systemd --user` unit).

#### `agy-connect` CLI command reference

| Command | Purpose |
| :--- | :--- |
| `agy-connect enroll-uri "<agy-connect://enroll?...>" [--yes] [--port 8787]` | Validate HTTPS & compile-time `PinnedBrokerHosts`, confirm broker hostname, back up config, enroll via bootstrap code, and start local proxy |
| `agy-connect login --gateway-url <URL> [--code <BOOT>] [--port 8787] [--no-browser] [--no-service] [--no-otel]` | Back up existing config, enroll device interactively or via code, save to OS Keychain, configure Antigravity, start local proxy |
| `agy-connect serve [--port 8787]` | Run the hardened `127.0.0.1` loopback DPoP proxy daemon in the foreground |
| `agy-connect status [--json]` | Show local proxy health (`/_agy_connect/health`), live Today/MTD spend & cap %, cache hit rate, RAM token remaining TTL, device ID, Keychain backend, backup status, and `agy` CLI path |
| `agy-connect usage [--once \| --json \| --prompt] [--period today\|month\|14d]` | Open the live individual usage TUI (aliases: `monitor`, `top`), print a quick snapshot (`--once`), dump JSON (`--json`), or print a 1-line shell prompt segment (`--prompt`) |
| `agy-connect wrap [--no-footer] -- <agy args...>` | Run the real `agy` CLI with exact exit code passthrough and print a dim 1-line usage footer to `stderr` when attached to a TTY |
| `agy-connect shell-init <zsh\|bash\|powershell> [--with-prompt]` | Print opt-in shell wrapper code for `agy` (and optional prompt segment) without editing rc files automatically |
| `agy-connect doctor [--json] [--port 8787]` | Run end-to-end workstation diagnostics (local loopback proxy reachability, OS Keychain/DPAPI store, NTP clock drift against broker/gateway, `~/.gemini/config/config.json`, and `agy` CLI version) |
| `agy-connect env [--format shell\|jetbrains]` | Print copy-ready environment variables (including `X-AGY-Local-Secret` for JetBrains / Zed ACP) |
| `agy-connect logout` | Revoke device on Control Plane (DPoP-signed) and wipe OS Keychain without touching `config.json` or uninstalling the binary |
| `agy-connect revert --yes` | Full 1-command clean revert: revoke device, stop/remove background service, wipe Keychain, restore pre-install `config.json`, clean shell profiles & `gateway.env` |
| `agy-connect uninstall --yes` | Alias for `revert --yes` (also prints the binary path to delete if removing the binary manually) |
| `agy-connect version` | Print CLI version and `GOOS/GOARCH` |

---

### 3. Monitoring Your Personal Usage (IDE & CLI)

Starting in `v1.1.0`, both the VS Code / Antigravity IDE extension (`agy-connect.vsix`) and the `agy-connect` Go CLI include built-in personal usage monitoring so you do not need to switch to the browser portal to check spend, cache hit rate, or remaining headroom before 90% downgrade or 100% hard stop.

- **Zero extra login & strict isolation:** Reuses your workstation's existing ES256 + RFC 9449 DPoP device session against `GET /agy-broker/me/usage`, strictly scoped to your own account. No prompt text or response bodies are stored locally or returned by the monitor.
- **Shared local cache (zero duplicate polling):** Whichever process owns `127.0.0.1:8787` (the IDE extension or the standalone `agy-connect` daemon) maintains the single passive SSE wire tap (last 50 metadata-only calls) and adaptive burn-rate poller (`5m` idle down to `30s`, plus a `2s` debounced refresh after each call), serving both IDE and CLI from `GET http://127.0.0.1:8787/_agy_connect/usage` (`X-AGY-Local-Secret`) in `<5ms`.

#### In VS Code / Antigravity IDE (`agy-connect.vsix` v1.1.0)

- **Live bottom Status Bar meter:** Shows `AGY $spend/$cap (pct) · tok/s` with hover ASCII bars (Daily, Monthly, Team, and cache hit %) and switches to warning/error styling at 85%+ and 100%. Click it to open the Usage Monitor, or adjust density via `agyConnect.statusBarFormat` (`detailed`, `compact`, `minimal`).
- **Antigravity Usage Activity Bar panel:** Open the **Antigravity Usage** icon in the Activity Bar (or run **Antigravity Connect: Open Usage Monitor**) for a `Today / Month / 14d` switcher, 4-segment token anatomy bar (Uncached Input, Cached Input, Thinking, Output) with cache savings, Daily/Monthly/Team/BU budget bars with reset countdown and 14-day burn chart, top models and tools, recent metadata-only calls, enrolled devices, and a 1-click **Request Top-Up** button.
- **Threshold notifications:** Alerts once per scope and billing cycle when crossing **70%**, **85%**, **90%**, or **100%** (resets automatically if a top-up raises your cap or a new cycle begins). Disable via `agyConnect.usageAlertsEnabled`, or set a fixed refresh cadence via `agyConnect.usageRefreshSeconds` (`0` = automatic adaptive cadence).

#### In Terminal & AGY CLI (`agy-connect` v1.1.0)

```bash
# Interactive terminal dashboard (keys: ←/→ or 1/2/3 period, r refresh, c compact, q quit)
agy-connect usage
agy-connect usage --period month --refresh 5

# Quick non-interactive snapshot (also auto-used when stdout is not a TTY)
agy-connect usage --once

# Raw JSON snapshot for scripts
agy-connect usage --json

# Fast local-only 1-line segment for shell prompts, tmux, or starship
agy-connect usage --prompt
# Example output: AGY $2.27/$200 1.1% · 37% cache
```

To see a concise 1-line usage footer after `agy` CLI runs (written only to `stderr` when attached to a TTY so `stdout` pipes stay clean, with exact exit code passthrough):

```bash
# Run a single wrapped command directly
agy-connect wrap -- --model gemini-4-hydrogen -p "Summarize this diff"

# Opt-in shell wrapper (add to ~/.zshrc or ~/.bashrc; never auto-mutated by login)
eval "$(agy-connect shell-init zsh)"
eval "$(agy-connect shell-init bash --with-prompt)"   # also adds prompt segment

# Mute the post-command footer anytime
AGY_USAGE_FOOTER=0 agy --model gemini-4-hydrogen -p "Quick check"
```

```powershell
# PowerShell opt-in wrapper (add to $PROFILE)
agy-connect shell-init powershell | Invoke-Expression
# Optional prompt segment: agy-connect shell-init powershell --with-prompt | Invoke-Expression
# Mute footer anytime: $env:AGY_USAGE_FOOTER = '0'
```

---

### 4. Automatic Pre-Install Backup & 1-Click / 1-Command Clean Revert

Developers and citizens often already have personal Antigravity preferences, MCP servers, or custom hooks in `~/.gemini/config/config.json`. The IDE extension, signed OS installers, `agy-connect`, and `setup_laptop_*` scripts all share the same non-destructive backup format:

- **Idempotent baseline snapshot:** Before the first edit, the connector copies `~/.gemini/config/config.json` to `~/.config/antigravity/backups/original-config.json` (`0600`) and writes `metadata.json` recording `existedBefore`, `originalConfigSha256`, and `writtenConfigSha256` (on Windows `setup_laptop_windows.ps1` uses `%LOCALAPPDATA%\Antigravity\backups\`). Repeated logins or upgrades **never overwrite** this baseline snapshot.
- **Smart revert preserves post-install edits:** When reverting:
  1. If you edited **other** settings (themes, MCP servers, plugins, hooks) in `config.json` after enrolling (`sha256(current) != writtenConfigSha256`), revert detects those edits and **strips only `gateway` and `models`** so your later work is preserved.
  2. Otherwise, if `existedBefore: true`, it restores the exact byte-for-byte pre-install backup (`0600`).
  3. If `existedBefore: false`, it deletes `config.json` cleanly so your workstation returns to its exact pre-install state.
  4. It revokes the device server-side, stops and unregisters the in-process proxy or OS background service, clears `SecretStorage` / Keychain / DPAPI / `libsecret`, removes `gateway.env`, and strips only the `# >>> agy-connect initialize >>>` block from `~/.zshrc` / `~/.bashrc` (or removes managed User env vars on Windows).

#### Clean Revert Options

- **Antigravity IDE Extension (Zero Terminal):** Click the **Antigravity Connect** status bar item → **Disconnect & Restore Original Config**, or run `Antigravity Connect: Disconnect & Restore Original Config` (`agyConnect.revert`) from the Command Palette.
- **Windows Signed MSI (Zero Terminal):** Uninstall **Antigravity Connect** from **Settings → Apps → Installed apps** (automatically executes `agy-connect.exe revert --yes`).
- **Desktop CLI / macOS / Linux:**

```bash
# Option 1 (if agy-connect is installed):
agy-connect revert --yes

# Option 2 (macOS .pkg full removal + revert):
bash packaging/macos/uninstall.sh

# Option 3 (hosted pipe-to-shell revert — only if allowPipeToShellInstallers = true):
curl -fsSL "<SETUP_BASE>/uninstall.sh" | bash

# Option 4 (from a local git clone — macOS / Linux):
bash client/setup/setup_laptop_unix.sh --reset
```

```powershell
# Option 1 (if agy-connect.exe is installed):
agy-connect.exe revert --yes

# Option 2 (hosted pipe-to-shell revert — only if allowPipeToShellInstallers = true):
irm "<SETUP_BASE>/uninstall.ps1" | iex

# Option 3 (from a local git clone — Windows PowerShell):
.\client\setup\setup_laptop_windows.ps1 -Reset
```

Restart Antigravity App or your IDE after reverting to resume your prior configuration.

---

### 5. Turnkey Enterprise MDM Kits (Jamf Pro, Microsoft Intune, Linux)

Endpoint teams can either download dynamically generated, BU/Team-scoped MDM bundles from **Gateway → Guardrails & Settings → Distribution & MDM** (`GET /api/v1/ops/mdm-bundle/:os?mode=broker|mtls|direct_paygo[&buId=...&teamId=...]`, where `:os` is `macos`, `windows`, or `linux`) or use the checked-in fleet kits under `client/mdm/`.

Every MDM kit writes system-level `admin_settings.json` with strict OS permissions (`0644` owned by `root` on Unix; `SYSTEM:F`, `Administrators:F`, `Users:R` on Windows), locks `authControls.disableConsumerLogin: true`, and **never** embeds personal API keys.

#### A. macOS — Jamf Pro Kit (`client/mdm/jamf/`)

Files: `build_macos_pkg.sh` (Bash 3.2 portable), `com.antigravity.connect.plist`, `README.md`.

1. **Build a signed `.pkg` on macOS** (add `--stage-only` on Linux CI to inspect the payload without running `pkgbuild`):
   ```bash
   # Zero-Key-Exposure Broker mode (downloads & SHA-256 verifies darwin/arm64 + amd64, builds universal binary via lipo):
   bash client/mdm/jamf/build_macos_pkg.sh \
     --gateway-url "https://agy-gateway.company.com" \
     --mode broker \
     --version "1.1.0" \
     --sign "Developer ID Installer: Example Corp (TEAMID1234)"

   # Corporate mTLS mode (pairs with Jamf SCEP/ADCS client cert profile):
   bash client/mdm/jamf/build_macos_pkg.sh \
     --gateway-url "https://agy-gateway.company.com" \
     --mode mtls \
     --ca-cert ./certs/corp-root-ca.pem \
     --version "1.1.0" \
     --sign "Developer ID Installer: Example Corp (TEAMID1234)"
   ```
   Pass `--binary ./dist/agy-connect-darwin-universal` on air-gapped build hosts.
2. **Notarize & staple** for Gatekeeper (`xcrun notarytool submit ... --wait && xcrun stapler staple ...`), upload to Jamf Pro (**Packages**), and scope a `Once per computer` policy.
3. **Broker mode installs:** `/usr/local/bin/agy-connect` (`0755`), `/Library/LaunchAgents/com.antigravity.connect.plist` (`0644`), and `/Library/Application Support/Antigravity/admin_settings.json` (`0644`). Expose a Jamf Self Service action running as the console user (`sudo -u "$(stat -f%Su /dev/console)" /usr/local/bin/agy-connect login --gateway-url "https://agy-gateway.company.com"`).
4. See [client/mdm/jamf/README.md](../client/mdm/jamf/README.md) for the Jamf Extension Attribute script and clean root rollback commands.

#### B. Windows — Microsoft Intune Kit & SCEP PEM Bridge (`client/mdm/intune/`)

Files: `install_antigravity_intune.ps1`, `detect_antigravity_intune.ps1`, `export_windows_scep_cert.ps1`, `README.md`.

1. **Package as `.intunewin`** using Microsoft's Win32 Content Prep Tool:
   ```powershell
   IntuneWinAppUtil.exe -c .\client\mdm\intune -s install_antigravity_intune.ps1 -o .\dist\intune
   ```
2. **Option 1 — Broker Mode (recommended for Entra ID fleets without SCEP):**
   - **Install behavior:** `System`
   - **Install command:**
     ```text
     powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install_antigravity_intune.ps1 -Mode broker -GatewayUrl "https://agy-gateway.company.com" -Version "1.1.0"
     ```
     (Installs `%ProgramFiles%\Antigravity\agy-connect.exe`, writes `%ProgramData%\Antigravity\admin_settings.json` with strict NTFS ACLs, and registers the `AntigravityConnect` logon Scheduled Task.)
   - **Uninstall command:** `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install_antigravity_intune.ps1 -Uninstall`
   - **Detection rule:** Custom detection script `detect_antigravity_intune.ps1` (64-bit).
   - Users then enroll once without elevation: `agy-connect.exe login --gateway-url "https://agy-gateway.company.com"`.
3. **Option 2 — Corporate mTLS Mode + Windows SCEP PEM Bridge (`export_windows_scep_cert.ps1`):**
   Antigravity's TLS stack expects PEM files (`client.pem` / `client.key`), whereas Intune SCEP delivers certificates into the Windows Certificate Store (`Cert:\CurrentUser\My`). `export_windows_scep_cert.ps1` bridges this gap with **pure .NET (zero OpenSSL)**:
   - Configure your Intune **SCEP Certificate Profile** with **Certificate type** `User`, **SAN (Email address)** `{{EmailAddress}}`, **EKU** `Client Authentication (1.3.6.1.5.5.7.3.2)`, and **Software KSP** with **Key exportable** enabled (required so CNG permits PKCS#8 export).
   - Deploy `install_antigravity_intune.ps1 -Mode mtls -GatewayUrl "https://agy-gateway.company.com" -Version "1.1.0"` in `System` context.
   - Schedule `export_windows_scep_cert.ps1 -StoreLocation CurrentUser -SanEmailDomain "company.com"` as a daily Intune **Proactive Remediation** in the **logged-on user** context. It selects the newest valid non-expired Client Auth certificate with a matching email SAN, compares its SHA-256 thumbprint against any existing `%ProgramData%\Antigravity\certs\client.pem` (no-op unless renewed), exports `client.pem` (`SYSTEM:F`, `Administrators:F`, `Users:R`) and PKCS#8 `client.key` (`SYSTEM:F`, `Administrators:F`, `<logged-on-user>:R`), and logs to `%ProgramData%\Antigravity\logs\intune-install.log`.

#### C. Linux — systemd + Ansible Fleet Kit (`client/mdm/linux/`)

Files: `install_antigravity_linux.sh`, `agy-connect.service`, `ansible/antigravity_playbook.yml`, `README.md`.

```bash
# Single-host or golden-image baking (Broker mode):
sudo bash client/mdm/linux/install_antigravity_linux.sh \
  --mode broker \
  --gateway-url "https://agy-gateway.company.com"

# Fleet rollout via Ansible (Broker mode):
ansible-playbook -i inventory.ini client/mdm/linux/ansible/antigravity_playbook.yml \
  -e agy_mode=broker \
  -e agy_gateway_url="https://agy-gateway.company.com"

# Fleet rollout via Ansible (mTLS mode):
ansible-playbook -i inventory.ini client/mdm/linux/ansible/antigravity_playbook.yml \
  -e agy_mode=mtls \
  -e agy_gateway_url="https://agy-gateway.company.com" \
  -e agy_ca_cert_src="./certs/corp-root-ca.pem"
```

Broker mode installs `/usr/local/bin/agy-connect` (`0755`, SHA-256 verified), `/etc/antigravity/admin_settings.json` (`0644`), and enables `/etc/systemd/user/agy-connect.service` globally (`systemctl --global enable`). Each developer enrolls once without `sudo` via `agy-connect login --gateway-url "https://agy-gateway.company.com"`. Roll back fleet-wide with `sudo bash client/mdm/linux/install_antigravity_linux.sh --uninstall`.

---

### 6. Corporate mTLS Infrastructure Setup (Optional Enterprise PKI Profile)

To run mTLS workstation certificates instead of (or alongside) the `agy-connect` DPoP broker:

1. **Enable mTLS in `environments/<env>/overrides.tfvars`:**
   ```hcl
   enable_gateway_mtls        = true
   mtls_alb_scheme            = "external"                 # or "internal" for VPN/Interconnect
   mtls_trust_anchor_pem_file = "../../certs/corp-root-ca.pem"
   mtls_gateway_domain        = "agy-gateway.company.com"
   allow_phase1_static_keys   = false                      # Closes Phase 1 static keys automatically
   ```
   Placing mTLS variables in `environments/<env>/overrides.tfvars` guarantees they are preserved across subsequent `make deploy` runs. Terraform provisions a GCP Certificate Manager `TrustConfig` + `ServerTlsPolicy` (`REJECT_INVALID`), locks the Cloud Run Gateway to `INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCING` (preventing direct `*.run.app` header spoofing), and shares an auto-generated `X-AGY-LB-Edge-Secret` (`agy-mtls-edge-secret-<env>`) between the Load Balancer and `gateway/custom_auth.py`.
2. **(Optional 2-minute pilot test before connecting ADCS/Jamf/Intune PKI):** Generate a local pilot Root CA + test workstation certificate with SAN email:
   ```bash
   bash scripts/generate-dev-mtls-cert.sh --email "alice@company.com" --out-dir "./certs/pilot-mtls"
   ```
3. **Install manually on a single test laptop** (strips any old Phase 1 key automatically):
   ```bash
   # macOS / Linux:
   sudo bash client/setup/setup_laptop_unix.sh --mode mtls \
     --gateway-url "https://agy-gateway.company.com" \
     --cert ./client.pem --key ./client.key
   ```
   ```powershell
   # Windows (Administrator PowerShell):
   .\client\setup\setup_laptop_windows.ps1 -Mode mtls `
     -GatewayUrl "https://agy-gateway.company.com" `
     -ClientCertPath .\client.pem -ClientKeyPath .\client.key
   ```
4. **Close Phase 1 for production:** Open **Gateway → Guardrails & Settings → Workstation Access** and click **Close Phase 1 & Revoke Keys**.

---

### 7. Phase 1 Static Keys (Testing / POC Only)

For quick 15-minute evaluation before rolling out `agy-connect` or mTLS, leave **Allow Phase 1 Static Virtual Keys (Testing / POC Only)** turned ON in **Gateway → Guardrails & Settings → Workstation Access**.

1. Sign in to **My Workspace** (`/?mode=portal`), enter a **Workstation / Key Alias**, choose an expiry (`7`, `14`, `30`, `60`, or `90` days), and click **Generate Key** (`POST /api/v1/portal/keys/issue`). Copy the `sk-...` key immediately.
2. Run the unified setup script (zero `sudo` / Admin; automatically backs up existing `config.json`):
   ```bash
   # macOS / Linux:
   bash client/setup/setup_laptop_unix.sh \
     --gateway-url "https://agy-litellm-gateway-pilot-123456789012.us-central1.run.app" \
     --api-key "<PASTE_YOUR_VIRTUAL_KEY>" \
     --profile ~/.zshrc
   ```
   ```powershell
   # Windows PowerShell:
   .\client\setup\setup_laptop_windows.ps1 `
     -GatewayUrl "https://agy-litellm-gateway-pilot-123456789012.us-central1.run.app" `
     -ApiKey "<PASTE_YOUR_VIRTUAL_KEY>"
   ```
   Alternatively, click **Download User `config.json`** in **My Workspace** and save it to `~/.gemini/config/config.json` (`chmod 600`) or `%USERPROFILE%\.gemini\config\config.json`.
3. Verify connectivity:
   ```bash
   agy models
   agy --model gemini-4-hydrogen -p "What is 2 + 2? Answer with only the digit 4."
   ```
4. Revert cleanly anytime with `bash client/setup/setup_laptop_unix.sh --reset` or `.\client\setup\setup_laptop_windows.ps1 -Reset`.

---

### 8. Client surface notes, MDM permissions, and legacy Python helper

Antigravity merges configuration field-by-field in strict precedence order: **(1) OS-level MDM `admin_settings.json`** (highest) > **(2) `AGY_LLM_GATEWAY_*` environment variables** > **(3) `~/.gemini/config/config.json`** (lowest).

- **Antigravity Desktop App (`>= 2.15`), `agy` CLI (`>= 1.2.15`), VS Code, and Visual Studio:** All four surfaces natively read `~/.gemini/config/config.json` and OS-level MDM `admin_settings.json`. Launching Antigravity App or VS Code from macOS Dock / Windows Start Menu automatically connects to `127.0.0.1:8787` (Broker mode) or the Gateway URL (mTLS/Phase 1) without needing shell profiles.
- **JetBrains IDEs and Zed (ACP `>= 1.3.0`):** Both ignore user-level `~/.gemini/config/config.json` and require `"wireProtocol": "genai"`. Deploy host-level MDM `admin_settings.json` (recommended) or copy the `AGY_LLM_GATEWAY_*` variables from `~/.config/antigravity/gateway.env` (including `AGY_LLM_GATEWAY_HEADERS=X-AGY-Local-Secret:<secret>` in broker mode) into **Settings** > **Tools** > **AI / ACP Agents** > **Antigravity** > **Environment Variables**.
- **Required `admin_settings.json` permissions:** Antigravity ignores `admin_settings.json` and falls back to consumer Google login if permissions are too restrictive (such as `0600` from `sudo cp`) or writable by non-admins. Always use `sudo install -m 0644` (Unix) or `icacls ... /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)" "Users:(R)"` (Windows). Omit `caCertPath` on public `*.run.app` or public-CA HTTPS endpoints; include it only for `internal_vpc` private CAs.
- **Troubleshooting — "Antigravity App asks me to click Continue with Google Cloud or Select Billing Model":** Antigravity did not find a valid `gateway.url`. Run `agy-connect doctor` (or `agy-connect status`), confirm `~/.gemini/config/config.json` has `"gateway": { "enabled": true, "url": "..." }`, verify MDM `admin_settings.json` has mode `0644` / `Users:(R)`, and restart the app.
- **Legacy Python Phase 2 Loopback Helper (`client/loopback_helper/agy_auth_helper.py`):** Superseded by the zero-dependency Go `agy-connect` CLI (`--mode broker`), which adds RFC 9449 DPoP sender-constrained proofs, 15-minute tokens (vs. 4-hour `sk-` keys), OS Keychain storage, and 1-command revert. Retain `agy_auth_helper.py` only for legacy environments already wired to `POST /api/v1/auth/exchange` (`AGY_REMOTE_GATEWAY_URL`, `AGY_CONTROL_PLANE_URL`, `OIDC_AUTH_ENDPOINT`, `OIDC_TOKEN_ENDPOINT`, `OIDC_CLIENT_ID`).

## Related Guides

- [Getting Started](getting-started.md): Day-0 deploy and verify.
- [Infrastructure and Security](infrastructure.md): G2C zero-key-exposure architecture, honest 5-layer threat model, IAP `/agy-broker/*` relay, and Terraform modules.
- [Customer Handoff and APAC Replication](customer-handoff.md): IT/InfoSec pre-flight checklist and APAC POV runbook.
- [Day-2 Operations](operations.md): Device revocation (`<1s`), broker key & pepper rotation, cohort expirations, and troubleshooting.
