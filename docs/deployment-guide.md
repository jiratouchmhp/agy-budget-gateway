# Deployment Guide

This guide covers deploying the Antigravity Enterprise Budget Gateway into any Google Cloud project. Container images build remotely in Cloud Build; no local Docker daemon is required. See the [Architecture Guide](architecture.md) for service topology, Redis Lua budget mechanics, live BigQuery telemetry, live IdP directory sync, and IAM boundaries, and the [Admin Onboarding Guide](admin-onboarding.md) for Day-0 starter templates, IdP grants, and the 4-Step Setup Wizard.

---

## 1. Prerequisites

### Workstation Tooling

Install and authenticate the following tools (or run directly from Google Cloud Shell):

| Tool | Minimum Version | Purpose |
| :--- | :--- | :--- |
| `gcloud` CLI | Current | Project setup, API enablement, Cloud Build, Secret Manager, Model Armor, Cloud Run Jobs, and Cloud Logging |
| `terraform` | `>= 1.7.0` | Provisioning modular GCP infrastructure (`google` and `google-beta >= 6.0.0`, `tls >= 4.0.0`) |
| `python3` | `>= 3.10` | JSON/IAM merging and DLP template helpers inside deployment and verification scripts |
| `openssl` | Any | Random secret generation during initial bootstrap |
| `curl` | Any | Endpoint health and verification probes |
| `bq` CLI *(optional)* | Current | Running BigQuery views (`db/bigquery_views.sql`) and verification queries |

Authenticate both the `gcloud` CLI and Application Default Credentials (ADC) for Terraform:

```bash
gcloud auth login admin@example.com
gcloud auth application-default login
```

### Required GCP IAM Permissions

The deploying identity needs `roles/owner` on the target project, or the following scoped role set:

- **Project & IAM:** `roles/serviceusage.serviceUsageAdmin`, `roles/iam.serviceAccountAdmin`, `roles/resourcemanager.projectIamAdmin`
- **Build & Compute:** `roles/artifactregistry.admin`, `roles/cloudbuild.builds.editor`, `roles/run.admin`, `roles/compute.networkAdmin`, `roles/compute.loadBalancerAdmin`, `roles/dns.admin`
- **Data & Security:** `roles/cloudsql.admin`, `roles/redis.admin`, `roles/secretmanager.admin`, `roles/cloudkms.admin`, `roles/iap.admin`, `roles/modelarmor.admin`, `roles/dlp.admin`
- **Observability & Scheduling:** `roles/bigquery.admin`, `roles/pubsub.admin`, `roles/cloudscheduler.admin`
- **New project creation only (`--create-project`):** `roles/resourcemanager.projectCreator` on the target org/folder and `roles/billing.user` on an open billing account.

### Vertex AI Model Garden Enablement

1. Confirm that the target project has billing linked and that the 4 first-party Gemini 4 models configured in [`gateway/config.yaml`](../gateway/config.yaml) (`gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`) are callable in Vertex AI Global (`gemini-4-argon` routes at Carbon parity).
2. If you plan to serve 3P partner models from the 11-model catalog (Anthropic `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5`, `claude-fable-5-2`; OpenAI `gpt-6.2-sol`, `gpt-6.3-astra`; xAI `grok-4.7`):
   - Enable the publisher model in the **Vertex AI Model Garden** console for `<PROJECT_ID>`.
   - Uncomment the matching `model_list` entries in [`gateway/config.yaml`](../gateway/config.yaml) before running `deploy.sh` or building the gateway image, then toggle the model on in **Model Catalog & Pricing** (pricing and enablement sync live to Memorystore Redis).

### Organization Policy & Regional Notes

- **Domain Restricted Sharing (`constraints/iam.allowedPolicyMemberDomains` / `constraints/iam.managed.allowedPolicyMembers`):** Supported without org policy exceptions. Neither `deploy.sh` nor Terraform creates `allUsers` or `allAuthenticatedUsers` IAM bindings anywhere. When using `--auth-mode gcp_identity`, every principal in `--iap-members` must belong to an allowlisted domain; for Entra ID / Okta / cross-domain SSO or partner pilots, use `--auth-mode oidc_sso` or `--auth-mode local_pilot`.
- **No External VM IPs (`constraints/compute.vmExternalIpAccess`):** Supported. The stack runs serverless on Cloud Run with private-IP data stores; even the opt-in `--enable-test-vm` has no external IP and connects via IAP SSH.
- **Cloud Run Ingress (`constraints/run.allowedIngress`):** If your organization prohibits `INGRESS_TRAFFIC_ALL`, use **Option B (`--mode internal_vpc`)** instead of Option A.
- **Model Armor Regional Support:** Choose a region that supports Cloud Run, Memorystore, Cloud SQL, Cloud Scheduler, and Model Armor (for example, `us-central1`, `europe-west4`, or `asia-southeast1`). `infra/scripts/bootstrap_gcp.sh` automatically enables the Malicious URI filter in full-support regions and omits it in limited-support regions while keeping Prompt Injection / Jailbreak and Advanced Cloud DLP SDP active everywhere.

---

## 2. Option A: Multi-Device Cloud Run Rollout (`multi_device`)

Use `multi_device` mode when developers work across corporate macOS, Windows, and Linux laptops without routing traffic through a private VPC load balancer or distributing custom internal root CA certificates.

Choose one of three Control Plane authentication topologies (`--auth-mode`):

