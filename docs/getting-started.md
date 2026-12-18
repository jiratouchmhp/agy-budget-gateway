# Getting Started (Day 0)

Use this guide to deploy Antigravity Enterprise Budget Gateway to Google Cloud, verify the live stack, and tear it down cleanly. Deploying creates billable GCP resources: Cloud Run, Cloud SQL, Memorystore Redis, Cloud NAT, BigQuery, Secret Manager, and Cloud KMS.

> **Want a local run first?** Run `make start-local` for a clean starter workspace with zero mock data and a ready admin login (`admin@local.dev` / `local-admin-password-change-me`), or run `make demo-local` to explore the seeded Acme Global Financial dataset. See the [Demo Guide](../DEMOGUIDE.md) and [Local Development](local-development.md).

## Prerequisites

Install these tools on your workstation, or run from Google Cloud Shell:

| Tool | Minimum Version | Used For |
| :--- | :--- | :--- |
| `gcloud` CLI | Current | Project setup, Cloud Build, Secret Manager, Model Armor, and Cloud Run Jobs |
| `terraform` | `>= 1.7` | GCP provisioning (`google` and `google-beta >= 6.0`, `tls >= 4.0`) |
| `python3` | `>= 3.10` | Helper steps inside the setup, deploy, and verification scripts |
| `openssl` | Current | Generating initial secret values during bootstrap |
| `node`, `pnpm`, `go` *(optional)* | `node >= 24`, `pnpm >= 10`, `go >= 1.24` | Local preview (`make demo-local`) and full test suite (`make test-all`) |
| `agy` CLI, `bq` *(optional)* | `agy >= 1.2.15` | Live CLI checks and direct BigQuery inspection |

Authenticate both `gcloud` and Application Default Credentials. Terraform and Python helpers read ADC rather than printed access tokens:

```bash
gcloud auth login admin@company.com
gcloud auth application-default login
```

Verify your installed tools and active credentials:

```bash
make doctor
```

`make doctor` runs `bash setup.sh --doctor`. It checks tool versions, your active `gcloud` session, and ADC, exiting `0` when everything is ready.

### Required GCP IAM permissions

The deploying principal needs `roles/owner` on the target project, or this scoped set of roles:

| Scope | Required Roles |
| :--- | :--- |
| Project and IAM | `roles/serviceusage.serviceUsageAdmin`, `roles/iam.serviceAccountAdmin`, `roles/resourcemanager.projectIamAdmin` |
| Build and compute | `roles/artifactregistry.admin`, `roles/cloudbuild.builds.editor`, `roles/run.admin`, `roles/compute.networkAdmin`, `roles/compute.loadBalancerAdmin`, `roles/dns.admin` |
| Data and security | `roles/cloudsql.admin`, `roles/redis.admin`, `roles/secretmanager.admin`, `roles/cloudkms.admin`, `roles/iap.admin`, `roles/modelarmor.admin`, `roles/dlp.admin` |
| Observability and scheduling | `roles/bigquery.admin`, `roles/pubsub.admin`, `roles/cloudscheduler.admin` |

If you pass `--create-project` to `infra/scripts/deploy.sh`, you also need `roles/resourcemanager.projectCreator` on the target org or folder and `roles/billing.user` on an open billing account.

### Vertex AI Model Garden enablement

Confirm that billing is linked to your target project and that the four default Gemini 4 models (`gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`) are callable in Vertex AI Global.

To serve partner models from Anthropic, OpenAI, or xAI, enable them in Vertex AI Model Garden first. You can then onboard them post-deploy from **Gateway → Models & Vault → + Onboard Model** without redeploying, or uncomment them in `gateway/config.yaml` before deploying. See [Day-2 Operations](operations.md) for ongoing model management.

## Choose Your Starting Path

You can deploy in two clean ways depending on whether your corporate identity provider is ready today:

1. **Start with Ready Admin (Standalone Local, Zero Mock Data):** Run `./setup.sh --starter` (or choose Option 1 in `./setup.sh`). It asks only for your GCP Project ID, Region, and Admin Email, sets `AUTH_MODE=local_pilot`, `SEED_MODE=bootstrap`, `BOOTSTRAP_SKIP_WIZARD=true`, and `MODE=multi_device`, and needs no Google Workspace Admin Console access up front. After deploy, sign in directly to the Admin Console, add local users with generated initial passwords under **Budgets -> People**, or connect your corporate IdP anytime under **Access -> Identity & SSO**.
2. **Connect Corporate IdP on Day 0 (Google Cloud Identity / Entra ID / Okta / OIDC):** Run `./setup.sh` and choose Option 2 (`gcp_identity`) or Option 3 (`oidc_sso`), or pass `--gcp-identity` / `--oidc` with `--non-interactive`. You can also switch between **Platform-Managed Roles** (IdP syncs users and automatic offboarding only) and **IdP Group-Mapped Roles** later in **Access -> Identity & SSO**.

## Path A: Interactive Setup (`./setup.sh` or `make init`)

For the fastest Day-0 deploy with zero mock data and no IdP prerequisites, run Quick Starter:

```bash
./setup.sh --starter
```

`./setup.sh --starter` prompts only for:

1. Target GCP Project ID.
2. Primary GCP Region (defaults to `us-central1`).
3. Initial Admin Email.

For full interactive environment configuration (including corporate IdP options, custom sizing, and ingress mode), run:

```bash
./setup.sh
```

`make init` runs the same script. It checks prerequisites, detects your active `gcloud` account and Cloud Identity customer ID when needed, and prompts for:

1. Environment name (`pilot`, `staging`, or `prod`).
2. Target GCP project ID and primary region.
3. Control Plane auth mode:
   - Option 1: **Quick Starter** (`local_pilot`, `SEED_MODE=bootstrap`, `BOOTSTRAP_SKIP_WIZARD=true`, ready admin login, add local users or connect IdP later in UI).
   - Option 2: **`gcp_identity`** (Google Cloud Identity / Workspace with Cloud Run IAP).
   - Option 3: **`oidc_sso`** (Microsoft Entra ID / Okta / Generic OIDC; silent prompt for `OIDC_CLIENT_SECRET_INITIAL` uploads to Secret Manager without saving it in `deploy.env`).
   - Option 4: **`local_pilot`** (standalone local accounts with custom self-registration domains).
4. Sizing profile (`pilot` or `ha_prod`) and ingress mode (`multi_device` or `internal_vpc`) for non-starter modes.
5. Organization display name and monthly USD budget cap for non-starter modes.

The wizard writes two gitignored files under `environments/<env>/` (pass `--dry-run` to inspect planned values without writing files):

