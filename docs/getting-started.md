# Getting Started (Day 0)

Deploy Antigravity Enterprise Budget Gateway to Google Cloud, run the 8-gate live verification suite, and tear down resources safely. Deploying provisions billable Google Cloud resources including Cloud Run, Cloud SQL, Memorystore Redis, Cloud NAT, BigQuery, Secret Manager, and Cloud KMS.

> **Local preview without GCP:** To explore the Admin Console and **My Workspace** locally with the seeded **Acme Global Financial** dataset and zero cloud resources, run `make demo-local`. See [Demo Guide](../DEMOGUIDE.md) and [Local Development](local-development.md).

## Prerequisites

Install these tools on your workstation (or use Google Cloud Shell):

- `gcloud` CLI for project setup, Cloud Build, Secret Manager, Model Armor, and Cloud Run Jobs.
- `terraform` `>= 1.7` for provisioning GCP infrastructure (`google` and `google-beta >= 6.0`, `tls >= 4.0`).
- `python3` `>= 3.10` for helper steps inside the setup, deploy, and verification scripts.
- `openssl` for generating initial secret values during bootstrap.
- Optional: `node >= 24`, `pnpm >= 10`, `go >= 1.24` (needed for `make demo-local` and `make test-all`), `agy` CLI (`>= 1.2.15`), and `bq`.

Authenticate both `gcloud` and Application Default Credentials (Terraform and Python helpers use ADC rather than printed access tokens):

```bash
gcloud auth login admin@company.com
gcloud auth application-default login
```

Check required tools and your active `gcloud` session:

```bash
make doctor
```

`make doctor` runs `bash setup.sh --doctor` and verifies required tools, active `gcloud` authentication, and Application Default Credentials (ADC), exiting `0` when all required tools meet minimum versions.

### Required GCP IAM permissions

The deploying principal needs `roles/owner` on the target project, or this scoped role set:

- Project and IAM: `roles/serviceusage.serviceUsageAdmin`, `roles/iam.serviceAccountAdmin`, `roles/resourcemanager.projectIamAdmin`
- Build and compute: `roles/artifactregistry.admin`, `roles/cloudbuild.builds.editor`, `roles/run.admin`, `roles/compute.networkAdmin`, `roles/compute.loadBalancerAdmin`, `roles/dns.admin`
- Data and security: `roles/cloudsql.admin`, `roles/redis.admin`, `roles/secretmanager.admin`, `roles/cloudkms.admin`, `roles/iap.admin`, `roles/modelarmor.admin`, `roles/dlp.admin`
- Observability and scheduling: `roles/bigquery.admin`, `roles/pubsub.admin`, `roles/cloudscheduler.admin`

To pass `--create-project` to `infra/scripts/deploy.sh`, you also need `roles/resourcemanager.projectCreator` on the target organization or folder and `roles/billing.user` on an open billing account.

### Vertex AI Model Garden enablement

Confirm that billing is linked to your target project and that the four default Gemini 4 models (`gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`) are callable in Vertex AI Global.

To serve third-party partner models (Anthropic Claude, OpenAI GPT, or xAI Grok), enable each publisher model in the Vertex AI Model Garden console and either onboard it post-deploy from **Gateway → Models & Vault → + Onboard Model** (zero redeploy) or uncomment its entry in `gateway/config.yaml` before deploying.

## Path A: Interactive Setup (`./setup.sh` or `make init`)

For a first deployment, run the interactive wizard:

```bash
./setup.sh
```

`make init` runs the same script. It checks prerequisites, detects your active `gcloud` account and Cloud Identity customer ID when available, and prompts for:

1. Environment name (`pilot`, `staging`, or `prod`).
2. Target GCP project ID and primary region.
3. Control Plane auth mode (`gcp_identity`, `oidc_sso`, or `local_pilot`) and provider settings (in `oidc_sso` mode, you can optionally enter `OIDC_CLIENT_SECRET_INITIAL` at a silent prompt to seed Secret Manager without writing the secret to `deploy.env`).
4. Sizing profile (`pilot` or `ha_prod`) and ingress mode (`multi_device` or `internal_vpc`).
5. Organization display name and monthly USD budget cap.

