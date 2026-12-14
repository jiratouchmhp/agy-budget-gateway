# Admin Onboarding Guide

Day-0 and Day-1 setup guide for platform administrators (`org_admin`) bringing a newly deployed Antigravity Enterprise Budget Gateway online. Production deployments default to `SEED_MODE=bootstrap`, which initializes a declarative starter hierarchy with `$0` mock spend and zero synthetic users, alerts, or audit rows.

---

## 1. Day-0: Choose and Customize a Starter Bootstrap Template

Before running `infra/scripts/deploy.sh` or `terraform apply`, choose one of the starter templates under `config/` to pre-populate your organization hierarchy, default budget limits, IdP provider configuration, and group-to-role mappings:

| Template File | Auth Mode (`--auth-mode`) | Active Provider (`idp.activeProvider`) | Intended Use |
| :--- | :--- | :--- | :--- |
| [`config/starter-bootstrap.gcp-identity.example.json`](../config/starter-bootstrap.gcp-identity.example.json) | `gcp_identity` | `gcp_cloud_identity` | Google Workspace / Cloud Identity with Cloud Run IAP and live Cloud Identity Groups API sync |
| [`config/starter-bootstrap.entra-id.example.json`](../config/starter-bootstrap.entra-id.example.json) | `oidc_sso` | `entra_id` | Microsoft Entra ID OIDC Auth Code + PKCE with live Microsoft Graph group/user sync |
| [`config/starter-bootstrap.oidc.example.json`](../config/starter-bootstrap.oidc.example.json) | `oidc_sso` | `generic_oidc` | Okta, Ping Identity, Keycloak, or any standards-compliant OIDC provider using `groups` token claims |
| [`config/starter-bootstrap.standalone.example.json`](../config/starter-bootstrap.standalone.example.json) | `local_pilot` | `standalone_local` | No-IdP standalone local authentication with email/password accounts and optional self-registration |
| [`config/starter-bootstrap.json`](../config/starter-bootstrap.json) | Any | *(inherited from `IDP_PROVIDER` / `AUTH_MODE`)* | Neutral default template used when `--bootstrap-config` is omitted |

Copy the matching example outside of Git tracking (or edit a dedicated local file) and pass it via `--bootstrap-config <PATH>` to `infra/scripts/deploy.sh`, or set `bootstrap_config_file` / `bootstrap_config_json` in `infra/terraform/terraform.tfvars`:

```bash
cp config/starter-bootstrap.gcp-identity.example.json /tmp/bootstrap-prod.json
```

### Supported Starter JSON Sections

Every starter file is validated against `BootstrapConfigSchema` (`packages/shared/src/schemas.ts`) on startup:

- **`organization`:** Sets `orgId`, `name`, optional `costCenter`, and `monthlyUsdLimit`.
- **`businessUnits[]`:** One or more Business Units (`buId`, `name`, optional `costCenter`, optional `buAdminEmail`, `monthlyUsdLimit`), each containing at least one team (`teamId`, `name`, optional `managerEmail`, `monthlyUsdLimit`). Placeholder `admin@example.com` manager emails are replaced with `BOOTSTRAP_ADMIN_EMAIL` (`admin_user_email`) when set.
- **`defaultUserPolicy`:** Default per-user caps and monotonic thresholds (`monthlyUsdLimit`, `dailyUsdLimit`, `alertPct1`, `alertPct2`, `downgradePct`, `hardStopPct` where `alertPct1 <= alertPct2 <= downgradePct <= hardStopPct`). Applied to starter scopes, bootstrapped admins, and users provisioned via OIDC SSO or directory sync.
- **`idp`:** Optional Day-1 identity defaults merged with environment variables:
  - `activeProvider`: `"gcp_cloud_identity"`, `"entra_id"`, `"generic_oidc"`, `"standalone_local"` (or legacy `"self_serve"`).
  - Google Cloud Identity fields: `gcpDomain`, `gcpCustomerId` (`C0xxxxxxx`), `gcpClientId`.
  - Microsoft Entra ID fields: `entraTenantId`, `entraClientId`, `entraIssuerUrl`.
  - Generic OIDC fields: `oidcIssuerUrl`, `oidcClientId`, `oidcGroupsClaim` (default `"groups"`).
  - Access policy fields: `unmappedUserPolicy` (`"deny"` or `"jit_default_team"`), `defaultTeamId`, `allowLocalSelfRegistration` (`true` or `false`), `autoOffboardEnabled` (`true` or `false`).