- `environments/<env>/deploy.env`: Shell variables read by `make deploy`, `make verify`, `make verify-prod`, and `make destroy`, including `BOOTSTRAP_SKIP_WIZARD`. For APAC regions without a local Model Armor endpoint, it auto-maps `MODEL_ARMOR_LOCATION` to the nearest supported regional endpoint (see [Customer Handoff](customer-handoff.md#1-apac-region-and-data-residency-matrix)). Override this with `--model-armor-location`. The file also includes `LITELLM_BASE_IMAGE` digest pinning notes.
- `environments/<env>/bootstrap.json`: Day-0 organization, team, budget, and IdP configuration copied from `config/templates/`. It leaves `roleMappings` empty (`[]`) so placeholder group names never take effect by accident.

To keep custom Terraform variables across redeploys (such as `enable_gateway_mtls`, `vpc_cidr`, `enable_monitoring_alerts`, or `oidc_service_account_roles`), put them in `environments/<env>/overrides.tfvars`. Both `deploy.sh` and `destroy.sh` load `generated.auto.tfvars` followed by `overrides.tfvars` automatically.

`.gitignore` excludes `environments/*` except `environments/example.env`, keeping real project IDs, customer IDs, and domain names out of Git.

To generate environment files without prompts, use `--non-interactive`:

```bash
# Quick Starter (zero mock data, ready admin login, connect IdP later in UI)
./setup.sh --starter --non-interactive \
  --project my-gcp-project \
  --region us-central1 \
  --admin-email admin@company.com

# Google Cloud Identity / Workspace with Cloud Run IAP
./setup.sh --non-interactive --gcp-identity \
  --env pilot \
  --project my-gcp-project \
  --region us-central1 \
  --domain company.com \
  --gcp-customer-id C0XXXXXXX \
  --iap-members "user:admin@company.com,domain:company.com" \
  --org-name "Platform Engineering AI" \
  --monthly-cap 5000
```

## Path B: Config-File and GitOps Setup

If you prefer managing configuration as files or deploying from CI, start from the tracked examples instead of the wizard.

Pick the starter template in `config/templates/` that matches your identity provider:

| Template | `AUTH_MODE` | `IDP_PROVIDER` | Use Case |
| :--- | :--- | :--- | :--- |
| `config/templates/gcp-identity.json` | `gcp_identity` | `gcp_cloud_identity` | Google Workspace or Cloud Identity with Cloud Run IAP and live Groups API sync |
| `config/templates/entra-id.json` | `oidc_sso` | `entra_id` | Microsoft Entra ID OIDC Auth Code with PKCE and Microsoft Graph sync |
| `config/templates/oidc.json` | `oidc_sso` | `generic_oidc` | Okta, Ping Identity, or Keycloak OIDC using token `groups` claims |
| `config/templates/standalone.json` | `local_pilot` | `standalone_local` | No external IdP; local email/password accounts with optional self-registration |

Copy the example files into your environment directory:

```bash
mkdir -p environments/pilot
cp environments/example.env environments/pilot/deploy.env
cp config/templates/gcp-identity.json environments/pilot/bootstrap.json
```

Edit `environments/pilot/deploy.env` and set `PROJECT_ID`, `REGION`, `ENV_NAME`, `MODE`, `SIZING`, `AUTH_MODE`, `IDP_PROVIDER`, `ADMIN_USER_EMAIL`, and `BOOTSTRAP_CONFIG="environments/pilot/bootstrap.json"`. If you omit `BOOTSTRAP_CONFIG`, deployments fall back to `config/starter-bootstrap.json`.

### Running Terraform directly in GitOps pipelines

Teams using Terraform Cloud, Atlantis, or custom CI can bypass `deploy.sh` and drive Terraform directly:

1. **Configure remote state.** Copy [infra/terraform/backend.tf.example](../infra/terraform/backend.tf.example) to `infra/terraform/backend.tf` for a versioned GCS backend. Isolate each environment with `-backend-config="prefix=agy/<PROJECT_ID>/<ENV>"`, or use `terraform workspace select -or-create <ENV>` for local state.
2. **Bootstrap the project once.** Run `bootstrap_gcp.sh` to enable APIs, create Artifact Registry, and configure Cloud DLP and Model Armor templates (auto-mapping `MODEL_ARMOR_LOCATION` when needed). It also seeds all 10 Secret Manager secrets:

   ```bash
   GCP_PROJECT_ID=my-gcp-project GCP_REGION=us-central1 ENV_NAME=prod \
     bash infra/scripts/bootstrap_gcp.sh
   ```

   The bootstrap script seeds these 10 secret shells:

   | Secret Name | Purpose |
   | :--- | :--- |
   | `agy-litellm-master-key` | Control Plane to Gateway admin key |
   | `agy-litellm-salt-key` | LiteLLM encryption salt (**never rotate after keys are issued**) |
   | `agy-pg-password` | Cloud SQL PostgreSQL password |
   | `agy-oidc-client-secret` | External IdP client secret (placeholder until replaced for `oidc_sso`) |
   | `agy-session-secret` | Control Plane browser session signing secret |
   | `agy-bootstrap-admin-password` | Initial local admin password for `local_pilot` |
   | `agy-self-serve-invite-code` | Optional self-registration invite code |
   | `agy-broker-signing-key` | Signing key for short-lived workstation broker tokens |
   | `agy-citizen-id-pepper` | Hash pepper for citizen-program IDs (**never rotate mid-cohort**) |
   | `agy-client-ip-hash-salt` | Salt for hashing client IPs in audit records |

3. **Build and pin container digests.** For production builds, resolve an immutable `linux/amd64` LiteLLM base digest:

   ```bash
   crane digest --platform=linux/amd64 ghcr.io/berriai/litellm:main-stable
   ```

   Build and push both images with Cloud Build (`./gateway` for the Gateway; repo root `.` with `-f apps/api/Dockerfile` for the Control Plane) and pin their `@sha256:` digests. `bootstrap_gcp.sh` prints the exact `gcloud builds submit` commands.
4. **Import secrets and apply.** Copy `infra/terraform/terraform.tfvars.example` to `environments/<env>/overrides.tfvars`, initialize the state prefix or workspace, import all 10 pre-seeded secret shells (`module.security.google_secret_manager_secret.secrets["<name>"]`), and run `terraform plan` and `terraform apply` with `-var-file`.
5. **Roll a fresh revision after updating OIDC secrets.** For `oidc_sso`, replace the placeholder version of `agy-oidc-client-secret-<env>` in Secret Manager. Then roll a new Control Plane revision so Cloud Run mounts `latest`:

   ```bash
   gcloud run services update "agy-control-plane-<ENV>" \
     --region="<REGION>" \
     --project="my-gcp-project" \
     --update-labels="secret-rev=$(date +%s)"
   ```

Never commit `environments/<env>/*`, `infra/terraform/terraform.tfvars`, `*.tfstate*`, or `.terraform/`.

## Starting Configuration Reference

Production deployments run with `SEED_MODE=bootstrap`. On first startup (when the `organizations` table is empty), the Control Plane reads `BOOTSTRAP_CONFIG_JSON` (loaded from `bootstrap.json`) and initializes your hierarchy with zero synthetic users, spend, or events. Set `BOOTSTRAP_SKIP_WIZARD=true` to mark starter onboarding complete immediately so admins land directly in the Admin Console.

`BootstrapConfigSchema` in `packages/shared/src/schemas.ts` validates every bootstrap file:

| Section | Fields and Behavior |
| :--- | :--- |
| `organization` | Top-level `orgId`, display `name`, optional `costCenter`, and `monthlyUsdLimit`. |
| `businessUnits` | Array of BUs (`buId`, `name`, `costCenter`, `monthlyUsdLimit`), each containing `teams` (`teamId`, `name`, `managerEmail`, `monthlyUsdLimit`). Placeholder `admin@example.com` manager emails are replaced with `ADMIN_USER_EMAIL`. |
| `defaultUserPolicy` | Per-user caps (`monthlyUsdLimit`, `dailyUsdLimit`) and progressive thresholds (`alertPct1`, `alertPct2`, `downgradePct`, `hardStopPct`) in non-decreasing order. Applied to new users provisioned by IdP sync or OIDC login. |
| `idp` | Day-1 identity defaults merged with env vars: `activeProvider`, provider fields (`gcpDomain`/`gcpCustomerId`/`gcpClientId`, `entraTenantId`/`entraClientId`/`entraIssuerUrl`, or `oidcIssuerUrl`/`oidcClientId`/`oidcGroupsClaim`), plus `unmappedUserPolicy`, `defaultTeamId`, `allowLocalSelfRegistration`, and `autoOffboardEnabled`. |
| `roleMappings` | Optional starter IdP group rules (`idpProvider`, `idpGroupId`, `idpGroupName`, `teamId`, `assignedRole`, `priority` from `1` to `1000`). Tracked templates default to `[]`; add real groups here or in Setup Wizard Step 3. Lowest integer `priority` wins on overlap. |
| `initialAdmins` | Optional pre-provisioned admins (`email`, optional `displayName`, `teamId`, `role`, `monthlyUsdLimit`, `dailyUsdLimit`). `ADMIN_USER_EMAIL` is also bootstrapped as an active `org_admin`. |

Example `environments/pilot/bootstrap.json` for Google Cloud Identity:

```json
{
  "organization": {
    "orgId": "org-enterprise",
    "name": "Example Engineering AI",
    "costCenter": "CC-AI-PLATFORM",
    "monthlyUsdLimit": 5000
  },
  "businessUnits": [
    {
      "buId": "bu-engineering",
      "name": "Engineering",
      "costCenter": "CC-ENG",
      "monthlyUsdLimit": 3500,
      "teams": [
        {
          "teamId": "team-platform",
          "name": "Platform Engineering",
          "managerEmail": "platform-lead@company.com",
          "monthlyUsdLimit": 1500
        }
      ]
    }
  ],
  "defaultUserPolicy": {
    "monthlyUsdLimit": 100,
    "dailyUsdLimit": 25,
    "alertPct1": 70,
    "alertPct2": 85,
    "downgradePct": 90,
    "hardStopPct": 100
  },
  "idp": {
    "activeProvider": "gcp_cloud_identity",
    "gcpDomain": "company.com",
    "gcpCustomerId": "C0XXXXXXX",
    "unmappedUserPolicy": "deny",
    "defaultTeamId": "team-platform",
    "allowLocalSelfRegistration": false,
    "autoOffboardEnabled": true
  },
  "roleMappings": [
    {
      "idpProvider": "gcp_cloud_identity",
      "idpGroupId": "ai-platform-admins@company.com",
      "idpGroupName": "AI Platform Admins",
      "teamId": "team-platform",
      "assignedRole": "org_admin",
      "priority": 10
    },
    {
      "idpProvider": "gcp_cloud_identity",
      "idpGroupId": "eng-platform@company.com",
      "idpGroupName": "Platform Engineering",
      "teamId": "team-platform",
      "assignedRole": "developer",
      "priority": 40
    }
  ],
  "initialAdmins": []
}
```

## Deploy, Verify, and Tear Down

### Deploy

Run a full idempotent deployment for your chosen environment:

```bash
make deploy ENV=pilot
```

This runs `bash infra/scripts/deploy.sh --config environments/pilot/deploy.env` and performs five steps:

1. Verifies the target project and billing link, or creates a project when `--create-project` is passed.
2. Merges `DATA_READ` and `DATA_WRITE` audit logs for `aiplatform.googleapis.com` without overwriting existing IAM bindings.
3. Runs `infra/scripts/bootstrap_gcp.sh` to enable 22 GCP APIs, create Artifact Registry `agy-governance`, configure regional Cloud DLP and Model Armor templates, and seed all 10 Secret Manager secrets.
4. Builds both container images in Cloud Build with `agy-cloudbuild-sa-<env>` and pins their `@sha256:` digests. For reproducible `ha_prod` builds, set `LITELLM_BASE_IMAGE="ghcr.io/berriai/litellm@sha256:<digest>"` and `REQUIRE_PINNED_LITELLM_DIGEST="true"`.
5. Writes `environments/<env>/generated.auto.tfvars` and loads `environments/<env>/overrides.tfvars` if present, leaving `infra/terraform/terraform.tfvars` untouched. It selects the workspace (`terraform workspace select -or-create <env>`) or GCS prefix (`agy/<PROJECT_ID>/<ENV>`) and aborts if existing state targets a different `project_id`. Finally, it imports the 10 pre-seeded secrets, any existing Cloud KMS keyring/key, and `ag_finops.tool_usage_events`, then runs `terraform plan` and `terraform apply`.

For config-only changes (such as updating `IAP_MEMBERS`, `BQ_BILLING_EXPORT_TABLE`, or `BOOTSTRAP_CONFIG`), skip container rebuilds with `--skip-build`:

```bash
bash infra/scripts/deploy.sh --config environments/pilot/deploy.env --skip-build --yes
```

When finished, `deploy.sh` prints your `Admin Console URL`, `Gateway Endpoint URL`, `Control Plane SA`, and auth-specific next steps, including the revision roll command after uploading an `oidc_sso` client secret.

### Verify

Run the full 8-gate live verification suite against a pilot stack:

```bash
make verify ENV=pilot
```

For production stacks where Phase 1 static keys are disabled, or whenever you want a strictly read-only check with no canary users, key minting, or budget mutations, run `--prod-safe`:

```bash
make verify-prod ENV=prod
# equivalent:
bash scripts/verify.sh --config environments/prod/deploy.env --prod-safe
```

`--prod-safe` runs Gates 1, 2, 3, 7, and 8 read-only and skips Gates 4–6.

| Gate | `--prod-safe` | What It Verifies |
| :---: | :---: | :--- |
| 1 | Yes | Unauthenticated requests are blocked on the Control Plane (IAP redirect/401/403 or HTTP `401` on protected APIs) and Gateway (HTTP `401`). LiteLLM `/ui` returns HTTP `404` (`DISABLE_ADMIN_UI=true`). |
| 2 | Yes | Control Plane reports healthy PostgreSQL, Redis, and LiteLLM, emits browser security headers (`CSP`, `HSTS`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`), and reports `seedMode=bootstrap`, `telemetrySource=bigquery`, zero mock rows, and the 11-model catalog. |
| 3 | Yes | Live Vertex AI probe via `POST /api/v1/models/gemini-4-hydrogen/test` returns HTTP `200` in `live_gateway` mode. |
| 4 | Skipped | Ephemeral virtual key minting, direct HTTPS Gateway inference, and `agy` CLI (when installed) return `GATEWAY_VERIFY_OK`. |
| 5 | Skipped | A 90% cap triggers `X-AGY-Budget-Action: downgraded` (`gemini-4-neon` to `gemini-4-hydrogen`). A 100% cap returns HTTP `429` with a `/?mode=portal&action=topup` link; approving a top-up clears the block. |
| 6 | Skipped | Model Armor inline SDP masks synthetic SSN `123-45-6780` in a streaming SSE turn with zero raw leak. |
| 7 | Yes | BigQuery FinOps and SOC telemetry freshness, `/api/v1/analytics/tools`, `/api/v1/logs/tools`, and `GET /api/v1/logs/traces/:traceId` return live rows with valid Cloud Trace and Cloud Logging Explorer URLs. |
| 8 | Read-only | Full mode runs Cloud Run Job `agy-idp-directory-sync-job-<env>` (or `POST /api/v1/onboarding/sync-idp-users` if no job exists) and cleans up temporary test users and keys. `--prod-safe` runs `POST /api/v1/identity/sync?dryRun=true` and expects HTTP `200` with zero mutations. |

Pass `--skip-scheduler` to `scripts/verify.sh` to skip the IdP sync job during quick pilot smoke tests. Before deploying local code or policy changes, run `make test-all` to execute the Vitest, Python `unittest`, VS Code extension `node --test`, and Go `agy-connect` `go test -race` suites.

### Tear down safely

Remove all Terraform-managed resources for an environment while keeping the GCP project intact:

```bash
make destroy ENV=pilot
```

This runs `bash infra/scripts/destroy.sh --config environments/pilot/deploy.env`. It loads `generated.auto.tfvars` and `overrides.tfvars`, then selects the isolated workspace or GCS prefix (`agy/<PROJECT_ID>/<ENV>`). Before deleting anything, it confirms `PROJECT_ID` and `ENV_NAME` match both the var-files and active state. It then destroys only `agy-*` resources and removes lingering `agy-*` firewall rules.

Keep three GCP behaviors in mind before tearing down or redeploying in the same project:

- **Production deletion protection:** `SIZING=ha_prod` sets `pg_deletion_protection = true`. Set `pg_deletion_protection = false` in `environments/<env>/overrides.tfvars` and apply before running `make destroy`.
- **Cloud SQL 7-day name hold:** GCP reserves deleted Cloud SQL names (`agy-budget-pg-<env>`) for up to 7 days. Pick a new `ENV_NAME` such as `pilot2` if you redeploy immediately in the same project.
- **Cloud KMS keyrings persist:** GCP never deletes KMS keyrings (`agy-governance-kr-<env>`). `deploy.sh` detects and imports existing keyrings and keys automatically on redeploy.

Passing `--delete-project` to `infra/scripts/destroy.sh` scans for non-`agy-*` Cloud Run services, Compute VMs, and VPC networks, and refuses to delete shared projects. To reset a staging database without destroying GCP infrastructure, follow the staging reset runbook in [Day-2 Operations](operations.md).

## Next Steps

- Run a clean local starter (`make start-local`) or the seeded walkthrough (`make demo-local`) in the [Demo Guide](../DEMOGUIDE.md).
- Manage local users, connect your corporate IdP, choose Platform-Managed or Group-Mapped roles, and review the 5-role permissions matrix in [Admin and Developer Onboarding](onboarding.md).
- Review Pay-As-You-Go billing, APAC data residency, monthly cost estimates, and the IT checklist in [Customer Handoff and APAC Replication](customer-handoff.md).
- Inspect architecture, IAM, sizing, and security boundaries in [Infrastructure and Security](infrastructure.md).
- Bookmark [Day-2 Operations](operations.md) for model onboarding, budget management, and incident recovery.