- **`--auth-mode gcp_identity` (Default — Cloud Run Built-in IAP + Cloud Identity Groups API):** Control Plane (`agy-control-plane-<env>`) enables `iap_enabled = true`. Users sign in via Google Cloud Identity SSO with zero password screen and must match `--iap-members` (`roles/iap.httpsResourceAccessor`). Live group discovery and directory sync use `cloudidentity.googleapis.com/v1` with `--gcp-customer-id C0xxxxxxx` and the Google Admin **Groups Reader** role on `agy-control-plane-sa-<env>`.
- **`--auth-mode oidc_sso` (Enterprise OIDC Auth Code + PKCE SSO):** Control Plane disables IAP (`enable_control_plane_iap = false`, `invoker_iam_disabled = true`, zero `allUsers` IAM bindings) and authenticates browsers via `GET /api/v1/auth/oidc/start` and `/api/v1/auth/oidc/callback` against Microsoft Entra ID (`entra_id`), Generic OIDC (`generic_oidc`: Okta / Ping / Keycloak), or Google OAuth2 (`gcp_cloud_identity`). Public `/api/v1/auth/register` is blocked (`HTTP 403`). A one-time Day-0 setup password (`agy-bootstrap-admin-password-<env>`) unlocks Steps 1–4 and retires permanently on Step 4 (`retireBootstrapAdmin: true`).
- **`--auth-mode local_pilot` (No-IdP Standalone Local Mode; alias: `self_serve`):** Control Plane disables IAP (`invoker_iam_disabled = true`, zero `allUsers` IAM bindings) and enforces signed HTTP-only `agy_session` cookies (`scrypt` passwords), optional self-registration (`allowLocalSelfRegistration`), optional `--allowed-domains`, and optional `--require-invite-code`.

In all three auth modes:
- **Gateway (`agy-litellm-gateway-<env>`):** Exposed over Google-managed Cloud Run HTTPS (`invoker_iam_disabled = true`, zero `allUsers` bindings) and authenticated by revocable LiteLLM virtual keys (`Authorization: Bearer sk-...`).
- **Private State:** Cloud SQL PostgreSQL 16 and Memorystore Redis 7.2 remain private-IP-only over VPC peering (PSA).
- **Zero-Mock Bootstrap & Live BigQuery:** Defaults to `--seed-mode bootstrap` using [`config/starter-bootstrap.json`](../config/starter-bootstrap.json) (or a customized customer template from `config/starter-bootstrap.*.example.json`) with `$0` mock spend and live BigQuery telemetry (`BQ_FINOPS_TABLE`, optional `BQ_SOC_AUDIT_TABLE`, and optional `BQ_BILLING_EXPORT_TABLE`).

### Deploy with `infra/scripts/deploy.sh`

**Variant A1: Google Cloud Identity + Cloud Run IAP (`--auth-mode gcp_identity`):**

```bash
cp config/starter-bootstrap.gcp-identity.example.json /tmp/bootstrap-gcp.json
# Customize organization, teams, gcpDomain, gcpCustomerId, and roleMappings

bash infra/scripts/deploy.sh \
  --project <PROJECT_ID> \
  --region us-central1 \
  --env pilot \
  --mode multi_device \
  --auth-mode gcp_identity \
  --gcp-customer-id C0xxxxxxx \
  --seed-mode bootstrap \
  --bootstrap-config /tmp/bootstrap-gcp.json \
  --sizing pilot \
  --iap-members "user:admin@your-company.com,domain:your-company.com" \
  --yes
```

*(If `--gcp-customer-id` is omitted in `gcp_identity` mode, `deploy.sh` attempts auto-detection via `gcloud organizations list --format='value(owner.directoryCustomerId)'`.)*

**Variant A2: Enterprise OIDC Auth Code + PKCE (`--auth-mode oidc_sso`, Entra ID or Okta / Ping / Keycloak):**

```bash
cp config/starter-bootstrap.entra-id.example.json /tmp/bootstrap-oidc.json
# Or copy config/starter-bootstrap.oidc.example.json for Okta / Ping / Keycloak

export OIDC_ISSUER_URL="https://login.microsoftonline.com/<TENANT_ID>/v2.0"
export OIDC_CLIENT_ID="<APP_CLIENT_ID>"

bash infra/scripts/deploy.sh \
  --project <PROJECT_ID> \
  --region us-central1 \
  --env pilot \
  --mode multi_device \
  --auth-mode oidc_sso \
  --seed-mode bootstrap \
  --bootstrap-config /tmp/bootstrap-oidc.json \
  --sizing pilot \
  --yes
```

*(When `IDP_PROVIDER` is omitted in `oidc_sso` mode, `deploy.sh` auto-infers `entra_id` for `microsoftonline.com`, `gcp_cloud_identity` for `https://accounts.google.com`, and `generic_oidc` otherwise.)*

**Variant A3: No-IdP Standalone Local Pilot (`--auth-mode local_pilot`):**

```bash
cp config/starter-bootstrap.standalone.example.json /tmp/bootstrap-standalone.json

bash infra/scripts/deploy.sh \
  --project <PROJECT_ID> \
  --region us-central1 \
  --env pilot \
  --mode multi_device \
  --auth-mode local_pilot \
  --seed-mode bootstrap \
  --bootstrap-config /tmp/bootstrap-standalone.json \
  --sizing pilot \
  --allowed-domains "your-company.com,partner.org" \
  --require-invite-code \
  --yes
```

To connect Cloud Billing reconciliation at deploy time, add `--bq-billing-export-table "<BILLING_PROJECT>.<DATASET>.gcp_billing_export_v1_<ID>"`.