- **`roleMappings[]`:** Optional array of starter IdP group-to-team/role rules (`idpProvider`, `idpGroupId`, `idpGroupName`, `teamId`, `assignedRole`, `priority` `1-1000` where lowest integer wins).
- **`initialAdmins[]`:** Optional array of pre-provisioned platform users (`email`, optional `displayName`, optional `teamId`, `role` defaulting to `org_admin`, `monthlyUsdLimit` defaulting to `200`, `dailyUsdLimit` defaulting to `defaultUserPolicy.dailyUsdLimit`).

### What `SEED_MODE=bootstrap` Initializes

On first boot (when `organizations` is empty), `bootstrapProductionData` (`apps/api/src/db/bootstrap.ts`) idempotently provisions:
- The 11-model latest-generation Vertex AI catalog: 4 first-party **Gemini 4** models (`gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`) enabled by default with `gemini-4-hydrogen` as the 90% downgrade floor, plus 7 latest 3P partner models (`claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5`, `claude-fable-5-2`, `gpt-6.2-sol`, `gpt-6.3-astra`, `grok-4.7`) pre-loaded with December 2026 pricing and disabled until enabled in Vertex AI Model Garden and toggled on. On every bootstrap startup, deprecated built-in legacy rows (`gemini-2.5-*`, `gemini-3.1-*`, `gemini-3.8-flash`, `gpt-6-2-astra`) are pruned automatically while preserving custom admin-added models, and legacy policy downgrade maps migrate to `gemini-4-hydrogen`.
- Clean `ops_settings` and `idp_config` aligned to `AUTH_MODE`, `IDP_PROVIDER`, `GCP_DIRECTORY_CUSTOMER_ID`, `GATEWAY_PUBLIC_HOST`, `CONTROL_PLANE_HOST`, and optional `BQ_BILLING_EXPORT_TABLE`, synced live to Memorystore Redis alongside model pricing and Ops Guardrails.
- Starter Organization, Business Units, Teams, and Redis-synced budget policies.
- Any `roleMappings` declared in the bootstrap file (deduplicated by `idpProvider:idpGroupId`).
- Active `org_admin` accounts for `initialAdmins` plus `BOOTSTRAP_ADMIN_EMAIL` (`admin_user_email`), hashing `BOOTSTRAP_ADMIN_PASSWORD` with `scrypt` only when a password hash is not already present.
- `onboarding_state` with `completed: false` and `currentStep: 1`.
- Zero mock developers, zero mock spend, zero mock FinOps/SOC rows, zero mock alerts, and zero mock top-ups.

---

## 2. Day-0 Prerequisite IdP Grants for Live Directory Sync

Complete the external IdP prerequisite matching your chosen topology before running Step 1 and Step 4 of the Setup Wizard.

### A. Google Cloud Identity (`gcp_cloud_identity`)

`IdpDirectorySyncService` (`apps/api/src/services/idpDirectorySync.ts`) authenticates to `https://cloudidentity.googleapis.com/v1` keylessly using GCE Metadata Server OAuth2 tokens scoped to `https://www.googleapis.com/auth/cloud-identity.groups.readonly` — no service account JSON keys are created or stored.

1. Confirm `cloudidentity.googleapis.com` is enabled in `<PROJECT_ID>` (enabled automatically by `infra/scripts/bootstrap_gcp.sh`).
2. Look up your Google Workspace / Cloud Identity directory customer ID (`C0xxxxxxx`):
   ```bash
   gcloud organizations list --format='value(owner.directoryCustomerId)'
   ```
   Pass it during deployment via `--gcp-customer-id C0xxxxxxx` (auto-detected by `deploy.sh` when `--auth-mode gcp_identity` and omitted) or enter it in Setup Wizard Step 1 (`gcpCustomerId`).
