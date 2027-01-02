# Admin and Developer Onboarding (Day 1)

Use this guide after deploying to GCP to configure your identity provider, budgets, and models in the Admin Console, then connect developer workstations across macOS, Windows, and Linux.

> **Running a public-sector or citizen AI grant program?** Complete Part 1 for core platform setup, then see [Citizen and Public-Sector Programs](citizen-programs.md) for ThaID OIDC, Partner Portal zero-double-login handoff, cohort expirations, and public distribution guardrails.

## Part 1: Admin Setup

### 1. The 3-Stage Enterprise Identity Lifecycle

Every deployment follows a predictable 3-stage identity lifecycle. You can start immediately without corporate IdP or Google Workspace IAP prerequisites, connect one or more OIDC/SAML 2.0 providers inside the console with zero Cloud Run redeploys, and lock sign-in down to IdP-Only once verified.

```mermaid
flowchart LR
    S1["Stage 1: Day-0 Platform Auth\n- Zero IdP/IAP prereqs\n- Forced first-login password rotation\n- TOTP 2FA + 8 recovery codes\n- Self-registration off by default"]
    S2["Stage 2: Hybrid Coexistence\n- Connect OIDC & SAML 2.0 in UI\n- Zero redeploy via Secret Manager\n- Live Preflight + Real SSO Test\n- Clean local-to-IdP account linking"]
    S3["Stage 3: IdP-Only Enforcement\n- Anti-lockout verified SSO guard\n- Impact preview & session revocation\n- Dynamic Login (HRD / Auto-Redirect)\n- SRE Break-Glass (?breakglass=1)"]
    S1 --> S2 --> S3
```

#### Stage 1: Day-0 Platform Auth (Default)

New deployments default to `AUTH_MODE=local_pilot`, `IDP_PROVIDER=standalone_local`, `ENABLE_CONTROL_PLANE_IAP=false`, and `allowLocalSelfRegistration=false`:

1. Fetch your Admin Console URL and one-time Day-0 bootstrap password from Secret Manager (never printed in deploy logs):
   ```bash
   terraform -chdir=infra/terraform output -raw admin_console_url
   gcloud secrets versions access latest --secret="agy-bootstrap-admin-password-<ENV>" --project="my-gcp-project"
   ```
2. Sign in with `ADMIN_USER_EMAIL` and the one-time password. On first login, the platform enforces immediate password rotation (`mustChangePassword = true`) and bumps the session version so the initial secret can never be reused.
3. **Enable TOTP 2FA:** Open your **Account menu → Two-step verification** to scan the authenticator QR code and save your 8 single-use backup recovery codes. TOTP secrets are encrypted at rest with the dedicated `agy-mfa-encryption-key-<env>` (`MFA_ENCRYPTION_KEY`) secret so routine `SESSION_SECRET` rotations never lock out MFA users. TOTP login enforces code replay protection, rate limiting, and supports recovery codes if you lose your device. Any `org_admin` can reset another user's 2FA from **People → Edit → Reset 2FA** (audited).
4. **Provision initial users:** Add local users under **People → Add person** with a temporary password (`>= 10` characters, with **Require password change on next login** enabled) or move straight to Stage 2.

#### Stage 2: Guided In-Platform IdP Integration (Hybrid Coexistence, Zero Redeploy)

Open **Identity and access → Sign-in** and click **Connect sign-in source** to add one or more corporate IdPs while keeping Platform Auth active during rollout. You do not need to redeploy Cloud Run to add or rotate IdP credentials:

- **Per-source Secret Manager credentials (`clientSecretRef`):** Upload a client secret to the built-in `agy-oidc-client-secret-<env>` shell (already readable by `agy-control-plane-sa-<env>`) or create dedicated customer-managed secrets prefixed with `agy-idp-` or `agy-oidc-` (for example `agy-idp-entra-prod`, `agy-idp-okta-prod`), list them in Terraform `idp_client_secret_ids` (least-privilege `roles/secretmanager.secretAccessor` strictly on `control_plane_sa`), and enter `projects/<PROJECT_ID>/secrets/<SECRET_ID>/versions/latest` in the wizard's **Client Secret Reference** field. The Control Plane reads Secret Manager live with a short 5-minute cache.

Supported identity providers:

##### Google Cloud Identity / Workspace (`gcp_cloud_identity`)

- **OIDC SSO (no IAP required):** Register a Google OAuth 2.0 Web Client with Redirect URI `https://<ADMIN_CONSOLE_HOST>/api/v1/auth/oidc/callback`, enter your `gcpDomain` and Client ID, and reference the secret via `clientSecretRef`.
- **Live Groups API Sync (keyless):** The Control Plane reads Google Groups via `https://cloudidentity.googleapis.com/v1` using GCE Metadata tokens (`cloud-identity.groups.readonly`) with zero static keys. Look up your customer ID and Control Plane service account:
  ```bash
  gcloud organizations list --format='value(owner.directoryCustomerId)'
  terraform -chdir=infra/terraform output -raw control_plane_sa_email
  ```
  In `https://admin.google.com` → **Account → Admin roles → Groups Reader** → **Assign admin → Assign service accounts**, assign `agy-control-plane-sa-<env>@my-gcp-project.iam.gserviceaccount.com`. Until that role propagates, sync reports `syncMode: "jit_claims_only"`.

##### Microsoft Entra ID (`entra_id`)

Browser SSO uses OIDC Auth Code + PKCE (`S256`), and directory sync reads Microsoft Graph via `client_credentials`.

1. In the Microsoft Entra admin center, open **Identity → Applications → App registrations → New registration** and add Web Redirect URI `https://<ADMIN_CONSOLE_HOST>/api/v1/auth/oidc/callback`.
2. Under **Token configuration**, add a **Groups claim** to ID tokens. Under **API permissions**, add Microsoft Graph **Application** permissions `GroupMember.Read.All` and `User.Read.All`, then click **Grant admin consent**.
3. Under **Certificates & secrets**, create a client secret, store it in Secret Manager (for example `agy-idp-entra-<env>` listed in `idp_client_secret_ids`, or `agy-oidc-client-secret-<env>`), and reference it in `clientSecretRef`:
   ```bash
   gcloud secrets create "agy-idp-entra-<ENV>" --replication-policy="automatic" --project="my-gcp-project"
   printf '%s' '<YOUR_ENTRA_CLIENT_SECRET>' | gcloud secrets versions add "agy-idp-entra-<ENV>" --data-file=- --project="my-gcp-project" --quiet
   ```
4. Enter your **Directory (tenant) ID**, **Application (client) ID**, and verified corporate domains. Entra v2 ID tokens that omit `email_verified` are handled automatically for verified tenant issuers (`login.microsoftonline.com/<tenantId>/v2.0`) while still rejecting explicit `email_verified: false` claims and enforcing `allowedDomains`.

##### Okta, Ping Identity, Keycloak, and ThaID (`generic_oidc`)

1. Register an OIDC Auth Code + PKCE (`S256`) web app with Redirect URI `https://<ADMIN_CONSOLE_HOST>/api/v1/auth/oidc/callback`.
2. Expose group memberships in the ID token or `/userinfo` claim matching `oidcGroupsClaim` (default `groups`), and set scopes if needed (default `openid email profile groups`).
3. Store the client secret in Secret Manager (`agy-idp-okta-<env>` or `agy-oidc-client-secret-<env>`) and enter its `clientSecretRef`. For Okta directory sync, provide Okta API credentials so the periodic scheduler reconciles group changes and offboarding automatically.

##### SAML 2.0 (`saml_sso`)

1. Pick **SAML 2.0** in **Connect sign-in source**. The wizard displays your ready-to-copy **SP Entity ID**, **ACS (Reply) URL** (`https://<ADMIN_CONSOLE_HOST>/api/v1/auth/saml/acs`), and **SP Metadata URL** (`https://<ADMIN_CONSOLE_HOST>/api/v1/auth/saml/metadata`).
2. Enter your IdP **Entity ID**, **SSO Redirect URL** (`https://`), and **X.509 Signing Certificate PEM** (or IdP Metadata URL).
3. The ACS endpoint validates Exclusive C14N signatures with XML Signature Wrapping (XSW) reference-ID binding, checks `InResponseTo` against the HMAC-signed state cookie (strict SP-initiated by default), and rejects replayed Assertion IDs via Redis/memory cache.

##### Live Pre-Flight + Real Interactive SSO Login Test & Local Account Linking

1. **Step 3 — Live Pre-Flight Check (`POST /api/v1/identity/test-connection`):** Runs against unsaved settings (zero DB writes) to check OIDC discovery/JWKS or SAML HTTPS/X.509 certificate validity & expiration, Secret Manager readability, live group discovery, and lockout safety.
2. **Real Interactive SSO Login Test (`?mode=test`):** After saving an OIDC or SAML source, click **Test Real SSO Sign-In** on the **Sign-in Posture** card. It launches a genuine browser round-trip (`/api/v1/auth/{oidc,saml}/start?sourceId=...&mode=test&returnTo=/access`) that verifies your redirect URI, token/assertion exchange, claims, email/domain match, and role resolution **without replacing your active admin session**, stamping per-source `lastVerifiedAdminSsoAt` and `lastVerifiedAdminSsoEmail`.
3. **Clean Local-to-IdP Account Linking:** When an existing `standalone_local` user signs in through a verified corporate IdP matching their email, the platform links their corporate identity, updates `idpProvider` and `authoritativeSourceId` atomically, and preserves all spend, top-up, and budget history (even under `strict_per_source`).

#### Stage 3: IdP-Only Enforcement (`idp_only`), Dynamic Login & Break-Glass Recovery

Once your corporate IdP is verified in Hybrid mode, open **Identity and access → Sign-in** and review the top-level **Sign-In Posture** card (`1. Platform Auth` → `2. Hybrid` → `3. IdP-Only`):

1. **Anti-Lockout Readiness Check (`GET /api/v1/identity/auth-posture/readiness`):** Click **Disable Platform Auth (Switch to IdP-Only)**. Before allowing the switch, the platform enforces:
   - At least one **currently enabled** external OIDC or SAML 2.0 source.
   - At least one active `org_admin` who completed a **real verified SSO sign-in** against an enabled source whose issuer/client/SSO URL/certificate has not changed since verification.
   - An `org_admin` group mapping rule when `roleManagementMode` is `idp_group_mapped`.
   - While Platform Auth is off, the API also blocks disabling, deleting, or converting the last active external IdP (`HTTP 409 LAST_ACTIVE_IDP_REQUIRED`).