To create a new project and link your open billing account automatically, replace `--project <PROJECT_ID>` with `--create-project` (optionally setting `ORG_ID`, `FOLDER_ID`, and `BILLING_ACCOUNT_ID` environment variables).

### What `deploy.sh` Automates

1. **Project & Billing:** Verifies (or creates) `<PROJECT_ID>` and confirms active billing.
2. **Vertex AI Audit Logs:** Merges `DATA_READ` and `DATA_WRITE` Data Access audit configs for `aiplatform.googleapis.com` without overwriting existing project IAM bindings.
3. **Bootstrap (`infra/scripts/bootstrap_gcp.sh`):** Enables 22 required GCP APIs (including `cloudidentity.googleapis.com`, `iap.googleapis.com`, `cloudscheduler.googleapis.com`, `modelarmor.googleapis.com`, `dlp.googleapis.com`, and `dns.googleapis.com`), creates Artifact Registry repo `agy-governance`, provisions regional Cloud DLP inspect/de-identify templates (`agy-sdp-inspect-<env>`, `agy-sdp-deidentify-<env>`) and the Model Armor template (`agy-enterprise-sdp-template`), grants `roles/dlp.reader` + `roles/dlp.user` to the Model Armor service agent, and seeds the 7 Secret Manager secret versions (`agy-litellm-master-key`, `agy-litellm-salt-key`, `agy-pg-password`, `agy-oidc-client-secret`, `agy-session-secret`, `agy-bootstrap-admin-password`, `agy-self-serve-invite-code`).
4. **Remote Cloud Build:** Creates least-privilege builder SA `agy-cloudbuild-sa-<env>`, builds both nonroot container images remotely in `<REGION>`, and pins immutable `@sha256:` image digests (skipped when `--skip-build` is passed).
5. **Terraform Config & Imports:** Writes `infra/terraform/terraform.tfvars`, runs `terraform init`, and idempotently imports all 7 pre-seeded Secret Manager shells plus any existing Cloud KMS key ring / crypto key.
6. **Terraform Apply:** Runs `terraform validate`, `terraform plan`, and `terraform apply`, then prints `admin_console_url`, `gateway_endpoint_url`, `control_plane_sa_email`, `gcp_directory_customer_id`, `bootstrap_reset_job_name`, topology-specific Day-0 instructions (Google Admin Groups Reader for `gcp_identity`, Redirect URI + Secret Manager commands for `oidc_sso`, or Secret Manager access commands for `local_pilot`), and laptop onboarding commands. (If `--enable-test-vm` is passed, an optional Step 7 uploads the loopback helper and test suite to `agy-cli-test-vm-<env>` over IAP SSH.)

### Configuring `--iap-members` (`gcp_identity` Mode)

Pass a comma-separated list of Google Cloud IAM principals prefixed with `user:`, `group:`, `domain:`, or `serviceAccount:`:

```bash
--iap-members "user:admin@your-company.com,group:eng-developers@your-company.com"
```

> **Security:** `deploy.sh` and Terraform variable validation both reject `allUsers` and `allAuthenticatedUsers`. When `ADMIN_USER_EMAIL` is set (defaulting to the active human `gcloud` account), Terraform also adds `user:<admin_user_email>` to the IAP accessor list. To tighten access or switch auth modes after deployment without rebuilding container images, re-run `deploy.sh` with `--skip-build`.
>
> **Domain Restricted Sharing:** If your organization enforces `constraints/iam.managed.allowedPolicyMembers` or `constraints/iam.allowedPolicyMemberDomains`, every principal in `--iap-members` must belong to an allowlisted organization domain. If you need cross-domain access without modifying org policies, deploy with `--auth-mode oidc_sso` or `--auth-mode local_pilot`.

### Day-0 Secrets & OIDC Client Secret Management

`bootstrap_gcp.sh` and `deploy.sh` never print secret values to stdout or logs.

1. **Retrieve Day-0 Bootstrap Admin Password (`oidc_sso` and `local_pilot` modes only):**
   ```bash
   gcloud secrets versions access latest \
     --secret="agy-bootstrap-admin-password-<ENV_NAME>" \
     --project="<PROJECT_ID>"
   ```
   *(In `gcp_identity` IAP mode, this password is never used; local password login is disabled.)*

2. **Retrieve Local Registration Invite Code (`local_pilot` with `--require-invite-code` only):**
   ```bash
   gcloud secrets versions access latest \
     --secret="agy-self-serve-invite-code-<ENV_NAME>" \
     --project="<PROJECT_ID>"
   ```