3. Retrieve the Control Plane service account email from Terraform outputs:
   ```bash
   terraform -chdir=infra/terraform output -raw control_plane_sa_email
   # Format: agy-control-plane-sa-<env>@<project>.iam.gserviceaccount.com
   ```
4. Assign the **Groups Reader** admin role in Google Admin Console:
   - Open `https://admin.google.com`.
   - Navigate to **Account** -> **Admin roles** -> **Groups Reader**.
   - Click **Assign admin** -> **Assign service accounts**.
   - Add `agy-control-plane-sa-<env>@<project>.iam.gserviceaccount.com` and click **Assign Role**.

> **Note:** Cloud Run IAP sign-in and Steps 1–3 of the wizard work immediately even before **Groups Reader** propagates. Until propagation completes, group discovery and directory sync report `syncMode: "jit_claims_only"` along with an `actionRequired` banner naming the exact service account email.

### B. Microsoft Entra ID (`entra_id`)

Browser SSO uses OIDC Authorization Code + PKCE (`S256`), and live directory sync queries Microsoft Graph (`https://graph.microsoft.com/v1.0`) via OAuth2 `client_credentials`.

1. In the **Microsoft Entra admin center**, open **Identity** -> **Applications** -> **App registrations** -> **New registration**.
2. Set the Web **Redirect URI** to the exact Control Plane callback path:
   ```text
   https://<control-plane>/api/v1/auth/oidc/callback
   ```
   *(Replace `<control-plane>` with `admin_console_url` from Terraform output, e.g., `https://agy-control-plane-<env>-<project-number>.<region>.run.app` or your custom corporate hostname.)*
3. Under **Token configuration**, add an optional **Groups claim** (`Security groups` or `Groups assigned to the application`) for ID tokens so JIT group claims are available on sign-in.
4. Under **API permissions**, add the following **Microsoft Graph Application permissions** and click **Grant admin consent**:
   - `GroupMember.Read.All`
   - `User.Read.All`
5. Under **Certificates & secrets**, create a new client secret and write its value directly to Secret Manager (never commit it to `terraform.tfvars` or Git):
   ```bash
   printf '%s' '<YOUR_ENTRA_CLIENT_SECRET>' | \
     gcloud secrets versions add "agy-oidc-client-secret-<ENV>" \
       --data-file=- \
       --project="<PROJECT_ID>" \
       --quiet
   ```
   Both `agy-control-plane-<env>` and `agy-idp-directory-sync-job-<env>` mount `agy-oidc-client-secret-<env>` (`latest`) as `OIDC_CLIENT_SECRET`.
6. Record the **Directory (tenant) ID** (`entraTenantId`) and **Application (client) ID** (`entraClientId`). For `roleMappings`, use Entra **Group Object IDs (GUIDs)** as `idpGroupId`.

### C. Generic OIDC (Okta / Ping Identity / Keycloak — `generic_oidc`)

1. Create a Web / OIDC Authorization Code application in your corporate IdP with PKCE (`S256`) enabled.
2. Register the exact **Redirect URI**:
   ```text
   https://<control-plane>/api/v1/auth/oidc/callback
   ```
3. Configure a groups claim in the ID token (or `/userinfo` response) matching `oidcGroupsClaim` (default `"groups"`). During sign-in, `/api/v1/auth/oidc/start` requests scopes `openid email profile groups`.
4. Populate `agy-oidc-client-secret-<env>` in Secret Manager for confidential OIDC clients:
   ```bash
   printf '%s' '<YOUR_OIDC_CLIENT_SECRET>' | \
     gcloud secrets versions add "agy-oidc-client-secret-<ENV>" \
       --data-file=- \
       --project="<PROJECT_ID>" \
       --quiet
   ```
5. Record the HTTPS **Issuer URL** (`oidcIssuerUrl`, e.g., `https://<org>.okta.com/oauth2/default`) and **Client ID** (`oidcClientId`). Because Generic OIDC does not define a standard directory listing endpoint, `discoverGroups` and scheduled sync operate in `jit_claims_only` mode: group memberships are reconciled live on every SSO login, while the 15-minute scheduler continues to enforce key revocation for suspended or offboarded accounts.

### D. No-IdP Standalone Local (`standalone_local` / `local_pilot`)