2. **Impact Preview & Immediate Cutover (`PUT /api/v1/identity/auth-posture`):** The confirmation dialog lists unlinked `standalone_local` users and active `agy-connect` devices. On confirm:
   - All unlinked local browser sessions are revoked immediately (`session_version` bump), `allowLocalSelfRegistration` is forced `false`, and local password login, password changes, and local account creation return `HTTP 403 LOCAL_AUTH_DISABLED`.
   - Broker token refreshes for unlinked `standalone_local` `agy-connect` devices are rejected immediately so those workstations re-enroll via SSO (`agy-connect login`) while keeping all historical spend and budget records intact.
   - **Automation & CI verification:** After rotating your Day-0 password or switching to `idp_only`, mint a Scoped Admin API Token (`pat_agy_...`) in **Settings → API Tokens** and pass `AGY_PAT="pat_agy_..."` to `scripts/verify.sh` / `make verify-prod`.

##### Dynamic Login Page Behavior

The login screen reads `GET /api/v1/auth/methods` (public, zero internal project/SA leaks) and adapts automatically to every deployment posture while preserving `returnTo` (such as `/device?enrollmentId=...` for `agy-connect` approvals) across OIDC and SAML redirects:

| Scenario | What Users See |
| :--- | :--- |
| **Stage 1 (`platform_only`)** | Email + password form, inline 6-digit TOTP / recovery code step when 2FA is active, and forced password rotation gate on first login. |
| **Stage 2 (`hybrid`, 1 IdP)** | Primary branded OIDC/SAML SSO button plus a secondary email/password form below a divider. |
| **Multi-IdP (`hybrid` or `idp_only`)** | Email-First **Home Realm Discovery** (`POST /api/v1/auth/discover` matches configured IdP domains only — never queries the `users` table or enumerates accounts) plus expandable explicit provider buttons. |
| **Stage 3 (`idp_only`, 1 IdP)** | Clean SSO-only screen with zero password form. Optionally enable **Auto-redirect to SSO** (`autoRedirectSso`) so unauthenticated users jump straight to your IdP (bypass anytime with `?no_redirect=1`, `?breakglass=1`, or on auth errors). |
| **Workstation approval (`/device`)** | Displays a contextual banner (*Sign in to authorize your workstation (`agy-connect`)*) and returns directly to the approval prompt after OIDC or SAML login. |

##### SRE Break-Glass Emergency Recovery Playbook

During normal `idp_only` operations, local password login is completely disabled (`ALLOW_BOOTSTRAP_RECOVERY=false`). If your corporate IdP suffers an outage and an `org_admin` needs emergency console access:

1. **Temporarily enable break-glass at the infrastructure layer** (via Terraform `allow_bootstrap_recovery = true` or `gcloud`):
   ```bash
   gcloud run services update "agy-control-plane-<ENV>" \
     --region="<REGION>" \
     --project="my-gcp-project" \
     --update-env-vars="ALLOW_BOOTSTRAP_RECOVERY=true"
   ```
2. **Sign in via `/login?breakglass=1`:** Open `https://<ADMIN_CONSOLE_HOST>/login?breakglass=1` and authenticate as an active `org_admin` account (TOTP MFA is required if enrolled). The Control Plane stamps the session as `break_glass` and emits a high-severity `auth.bootstrap_recovery_login` audit event and warning log.
3. **Disable break-glass immediately after the IdP recovers:**
   ```bash
   gcloud run services update "agy-control-plane-<ENV>" \
     --region="<REGION>" \
     --project="my-gcp-project" \
     --update-env-vars="ALLOW_BOOTSTRAP_RECOVERY=false"
   ```

##### Optional Google Cloud Run IAP Opt-In

Google-Workspace-native organizations that want Google's edge IAP proxy in front of the Admin Console can opt in via `./setup.sh --gcp-identity` or Terraform (`auth_mode = "gcp_identity"`, `enable_control_plane_iap = true`, `iap_access_members = ["user:admin@company.com", "domain:company.com"]`). Users sign in with Google directly at the edge with zero application login screen, can switch Google accounts via `/_gcp_iap/clear_login_cookie` on the pending-access screen, and SRE break-glass recovery cookies (`ALLOW_BOOTSTRAP_RECOVERY=true`) still work if needed.

#### Role Management Modes & Automatic Periodic Offboarding

When a corporate IdP is connected, choose how roles are governed under **Identity and access → Sign-in**:

- **Platform-Managed Roles (`platform_managed`, IdP Syncs Users & Offboarding Only):** Your corporate IdP handles SSO sign-in, periodic directory sync, and employee departures, while admins assign and change RBAC roles (`org_admin`, `bu_admin`, `team_manager`, `finops_viewer`, `security_auditor`, `developer`) inside the Admin Console (**People**). Scheduled IdP syncs preserve platform-assigned roles and never overwrite them.
- **IdP Group-Mapped Roles (`idp_group_mapped`):** Corporate IdP groups map directly to teams and RBAC roles using priority rules (lowest integer priority wins when a user belongs to multiple groups).
- **Automatic Periodic Directory Sync & Automatic Offboarding:** When `autoOffboardEnabled` is on, automatic 15-minute directory offboarding covers **Google Workspace / Cloud Identity**, **Microsoft Entra ID**, and **Okta (when an Okta API token is configured)**, plus any provider with **SCIM** enabled. If an employee leaves the company or is disabled/removed in a covered provider, the platform marks the user `offboarded`, revokes all active virtual keys and enrolled DPoP devices, clears Redis budget and auth caches immediately, and writes a `user.idp_offboarded` admin audit event. For **SAML 2.0, Ping Identity, Keycloak, or Auth0 without SCIM** (and Okta without an API token), the platform does not poll directory removals automatically: enrolled devices stop renewing silently and require a fresh corporate sign-in every **30 days** (or immediate manual removal by an admin in **People**).

### 2. Optional 4-Step Setup Wizard

Deploy with `BOOTSTRAP_SKIP_WIZARD=true` (`--starter` or `--skip-wizard`) to land directly on **Home**, or leave it `false` to walk through the 4-Step Setup Wizard on first login. You can also reopen the wizard anytime from the **Home** checklist or **Settings → General** (`/api/v1/onboarding/*`). Non-org-admins receive `HTTP 403` on onboarding writes.

| Step | Endpoints | What You Configure |
| :--- | :--- | :--- |
| **1. Connect IdP & Discover Groups** | `POST /api/v1/onboarding/test-idp`, `POST /api/v1/onboarding/idp` | Confirm provider fields (`gcpDomain`/`gcpCustomerId`, `entraTenantId`/`entraClientId`, `oidcIssuerUrl`/`oidcClientId`, or `allowLocalSelfRegistration`), click **Test IdP & Discover Live Groups** (SSRF-checked HTTPS discovery + JWKS, `AUTH_MODE` check, live group probe, admin-lockout check), set sync interval (default `15` min) and `autoOffboardEnabled: true`. |
| **2. Organization, Teams & Budgets** | `POST /api/v1/onboarding/test-billing`, `POST /api/v1/onboarding/billing` | Create BUs and teams (optional ISO-8601 `expiresAt` per team), set org/BU/team caps and thresholds (`70%` / `85%` / `90%` / `100%`), and optionally test your BigQuery Billing Export table (`<BILLING_PROJECT>.<DATASET>.gcp_billing_export_v1_<ID>`). Cross-project tables need `roles/bigquery.dataViewer` for `agy-control-plane-sa-<env>`; leaving it blank reports `NOT_CONFIGURED`. Policies push to Redis immediately. |
| **3. Role Mappings & Unmapped Policy** | `POST /api/v1/onboarding/role-mappings` | Starter templates (`config/templates/gcp-identity.json`, `entra-id.json`, `oidc.json`) ship with `"roleMappings": []`. Map each `idpGroupId` (Google Group email, Entra GUID, or OIDC group name) to `teamId`, `assignedRole`, and integer `priority` (`1`–`1000`, lowest wins). Set `unmappedUserPolicy` to `deny` (enterprise default: `HTTP 403 UNMAPPED_IDP_GROUP` / `?auth_error=unmapped_group`) or `jit_default_team` (auto-provisions as `developer` in `defaultTeamId` at `$100/month`, `$25/day`). |
| **4. Sync Users, Auth Mode & Activate** | `POST /api/v1/onboarding/sync-idp-users`, `/users`, `/complete` | Click **Sync Users from IdP Now** (or bulk-add up to 100 local users with `>= 10`-char passwords), pick your workstation auth mode (Local Broker `agy-connect`, Corporate mTLS which sets `allowPhase1StaticKeys: false`, or temporary Phase 1 Static Keys for 2–5 laptop POCs), download OS MDM config, complete bootstrap handoff, and activate. |

After activation, open **Models** (`/models`), test `gemini-4-hydrogen`, and confirm a live Vertex AI reply (`executionMode: "live_gateway"`) before inviting developers.

#### 6-Role Permissions Matrix (`Identity and access → Roles`)

Every backend API route and frontend control uses the same canonical 6-role capability matrix (`packages/shared/src/rbac.ts`). Open **Identity and access → Roles** (`/access/roles`) in the Admin Console to inspect active user counts per role, auth posture, role management mode, and Segregation of Duties rules, or click any role card to open **People** pre-filtered to that role.

| Role | Starts On | Scope | Main Areas & Key Capabilities |
| :--- | :--- | :--- | :--- |
| `org_admin` | **Home** | Full Organization | Full access to FinOps, Budgets, People, Models & Provider keys, Guardrails, Identity and access, Audit log, System health, and Settings |
| `bu_admin` | **Home** (own unit) | Own Business Unit | FinOps, Budgets, People, read-only Models, Settings & Guardrails (read-only + BU MDM kits), Identity (read-only) & own-unit Devices/Keys, Audit log, System health (no self-cap edits or `org_admin` changes) |
| `team_manager` | **Inbox** (if waiting) or **Home** | Own Team | FinOps for own team, member caps (no own team/personal cap), approve own-team budget requests in **Inbox**, own-team Devices/Keys, read-only Models & **Test a model** |
| `finops_viewer` | **Home** | Full Organization (Read-Only) | Read-only FinOps (**Costs**, **Savings**, **Adoption and value**, **Chargeback**, FOCUS/CSV exports), **Budgets**, **People**, **Models**, **Audit log** (Alerts & Requests), **System health** (no write actions, no prompt audit) |
| `security_auditor` | **Inbox** (Security filter) | Full Organization (Audit) | **Inbox** (Security, Spend, Budget), **Costs**, **Identity and access** (Roles & Access reviews), **Audit log** (Security findings triage, Alerts, Admin changes), **System health** |
| `developer` | **My usage** (`/me`) | Own Account | Personal usage, 4-scope cap meters, EN/Thai toggle, budget requests, connected devices, and 1-click laptop setup |

**Segregation of Duties (enforced in both API and UI):**