3. **Upload Corporate OIDC Client Secret (`oidc_sso` mode, Entra Graph sync, or `--oidc-enforce true`):**
   `bootstrap_gcp.sh` seeds a placeholder value in `agy-oidc-client-secret-<env>` so services start cleanly before IdP registration. Upload your real client secret before enabling browser OIDC SSO or Entra Graph directory sync:
   ```bash
   printf '%s' '<YOUR_OIDC_CLIENT_SECRET>' | \
     gcloud secrets versions add "agy-oidc-client-secret-<ENV_NAME>" \
       --data-file=- \
       --project="<PROJECT_ID>" \
       --quiet
   ```
   Register `https://<admin_console_url>/api/v1/auth/oidc/callback` as the Redirect URI in Entra ID, Okta, Ping, Keycloak, or Google OAuth2. See [Admin Onboarding Guide Section 2](admin-onboarding.md#2-day-0-prerequisite-idp-grants-for-live-directory-sync) for full IdP grant steps.

### Optional Custom Domains & Cloud Armor

By default in `multi_device` mode, leave `--gateway-url` and `--portal-url` empty so Terraform resolves the deterministic Cloud Run v2 HTTPS URLs (`https://agy-litellm-gateway-<env>-<PROJECT_NUMBER>.<REGION>.run.app` and `https://agy-control-plane-<env>-<PROJECT_NUMBER>.<REGION>.run.app`).

To serve the endpoints under corporate hostnames (for example, `https://agy-gateway.your-company.com` and `https://ai-portal.your-company.com`) or add WAF / DDoS / IP-allowlist rules:

1. Create a Global External Application Load Balancer backed by Serverless NEGs pointing to `agy-litellm-gateway-<env>` and `agy-control-plane-<env>` with Google-managed TLS certificates.
2. Attach a **Google Cloud Armor** security policy to the Gateway backend service (for example, rate-limiting unauthenticated bursts or restricting source CIDRs to corporate egress IPs) and configure Cloud Run ingress accordingly (`INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER`).
3. Re-run `deploy.sh --skip-build` (or `terraform apply`) with `--gateway-url "https://agy-gateway.your-company.com"` and `--portal-url "https://ai-portal.your-company.com"` so MDM configs, CORS allowlists, OIDC redirect URIs, and `HTTP 429` `/topup` links reference the custom domains.

---

## 3. Option B: Private Corporate VPC Deployment (`internal_vpc`)

Use `internal_vpc` mode when security policy prohibits internet-facing endpoints and all developer workstations connect over Cloud VPN or Cloud Interconnect.

- Both Cloud Run services enforce `INGRESS_TRAFFIC_INTERNAL_ONLY`.
- `modules/networking` creates a Regional Internal HTTPS ALB (`INTERNAL_MANAGED`), `/23` proxy-only subnet (`10.42.240.0/23`), Serverless NEGs, and a `MODERN` SSL policy (`TLS_1_2` minimum).
- Supports `--seed-mode bootstrap`, `--auth-mode gcp_identity` (with `--oidc-enforce true`), `--auth-mode oidc_sso`, or `--auth-mode local_pilot`, `--bq-billing-export-table`, and `ENABLE_CONSOLE_SOC_AUDIT_VIEWER=false` for air-gapped SOC deployments.

### Deploy with `infra/scripts/deploy.sh`

```bash
export FINOPS_VIEWER_GROUP_EMAIL="finops-viewers@your-company.com"
export SOC_AUDIT_GROUP_EMAIL="secops-audit@your-company.com"
export IDP_PROVIDER="entra_id"
export OIDC_ISSUER_URL="https://login.microsoftonline.com/<TENANT_ID>/v2.0"
export OIDC_CLIENT_ID="<ENTRA_APP_CLIENT_ID>"

bash infra/scripts/deploy.sh \
  --project <PROJECT_ID> \
  --region us-central1 \
  --env prod \
  --mode internal_vpc \
  --auth-mode oidc_sso \
  --seed-mode bootstrap \
  --bootstrap-config config/starter-bootstrap.entra-id.example.json \
  --sizing ha_prod \
  --gateway-url "https://agy-gateway.corp.internal" \
  --portal-url "https://ai-portal.corp.internal" \
  --oidc-enforce true
```

### Attaching a Corporate PKI TLS Certificate

If `INTERNAL_ALB_SSL_CERT_ID` is empty, `deploy.sh --mode internal_vpc` sets `create_self_signed_internal_cert = true`, generating a self-signed Internal Root CA, regional SSL cert, and Private Cloud DNS zone (`corp.internal`) for evaluation.

For corporate production deployments, attach a certificate signed by your internal PKI (with SANs covering both `agy-gateway.corp.internal` and `ai-portal.corp.internal`):

```bash
gcloud compute ssl-certificates create agy-internal-tls-prod \
  --certificate=corp-gateway.crt \
  --private-key=corp-gateway.key \
  --region="<REGION>" \
  --project="<PROJECT_ID>"
```

Pass the returned resource self-link via `INTERNAL_ALB_SSL_CERT_ID` before running `deploy.sh` (or set `internal_alb_ssl_certificate_id` and `create_self_signed_internal_cert = false` in `terraform.tfvars` and run `terraform apply`).

### Private Cloud DNS & MDM Root CA

1. Retrieve the private ALB IP from Terraform:
   ```bash
   terraform -chdir=infra/terraform output -raw internal_alb_ip
   ```
2. When using a corporate PKI certificate (`INTERNAL_ALB_SSL_CERT_ID`), create Private Cloud DNS (or corporate DNS) `A` records pointing `agy-gateway.corp.internal` and `ai-portal.corp.internal` to `internal_alb_ip`. (When `create_self_signed_internal_cert = true`, Terraform provisions the private `corp.internal` Cloud DNS zone and both `A` records automatically.)
3. Distribute your corporate Root CA PEM file to workstations via MDM and reference its path in `admin_settings.json` (`"caCertPath": "/etc/antigravity/corp-ca.pem"`).

### VPC Service Controls (VPC-SC)

Enroll `<PROJECT_ID>` into your organization's VPC-SC perimeter restricting:
- `aiplatform.googleapis.com`
- `modelarmor.googleapis.com`
- `bigquery.googleapis.com`
- `secretmanager.googleapis.com`
- `sqladmin.googleapis.com`

> **Operational Note:** In `multi_device` mode (all 3 auth modes) or whenever Cloud Run IAP is enabled, Terraform routes the 15-minute IdP sync through Cloud Run v2 Job `agy-idp-directory-sync-job-<env>` (`apps/api/src/idpSyncJob.ts`). In strict `internal_vpc` VPC-SC perimeters where Cloud Scheduler cannot invoke `*.run.app` targets directly, route the 15-minute IdP sync through a Cloud Run Job or the private Internal ALB endpoint.

---

## 4. `deploy.sh` Flag & Environment Reference

| CLI Flag | Default | Description |
| :--- | :--- | :--- |
| `--project <PROJECT_ID>` | *(required unless `--create-project`)* | Target existing GCP project ID (or desired ID when creating). |
| `--create-project` | `false` | Auto-discover org/billing account, create project, and link billing. |
| `--region <REGION>` | `asia-southeast1` | Primary GCP region for Cloud Run, Cloud SQL, Redis, BigQuery, KMS, and Model Armor. |
| `--zone <ZONE>` | `<region>-b` | Compute zone when `--enable-test-vm` is set. |
| `--env <ENV_NAME>` | `pilot` | Environment suffix appended to GCP resource names (lowercase, max 15 chars). |
| `--mode <multi_device\|internal_vpc>` | `multi_device` | Ingress profile (`multi_device` direct Cloud Run vs. `internal_vpc` Internal ALB). |
| `--auth-mode <gcp_identity\|oidc_sso\|local_pilot>` | `gcp_identity` | Control Plane authentication mode (`gcp_identity` Cloud Run IAP; `oidc_sso` browser OIDC Auth Code + PKCE; `local_pilot` standalone no-IdP local sessions, alias `self_serve`). |
| `--gcp-customer-id <C0...>` | Auto-detected in `gcp_identity` | Google Workspace / Cloud Identity directory customer ID for live Cloud Identity Groups API sync. |
| `--seed-mode <bootstrap\|demo\|none>` | `bootstrap` | Database seed mode (`bootstrap` = `$0` mock spend starter hierarchy; `demo` = synthetic evaluation rows; `none` = empty schema). |
| `--bootstrap-config <PATH>` | `../../config/starter-bootstrap.json` | Path to declarative starter-bootstrap JSON file injected into `BOOTSTRAP_CONFIG_JSON` (customer IdP templates live in `config/starter-bootstrap.*.example.json`). |
| `--allowed-domains "<csv>"` | *(empty — any domain)* | Comma-separated email domains permitted to self-register in `local_pilot` / `self_serve` mode (e.g., `"your-company.com,partner.org"`). |
| `--require-invite-code` | `false` | Mounts Secret Manager secret `agy-self-serve-invite-code-<env>` as `SELF_SERVE_INVITE_CODE` to gate `local_pilot` / `self_serve` registration. |
| `--bq-billing-export-table <FQN>` | *(empty)* | Optional BigQuery Standard Cloud Billing Export table FQN (`project.dataset.gcp_billing_export_v1_...`) for live Overview reconciliation. |
| `--sizing <pilot\|ha_prod>` | `pilot` | Data-tier availability and machine sizing preset. |
| `--iap-members "<csv>"` | `user:<active_gcloud_user>` | Comma-separated IAP principals granted `roles/iap.httpsResourceAccessor` when IAP is enabled. |
| `--gateway-url <URL>` | Auto-derived | Optional custom HTTPS URL for Gateway. |
| `--portal-url <URL>` | Auto-derived | Optional custom HTTPS URL for Control Plane / Developer Portal. |
| `--oidc-enforce <true\|false>` | `false` (`pilot`) / `true` (`ha_prod`) | Enforces cryptographic OIDC JWT verification and RBAC on Control Plane API routes. |
| `--enable-test-vm` | `false` | Provisions a private no-public-IP Debian 12 IAP test VM (`agy-cli-test-vm-<env>`). |
| `--skip-build` | `false` | Skips Cloud Build and reuses existing immutable `@sha256:` image digests from Artifact Registry. |
| `--yes`, `-y` | `false` | Skips confirmation prompt and runs `terraform apply -auto-approve`. |

Optional environment overrides supported by `deploy.sh`: `LITELLM_BASE_IMAGE` (default `ghcr.io/berriai/litellm:main-stable`), `AR_REPO`, `MODEL_ARMOR_TEMPLATE_ID`, `IDP_PROVIDER`, `GCP_DIRECTORY_CUSTOMER_ID`, `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, `AUTH_MODE`, `SEED_MODE`, `BOOTSTRAP_CONFIG`, `ALLOWED_DOMAINS`, `SELF_SERVE_REQUIRE_INVITE_CODE`, `BQ_BILLING_EXPORT_TABLE`, `ENABLE_CONSOLE_SOC_AUDIT_VIEWER`, `FINOPS_VIEWER_GROUP_EMAIL`, `SOC_AUDIT_GROUP_EMAIL`, `ADMIN_USER_EMAIL`, `INTERNAL_ALB_SSL_CERT_ID`, `PROMPT_AUDIT_RETENTION_DAYS`, `ORG_ID`, `FOLDER_ID`, `BILLING_ACCOUNT_ID`.

---

## 5. Sizing Guide (`pilot` vs. `ha_prod`)

| Resource / Setting | `--sizing pilot` | `--sizing ha_prod` | Terraform Variable |
| :--- | :--- | :--- | :--- |
| **Cloud SQL Availability** | `ZONAL` | `REGIONAL` (multi-zone HA) | `pg_availability_type` |
| **Cloud SQL Machine Tier** | `db-custom-2-7680` (2 vCPU / 7.5 GiB) | `db-custom-4-15360` (4 vCPU / 15 GiB) | `pg_tier` |
| **Cloud SQL Deletion Protection** | `false` | `true` | `pg_deletion_protection` |
| **Memorystore Redis Tier** | `BASIC` | `STANDARD_HA` | `redis_tier` |
| **Memorystore Redis Memory** | `1` GiB | `4` GiB | `redis_memory_size_gb` |
| **SOC Prompt Audit Retention** | `30` days | `90` days | `prompt_audit_retention_days` |
| **Control Plane `OIDC_ENFORCE`** | `false` | `true` | `oidc_enforce` |
| **Gateway Cloud Run Scaling** | `min=1`, `max=20` (`4 vCPU / 8 GiB`) | `min=1`, `max=20` (`4 vCPU / 8 GiB`) | `modules/cloud_run/main.tf` |
| **Control Plane Cloud Run Scaling** | `min=1`, `max=5` (`2 vCPU / 2 GiB`) | `min=1`, `max=5` (`2 vCPU / 2 GiB`) | `modules/cloud_run/main.tf` |

---

## 6. Manual Terraform Workflow (GitOps / CI Pipelines)

Teams managing infrastructure through Terraform Cloud, Atlantis, or CI pipelines can deploy without `deploy.sh`:

1. **Configure a Remote Backend:** Add a CMEK-encrypted GCS backend block in `infra/terraform/backend.tf` so `terraform.tfstate` is never stored on local disk or committed to Git.
2. **Bootstrap APIs, Model Armor, and Secret Versions:**
   ```bash
   export GCP_PROJECT_ID="<PROJECT_ID>"
   export GCP_REGION="<REGION>"
   export ENV_NAME="prod"
   bash infra/scripts/bootstrap_gcp.sh
   ```
3. **Build & Pin Container Images via Cloud Build:**
   ```bash
   gcloud builds submit ./gateway \
     --region="${GCP_REGION}" \
     --tag "${GCP_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/agy-governance/agy-litellm-gateway:main-stable" \
     --project "${GCP_PROJECT_ID}"

   gcloud builds submit . \
     --region="${GCP_REGION}" \
     --project "${GCP_PROJECT_ID}" \
     --config /dev/stdin <<CBEOF
   steps:
     - name: gcr.io/cloud-builders/docker
       args:
         - "build"
         - "-f"
         - "apps/api/Dockerfile"
         - "-t"
         - "${GCP_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/agy-governance/agy-control-plane:v1.0.0"
         - "."
   images:
     - "${GCP_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/agy-governance/agy-control-plane:v1.0.0"
   options:
     logging: CLOUD_LOGGING_ONLY
   CBEOF
   ```
   Resolve immutable `@sha256:` digests with `gcloud artifacts docker images describe <TAG> --format='value(image_summary.fully_qualified_digest)'`. Run the Control Plane build before writing `infra/terraform/terraform.tfvars` (or pass `--ignore-file` excluding `.git/`, `node_modules/`, `infra/terraform/.terraform/`, `infra/terraform/*.tfstate*`, and `infra/terraform/terraform.tfvars`).
4. **Prepare `terraform.tfvars` & Import Secret Shells:**
   - For `multi_device`, copy `infra/terraform/terraform.tfvars.multi-device.example` to `infra/terraform/terraform.tfvars`.
   - For `internal_vpc`, copy `infra/terraform/terraform.tfvars.example` to `infra/terraform/terraform.tfvars`.
   - Populate `project_id`, `region`, `environment`, `auth_mode` (`"gcp_identity"`, `"oidc_sso"`, or `"local_pilot"`), `idp_provider` (`"gcp_cloud_identity"`, `"entra_id"`, `"generic_oidc"`, or `"standalone_local"`), `gcp_directory_customer_id` (for Google Cloud Identity live sync), `seed_mode`, `bootstrap_config_file` (one of the 5 `config/starter-bootstrap*.json` files or a custom path), `enable_console_soc_audit_viewer`, `bq_billing_export_table`, `self_serve_allowed_domains`, `self_serve_require_invite_code`, `gateway_image`, `control_plane_image`, IAM groups, and OIDC / IAP fields. Never commit `terraform.tfvars`.
   ```bash
   cd infra/terraform
   terraform init

   for s in \
     agy-pg-password \
     agy-litellm-master-key \
     agy-litellm-salt-key \
     agy-oidc-client-secret \
     agy-session-secret \
     agy-bootstrap-admin-password \
     agy-self-serve-invite-code; do
     terraform import "module.security.google_secret_manager_secret.secrets[\"${s}\"]" \
       "projects/${GCP_PROJECT_ID}/secrets/${s}-${ENV_NAME}" || true
   done

   terraform validate
   terraform plan -out=deploy.tfplan
   terraform apply deploy.tfplan
   ```
5. **Post-Apply Database & BigQuery Setup:**
   - **Cloud SQL schemas:** Both databases initialize automatically on first Cloud Run startup (`gateway/entrypoint.sh` runs LiteLLM Prisma schema pre-flight against `litellm`; `PgControlPlaneRepository.init()` initializes `agy_control_plane` matching `db/schema.sql`, and `SEED_MODE=bootstrap` loads your starter config).
   - **Live Control Plane BigQuery Telemetry:** Terraform injects `BQ_FINOPS_TABLE`, optional `BQ_SOC_AUDIT_TABLE` (when `enable_console_soc_audit_viewer = true`), and optional `BQ_BILLING_EXPORT_TABLE` automatically so `bigqueryTelemetry.ts` reads live BigQuery tables immediately.
   - **Optional SQL BI Views:** Replace `<PROJECT_ID>` and `<BILLING_EXPORT_TABLE>` in [`db/bigquery_views.sql`](../db/bigquery_views.sql) and execute it in BigQuery if you also want `v_finops_hierarchy_monthly` and `v_reconciliation_daily` for Looker Studio or ad-hoc SQL.

---

## 7. Post-Deployment Verification

### Option A (`multi_device`): 8-Gate E2E Suite

Run directly from any authenticated workstation (requires `curl`, `python3`, `gcloud`, and `agy >= 1.2.15`):

```bash
bash scripts/verify_multi_device_gateway.sh \
  --project <PROJECT_ID> \
  --region <REGION> \
  --env <ENV_NAME> \
  --auth-mode gcp_identity
```

*(Pass `--auth-mode oidc_sso` or `--auth-mode local_pilot` — alias `self_serve` — to match your deployed topology; if omitted, the script auto-detects `auth_mode` from Terraform outputs or `/api/v1/ops/capabilities`.)*

Optional overrides: `--gateway-url <URL>`, `--control-plane-url <URL>`, `--admin-email <EMAIL>`, `--admin-password-secret <NAME>`, `--invite-code-secret <NAME>`, `--impersonate-service-account <SA>`, `--iap-audience <OAUTH_CLIENT_ID>`, `--cp-token <TOKEN>` (or `CP_AUTH_TOKEN`), and `--keep-onboarding-completed`.

> **Note on Auth Mode Verification:**
> - In `gcp_identity` mode, Gate 3 authenticates programmatically to the IAP-protected Control Plane by impersonating `agy-idp-sync-sa-<env>` (which holds `roles/iap.httpsResourceAccessor`), or using `--iap-audience <OAUTH_CLIENT_ID>` / `--cp-token <TOKEN>`. Ensure your operator account holds `roles/iam.serviceAccountTokenCreator` on `agy-idp-sync-sa-<env>` (granted automatically to `admin_user_email`).
> - In `oidc_sso` mode, Gate 1 verifies `/api/v1/auth/oidc/start` responds cleanly and `/api/v1/auth/register` returns `HTTP 403`. Gate 3 authenticates using `--cp-token` (OIDC Bearer) or the Day-0 bootstrap admin password from `agy-bootstrap-admin-password-<env>` (if not yet retired; pass `retireBootstrapAdmin: false` is used automatically in Gate 4 to keep E2E runs repeatable).
> - In `local_pilot` (`self_serve`) mode, Gate 3 reads `agy-bootstrap-admin-password-<env>` in memory from Secret Manager (never printed), logs in via `POST /api/v1/auth/login` to capture the signed `agy_session` cookie, and Gate 4 tests `POST /api/v1/auth/register` (using `agy-self-serve-invite-code-<env>` when required, or verifying `HTTP 403` and provisioning via `/api/v1/onboarding/users` when `allowLocalSelfRegistration` is `false`).

The script validates 8 end-to-end gates:
1. **Control Plane Unauthenticated Gate:** In `gcp_identity`, unauthenticated `/` and `/api/v1/ops/settings` are rejected by IAP (`HTTP 302`/`401`/`403`). In `oidc_sso` and `local_pilot`, `/` and public `/api/v1/ops/capabilities` return `HTTP 200` while protected endpoints (`/api/v1/ops/settings`, `/api/v1/hierarchy`, `/api/v1/logs/soc`) return `HTTP 401`; in `oidc_sso`, `/api/v1/auth/oidc/start` is probed and `/api/v1/auth/register` must return `HTTP 403`.
2. **Gateway Unauthenticated Gate:** Unauthenticated Gateway inference returns `HTTP 401`.
3. **Health, Capabilities, 11-Model Catalog, Zero-Mock Hierarchy & MDM:** Authenticated `/api/v1/health` returns `dbDriver == "postgres"` (`dbConnected == true`), `redisMode == "redis"` (`redisConnected == true`), `litellmMode == "remote"`; `/api/v1/ops/capabilities` confirms `seedMode == "bootstrap"`, `enableGatewaySimulator == false`, `telemetrySource == "bigquery"`; `GET /api/v1/models` returns only the 11 latest models (4 Gemini 4 enabled plus 7 latest 3P models, zero legacy `gemini-2.5-*`, `gemini-3.1-*`, or `gemini-3.8-flash` rows); `/api/v1/hierarchy` confirms zero legacy mock markers; and `/api/v1/ops/mdm-config/phase1` emits the public Cloud Run URL with `defaultModelId == "gemini-4-hydrogen"` and `caCertPath` omitted.
4. **Reordered 4-Step Onboarding Smoke, Enrollment/RBAC & Key Mint:** Exercises `/api/v1/onboarding/status`, Step 1 (`/test-idp` + `/idp`), Step 2 (`/billing`), Step 3 (`/role-mappings` with `unmappedUserPolicy` and `defaultTeamId`), and Step 4 (`/sync-idp-users` + `/complete` with `retireBootstrapAdmin: false`) non-destructively; verifies mode-appropriate user enrollment and developer RBAC `HTTP 403` on admin/SOC endpoints; and mints a live LiteLLM virtual key via `POST /api/v1/portal/keys/issue`.
5. **Direct HTTPS `agy` CLI & Live LLM Test Console:** Executes `agy models` and `agy --model gemini-4-hydrogen -p "Reply with exactly MULTI_DEVICE_LIVE_OK"` directly against the Cloud Run HTTPS URL without Google sign-in prompts, then calls `POST /api/v1/models/gemini-4-hydrogen/test` and asserts `HTTP 200`, `executionMode == "live_gateway"`, and a non-empty Vertex AI `responseText`.
6. **90% Auto-Downgrade:** Sets a 90% user budget cap and confirms a `gemini-4-neon` SSE request returns `HTTP 200` with `X-AGY-Budget-Action: downgraded` and `X-AGY-Served-Model` switched to `gemini-4-hydrogen`.
7. **100% Hard-Stop & Top-Up Unlock:** Sets a 100% cap, confirms `HTTP 429` containing `<ADMIN_CONSOLE_URL>/topup`, submits and approves a `+$25` Manager Top-Up, and confirms `agy --model gemini-4-hydrogen -p "Reply with UNLOCKED_OK"` succeeds immediately.
8. **Model Armor Inline SDP, Live BigQuery Telemetry, Cloud Trace Deep Link & Logout:** Streams a synthetic SSN (`123-45-6780`) through Model Armor inline SDP (`gemini-4-hydrogen:streamGenerateContent?alt=sse`), asserts `HTTP 200` with no raw SSN in the stream, polls live Control Plane BigQuery endpoints (`/api/v1/overview`, `/api/v1/logs/finops`, `/api/v1/logs/soc`) asserting honest billing reconciliation status and `MASKED` audit rows, queries `GET /api/v1/logs/traces/<live_trace_id>` asserting `HTTP 200`, `source == "bigquery"`, and a valid `cloudTraceUrl`, runs Cloud Logging (`auth_method=gateway`) + BigQuery CLI queries, verifies `POST /api/v1/auth/logout` clears the session cookie in `local_pilot` mode, and restores `onboardingCompleted=false` if it started `false` (unless `--keep-onboarding-completed` is set).

### Option B (`internal_vpc`): Private Network Smoke Suite

From a corporate workstation connected over VPN/Interconnect (or from the optional IAP test VM):

```bash
bash scripts/verify_gateway.sh "https://agy-gateway.corp.internal" "<TEST_VIRTUAL_API_KEY>"
```

This checks unauthenticated rejection (`401`/`403`), native `genai` SSE streaming with `auth_method=gateway` User-Agent forwarding, 3P Claude `protojson` tool-schema normalization, and Model Armor streaming SDP.

If you deployed with `--enable-test-vm`, run the full 8-gate test suite inside the VPC via IAP SSH:

```bash
gcloud compute ssh "agy-cli-test-vm-<ENV_NAME>" \
  --zone="<REGION>-b" \
  --project="<PROJECT_ID>" \
  --tunnel-through-iap \
  --command="bash /tmp/verify_argolis_agy_cli.sh <PROJECT_ID>"
```

---

## 8. Safe Teardown

### Removing Gateway Resources Only (Preserving the GCP Project)

> **Warning:** If `<PROJECT_ID>` hosts other workloads, **never** run `gcloud projects delete`. Destroy only the Terraform-managed `agy-*` stack.

1. If deployed with `--sizing ha_prod`, disable Cloud SQL deletion protection first by setting `pg_deletion_protection = false` in `infra/terraform/terraform.tfvars` and applying:
   ```bash
   terraform -chdir=infra/terraform apply -target=module.data.google_sql_database_instance.agy_pg
   ```
2. Destroy the Terraform stack:
   ```bash
   terraform -chdir=infra/terraform destroy
   ```
3. Check for any lingering custom `agy-*` firewall rules if VPC deletion stalls:
   ```bash
   gcloud compute firewall-rules list \
     --project="<PROJECT_ID>" \
     --filter="name~^agy-" \
     --format="value(name)"
   ```

### Redeployment Caveats in the Same Project

- **Cloud KMS Key Rings Cannot Be Deleted:** `agy-governance-kr-<env>` and `agy-soc-prompt-audit-key` remain in GCP after `terraform destroy`. `deploy.sh` detects and imports them automatically when redeploying with the same `--env`.
- **Cloud SQL 7-Day Name Hold:** Deleted Cloud SQL instance names (`agy-budget-pg-<env>`) cannot be reused for up to 7 days. Pass a new `--env` suffix (for example, `--env pilot2`) if redeploying immediately in the same project.
- **Clean Database Reset Without Teardown:** To reset a staging environment's hierarchy and budgets cleanly back to your declarative starter JSON without destroying GCP infrastructure, run `gcloud run jobs execute "agy-bootstrap-reset-job-<ENV_NAME>" --region="<REGION>" --project="<PROJECT_ID>" --wait` (see [Admin Onboarding Guide](admin-onboarding.md#5-re-opening-the-wizard-or-cleanly-resetting-a-staging-database)).
- **Dedicated Sandbox Deletion:** For isolated sandboxes with no other workloads, `infra/scripts/destroy_argolis.sh <PROJECT_ID> --env <ENV_NAME> --delete-project` verifies `terraform.tfvars` `project_id` parity, blocks `@google.com` or service account `gcloud` identities, scans for non-`agy-*` Cloud Run services, Compute VMs, and VPC networks, and refuses project deletion if any exist.

---

## Next Steps

- Complete Day-0 IdP grants and the 4-Step Admin Onboarding Wizard: [Admin Onboarding Guide](admin-onboarding.md)
- Onboard developers and configure workstations: [Developer Onboarding Guide](developer-onboarding.md)
- Manage budgets, top-ups, reconciliation, directory sync, and triage: [Operations Runbook](operations-runbook.md)
- Review repository layout: [Repository Overview](../README.md)