The wizard writes two gitignored files under `environments/<env>/`:

- `environments/<env>/deploy.env`: Shell variables consumed by `make deploy`, `make verify`, `make verify-prod`, and `make destroy` (including `MODEL_ARMOR_LOCATION`, auto-mapped to the nearest supported regional endpoint for APAC regions such as `australia-southeast1` -> `australia-southeast2` or `asia-southeast2`/`asia-east1`/`asia-east2` -> `asia-southeast1`; override with `--model-armor-location`, plus `LITELLM_BASE_IMAGE` digest pinning notes).
- `environments/<env>/bootstrap.json`: Declarative Day-0 organization, team, budget, and IdP config built from the matching template in `config/templates/` (`roleMappings` starts empty `[]` so placeholder group names never go live unintentionally).

To pass persistent custom Terraform variables (such as `enable_gateway_mtls`, `vpc_cidr`, `enable_monitoring_alerts`, or `oidc_service_account_roles`) without risking overwrites on redeploy, place them in `environments/<env>/overrides.tfvars`. Both `deploy.sh` and `destroy.sh` load `generated.auto.tfvars` followed by `overrides.tfvars` automatically.

`.gitignore` excludes `environments/*` (keeping only `environments/example.env`) so real project IDs, customer IDs, and domain names stay out of Git.

To generate environment files without interactive prompts, pass `--non-interactive`:

```bash
./setup.sh --non-interactive \
  --env pilot \
  --project my-gcp-project \
  --region us-central1 \
  --auth-mode gcp_identity \
  --domain company.com \
  --gcp-customer-id C0XXXXXXX \
  --iap-members "user:admin@company.com,domain:company.com" \
  --org-name "Platform Engineering AI" \
  --monthly-cap 5000
```

## Path B: Config-File and GitOps Setup

To manage configuration as files or drive deployments from CI, copy the tracked examples instead of running the wizard.

Start from `environments/example.env` and the matching starter template in `config/templates/`:

| Template | `AUTH_MODE` | `IDP_PROVIDER` | Use case |
| :--- | :--- | :--- | :--- |
| `config/templates/gcp-identity.json` | `gcp_identity` | `gcp_cloud_identity` | Google Workspace or Cloud Identity with Cloud Run IAP and live Groups API sync |
| `config/templates/entra-id.json` | `oidc_sso` | `entra_id` | Microsoft Entra ID OIDC Auth Code with PKCE and Microsoft Graph sync |
| `config/templates/oidc.json` | `oidc_sso` | `generic_oidc` | Okta, Ping Identity, or Keycloak OIDC using token `groups` claims |
| `config/templates/standalone.json` | `local_pilot` | `standalone_local` | No external IdP; local email/password accounts with optional self-registration |

```bash
mkdir -p environments/pilot
cp environments/example.env environments/pilot/deploy.env
cp config/templates/gcp-identity.json environments/pilot/bootstrap.json
```

Edit `environments/pilot/deploy.env` to set `PROJECT_ID`, `REGION`, `ENV_NAME`, `MODE`, `SIZING`, `AUTH_MODE`, `IDP_PROVIDER`, `ADMIN_USER_EMAIL`, and `BOOTSTRAP_CONFIG="environments/pilot/bootstrap.json"`. When `BOOTSTRAP_CONFIG` is omitted, deployments fall back to the neutral `config/starter-bootstrap.json`.

### Running Terraform directly in GitOps pipelines

Teams using Terraform Cloud, Atlantis, or custom CI can skip `deploy.sh` and drive Terraform directly:

1. Configure a versioned GCS backend under `infra/terraform/` (copy [infra/terraform/backend.tf.example](../infra/terraform/backend.tf.example) to `infra/terraform/backend.tf`) and isolate each environment with `-backend-config="prefix=agy/<PROJECT_ID>/<ENV>"` (or `terraform workspace select -or-create <ENV>` for local state).
2. Run `GCP_PROJECT_ID=my-gcp-project GCP_REGION=us-central1 ENV_NAME=prod bash infra/scripts/bootstrap_gcp.sh` once to enable APIs, create the Artifact Registry repo, configure Cloud DLP and Model Armor templates (auto-mapping `MODEL_ARMOR_LOCATION` when needed), and seed all **10** Secret Manager secret versions (`agy-litellm-master-key`, `agy-litellm-salt-key`, `agy-pg-password`, `agy-oidc-client-secret`, `agy-session-secret`, `agy-bootstrap-admin-password`, `agy-self-serve-invite-code`, `agy-broker-signing-key`, `agy-citizen-id-pepper`, and `agy-client-ip-hash-salt`).
3. For production builds, resolve and pin an immutable `linux/amd64` LiteLLM base digest (`crane digest --platform=linux/amd64 ghcr.io/berriai/litellm:main-stable`), build and push both images with Cloud Build (`./gateway` for the Gateway; repo root `.` with `-f apps/api/Dockerfile` for the Control Plane), and pin their `@sha256:` digests. `bootstrap_gcp.sh` prints the exact `gcloud builds submit` commands.
4. Create `environments/<env>/overrides.tfvars` (copied from `infra/terraform/terraform.tfvars.example`), initialize the environment prefix/workspace, import all **10** pre-seeded secret shells (`module.security.google_secret_manager_secret.secrets["<name>"]`), and run `terraform plan` and `terraform apply` with `-var-file`.
5. After replacing the placeholder `agy-oidc-client-secret-<env>` version in Secret Manager for `oidc_sso`, roll a fresh Control Plane revision so Cloud Run mounts `latest`:
   ```bash
   gcloud run services update "agy-control-plane-<ENV>" \
     --region="<REGION>" \
     --project="my-gcp-project" \
     --update-labels="secret-rev=$(date +%s)"
   ```

Never commit `environments/<env>/*`, `infra/terraform/terraform.tfvars`, `*.tfstate*`, or `.terraform/`.

## Starting Configuration Reference

Production deployments default to `SEED_MODE=bootstrap`. On first startup (when the `organizations` table is empty), the Control Plane reads `BOOTSTRAP_CONFIG_JSON` (populated from `bootstrap.json`) and initializes your hierarchy with zero synthetic users, spend, or events.

`BootstrapConfigSchema` (`packages/shared/src/schemas.ts`) validates every bootstrap file:

- `organization`: Top-level `orgId`, display `name`, optional `costCenter`, and `monthlyUsdLimit`.
- `businessUnits`: Business units (`buId`, `name`, `costCenter`, `monthlyUsdLimit`), each containing one or more `teams` (`teamId`, `name`, `managerEmail`, `monthlyUsdLimit`). Any `admin@example.com` placeholder manager email is replaced with `ADMIN_USER_EMAIL`.
- `defaultUserPolicy`: Default per-user caps (`monthlyUsdLimit`, `dailyUsdLimit`) and progressive thresholds (`alertPct1`, `alertPct2`, `downgradePct`, `hardStopPct` in non-decreasing order). Applied to new users provisioned by IdP sync or OIDC login.
- `idp`: Day-1 identity defaults merged with environment variables (`activeProvider`, provider-specific fields such as `gcpDomain`/`gcpCustomerId`/`gcpClientId`, `entraTenantId`/`entraClientId`/`entraIssuerUrl`, or `oidcIssuerUrl`/`oidcClientId`/`oidcGroupsClaim`, plus `unmappedUserPolicy`, `defaultTeamId`, `allowLocalSelfRegistration`, and `autoOffboardEnabled`).
- `roleMappings`: Optional starter IdP group rules (`idpProvider`, `idpGroupId`, `idpGroupName`, `teamId`, `assignedRole`, `priority` from `1` to `1000`). Tracked templates under `config/templates/*.json` default to `[]` so placeholder group names never go live unintentionally; add real group IDs here or in Setup Wizard Step 3. When a user belongs to multiple groups, the lowest integer `priority` wins.
- `initialAdmins`: Optional pre-provisioned admins (`email`, optional `displayName`, `teamId`, `role`, `monthlyUsdLimit`, `dailyUsdLimit`). `ADMIN_USER_EMAIL` is also bootstrapped as an active `org_admin`.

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