- **No self-cap editing:** `bu_admin` cannot edit their own Business Unit cap or personal user cap; `team_manager` cannot edit their own team cap or personal user cap.
- **No self-approval or self-emergency top-ups:** No user can approve a top-up they requested or targeting their own user account, and `bu_admin` cannot issue emergency top-ups to Org, own BU, self, or `org_admin` accounts.
- **Last Org Admin protection:** The final active `org_admin` cannot be demoted, suspended, or offboarded.
- **Anti-escalation & BU boundary:** `bu_admin` cannot create, edit, reset passwords for, or offboard `org_admin` users or users outside their own Business Unit.

#### Day-2 Multi-IdP Setup Wizard (`Identity and access → Sign-in`)

After initial setup, **Identity and access → Sign-in** shows your 3-stage **Sign-In Posture** card and live IdP sources. Click **Connect sign-in source** to run the 5-step guided wizard:

1. **Provider & Priority:** Pick Google Cloud Identity, Microsoft Entra ID, Okta / Generic OIDC, SAML 2.0, or Standalone Local, then assign a name, priority rank (lower number = higher authority; first external IdP added on a standalone deployment defaults to primary, priority `10`), and optional allowed email domains for Home Realm Discovery.
2. **Connection Details:** Fill only the fields required by that provider alongside copyable Service Account email, OIDC Redirect URI, or SAML SP Metadata/ACS URLs, plus optional per-source Secret Manager `clientSecretRef` and `roleManagementMode` (`platform_managed` vs. `idp_group_mapped`).
3. **Live Pre-Flight Test (Required):** Calls `POST /api/v1/identity/test-connection` against unsaved settings (zero DB writes) to verify `AUTH_MODE`, SSRF-guarded OIDC discovery + live JWKS (or SAML HTTPS/X.509 certificate validity & expiration), Secret Manager readability, live group discovery, and admin-lockout safety. Critical failures block apply; soft warnings require acknowledgement.
4. **Group Mappings & Dry-Run Sync:** Map discovered groups (when using `idp_group_mapped`) and preview creates, updates, offboards, or unlinks via `POST /api/v1/identity/sync?dryRun=true`.
5. **Review Diff, Apply & Interactive SSO Test:** Commit the source and mappings, run **Test Real SSO Sign-In** (`?mode=test`) to verify real browser login without replacing your admin session, and switch to **IdP-Only** when ready. Partner Portals also support pre-save checks via `POST /api/v1/identity/partners/test`.

When running multiple IdPs, configure cross-source reconciliation via **Edit Multi-IdP Rules** (`PUT /api/v1/identity/policies`) and review conflicts in **Users & Multi-IdP Links**:

| Policy Field | Default | Options |
| :--- | :--- | :--- |
| `accountLinkingPolicy` | `verified_email` | `verified_email` links matching verified emails across IdPs to one user and budget cap; `strict_per_source` isolates corporate IdPs unless linked manually (existing `standalone_local` accounts still link cleanly to a verified corporate IdP on SSO sign-in so spend/budget history is preserved). |
| `multiIdpConflictPolicy` | `source_priority` | `source_priority` lets the lowest rank govern team and role; `highest_privilege` keeps the higher RBAC role; `manual_review` holds access and queues conflicts for Org Admin review. |
| `crossSourceOffboardPolicy` | `primary_authoritative` | `primary_authoritative` offboards and revokes keys when removed from the Primary IdP (secondary removal only unlinks that identity); `all_sources_absent` waits until absent from every active IdP. |

### 3. Configuring Distribution Channels (`Settings → Installers`)

Review **Settings → Installers** (`/settings/distribution`) before sharing **My usage** (`/me`, legacy `/?mode=portal`). Changes persist via `PUT /api/v1/ops/settings` and publish immediately to `GET /api/v1/setup/manifest`. **My usage** includes an English (`EN`) / Thai (`ไทย`) header switcher, while **Guardrails** (`/guardrails`) and **Settings** (`/settings` — General, Notifications, Workstations, Installers, Usage data) house safety controls, alert webhooks/email, workstation auth policy, BigQuery tables, and sanitized config Export/Import (`GET /api/v1/ops/export-config`, `POST /api/v1/ops/import-config?dryRun=true`).

| Setting (`PUT /api/v1/ops/settings`) | Default | Purpose |
| :--- | :--- | :--- |
| `primaryDistributionChannel` | `ide_extension` | Default highlighted card in **My usage** and partner handoff (`ide_extension`, `desktop_installer`, `browser_workspace`, or `pipe_to_shell`). |
| `distIdeExtensionEnabled` | `true` | Shows the IDE extension card (`antigravity://<publisher>/enroll?...`, Open VSX link, and `<SETUP_BASE>/extension.vsix`). |
| `distDesktopInstallerEnabled` | `true` | Shows signed desktop installers (`.pkg`, `.msi`, `.deb`, `.rpm`), Winget/Homebrew commands, and `agy-connect://enroll?...`. |
| `distMdmKitsEnabled` | `true` | Exposes Jamf Pro, Microsoft Intune, and Linux Ansible/systemd MDM bundle downloads. |
| `distBrowserWorkspaceEnabled` | `false` | Enables a **Launch Browser Workspace** button pointing to `hostedCloudIdeUrl` (for example, Cloud Workstations). |
| `allowPipeToShellInstallers` | `false` | Server-side kill switch for `install.sh`, `install.ps1`, `uninstall.sh`, and `uninstall.ps1` (returns `HTTP 403 PIPE_TO_SHELL_DISABLED` when `false`). |
| `extensionPublisherId` | `antigravity-gateway.agy-connect` | Publisher and extension ID (`<publisher>.<name>`) used to build `antigravity://<publisherId>/enroll?...` links (override default via `CLIENT_EXTENSION_PUBLISHER_ID`; legacy `gov-agy.agy-connect` installs auto-prompt for 1-click upgrade and remain URI-compatible). |
| `extensionMarketplaceUrl` | `null` | Optional Open VSX listing URL shown beside the direct `.vsix` download. |
| `officialDownloadDomain` | `null` | Optional `https://` download origin (fronting `/agy-broker/setup` or `/api/v1/setup`) OR static release mirror URL with path (for example `https://github.com/cloud-gtm/antigravity-enterprise-budget-gateway/releases/download/v2.0.0`) serving signed macOS `.pkg` and Windows `.msi` artifacts (must include `SHA256SUMS` and `SHA256SUMS.sig` with matching version). |
| `hostedCloudIdeUrl` | `null` | Required `https://` URL when `distBrowserWorkspaceEnabled` is `true`. |
| `allowManagedVaultApiKeys` | `true` | Allows storing external model keys in LiteLLM's encrypted vault (**Guardrails & Models**). Set `false` to enforce GCP Secret Manager (`agy-ext-*`) only. |
| `copilotEnabled` | `true` | Lets developers use your models in GitHub Copilot Chat in VS Code and the Copilot CLI (**Settings → Workstations → Approved AI tools**). See [GitHub Copilot](github-copilot.md). |
| `claudeCodeEnabled` | `false` | Lets developers use your models in Claude Code CLI and editor extensions (recommended client `v2.0.0`, **Settings → Workstations → Approved AI tools**). See [Claude Code](claude-code.md). |
| `codexEnabled` | `false` | Lets developers use your models in OpenAI Codex CLI, VS Code, and Desktop (recommended client `v2.0.0`, **Settings → Workstations → Approved AI tools**). See [OpenAI Codex](codex.md). |

Use **Artifact Availability** (or `curl -fsS "<SETUP_BASE>/manifest"`) to confirm packaged files. Every Control Plane image bundles `agy-connect.vsix`, 6 Go binaries, and Linux `.deb`/`.rpm` packages in `/app/client-downloads`. Signed or unsigned macOS `.pkg` and Windows `.msi` installers are built and smoke-tested on native runners by `.github/workflows/release-client.yml`; point **Settings → Installers → Download address** (`officialDownloadDomain`) or `CLIENT_RELEASE_BASE_URL` at your GitHub Release or static CDN URL so `/manifest` advertises them and `/package/:format` redirects cleanly.

### 4. Enabling and Activating Models (`Models`)