No external IdP registration or secret update is required. `infra/scripts/bootstrap_gcp.sh` automatically seeds `agy-session-secret-<env>`, `agy-bootstrap-admin-password-<env>`, and (when `--require-invite-code` is enabled) `agy-self-serve-invite-code-<env>`.

---

## 3. Day-1 Sign-In and Bootstrap Admin Handoff

Open `admin_console_url` (printed at the end of `infra/scripts/deploy.sh`, or fetch it with `terraform -chdir=infra/terraform output -raw admin_console_url`).

### Topology A: `--auth-mode gcp_identity` (Zero Temporary Password)

1. Confirm your account is listed in `--iap-members` (`iap_access_members`) and matches `admin_user_email`.
2. Open `admin_console_url` in Chrome signed into your corporate Google account.
3. Cloud Run IAP verifies your identity directly with zero password prompt and injects verified `X-Goog-Authenticated-User-Email` and `X-Goog-Authenticated-User-Id` headers. The Control Plane matches your bootstrapped `org_admin` record and opens Step 1 of the Setup Wizard.

### Topology B: `--auth-mode oidc_sso` (One-Time Setup Admin Retired on Step 4)

1. Retrieve the randomly generated Day-0 setup admin password from Secret Manager (never printed during deployment):
   ```bash
   gcloud secrets versions access latest \
     --secret="agy-bootstrap-admin-password-<ENV>" \
     --project="<PROJECT_ID>"
   ```
2. Open `admin_console_url`, sign in to the Day-0 Setup Gate using `ADMIN_USER_EMAIL` and the retrieved password (`POST /api/v1/auth/login`), and receive an HS256-signed `agy_session` cookie (12h TTL).
3. Complete Steps 1–4 of the Setup Wizard. On Step 4, check **Retire Bootstrap Admin** (`retireBootstrapAdmin: true` in `POST /api/v1/onboarding/complete`) so `idp_config.bootstrapAdminRetired` becomes `true` and local password login is permanently disabled (`HTTP 403` `BOOTSTRAP_ADMIN_RETIRED`).

### Topology C: `--auth-mode local_pilot` (Standalone Local Admin)

1. Retrieve the initial admin password from Secret Manager:
   ```bash
   gcloud secrets versions access latest \
     --secret="agy-bootstrap-admin-password-<ENV>" \
     --project="<PROJECT_ID>"
   ```
2. Open `admin_console_url` and sign in with `ADMIN_USER_EMAIL` and the retrieved password (`POST /api/v1/auth/login`).
3. Complete Steps 1–4 and optionally rotate to a permanent local admin password (`newAdminPassword`, minimum 10 characters) when activating the platform on Step 4.

---

## 4. 4-Step First-Time Admin Onboarding Wizard

When `onboarding_state.completed` is `false`, `org_admin` users are directed to the 4-Step Setup Wizard (`/api/v1/onboarding/*`). Non-admin users receive only `{ "completed": boolean }` from `GET /api/v1/onboarding/status` and receive `HTTP 403` (`FORBIDDEN_ROLE`) on all onboarding write routes.

### Step 1: Connect Customer IdP (or No-IdP Standalone) & Discover Live Groups

Endpoints: `POST /api/v1/onboarding/test-idp`, `POST /api/v1/onboarding/idp`

1. Select `activeProvider` and verify provider settings:
   - **`gcp_cloud_identity`:** `gcpDomain` (Google Workspace domain), `gcpCustomerId` (`C0xxxxxxx`), and optional `gcpClientId` (required only if using browser OIDC OAuth2 instead of Cloud Run IAP).
   - **`entra_id`:** `entraTenantId`, `entraClientId`, optional `entraIssuerUrl` (auto-derived as `https://login.microsoftonline.com/<entraTenantId>/v2.0` if omitted), and `oidcGroupsClaim` (default `"groups"`).
   - **`generic_oidc`:** `oidcIssuerUrl`, `oidcClientId`, and `oidcGroupsClaim` (default `"groups"`).
   - **`standalone_local`:** Local session authentication only; toggle `allowLocalSelfRegistration` (`true` to allow developers to register at `/api/v1/auth/register`, or `false` for admin-only provisioning).