```bash
make deploy ENV=pilot
```

`make deploy` invokes `bash infra/scripts/deploy.sh --config environments/pilot/deploy.env`. In one idempotent pass, the script:

1. Verifies the target project and billing link (or creates a project when `--create-project` is passed).
2. Merges `DATA_READ` and `DATA_WRITE` audit logs for `aiplatform.googleapis.com` without overwriting existing IAM bindings.
3. Runs `infra/scripts/bootstrap_gcp.sh` to enable 22 GCP APIs, create Artifact Registry `agy-governance`, configure regional Cloud DLP and Model Armor templates, and seed all **10** Secret Manager secret versions.
4. Builds both container images remotely in Cloud Build using a dedicated builder service account (`agy-cloudbuild-sa-<env>`) and pins their `@sha256:` digests. (Set `LITELLM_BASE_IMAGE="ghcr.io/berriai/litellm@sha256:<digest>"` and optionally `REQUIRE_PINNED_LITELLM_DIGEST="true"` for reproducible `ha_prod` builds.)
5. Writes generated variables to `environments/<env>/generated.auto.tfvars` (and loads `environments/<env>/overrides.tfvars` if present — never overwriting `infra/terraform/terraform.tfvars`), isolates Terraform state via `terraform workspace select -or-create <env>` (or GCS prefix `agy/<PROJECT_ID>/<ENV>` when `backend "gcs"` is configured), aborts if existing state targets a different `project_id`, imports all **10** pre-seeded secrets, any existing Cloud KMS keyring/key, and `ag_finops.tool_usage_events` (if pre-existing), and runs `terraform plan` and `terraform apply`.

For configuration-only updates (such as changing `IAP_MEMBERS`, `BQ_BILLING_EXPORT_TABLE`, or `BOOTSTRAP_CONFIG`), pass `--skip-build` to reuse existing image digests:

```bash
bash infra/scripts/deploy.sh --config environments/pilot/deploy.env --skip-build --yes
```

On completion, `deploy.sh` prints your `Admin Console URL`, `Gateway Endpoint URL`, `Control Plane SA`, and next steps for your selected auth mode (including the Control Plane revision roll command after uploading an `oidc_sso` client secret).

### Verify

Run the live 8-gate end-to-end check against a pilot deployment:

```bash
make verify ENV=pilot
```

For hardened production deployments where Phase 1 static keys are closed (or whenever you want a strictly read-only check with zero canary users, key minting, or budget mutations), use `--prod-safe`:

```bash
make verify-prod ENV=prod
# equivalent:
bash scripts/verify.sh --config environments/prod/deploy.env --prod-safe
```

`--prod-safe` runs **Gates 1, 2, 3, 7, and 8** read-only (verifying edge auth, Gateway `/ui` HTTP 404 lockdown, Control Plane security headers, live Vertex AI probe, BigQuery telemetry freshness, and `POST /api/v1/identity/sync?dryRun=true`) and skips Gates 4–6.

Full 8-gate `make verify` checks:

1. Unauthenticated requests are blocked on the Control Plane (IAP redirect/401/403, or HTTP 401 on protected APIs) and Gateway (HTTP 401), and LiteLLM's built-in `/ui` returns HTTP `404` (`DISABLE_ADMIN_UI=true`).
2. Control Plane reports healthy PostgreSQL, Redis, and remote LiteLLM, emits strict browser security headers (`CSP`, `HSTS`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`), and reports `seedMode=bootstrap`, `telemetrySource=bigquery`, zero mock rows, and the 11-model catalog.
3. Live Vertex AI probe via `POST /api/v1/models/gemini-4-hydrogen/test` returns HTTP 200 in `live_gateway` mode.
4. *(Skipped in `--prod-safe`)* Ephemeral virtual key minting, direct HTTPS Gateway inference, and `agy` CLI (when installed) return `GATEWAY_VERIFY_OK`.
5. *(Skipped in `--prod-safe`)* Setting a 90% cap triggers `X-AGY-Budget-Action: downgraded` (`gemini-4-neon` to `gemini-4-hydrogen`); setting a 100% cap returns HTTP 429 with a `/?mode=portal&action=topup` link; approving a top-up clears the block.
6. *(Skipped in `--prod-safe`)* Model Armor inline SDP masks a synthetic SSN (`123-45-6780`) in a streaming SSE turn with zero raw leak.
7. Live BigQuery FinOps/SOC telemetry freshness, `/api/v1/analytics/tools`, `/api/v1/logs/tools`, and `GET /api/v1/logs/traces/:traceId` return live rows and valid Cloud Trace / Cloud Logging Explorer URLs.
8. In full mode: Cloud Run Job `agy-idp-directory-sync-job-<env>` exits `0` (or `POST /api/v1/onboarding/sync-idp-users` succeeds when no sync job exists), and temporary verification users and keys are cleaned up. In `--prod-safe` mode: `POST /api/v1/identity/sync?dryRun=true` returns HTTP 200 with zero mutations.

Pass `--skip-scheduler` to `scripts/verify.sh` to skip the IdP Sync Job during quick pilot smoke runs.

To validate local code or policy changes before deploying to GCP, run `make test-all` (executes the Vitest, Python `unittest`, VS Code extension `node --test`, and Go `agy-connect` `go test -race` suites).

### Tear down safely

```bash
make destroy ENV=pilot
```

`make destroy` invokes `bash infra/scripts/destroy.sh --config environments/pilot/deploy.env`. It loads `environments/<env>/generated.auto.tfvars` (plus `overrides.tfvars` if present), selects the isolated workspace or GCS state prefix (`agy/<PROJECT_ID>/<ENV>`), verifies that `PROJECT_ID` and `ENV_NAME` match both the var-files and active Terraform state before destroying anything, destroys only Terraform-managed `agy-*` resources, removes lingering `agy-*` firewall rules, and preserves the GCP project.

Keep three caveats in mind before tearing down or redeploying into the same project:

- **Production deletion protection:** `SIZING=ha_prod` sets `pg_deletion_protection = true`. Set `pg_deletion_protection = false` in `environments/<env>/overrides.tfvars` and apply before running `make destroy`.
- **Cloud SQL 7-day name hold:** GCP reserves deleted Cloud SQL instance names (`agy-budget-pg-<env>`) for up to 7 days. Pick a new `ENV_NAME` (for example, `pilot2`) if you redeploy immediately in the same project.
- **Cloud KMS keyrings persist:** GCP never deletes KMS keyrings (`agy-governance-kr-<env>`). `deploy.sh` detects and imports existing keyrings and keys automatically on redeploy.

Passing `--delete-project` to `infra/scripts/destroy.sh` scans for non-`agy-*` Cloud Run services, Compute VMs, and VPC networks and refuses to delete shared projects. To reset a staging database without destroying GCP infrastructure, run the bootstrap reset job in [Day-2 Operations](operations.md#re-opening-the-wizard-vs-clean-staging-db-reset).

## Next Steps

- Run the 2-minute zero-GCP local demo (`make demo-local`) and live walkthrough in [Demo Guide](../DEMOGUIDE.md).
- Review APAC regional residency, cost estimates, and the IT/InfoSec pre-flight checklist in [Customer Handoff and APAC Replication](customer-handoff.md).
- Review architecture, IAM, sizing, and security boundaries in [Infrastructure and Security](infrastructure.md).
- Configure your IdP and complete the 4-step Setup Wizard in [Admin and Developer Onboarding](onboarding.md).