Five first-party Google Gemini models (`gemini-4-hydrogen`, `gemini-helium`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`) ship active on Day 0 (`gateway/config.yaml` and `config/starter-bootstrap.json`) with no pre-seeded disabled 3P draft rows. With `general_settings.store_model_in_db: true`, Org Admins discover, enable, test, and activate Vertex AI Model Garden MaaS models live in the console with zero Cloud Run redeploys.

By default (`MODEL_GARDEN_MAAS_ONLY=true` / Terraform `model_garden_maas_only = true`), `/models` focuses on three tabs — **Active catalog**, **Model Garden MaaS**, and **Test** — hiding the **Provider keys** tab and external API key / Dedicated Endpoint wizard flows so day-to-day model governance stays clean and keyless inside GCP. Enterprises that also route to external provider API keys (`agy-ext-*`) or private Vertex Dedicated Endpoints can set `model_garden_maas_only = false` (`MODEL_GARDEN_MAAS_ONLY="false"`) with zero backend schema or API changes.

#### Zero-Maintenance Live Model Garden MaaS Discovery

Open **Models → Model Garden MaaS** (`/models`) to browse every serverless MaaS chat and coding model published in your GCP project without maintaining hardcoded publisher or model lists in source code:

- **Single-wildcard live discovery (`GET /api/v1/models/discover-model-garden`):** Queries `GET /v1beta1/publishers/*/models?pageSize=300&filter=is_hf_wildcard(false)` in parallel across `global`, `us-central1`, and your deployment region using `agy-control-plane-sa-<env>`'s read-only `roles/aiplatform.viewer` role (cached 5 minutes with a manual **Refresh** button). Newly launched Google Cloud Model Garden models across any publisher appear automatically with live launch stage (`GA` / `Preview`) and supported locations (`global`, `us-central1`, etc.).
- **Dynamic LiteLLM pricing hints (`GET /agy-internal/pricing-hints`):** Reads LiteLLM's upstream-maintained `litellm.model_cost` registry in-memory from the Gateway so newly discovered MaaS models automatically populate current input, output, and cached token rate hints without editing pricing tables in code.
- **Live GCP enablement status (1 batch API call):** In parallel with discovery, the Control Plane calls `GET /v1/projects/{project}/services?filter=state:ENABLED` using `roles/serviceusage.serviceUsageViewer` and cross-references each model's `supportedActions.requestAccess` (`*.cloudpartnerservices.goog`) URI. Every row displays its live status (`Active in Gateway`, `Enabled in GCP`, `Needs Data Sharing`, or `Needs GCP Enablement`) with dynamically generated publisher filter pills.

#### 1-Click Enable in Vertex AI & 1-Click Test and Activate

1. **Enable in Vertex AI (`POST /api/v1/models/model-garden/enable`, `org_admin` only, audited as `model.garden_enable`):** Click **Enable in Vertex AI** on any row marked `Needs GCP Enablement` or `Needs Data Sharing` (or click **Enable in Vertex AI & re-test** directly inside a model drawer when a probe flags missing consent or enablement). The dialog inspects live per-model status (`GET /api/v1/models/model-garden/status`) and runs only the required official GCP API steps:
   - **EULA acceptance:** `POST /v1beta1/projects/{project}/modelGardenEula:accept`.
   - **Partner service activation:** `POST /v1/projects/{project}/services/{service}:enable` (validated strictly against `*.cloudpartnerservices.goog`).
   - **Publisher data-sharing consent:** `POST /v1beta1/projects/{project}/locations/{location}/publishers/{publisher}/models/{model}:setPublisherModelConfig?updateMask=data_sharing_enabled_provider` (fixes Anthropic Claude `data_sharing_enabled_provider` HTTP 403 errors after explicit admin consent while preserving all sibling logging settings).
   - **Marketplace & read-only fallback:** Whenever a commercial Cloud Marketplace offer requires browser click-through (or Terraform sets `enable_model_garden_management = false`), the dialog returns the model's exact GCP Console `requestAccess` link plus a copyable `gcloud` / `curl` command.
2. **Test & Activate in Gateway (`POST /api/v1/models/model-garden/quick-activate`):** Click **Test & Activate** on any ready MaaS model to run the real Through-Gateway live probe (enforcing the zero-bypass connection-complete gate below) and register the route across Control Plane PostgreSQL, LiteLLM Router, and Redis Pub/Sub in one action — or customize pricing, downgrade targets, and pilot teams before publishing.

#### Least-Privilege IAM Posture for Model Garden Enablement

- **Always granted (read-only discovery):** `agy-control-plane-sa-<env>` always holds `roles/aiplatform.viewer` (zero inference permissions) and `roles/serviceusage.serviceUsageViewer` (batch partner service status).
- **1-click enablement custom role (`enable_model_garden_management = true`, default):** Terraform creates a scoped project custom IAM role (`agyModelGardenEnabler_<env>`) bound strictly to `agy-control-plane-sa-<env>` with only 7 GCP-verified permissions: `aiplatform.endpoints.get`, `aiplatform.endpoints.create`, `aiplatform.endpoints.fetchPublisherModelConfig`, `aiplatform.endpoints.setPublisherModelConfig`, `serviceusage.services.get`, `serviceusage.services.list`, and `serviceusage.services.enable` — never `roles/aiplatform.admin`, `roles/editor`, or `roles/owner`.
- **Strict read-only opt-out:** Set `enable_model_garden_management = false` in Terraform (or `ENABLE_MODEL_GARDEN_MANAGEMENT="false"` in `environments/<env>/deploy.env`) to omit the custom role while keeping live wildcard discovery, status badges, and GCP Console / CLI remediation links.

#### Supported Model Backends (Including Optional `MODEL_GARDEN_MAAS_ONLY=false` Mode)

Vertex AI Model Garden MaaS is enabled by default. Set `model_garden_maas_only = false` in Terraform (or `MODEL_GARDEN_MAAS_ONLY="false"` in `deploy.env`) if your organization also manages Vertex Dedicated Endpoints or external provider API keys:

| Backend | Egress Boundary | Upstream Auth | Billing Reconciliation | Wire Protocol | When to Use |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Vertex AI Model Garden (1P & 3P MaaS)** *(Default)* | `in_perimeter_gcp` | Keyless GCP ADC (`agy-gateway-sa`) | `gcp_billing_export` | `genai`, `anthropic`, `openai` | Default for Gemini 4 and all live-discovered Vertex-hosted partner models (Claude, Llama, Mistral, DeepSeek, Qwen, OpenAI OSS, Grok, GLM, etc.) billed on one Cloud Billing invoice. |
| **Vertex AI Dedicated Endpoint** *(Requires `MODEL_GARDEN_MAAS_ONLY=false`)* | `in_perimeter_gcp` | Keyless GCP ADC (`agy-gateway-sa`) | `gcp_billing_export` | `genai`, `openai` | Fine-tuned models or private GPU/TPU deployments served via Dedicated DNS (`*.prediction.vertexai.goog`). |
| **External Provider (`external_provider_key`)** *(Requires `MODEL_GARDEN_MAAS_ONLY=false`)* | `external_egress` | GCP Secret Manager (`agy-ext-*`, recommended) or LiteLLM Vault | `gateway_estimated_only` | `openai`, `anthropic`, `genai` | Direct OpenAI, Anthropic, Google Gemini API (AI Studio), Azure OpenAI (per-model `apiVersion`), AWS Bedrock (`awsRegion`), Groq, Together, OpenRouter, xAI, DeepSeek, or Mistral. |
| **Custom OpenAI-Compatible (`openai_compatible_custom`)** *(Requires `MODEL_GARDEN_MAAS_ONLY=false`)* | `external_egress` (or private VPC opt-in) | Secret Manager (`agy-ext-*`), LiteLLM Vault, custom auth header, or opt-in keyless VPC | `gateway_estimated_only` | `openai` | Self-hosted vLLM, SGLang, Ollama, Vertex PSC endpoints, or internal corporate model gateways. |

#### Zero-Bypass Through-Gateway Connection Verification

No model becomes visible anywhere in the platform until it passes end-to-end verification **through the real LiteLLM Gateway** and finishes Gateway + Redis registration:

1. **Control Plane pre-checks (`POST /api/v1/models/test-candidate`):** Validates SSRF/URL policy, pricing sanity, header safety, and Secret Manager metadata (`roles/secretmanager.viewer` on `agy-control-plane-sa-<env>`). For `gcp_secret_manager` credentials, the Control Plane also calls the Gateway's master-key endpoint `POST /agy-internal/secret-check` to confirm `agy-gateway-sa-<env>` can read that exact secret version.
2. **In-container Gateway probe (`POST /agy-internal/model-probe`):** Authenticated strictly with `LITELLM_MASTER_KEY`, the Gateway executes `litellm.acompletion(...)` directly inside a live Gateway worker using `agy-gateway-sa-<env>` ADC, Cloud NAT egress, and the real provider adapter (plus streaming and Antigravity GenAI compatibility checks). Because the probe never writes temporary rows to `LiteLLM_ProxyModelTable` or borrows a developer virtual key, it eliminates multi-worker sync races, never trips `allowedModelIds` allowlists or `429` budget caps, never debits spend, and never pollutes FinOps or SOC BigQuery tables.
3. **Signed Connection-Complete Gate:** Passing mints a short-lived (15-minute) HMAC `verificationToken` bound to the full routing, auth, header, inline key hash, and bound credential snapshot. Editing any routing or credential field invalidates the token; trying to publish, enable, promote, or sync an unverified model fails with `HTTP 412 PREFLIGHT_CHECK_INCOMPLETE`.
4. **Zero platform leakage:** Drafts, disabled models, failed checks, drifted routes (`drift_missing_in_gateway`), and pilot models outside a user's team are excluded across every surface — Gateway `GET /v1/models` and `GET /v1beta/models`, **My usage** (`/me`), `agy-connect` CLI/IDE enrollment, MDM bundles, fallback chains, 90% downgrade targets, and budget allowlists.
5. **Editing live vs. draft models and config imports:** Save an unready model as an inactive `draft`, repair its connection or credential fields freely in the **Edit** drawer, then run the Connection Check and promote. Editing connection, routing, or key fields on an `active` or `pilot` model requires passing a fresh inline Connection Check before **Save** commits live routing. Importing models via `POST /api/v1/ops/import-config` saves new or routing-changed entries as inactive `draft` rows until verified.

#### Onboarding Wizard Steps (`Models → + Add model`)

For standard Vertex AI Model Garden MaaS models, use **Test & Activate** directly from **Models → Model Garden MaaS** (or click **+ Add model** to customize pricing, downgrade targets, or pilot teams first). When `MODEL_GARDEN_MAAS_ONLY=true`, the wizard skips the 3-source chooser and goes straight to Model Garden MaaS; when `MODEL_GARDEN_MAAS_ONLY=false`, all four backend sources are available:

1. **Source & Boundary:** Choose **Vertex AI Model Garden (1P / 3P MaaS)** (default) — or, when `MODEL_GARDEN_MAAS_ONLY=false`, **Vertex AI Dedicated Endpoint**, **External Provider**, or **Custom OpenAI-Compatible Endpoint**.
2. **Endpoint & Credential:** Set the lowercase alias (`modelId`), display name, upstream model ID or endpoint, wire protocol, and any provider-specific routing fields or credentials. Raw API keys are never stored in Control Plane PostgreSQL or returned by `GET` APIs.
3. **Pricing & Guardrails:** Review dynamically hydrated LiteLLM USD per 1M token rates (input, output, cached input, thinking output) or override them, set long-context thresholds, and choose the 90% auto-downgrade target (typically `gemini-4-hydrogen`).
4. **Live Gateway Connection Check:** Run the through-gateway probe against your unsaved spec and inspect latency, token usage, and any remediation guidance (including inline **Enable in Vertex AI & re-test** when publisher data sharing, EULA, or partner service enablement is needed). You can also save as an inactive `draft` and finish verification later from the model drawer.
5. **Rollout & Publish:** Launch in **Pilot** (requires at least one pilot team; empty pilot lists fail closed) or directly in **Active (GA)**. Publishing registers the route via LiteLLM `/model/new`, broadcasts a Redis router reload across Gateway workers, syncs `agy:model:<modelId>`, and updates MDM kits. External-egress models require an explicit compliance acknowledgement.

#### Vertex AI Model Garden (1P Gemini, 3P MaaS & Dedicated Endpoints)

- **1P Gemini & 3P MaaS (`vertex_model_garden_maas`):** Live discovery (`GET /api/v1/models/discover-model-garden`) queries `GET /v1beta1/publishers/*/models?pageSize=300&filter=is_hf_wildcard(false)` across `global`, `us-central1`, and the configured deployment region using `agy-control-plane-sa-<env>`'s read-only `roles/aiplatform.viewer` role, paired with 1 batch Service Usage call (`roles/serviceusage.serviceUsageViewer`) for live partner enablement status and dynamic LiteLLM pricing hints (`GET /agy-internal/pricing-hints`). Pre-flight probes and publish use the exact same resolved Vertex region (`global` or your selected GCP region) so tested routes match live traffic.
- **Dedicated Endpoints (`vertex_dedicated_endpoint`, requires `MODEL_GARDEN_MAAS_ONLY=false`):** Selecting a region auto-discovers deployed endpoints (`projects/<project>/locations/<region>/endpoints/<id>`) along with their **Dedicated DNS** hostname (`dedicatedEndpointDns`, `*.prediction.vertexai.goog`) and `deployedModels`. Dedicated endpoints require a concrete GCP region (`global` is rejected). For OpenAI-compatible vLLM/SGLang/partner deployments on Vertex, keep the auto-filled Dedicated DNS `apiBase` (`https://<endpoint-id>.<region>-<project-number>.prediction.vertexai.goog/v1/projects/<project>/locations/<region>/endpoints/<id>/openapi`) with `wireProtocol: "openai"`, or use `wireProtocol: "genai"` for native Gemini-compatible endpoints.

#### External Providers, Custom Endpoints & Opt-In Private VPC Mode

- **External providers (`external_provider_key`):**
  - **OpenAI (`openai`)** & **Anthropic (`anthropic`)**: Standard provider API endpoints with optional custom `apiBase` proxy overrides.
  - **Google Gemini API / AI Studio (`google`)**: Routes to `gemini/<upstreamModelId>` using the `x-goog-api-key` header (never query-string keys).
  - **Azure OpenAI (`azure`)**: Supports per-model `apiVersion` (for example `2025-01-01-preview`) alongside your Azure OpenAI resource `apiBase` and deployment name.
  - **AWS Bedrock (`aws_bedrock`)**: Set `awsRegion` (passed as `aws_region_name`, for example `us-east-1`) and bind AWS credentials or a Bedrock bearer token via Secret Manager or LiteLLM Vault.
  - **Groq (`groq`), Together (`together`), OpenRouter (`openrouter`), xAI (`xai`), DeepSeek (`deepseek`), Mistral (`mistral`)**: Pre-wired base URLs and alias normalization.
- **Custom OpenAI-compatible endpoints (`openai_compatible_custom`) — vLLM, SGLang, Ollama, or internal gateways:**
  - Set `apiBase` (OpenAI `/v1` path normalized automatically), optional custom HTTP headers (`extraHeaders` — spoofed headers such as `Host`, `Content-Length`, `Transfer-Encoding`, and `X-AGY-*` are rejected), and optional custom auth header/prefix (`authHeaderName` / `authHeaderPrefix`, for example `Ocp-Apim-Subscription-Key` or `X-API-Key` with an empty prefix).
  - **Opt-in Private VPC & Keyless Mode:** By default, private RFC1918 and `.internal` URLs are blocked. To onboard self-hosted vLLM/SGLang/Ollama or PSC services inside your VPC, an Org Admin can enable `allowPrivateVpcEndpoints` in **Guardrails / Settings** and optionally restrict destinations with `allowedPrivateEndpointHosts` (hostnames or CIDRs). Keyless auth (`allowKeylessAuth`) is permitted only for `openai_compatible_custom` endpoints with explicit acknowledgement. Even with Private VPC mode enabled, cloud metadata endpoints (`169.254.169.254`, `fd00:ec2::254`, `metadata.google.internal`, trailing-dot and IPv4-mapped IPv6 forms), loopback (`127.0.0.0/8`, `::1`), link-local ranges, and HTTP `3xx` redirects remain permanently blocked.

#### Setting Up GCP Secret Manager (`agy-ext-*`) Keys and Cloud NAT Parity

For production external keys, create a Secret Manager secret using the mandatory `agy-ext-` prefix (platform secrets such as `agy-pg-password-*` are blocked by Terraform validation, Control Plane, and `gateway/callbacks.py`):

```bash
gcloud secrets create "agy-ext-openai-prod" --replication-policy="automatic" --project="my-gcp-project"
printf '%s' '<YOUR_PROVIDER_API_KEY>' | gcloud secrets versions add "agy-ext-openai-prod" --data-file=- --project="my-gcp-project" --quiet
```

Add the secret ID to `environments/<env>/overrides.tfvars` and apply Terraform:

```hcl
external_provider_secret_ids = [
  "agy-ext-openai-prod",
]
```

Terraform automatically binds least-privilege per-secret IAM:
- `agy-gateway-sa-<env>` receives `roles/secretmanager.secretAccessor` (payload reads during `POST /agy-internal/model-probe` and live inference).
- `agy-control-plane-sa-<env>` receives metadata-only `roles/secretmanager.viewer` (never payload access), plus project-level `roles/aiplatform.viewer` for Model Garden and Dedicated Endpoint discovery.

Both `agy-control-plane-<env>` and `agy-litellm-gateway-<env>` route outbound internet traffic through VPC `ALL_TRAFFIC` + Cloud NAT, so pre-flight probes and production gateway calls share the same deterministic outbound NAT IP for upstream firewall allowlists.

Register `projects/my-gcp-project/secrets/agy-ext-openai-prod/versions/latest` under **Models → Provider keys → + Add key**, run the live test, and save. When rotating keys later, `POST /api/v1/model-credentials/:id/rotate` calls `POST /agy-internal/cache-invalidate` on the Gateway to flush cached external secrets immediately instead of waiting for the 300-second TTL. For quick pilots without Secret Manager IAM, LiteLLM Encrypted Vault credentials (`litellm_encrypted_vault`) can be stored once and reused across multiple models (disable org-wide anytime via `allowManagedVaultApiKeys: false` in **Guardrails**).

> **Critical Warning: Never rotate `LITELLM_SALT_KEY` (`agy-litellm-salt-key-<env>`) after DB-backed models exist.**
> LiteLLM encrypts vault credentials (`storageMode: "litellm_encrypted_vault"`) with `LITELLM_SALT_KEY`. Rotating it permanently breaks decryption for all existing DB-backed routes. See [Day-2 Operations](operations.md) before rotating gateway secrets.

#### Troubleshooting Model Connection Error Codes

When a pre-flight probe or model mutation fails, the UI and API return a structured error code and remediation message:

| Error Code | Typical Cause | How to Fix |
| :--- | :--- | :--- |
| `VERTEX_DATA_SHARING_REQUIRED` | A Vertex AI Model Garden publisher (for example Anthropic Claude) requires `PublisherModelConfig.data_sharing_enabled_provider` to be enabled in the target project and location. | Click **Enable in Vertex AI & re-test** inside the model drawer (or **Enable in Vertex AI** in **Model Garden MaaS**) and confirm the data-sharing consent step. If `enable_model_garden_management = false`, run the provided `setPublisherModelConfig?updateMask=data_sharing_enabled_provider` command or enable it in Google Cloud Console. |
| `VERTEX_PARTNER_SERVICE_DISABLED` | The partner MaaS service (`*.cloudpartnerservices.goog`) has not been enabled in your GCP project yet. | Click **Enable in Vertex AI** to activate the partner service via Service Usage (`POST /api/v1/models/model-garden/enable`), or open the exact Cloud Marketplace `requestAccess` link shown in the dialog when commercial click-through is required, then re-probe. |
| `VERTEX_EULA_REQUIRED` | A Vertex AI Model Garden 3P partner model's EULA or access terms have not been accepted in your GCP project. | Click **Enable in Vertex AI** to accept the Model Garden EULA (`:accept`), or open **Vertex AI → Model Garden** in Google Cloud Console via the provided `requestAccess` link, then re-run the check. |
| `VERTEX_REGION_UNSUPPORTED` | The selected 1P/3P MaaS model or Dedicated Endpoint is not available in that GCP region (or `global` was used for a regional/dedicated endpoint). | Switch `vertexLocation` to one of the live-discovered `supportedLocations` for that model (for example `global`, `us-central1`, `us-east5`, or `europe-west1`) and re-probe. |
| `VERTEX_IAM_MISSING` | `agy-gateway-sa-<env>` lacks `roles/aiplatform.user` on the target Vertex project, or `agy-control-plane-sa-<env>` lacks `roles/aiplatform.viewer` / `roles/serviceusage.serviceUsageViewer` (or `agyModelGardenEnabler_<env>` for 1-click enablement). | Apply the latest Terraform (`modules/security`) to bind `roles/aiplatform.user` on `agy-gateway-sa-<env>` and `roles/aiplatform.viewer`, `roles/serviceusage.serviceUsageViewer`, and optional `agyModelGardenEnabler_<env>` on `agy-control-plane-sa-<env>`. |
| `VERTEX_QUOTA_ZERO` | The GCP project has `0` quota (or exhausted RPM/TPM quota) for that Model Garden model or region. | Open **IAM & Admin → Quotas & System Limits** in Google Cloud Console, request a quota increase for the model/region, or pick a region with active quota. |
| `SECRET_ACCESS_DENIED` | `agy-gateway-sa-<env>` lacks `roles/secretmanager.secretAccessor` (or `agy-control-plane-sa-<env>` lacks `roles/secretmanager.viewer`) on the `agy-ext-*` secret, or the secret is missing the `agy-ext-` prefix. | Add the `agy-ext-*` secret ID to `external_provider_secret_ids` in `overrides.tfvars` and apply Terraform. Never reference platform secrets like `agy-pg-password-*`. |
| `SECRET_VERSION_NOT_FOUND` | The secret exists but has no enabled versions, or the pinned `/versions/<N>` number is disabled or destroyed. | Push an active version with `gcloud secrets versions add "agy-ext-<name>" --data-file=-` or update the credential reference to an enabled version / `latest`. |
| `AUTH_INVALID_KEY` | Upstream rejected the API key, bearer token, or custom auth header (`HTTP 401` / `403`). | Verify the provider key, org/project billing status, and custom `authHeaderName`/`authHeaderPrefix`, rotate the credential under **Models → Provider keys**, and re-test. |
| `ENDPOINT_DNS_UNREACHABLE` | Gateway could not resolve or reach `apiBase` (wrong Dedicated DNS `*.prediction.vertexai.goog`, firewall/NAT IP block, or Private VPC host blocked by policy). | Confirm the Dedicated Endpoint DNS or custom HTTPS URL, allowlist your Cloud NAT egress IP if the upstream enforces IP filtering, or enable `allowPrivateVpcEndpoints` (+ `allowedPrivateEndpointHosts`) for internal VPC hosts. |
| `AZURE_API_VERSION_INVALID` | Azure OpenAI rejected `apiVersion` or deployment name (`HTTP 400` / `404`). | Set a supported `apiVersion` (for example `2025-01-01-preview`) on the model or credential and verify `upstreamModelId` matches the exact Azure deployment name. |
| `BEDROCK_ACCESS_DENIED` | AWS Bedrock denied model invocation (`AccessDeniedException` / model access not enabled in `awsRegion`). | Enable the target model in the AWS Bedrock console for that `awsRegion` and verify the IAM policy (`bedrock:InvokeModel`, `bedrock:InvokeModelWithResponseStream`) on the configured credentials. |
| `TIMEOUT` | Upstream did not return the first token within the probe timeout (often a cold GPU/TPU Dedicated Endpoint or blocked firewall). | Wait for Dedicated Endpoint replicas to scale up (`minReplicaCount >= 1` for interactive IDEs), confirm egress firewall rules, and re-run the check. |
| `PREFLIGHT_CHECK_INCOMPLETE` (`HTTP 412`) | Publishing, enabling, promoting, syncing, or changing routing on a live model without a fresh, matching `verificationToken` (15-minute TTL). | Run **Test Connection** again after your latest routing/credential edits and submit within 15 minutes. |
| `MANAGED_VAULT_DISABLED` (`HTTP 403`) | Attempting to create or use a `litellm_encrypted_vault` key while `allowManagedVaultApiKeys` is `false`. | Use a GCP Secret Manager (`agy-ext-*`) credential or re-enable managed vault keys in **Guardrails**. |
| `CREDENTIAL_IN_USE` / `DOWNGRADE_TARGET_IN_USE` (`HTTP 409`) | Deleting/disabling a credential still bound to models, or deleting/disabling a model referenced as another model's 90% downgrade target. | Re-assign affected models to another credential or downgrade target in each model's **Edit** drawer first (or confirm replacement when prompted). |

---

## Part 2: Rolling Out to Developers (macOS, Windows, Linux)

### 1. Governed Gateway PAYG vs. Direct GCP PAYG / WIF

All traffic through this gateway is billed Pay-As-You-Go on Vertex AI (`aiplatform.googleapis.com`) under one central service account (`agy-gateway-sa`). You do not need Gemini Enterprise seats, Workspace AI Credits, per-developer `roles/aiplatform.user` IAM grants, or GCP Workforce Identity Federation (WIF) pools.

Once `~/.gemini/config/config.json` or MDM `admin_settings.json` points to the gateway, Antigravity App, `agy` CLI, VS Code, and Visual Studio skip **Continue with Google Cloud**, **Use Advanced SSO / WIF Config**, and **Select Billing Model** automatically.

| Deployment Pattern | Billing Model | Sign-In Inside Antigravity | Per-Dev GCP IAM? | Real-Time USD Caps, 90% Downgrade & Model Armor | Supported Surfaces |
| :--- | :--- | :--- | :---: | :---: | :--- |
| **Governed PAYG via Gateway (Recommended)** | Vertex AI PAYG (`agy-gateway-sa`) | **None** (skips Google Cloud / WIF / Billing screens) | **No** | **Yes** | App, CLI, VS Code, Visual Studio, JetBrains, Zed, [GitHub Copilot (VS Code Chat & CLI)](github-copilot.md), [Claude Code](claude-code.md), [OpenAI Codex](codex.md) |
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

**Prerequisites:** Antigravity CLI `agy >= 1.2.15` (`>= 1.5.31` for native OTLP tool telemetry), Desktop App `>= 2.15`, and VS Code, Visual Studio, JetBrains, or Zed (ACP `>= 1.3.0`). GitHub Copilot Chat needs VS Code `>= 1.147` and extension `>= 1.4.0`; GitHub Copilot CLI needs extension or `agy-connect` `>= 1.5.0`. Antigravity Web does not support Enterprise Gateway mode; for hybrid teams needing Web or direct WIF, export a `direct_paygo` MDM profile (`GET /api/v1/ops/mdm-bundle/:os?mode=direct_paygo`) from **Distribution & MDM** to lock `licenseType: "paygo"` and your `wifProvider`.

### 2. Self-Serve vs. Enterprise MDM and Cross-OS File Paths

Use **Manual Self-Serve** for BYOD laptops and fast pilots (no admin elevation). Use **Enterprise MDM** for corporate fleets where IT manages `admin_settings.json` system-wide and blocks consumer login.

| Dimension | Manual Self-Serve (`agy-connect`) | Enterprise MDM (Broker Mode) | Enterprise MDM (Corporate mTLS) | Manual Pilot (Phase 1 Static Key) |
| :--- | :--- | :--- | :--- | :--- |
| **Target fleet** | Unmanaged BYOD, fast self-serve onboarding | Managed laptops with Entra / Okta / Workspace SSO | Managed laptops with ADCS / SCEP / Vault X.509 certs | 2–5 laptop Day-0 POC only |
| **Admin / `sudo`?** | **No** (IDE extension / Windows per-user `.msi`; `.pkg`/`.deb`/`.rpm` use standard OS prompt) | **Yes (IT pushes via MDM)**; user login is non-admin | **Yes (IT pushes via MDM)**; zero user steps | **No** (optional `sudo` only for `--mode mdm`) |
| **Developer action** | Install immutable IDE extension or OS package, click deep link, confirm broker host | One-time `agy-connect login --gateway-url <URL>` | **None** (open Antigravity and start coding) | Mint `sk-...` key, save `config.json` from **My usage** |
| **Static keys on disk?** | **No** (P-256 key + refresh token in OS Keychain / `SecretStorage`; 15m `agy_bt_` in RAM) | **No** | **No** (mTLS cert + `"mtls-workstation-managed"`) | Yes (expiring `sk-...` in `0600` config) |
| **OTLP telemetry** | `http://127.0.0.1:8787/agy-otel` (OTLP-only derived key) | `http://127.0.0.1:8787/agy-otel` (OTLP-only derived key) | Direct `<GATEWAY_URL>/agy-otel` (mTLS) | Direct `<GATEWAY_URL>/agy-otel` (`sk-...`) |
| **Backup & revert** | Auto backup; 1-click IDE revert, OS uninstall, or `agy-connect revert --yes` | IT removes MDM pkg; user runs `agy-connect revert --yes` | IT removes MDM pkg and SCEP profile | Restore saved `config.json` backup |

| Component | macOS | Windows | Linux |
| :--- | :--- | :--- | :--- |
| **User config** (`0600`) | `~/.gemini/config/config.json` | `%USERPROFILE%\.gemini\config\config.json` | `~/.gemini/config/config.json` |
| **Pre-install backup** (`0600`) | `~/.config/antigravity/backups/original-config.json` (+ `metadata.json`) | `%USERPROFILE%\.config\antigravity\backups\original-config.json` (`agy-connect`/IDE) & `%LOCALAPPDATA%\Antigravity\backups\original-config.json` (PS1) | `~/.config/antigravity/backups/original-config.json` (+ `metadata.json`) |
| **Shell / env config** | `~/.config/antigravity/gateway.env` (`0600`, sourced by `~/.zshrc`) | User env vars (`AGY_LLM_GATEWAY_*`, `ANTIGRAVITY_OTEL_*`) | `~/.config/antigravity/gateway.env` (`0600`, sourced by `~/.bashrc`) |
| **Signed desktop pkg** | `/Applications/AgyConnect.app` + `/usr/local/bin/agy-connect` | `%LOCALAPPDATA%\Antigravity\bin\agy-connect.exe` + `HKCU\Software\Classes\agy-connect` | `/usr/bin/agy-connect` + `/usr/share/applications/agy-connect-url-handler.desktop` |
| **MDM binary** | `/usr/local/bin/agy-connect` (`0755`) | `%ProgramFiles%\Antigravity\agy-connect.exe` (`SYSTEM:F`, `Administrators:F`, `Users:RX`) | `/usr/local/bin/agy-connect` (`0755`) |
| **OS Credential Store** | macOS Keychain (`com.antigravity.connect`) or `SecretStorage` | Windows CurrentUser DPAPI (native Win32 syscalls, `%LOCALAPPDATA%\Antigravity\agy-connect\credentials.dpapi`) or `SecretStorage` | `libsecret`, `SecretStorage` (`EncryptedFileStore` fallback `~/.config/antigravity/credentials.enc` `0600` requires `--allow-file-store` / `AGY_ALLOW_FILE_STORE=1`) |
| **Auto-start service** | `~/Library/LaunchAgents/com.antigravity.connect.plist` (or `/Library/LaunchAgents/...` Jamf) | Scheduled Task `AntigravityConnect` (on logon, `PT0S`) | `~/.config/systemd/user/agy-connect.service` (with `service.env` and `MemoryMax=512M`, or `/etc/systemd/user/...` MDM) |
| **Managed extension policy** (`v2.0.0`) | `/Library/Application Support/Antigravity/managed_extension_settings.json` (`root:wheel`, `0644`) | `C:\ProgramData\Antigravity\managed_extension_settings.json` (`*S-1-5-18:F`, `*S-1-5-32-544:F`, `*S-1-5-32-545:R`) | `/etc/antigravity/managed_extension_settings.json` (`root:root`, `0644`) |
| **System MDM config** | `/Library/Application Support/Antigravity/admin_settings.json` (`root:wheel`, `0644`) | `C:\ProgramData\Antigravity\admin_settings.json` (`*S-1-5-18:F`, `*S-1-5-32-544:F`, `*S-1-5-32-545:R`) | `/etc/antigravity/admin_settings.json` (`root:root`, `0644`) |
| **mTLS cert & key** | `/Library/Application Support/Antigravity/certs/client.{pem,key}` | `C:\ProgramData\Antigravity\certs\client.{pem,key}` | `/etc/antigravity/certs/client.{pem,key}` |

### 3. Zero-Terminal Rollout and `agy-connect` CLI

Determine `<SETUP_BASE>` from your deployment: `https://<OFFICIAL_DOWNLOAD_DOMAIN>/agy-broker/setup` (or `/api/v1/setup` without IAP) when `officialDownloadDomain` is set, `https://<GATEWAY_HOST>/agy-broker/setup` when Cloud Run IAP is enabled, or `https://<CONTROL_PLANE_HOST>/api/v1/setup` when IAP is disabled.

#### Option A: AI Enterprise Gateway IDE Extension (`antigravity-gateway.agy-connect`, Default)

Best for Antigravity IDE or VS Code users who want zero terminal commands and no separate binary. See [client/agy-connect-vscode/README.md](../client/agy-connect-vscode/README.md) for settings.

1. Install **AI Enterprise Gateway** (`antigravity-gateway.agy-connect`) from Open VSX, or download `<SETUP_BASE>/extension.vsix` and choose **Extensions → `...` → Install from VSIX...**. Existing legacy `gov-agy.agy-connect` installs auto-prompt for a 1-click upgrade on activation.
2. Sign in to **My usage** (`/me`, calls `POST /api/v1/broker/self-bootstrap`) and click **Connect IDE** to launch `antigravity://antigravity-gateway.agy-connect/enroll?code=...&broker=...&gateway=...&controlPlane=...`. If custom links are blocked, run **AI Enterprise Gateway: Connect with Link or Code** (`agyConnect.connectWithCode`) from the Command Palette.
3. Confirm the broker hostname in the modal prompt (validated against `https://` and `agyConnect.trustedBrokerHosts`).

The extension backs up `config.json`, creates a P-256 keypair inside VS Code `SecretStorage`, starts a loopback proxy on `127.0.0.1:8787` (`agyConnect.localPort`), keeps 15-minute `agy_bt_<jwt>` tokens in RAM, and signs inference and `/agy-otel/*` traffic with DPoP proofs.

**CLI and desktop app outside VS Code:** While VS Code is open, the `agy` CLI and desktop app route through the gateway using the extension's local proxy. That proxy stops when VS Code closes, so install `agy-connect` (Option B below) for standalone CLI and desktop app use when VS Code is closed.

**GitHub Copilot (Chat and CLI):** The same sign-in also adds the team's models to Copilot Chat in VS Code and the Copilot CLI. With Copilot Business or Copilot Enterprise, a GitHub admin must turn on a policy first for VS Code Chat. See [GitHub Copilot](github-copilot.md).

**Claude Code (CLI and editor extensions):** When turned on in **Settings → Workstations → Approved AI tools**, the same sign-in configures `~/.claude/settings.json` on `v2.0.0` clients with no stored API keys. See [Claude Code](claude-code.md).

**OpenAI Codex (CLI, VS Code, and Desktop):** When turned on in **Settings → Workstations → Approved AI tools**, the same sign-in configures `~/.codex/config.toml` over stateless `/v1/responses` on `v2.0.0` clients with no stored API keys. See [OpenAI Codex](codex.md).

**Still seeing native models?** The developer signed in, but Antigravity still lists its built-in models instead of the team's models.

- **Version 1.2.3 or later:** The extension restarts Antigravity by itself after sign-in and sign-out. Other open windows ask first. If the status bar says **Restart Antigravity to load models** or the **AI Enterprise Gateway Usage** view says **Restart to load gateway models**, click it to restart. The Antigravity IDE asks to reload the window instead, and may ask again each time it opens.
- **Version 1.2.2 or older:** Update the extension. Until then, quit VS Code completely and open it again after signing in. Avoid **Reload Window**, which can bring the native models back.
- **Still built-in names after a restart?** The team may have no models enabled. Antigravity then shows built-in names even though the developer is connected. Check **Models** in the Admin Console and enable at least one for the team.

> **`.vsix` security boundary:**
> - **Immune to malicious repo settings:** Security-sensitive extension settings (`defaultBrokerUrl`, `defaultPortalUrl`, `defaultGatewayUrl`, `trustedBrokerHosts`, `localPort`, and telemetry flags) are application-scoped (`"scope": "application"`) and read strictly from user/global config (`globalValue`), ignoring untrusted workspace `.vscode/settings.json` overrides.
> - **Keychain-backed PKCE + DPoP auth:** Device EC P-256 private keys and rotating refresh tokens live in OS Keychain / DPAPI / `libsecret` via VS Code `SecretStorage`; short-lived 15-minute `agy_bt_` tokens stay in RAM only, and loopback requests require a `0600` per-machine `X-AGY-Local-Secret` on `127.0.0.1`.
> - **Voluntary channel vs. mandatory corporate lock-down:** Because users control their own VS Code extensions, the `.vsix` is a self-service onboarding channel (disabling or uninstalling it cleanly restores native config). Starting in `v2.0.0`, the Control Plane serves an **immutable** release `.vsix` (no runtime stamping) and `agyConnect.autoUpdate` defaults to `"notify"` (requiring a build-time pinned Ed25519 key `AGY_UPDATE_SIGNING_PUBLIC_KEY_B64` and `SHA256SUMS.sig` for automatic installation). Organizations requiring host pinning and non-bypassable enforcement push `managed_extension_settings.json` (`agyConnect.requirePinnedHost: true`, `agyConnect.trustedBrokerHosts`) alongside OS MDM `admin_settings.json` (`authControls.disableConsumerLogin: true`, `gateway.enabled: true`, Section 6 below).

#### Remote windows (SSH, WSL, Dev Containers)

Clients on **1.6.0 or newer** share sign-in renewals safely across local and remote windows, so renewing a session in one window does not sign out the other. Install the AI Enterprise Gateway extension on the remote host as well so Antigravity routes through the gateway inside that window. Note that GitHub Copilot extension models are still limited in SSH, WSL, and dev container windows by VS Code (see [GitHub Copilot](github-copilot.md#what-stays-with-github)).

#### Option B: Signed Desktop Installers and Package Managers (`agy-connect://`)

Best for developers using the `agy` CLI, Antigravity Desktop App, Copilot CLI, or multiple IDEs without shell scripts, including standalone CLI and desktop use when VS Code is closed.

1. Install the signed package for your OS:
   - **macOS:** Download `<SETUP_BASE>/package/macos-pkg` (`agy-connect-macos-universal.pkg`) or run `brew install agy-connect`.
   - **Windows (no UAC):** Download `<SETUP_BASE>/package/windows-msi` (`windows-amd64` / `windows-arm64`) or run `winget install Antigravity.AgyConnect` (or your organization's `AGY_WINGET_PACKAGE_ID`).
   - **Linux:** Download `<SETUP_BASE>/package/linux-deb` (`linux-arm64-deb`) or `linux-rpm` (`linux-arm64-rpm`) and install via Software Center, `apt`, or `dnf`.
2. Click **Connect Desktop App** in **My usage** (`/me`, `agy-connect://enroll?...`) and confirm the broker hostname.

`agy-connect enroll-uri` checks HTTPS and compile-time `PinnedBrokerHosts`, backs up `config.json`, saves the P-256 keypair, rotating refresh token, and 32-byte `localSecret` in OS Keychain / DPAPI / `libsecret`, writes `config.json` (`http://127.0.0.1:8787`, `apiKey: "local-broker-managed"`, `X-AGY-Local-Secret`) and `gateway.env` (`ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:8787/agy-otel`), and starts the background service.

#### Option C: Opt-In CLI Scripts (Technical Pilots Only)

Hosted shell scripts return `HTTP 403 PIPE_TO_SHELL_DISABLED` unless `allowPipeToShellInstallers` is enabled in **Distribution & MDM** (the legacy standalone `client/setup/setup_laptop_*` scripts were retired in `v2.0.0` in favor of `agy-connect` and MDM kits):

```bash
# macOS / Linux: hosted (requires allowPipeToShellInstallers = true):
curl -fsSL "<SETUP_BASE>/install.sh" | bash                                       # optional ?code=<BOOTSTRAP_CODE>

# Or install the signed agy-connect v2.0.0 binary/package and enroll directly:
agy-connect login --gateway-url "https://agy-gateway.company.com"
agy-connect service install
```

```powershell
# Windows PowerShell: hosted (requires allowPipeToShellInstallers = true):
irm "<SETUP_BASE>/install.ps1" | iex                                              # optional ?code=<BOOTSTRAP_CODE>
```

| Command | Purpose |
| :--- | :--- |
| `agy-connect enroll-uri "<agy-connect://enroll?...>" [--yes] [--port 8787]` | Validate HTTPS and `PinnedBrokerHosts`, confirm host, back up config, enroll via code, and start proxy. |
| `agy-connect login --gateway-url <URL> [--code <BOOT>] [--port 8787] [--no-browser] [--no-service] [--no-otel]` | Back up config, enroll via PKCE browser approval (`/?mode=approve-device`) or code, save credentials, and start proxy. |
| `agy-connect service <install\|uninstall\|status>` | Manage the OS-native user background service (macOS LaunchAgent, Linux systemd user unit with `MemoryMax=512M`, or non-admin Windows Scheduled Task). |
| `agy-connect print-key --surface <claude-code\|codex\|copilot-cli\|otlp>` | Print a surface-scoped derived key (never the master `X-AGY-Local-Secret`) for a supported CLI tool or OTLP telemetry. |
| `agy-connect serve [--port 8787]` | Run the `127.0.0.1` loopback DPoP proxy in the foreground. |
| `agy-connect status [--json]` | Show proxy health (`/_agy_connect/health`), spend/cap %, cache hit rate, RAM token TTL, device ID, credential backend, backup status, and `agy` path. |
| `agy-connect usage [--once \| --json \| --prompt] [--period today\|month\|14d]` | Launch live usage TUI (`monitor`, `top`), print one-shot summary (`--once`), dump JSON (`--json`), or output a 1-line prompt segment (`--prompt`). |
| `agy-connect wrap [--no-footer] -- <agy args...>` | Run `agy` with exact exit-code passthrough and print a dim 1-line usage footer to `stderr` on TTYs. |
| `agy-connect shell-init <zsh\|bash\|powershell> [--with-prompt]` | Print opt-in shell wrapper code for `agy` without modifying rc files automatically. |
| `agy-connect doctor [--json] [--port 8787]` | Check local proxy reachability, credential store, computer clock skew (`±120s`), `config.json`, and `agy` CLI version. |
| `agy-connect env [--format shell\|jetbrains]` | Print copy-ready env vars (including `X-AGY-Local-Secret` for JetBrains / Zed ACP). |
| `agy-connect logout` | Revoke device on Control Plane and wipe OS Keychain without altering `config.json`. |
| `agy-connect revert --yes` | Revoke device, stop service, clear Keychain, restore original `config.json`, and clean shell profiles. |
| `agy-connect uninstall --yes` | Alias for `revert --yes` that also prints the binary path to delete manually. |
| `agy-connect version` | Print CLI version and `GOOS/GOARCH`. |

### 4. Monitoring Personal Usage in VS Code and Terminal

Both the IDE extension and `agy-connect` reuse your workstation's DPoP session against `GET /agy-broker/me/usage` (strictly scoped to your account; zero prompt/response text stored). Whichever process owns `127.0.0.1:8787` keeps one passive 50-call SSE tap and adaptive poller (`5m` idle down to `30s`, plus `2s` post-call debounce), serving both IDE and CLI from `http://127.0.0.1:8787/_agy_connect/usage` (`X-AGY-Local-Secret`) in `<5ms`.

#### In VS Code / Antigravity IDE

- **Status Bar meter:** Displays `AI $spend/$cap (pct) · tok/s`, shows Daily/Monthly/Team/cache bars on hover, and switches to warning/error colors at 85% and 100%. Adjust density with `agyConnect.statusBarFormat` (`detailed`, `compact`, `minimal`).
- **Activity Bar panel:** Open **AI Enterprise Gateway Usage** (**AI Enterprise Gateway: Open Usage Monitor**) for `Today / Month / 14d` views, 4-segment token anatomy (Uncached Input, Cached Input, Thinking, Output), budget bars with reset countdown, 14-day burn chart, top models/tools, recent calls, enrolled devices, and 1-click **Request Top-Up**.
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

- **IDE Extension:** Click the **AI Enterprise Gateway** item in the status bar (`AI Gateway` or `AI $...`) → **Disconnect & Restore Original Config** (`agyConnect.revert`).
- **Windows MSI:** Uninstall **Antigravity Connect** in **Settings → Apps → Installed apps** (automatically invokes `agy-connect.exe revert --yes` via `RunAgyConnectRevertOnUninstall`).
- **CLI / Package Removal:** Run the revert command for your OS, then restart Antigravity:

```bash
agy-connect revert --yes                             # macOS / Linux CLI (Windows: agy-connect.exe revert --yes)
bash packaging/macos/uninstall.sh                    # Full macOS .pkg removal + revert
sudo apt remove agy-connect                          # Debian/Ubuntu (Fedora/RHEL: sudo dnf remove agy-connect; preremove.sh stops service)
```

If `allowPipeToShellInstallers` is enabled, hosted `curl -fsSL "<SETUP_BASE>/uninstall.sh" | bash` and `irm "<SETUP_BASE>/uninstall.ps1" | iex` also run a full revert.

### 6. Enterprise MDM Kits, Corporate mTLS, and Troubleshooting

Download BU/Team-scoped bundles from **Distribution & MDM** (`GET /api/v1/ops/mdm-bundle/:os?mode=broker|mtls|direct_paygo[&buId=...&teamId=...]`) or build from `client/mdm/`. Every kit enforces strict OS permissions on `admin_settings.json`, sets `authControls.disableConsumerLogin: true`, and never embeds personal keys.

#### Jamf Pro (`client/mdm/jamf/`)

Build a signed universal `.pkg` on macOS (use `--stage-only` on Linux CI or `--binary ./dist/agy-connect-darwin-universal` offline), notarize/staple (`xcrun notarytool submit ... --wait && xcrun stapler staple ...`), and deploy via a Jamf `Once per computer` policy:

```bash
bash client/mdm/jamf/build_macos_pkg.sh --gateway-url "https://agy-gateway.company.com" --mode broker --version "2.0.0" --sign "Developer ID Installer: Example Corp (TEAMID1234)"
bash client/mdm/jamf/build_macos_pkg.sh --gateway-url "https://agy-gateway.company.com" --mode mtls --ca-cert ./certs/corp-root-ca.pem --version "2.0.0" --sign "Developer ID Installer: Example Corp (TEAMID1234)"
```

Broker mode installs `/usr/local/bin/agy-connect`, `/Library/LaunchAgents/com.antigravity.connect.plist`, and `/Library/Application Support/Antigravity/admin_settings.json`. Expose a Jamf Self Service action running as console user (`sudo -u "$(stat -f%Su /dev/console)" /usr/local/bin/agy-connect login --gateway-url "https://agy-gateway.company.com"`). See [client/mdm/jamf/README.md](../client/mdm/jamf/README.md).

#### Microsoft Intune and SCEP PEM Bridge (`client/mdm/intune/`)

Package with `IntuneWinAppUtil.exe -c .\client\mdm\intune -s install_antigravity_intune.ps1 -o .\dist\intune` (see [client/mdm/intune/README.md](../client/mdm/intune/README.md)):

- **Broker Mode:** Deploy in `System` context with `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install_antigravity_intune.ps1 -Mode broker -GatewayUrl "https://agy-gateway.company.com" -Version "2.0.0"`, uninstall `-Uninstall`, and 64-bit custom detection script `detect_antigravity_intune.ps1`. Users run `agy-connect.exe login --gateway-url "https://agy-gateway.company.com"` once without admin elevation (and can manage the scheduled task via `agy-connect.exe service install|uninstall|status`).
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

Terraform provisions a GCP Certificate Manager `TrustConfig` + `ServerTlsPolicy` (`REJECT_INVALID`), restricts Cloud Run Gateway ingress to `INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER`, and shares `X-AGY-LB-Edge-Secret` (`agy-mtls-edge-secret-<env>`) with `gateway/custom_auth.py`. For a quick pilot before connecting corporate PKI, generate test certs and install on one laptop, then click **Close Phase 1 & Revoke Keys** in **Workstation Access**:

```bash
bash scripts/generate-dev-mtls-cert.sh --email "alice@company.com" --out-dir "./certs/pilot-mtls"
# Then install the mTLS kit via client/mdm/ (Jamf, Intune, or Linux install_antigravity_linux.sh --mode mtls)
```

#### Temporary Phase 1 Static Keys (POC Only)

Keep **Allow static virtual keys** enabled in **Settings → Workstations** for a 15-minute POC. Sign in to **My usage**, mint an expiring `sk-...` key (`7`, `14`, `30`, `60`, or `90` days via `POST /api/v1/portal/keys/issue`), save the downloaded `config.json` to `~/.gemini/config/config.json` (`chmod 600`), and test (`agy models && agy --model gemini-4-hydrogen -p "What is 2 + 2? Answer with only the digit 4."`). Remove the `gateway` block or restore your backup copy afterward, and disable Phase 1 static keys before GA.

#### Client Surface Precedence, Permissions, and Troubleshooting

Antigravity merges config field-by-field in strict order: **(1) OS MDM `admin_settings.json`** (highest) → **(2) `AGY_LLM_GATEWAY_*` env vars** → **(3) `~/.gemini/config/config.json`** (lowest).

- **App, `agy` CLI, VS Code, Visual Studio:** Read `~/.gemini/config/config.json` and MDM `admin_settings.json` natively, including from Dock / Start Menu launches.
- **JetBrains & Zed (ACP `>= 1.3.0`):** Ignore user `config.json` and require `"wireProtocol": "genai"`. Deploy MDM `admin_settings.json` or paste `agy-connect env --format jetbrains` output (including `AGY_LLM_GATEWAY_HEADERS=X-AGY-Local-Secret:<secret>`) into **Settings → Tools → AI / ACP Agents → Antigravity → Environment Variables**.
- **`admin_settings.json` permissions:** Antigravity skips `admin_settings.json` if permissions are `0600` or writable by non-admins. Always set `sudo install -m 0644` (Unix) or `icacls ... /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)" "Users:(R)"` (Windows), and omit `caCertPath` on public HTTPS endpoints.
- **App prompts for "Continue with Google Cloud" or "Select Billing Model":** Antigravity did not find `gateway.url`. Run `agy-connect doctor`, verify `config.json` has `"gateway": { "enabled": true, "url": "..." }` and MDM mode is `0644` / `Users:(R)`, then restart the app.
- **Legacy Python helper (`client/loopback_helper/`) and `client/setup/setup_laptop_*`:** Retired and removed in `v2.0.0`. Migrate any remaining pilot workstation to `agy-connect` (`v2.0.0`), `agy-connect.vsix`, or `client/mdm/`.

### 7. Real-OS Verification Matrix

Every change touching `client/`, `packaging/`, `apps/api/src/routes/setup.ts`, `gateway/`, or release workflows runs end-to-end on real operating systems in `.github/workflows/distribution-e2e.yml` (and `.github/workflows/release-client.yml` gates artifact uploads with native install/uninstall smoke tests):

| Target OS & Runner | Real Install, Enroll, Coexistence & Revert Coverage |
| :--- | :--- |
| **Debian / Ubuntu (`ubuntu-latest`)** | Real `sudo dpkg -i` → `agy-connect enroll-uri` → DPoP inference → `status`/`doctor`/`usage` → `sudo dpkg -r` exact `config.json` restore; `install_antigravity_linux.sh` (`broker` + MDM systemd coexistence + `mtls` `0600` key + `--uninstall`); `ansible-playbook` (`broker` x2 `changed=0` idempotency + `mtls`); all 3 server-generated Linux MDM bundles; hosted `install.sh` + post-delete `uninstall.sh` fallback; `.vsix` + `uninstallHook.js`. |
| **RHEL / Rocky Linux 9 (`rockylinux:9` container)** | Real `rpm -Kv`, `rpm -qpi`, `rpm -qpl`, `rpm -ivh`, `/usr/bin/agy-connect version`, and `rpm -e` (with `preremove.sh` restore) for **both** the zero-dependency Node RPM v4 builder (`packaging/linux/build_linux_pkgs.mjs`) and `nfpm`. |
| **macOS (`macos-latest`, stock Bash 3.2)** | Universal `arm64` + `x86_64` `.pkg` build (`osacompile` + `lipo` + `pkgbuild` + `productbuild`), `plutil -lint`, `sudo installer -pkg ... -target /`, `agy-connect enroll-uri`, `uninstall-agy-connect.sh` restore; Jamf `.pkg` (`broker` + `mtls`) with verified MDM LaunchAgent coexistence (no duplicate user plist); all 3 server-generated macOS MDM bundles; stock `/bin/bash` 3.2 hosted `install.sh`/`uninstall.sh`; Homebrew formula syntax check. |
| **Windows (`windows-latest`)** | WiX v4 `x64` + `arm64` `.msi` build, `msiexec /i /qn`, HKCU `agy-connect://` protocol check, real Windows CurrentUser DPAPI enroll + `doctor`, `msiexec /x /qn` (`RunAgyConnectRevertOnUninstall` exact restore); Intune `install_antigravity_intune.ps1` + language-neutral SID `icacls` (`*S-1-5-18`, `*S-1-5-32-544`, `*S-1-5-32-545`) + `detect_antigravity_intune.ps1` + real non-admin standard Windows user execution and login coexistence; real Windows Certificate Store SCEP cert export (`-ExportScepCert`) + `-Uninstall`; all 3 server-generated Windows MDM bundles; hosted `install.ps1`/`uninstall.ps1`; Winget YAML check. |

You can run the same live verification against any deployed gateway and control plane:

```bash
bash scripts/dist-tests/test_live_distribution.sh --gateway-url "https://agy-gateway.company.com"
```

**What still requires customer infrastructure during pilot:** Apple Developer ID notarization (unmanaged personal Macs; Jamf MDM bypasses Gatekeeper), Windows Authenticode / Azure Trusted Signing reputation (unmanaged personal PCs; Intune SYSTEM install bypasses SmartScreen), live Jamf Pro / Microsoft Intune cloud console delivery, and interactive desktop IDE GUI clicks on the `.vsix` sidebar.

## Related Guides

- [Getting Started](getting-started.md): Day-0 deployment and smoke verification.
- [GitHub Copilot](github-copilot.md): Setup for VS Code Chat and the Copilot CLI, what stays with GitHub, and fixes.
- [Claude Code](claude-code.md): Setup for Claude Code CLI and editor extensions, always-on terminal agent, security boundary, and fixes.
- [OpenAI Codex](codex.md): Setup for Codex CLI, VS Code, and Desktop, stateless Responses API, MDM policy templates, security boundary, and fixes.
- [Citizen and Public-Sector Programs](citizen-programs.md): ThaID OIDC, Partner Portal handoff, distribution guardrails, and cohort lifecycles.
- [Day-2 Operations](operations.md): Instant device revocation, key rotation, model ops, and troubleshooting.
- [Infrastructure and Security](infrastructure.md): Architecture, threat model, IAP relay, signed release pipeline, and Terraform modules.
- [Customer Handoff and APAC Replication](customer-handoff.md): PAYG vs. WIF FAQ, APAC residency, monthly costs, and IT checklist.