2. Run **Test Connection & Discover Groups** (`POST /api/v1/onboarding/test-idp`):
   - For external IdPs, the backend runs OIDC discovery and live directory group discovery in parallel:
     - Validates `<issuer>/.well-known/openid-configuration` through the SSRF guard (`isSafeHttpsIssuerUrl`, rejecting `http://`, localhost, RFC1918, link-local, `.internal`, and metadata URLs) and checks for an HTTPS `jwks_uri`.
     - Calls `IdpDirectorySyncService.discoverGroups` (Cloud Identity `GET /v1/groups?parent=customers/<customerId>` for Google, or Microsoft Graph `GET /v1.0/groups` for Entra ID) and returns `discoveredGroups`, `directorySyncMode` (`directory_api_live`, `jit_claims_only`, or `standalone_local`), `directorySyncMessage`, and `controlPlaneServiceAccountEmail`.
   - For `standalone_local`, verifies `SESSION_SECRET` is configured and at least 16 characters long.
3. Review directory sync settings (`syncIntervalMinutes`, default `15`, and `autoOffboardEnabled`, default `true`) and save Step 1 (`POST /api/v1/onboarding/idp`). Advances `currentStep` to `2`.

### Step 2: Organization, Teams & Billing Guardrails

Endpoints: `POST /api/v1/onboarding/test-billing`, `POST /api/v1/onboarding/billing`

Defining teams before mapping IdP groups guarantees every target team exists when you configure Step 3.

1. Review and update your Organization (`orgName`, `orgCostCenter`, `orgMonthlyUsdLimit`), Business Units (`businessUnits[]`), and existing Teams (`teams[]`).
2. Add any additional teams inline via `newTeams[]` (`buId`, optional slug `teamId`, `name`, optional `managerEmail`, `monthlyUsdLimit`) so all departments are ready for group mapping in Step 3.
3. Set progressive monthly thresholds (defaults: `alertPct1: 70`, `alertPct2: 85`, `downgradePct: 90`, `hardStopPct: 100`). Values must satisfy `alertPct1 <= alertPct2 <= downgradePct <= hardStopPct`.
4. **(Optional) Connect BigQuery Cloud Billing Export:**
   - Enter your Standard Cloud Billing Export table FQN (`<BILLING_PROJECT>.<DATASET>.gcp_billing_export_v1_<ACCOUNT_ID>`).
   - Run **Test Billing Access** (`POST /api/v1/onboarding/test-billing`), which validates the FQN format and executes `SELECT 1 AS ok FROM <table> LIMIT 1` as `agy-control-plane-sa-<env>`.
   - If the billing export lives in a separate GCP project, grant `roles/bigquery.dataViewer` on that billing dataset to `serviceAccount:agy-control-plane-sa-<env>@<PROJECT_ID>.iam.gserviceaccount.com`.
   - Leave blank if not ready; Overview reconciliation reports `NOT_CONFIGURED` with `null` billed USD values rather than fabricated estimates.
5. Save Step 2 (`POST /api/v1/onboarding/billing`). All updated and newly created Org, BU, and Team policies synchronize immediately into Memorystore Redis (`agy:policy:*`). Advances `currentStep` to `3`.

### Step 3: Role Authentication & IdP Group Mapping (+ Unmapped User Policy)

Endpoint: `POST /api/v1/onboarding/role-mappings`

1. Map discovered (or manually entered) IdP groups (`idpProvider`, `idpGroupId`, `idpGroupName`) to an internal `teamId` (which implies `orgId` and `buId`), an `assignedRole`, and an integer `priority` (`1–1000`). When a user belongs to multiple mapped groups, the **lowest integer priority** wins (for example, `priority: 10` for `org_admin` overrides `priority: 40` for `developer`).
2. Choose `replaceExisting: true` to atomically replace prior rules inside a PostgreSQL transaction, or `false` to upsert incrementally.
3. Configure the **Unmapped User Policy** (`unmappedUserPolicy`) and optional `defaultTeamId` for users who authenticate through your IdP (IAP or OIDC SSO) but do not belong to any mapped group:
   - **`deny` (Strict Deny — recommended default for production):** Rejects unmapped users on sign-in (`HTTP 403` `UNMAPPED_IDP_GROUP` in IAP mode; redirects with `?auth_error=unmapped_group` in OIDC SSO mode). Users must be added to a mapped corporate IdP group before accessing the Developer Portal or minting keys.
   - **`jit_default_team` (JIT Default Team):** Auto-provisions unmapped authenticated users as `developer` in `defaultTeamId` (or enables self-enrollment into an active team in IAP mode) with the default user budget policy (`$100/month`, `$25/day`). Useful during open pilots.
4. Save Step 3 (`POST /api/v1/onboarding/role-mappings`). Advances `currentStep` to `4`.

#### Platform RBAC Matrix

| Role | Label | Overview | Hierarchy CRUD | Budgets | Approve Top-Ups | Models & Ops | Identity & Onboarding Wizard | FinOps Logs | SOC Prompt Audit | Dev Portal |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `org_admin` | Org Admin | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| `bu_admin` | BU Admin | Yes | Yes | Yes | Yes | Yes | No* | Yes | Yes | Yes |
| `team_manager` | Team Manager | Yes | No | Yes | Yes | No | No | Yes | No | Yes |
| `finops_viewer` | FinOps Viewer | Yes | No | No | No | No | No | Yes | No | Yes |
| `developer` | Developer | No | No | No | No | No | No | No | No | Yes |

\* `bu_admin` can manage day-to-day identity sync, group discovery, group mappings, and user key revocation (`/api/v1/identity*`), while the First-Time Admin Onboarding Wizard (`/api/v1/onboarding/*` mutations and full `/status`) is restricted strictly to `org_admin`. `finops_viewer` also holds permission to acknowledge budget alerts (`POST /api/v1/logs/alerts/:alertId/ack`) while never seeing prompt or response bodies.

### Step 4: Live IdP User Sync, Temporary Bootstrap Admin Retirement & Platform Activation

Endpoints: `POST /api/v1/onboarding/sync-idp-users`, `POST /api/v1/onboarding/users`, `POST /api/v1/onboarding/complete`

1. **Pull Live IdP Users (`POST /api/v1/onboarding/sync-idp-users`):**
   - For `gcp_cloud_identity` (with **Groups Reader**) and `entra_id` (with Graph consent), click **Sync IdP Users Now** to query every mapped group live, create active accounts in their mapped BU/Team/Role, assign default personal budget policies synced to Redis, and display the refreshed user roster (`hierarchySummary`) alongside `syncResult` (`syncMode`, `groupsDiscovered`, `usersCreated`, `usersUpdated`, `usersOffboarded`, `keysRevoked`).
   - For `generic_oidc` (`jit_claims_only`), users are auto-provisioned on their first OIDC SSO login based on Step 3 group mappings and `unmappedUserPolicy`.
2. **Manual / Standalone User Provisioning (`POST /api/v1/onboarding/users`):**
   - In `standalone_local` mode (or to pre-create exception accounts), bulk-add or update up to 100 users (`email`, `displayName`, `teamId`, `role`, `monthlyUsdLimit`, `dailyUsdLimit`, and optional `tempPassword` >= 10 chars hashed with `scrypt`). Personal budget policies push to Redis immediately.
3. **Bootstrap Admin Handoff & Platform Activation (`POST /api/v1/onboarding/complete`):**
   - **External IdP (`oidc_sso`):** Verify that at least one corporate SSO `org_admin` account exists (from Step 4 sync or Step 3 `org_admin` group mapping), then enable `retireBootstrapAdmin: true` so `idp_config.bootstrapAdminRetired` is set to `true`. Local password sign-in (`POST /api/v1/auth/login`) is permanently blocked afterward (`HTTP 403` `BOOTSTRAP_ADMIN_RETIRED`).
   - **Google IAP (`gcp_identity`):** Password login is already disabled by `AUTH_MODE=gcp_identity`; completing onboarding activates the console directly.
   - **Standalone Local (`local_pilot`):** Optionally pass `newAdminPassword` (minimum 10 characters) to rotate away from the initial Secret Manager bootstrap password.
4. **Verify Live Model Connectivity & Telemetry:**
   - Open **Model Catalog & Pricing** and run a test prompt against `gemini-4-hydrogen` in the **Live LLM Test Console** (`POST /api/v1/models/gemini-4-hydrogen/test`). Confirm `executionMode: "live_gateway"` returns a real Vertex AI `responseText`, `modelArmorVerdict`, and token `usage` without installing a workstation CLI.
   - Any pricing edits, downgrade target updates, or **Operations & Guardrails** changes (`autoDowngradeEnabled`, `modelArmorMode`, `failClosedOnRedisError`) propagate live to Memorystore Redis for immediate gateway enforcement.
   - Open **Observability & Audit** and select a live FinOps or SOC row to inspect its BigQuery telemetry (`source: "bigquery"`) and open the `cloudTraceUrl` deep link in Google Cloud Trace Explorer.
5. **Distribute Developer Rollout Links** (see [Developer Onboarding Guide](developer-onboarding.md)):
   - **Admin Console & Developer Portal URL** (`admin_console_url`) and **Gateway Endpoint URL** (`gateway_endpoint_url`).
   - **Local Registration Invite Code** (only when `--auth-mode local_pilot --require-invite-code` is enabled):
     ```bash
     gcloud secrets versions access latest \
       --secret="agy-self-serve-invite-code-<ENV>" \
       --project="<PROJECT_ID>"
     ```
   - **Workstation Setup Scripts:** [`client/setup/setup_laptop_unix.sh`](../client/setup/setup_laptop_unix.sh) (macOS/Linux), [`client/setup/setup_laptop_windows.ps1`](../client/setup/setup_laptop_windows.ps1) (Windows PowerShell), or dynamic MDM JSON from `GET /api/v1/ops/mdm-config/phase1` and `/phase2`.

---

## 5. Re-Opening the Wizard or Cleanly Resetting a Staging Database

### Re-Opening the Wizard Without Data Loss

Any `org_admin` can re-open the 4-Step Setup Wizard from **Operations & Guardrails** or via `POST /api/v1/onboarding/reset`:

```bash
curl -X POST "${CONTROL_PLANE_URL}/api/v1/onboarding/reset" \
  -H "Authorization: Bearer <OIDC_OR_IAP_TOKEN>"
```

*(In `oidc_sso` or `local_pilot` session modes, pass `-b cookies.txt` instead of a Bearer header.)*

This resets only `onboarding_state` (`completed: false`, `currentStep: 1`, `stepsCompleted: {}`) while preserving all organizations, business units, teams, users, group mappings, budget policies, and issued keys.

### Clean Database Reset via `agy-bootstrap-reset-job-<env>`

Terraform provisions an on-demand Cloud Run v2 Job named `agy-bootstrap-reset-job-<env>` (`apps/api/src/bootstrapResetJob.ts`) to purge legacy `SEED_MODE=demo` rows, un-retire a locked-out staging bootstrap admin, or reset a pilot environment cleanly back to your declarative starter JSON:

```bash
gcloud run jobs execute "agy-bootstrap-reset-job-<ENV>" \
  --region="<REGION>" \
  --project="<PROJECT_ID>" \
  --wait
```

> **Isolation Guarantee:** `agy-bootstrap-reset-job-<env>` acquires the PostgreSQL bootstrap lock, truncates only `agy_control_plane` tables, scans and deletes only scoped Redis prefixes (`agy:policy:*`, `agy:spend:*`, `agy:inflight:*`, `agy:alerted:*` — never `FLUSHALL` or `FLUSHDB`), re-runs `bootstrapProductionData` with `SEED_MODE=bootstrap`, and resyncs all starter policies to Memorystore Redis. It never modifies the `litellm` database, BigQuery datasets, or any non-`agy-*` resources.

If you customize your starter JSON before resetting a staging database, run `infra/scripts/deploy.sh --bootstrap-config <PATH> --skip-build` (or `terraform apply`) first so the updated `BOOTSTRAP_CONFIG_JSON` is applied to the job template before executing `agy-bootstrap-reset-job-<env>`.

---

## Related Guides

- [Repository Overview](../README.md)
- [Deployment Guide](deployment-guide.md)
- [Developer Onboarding Guide](developer-onboarding.md)
- [Architecture Guide](architecture.md)
- [Operations Runbook](operations-runbook.md)
