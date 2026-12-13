#!/usr/bin/env bash
# Bootstrap required Google Cloud APIs (including Cloud Scheduler, IAP & Cloud DNS),
# Artifact Registry, region-aware Model Armor baseline template, and initial Secret Manager
# secret versions prior to Terraform apply.
set -euo pipefail

PROJECT_ID="${GCP_PROJECT_ID:?Set GCP_PROJECT_ID (e.g. export GCP_PROJECT_ID=my-corp-agy-prod)}"
REGION="${GCP_REGION:-us-central1}"
ENV_NAME="${ENV_NAME:-prod}"
MODEL_ARMOR_TEMPLATE="${MODEL_ARMOR_TEMPLATE_ID:-agy-enterprise-sdp-template}"
AR_REPO="${AR_REPO:-agy-governance}"
LITELLM_BASE_IMAGE="${LITELLM_BASE_IMAGE:-ghcr.io/berriai/litellm-non_root:main-stable}"
GW_IMAGE_TAG="${GW_IMAGE_TAG:-main-stable}"
CP_IMAGE_TAG="${CP_IMAGE_TAG:-v1.0.0}"

REQUIRED_APIS=(
  aiplatform.googleapis.com
  modelarmor.googleapis.com
  dlp.googleapis.com
  compute.googleapis.com
  run.googleapis.com
  sqladmin.googleapis.com
  redis.googleapis.com
  secretmanager.googleapis.com
  cloudkms.googleapis.com
  bigquery.googleapis.com
  pubsub.googleapis.com
  cloudtrace.googleapis.com
  logging.googleapis.com
  servicenetworking.googleapis.com
  artifactregistry.googleapis.com
  cloudscheduler.googleapis.com
  cloudbuild.googleapis.com
  iap.googleapis.com
  dns.googleapis.com
  iam.googleapis.com
  cloudresourcemanager.googleapis.com
)

echo "==> [1/5] Enabling required Google Cloud APIs in project ${PROJECT_ID}..."
gcloud services enable "${REQUIRED_APIS[@]}" --project="${PROJECT_ID}" --quiet

echo "==> [2/5] Verifying critical APIs (including Cloud Scheduler, IAP & Cloud DNS) are active..."
ENABLED_SERVICES="$(gcloud services list --enabled --project="${PROJECT_ID}" --format='value(config.name)' --quiet)"
for api in \
  "cloudscheduler.googleapis.com" \
  "run.googleapis.com" \
  "aiplatform.googleapis.com" \
  "modelarmor.googleapis.com" \
  "iap.googleapis.com" \
  "dns.googleapis.com"; do
  if ! printf '%s\n' "${ENABLED_SERVICES}" | grep -qx "${api}"; then
    echo "ERROR: Required API '${api}' is not enabled in project ${PROJECT_ID}." >&2
    exit 1
  fi
  echo "  [OK] ${api}"
done

echo "==> [3/5] Creating Artifact Registry repository (${AR_REPO}) in ${REGION}..."
if gcloud artifacts repositories describe "${AR_REPO}" \
  --location="${REGION}" \
  --project="${PROJECT_ID}" \
  --quiet >/dev/null 2>&1; then
  echo "  Artifact Registry repo '${AR_REPO}' already exists in ${REGION}."
else
  gcloud artifacts repositories create "${AR_REPO}" \
    --repository-format=docker \
    --location="${REGION}" \
    --description="Antigravity Enterprise Budget Gateway & Control Plane images" \
    --project="${PROJECT_ID}" \
    --quiet
fi

echo "==> [4/5] Creating region-aware baseline Model Armor template (${MODEL_ARMOR_TEMPLATE} in ${REGION})..."
# NOTE: Attach your organization's Cloud DLP Inspect & De-identify templates for
# Advanced Sensitive Data Protection (SDP) masking on streamed responses.
# Malicious URI filtering is only supported in full-support Model Armor regions;
# limited-support regions (such as asia-southeast1 / Singapore) omit that flag.
if gcloud model-armor templates describe "${MODEL_ARMOR_TEMPLATE}" \
  --location="${REGION}" \
  --project="${PROJECT_ID}" \
  --quiet >/dev/null 2>&1; then
  echo "  Model Armor template '${MODEL_ARMOR_TEMPLATE}' already exists in ${REGION}."
else
  MA_CREATE_ARGS=(
    --location="${REGION}"
    --project="${PROJECT_ID}"
    --pi-and-jailbreak-filter-settings-enforcement=enabled
    --pi-and-jailbreak-filter-settings-confidence-level=medium-and-above
    --basic-config-filter-enforcement=enabled
    --quiet
  )
  case "${REGION}" in
    us-central1|us-east1|us-east4|us-west1|europe-west1|europe-west3|europe-west4|europe-west9|europe-southwest1|us|eu|global)
      MA_CREATE_ARGS+=(--malicious-uri-filter-settings-enforcement=enabled)
      echo "  Using full Model Armor filter set (PI/Jailbreak + Malicious URI + Basic SDP) for ${REGION}."
      ;;
    *)
      echo "  Using regional Model Armor filter set (PI/Jailbreak + Basic SDP; Malicious URI omitted) for ${REGION}."
      ;;
  esac
  gcloud model-armor templates create "${MODEL_ARMOR_TEMPLATE}" "${MA_CREATE_ARGS[@]}"
fi

echo "==> [5/5] Seeding Secret Manager secret versions (if absent)..."
seed_secret() {
  local name="$1"
  local value="$2"
  if ! gcloud secrets describe "${name}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
    gcloud secrets create "${name}" --replication-policy="automatic" --project="${PROJECT_ID}" --quiet
  fi
  if ! gcloud secrets versions list "${name}" --project="${PROJECT_ID}" --format="value(name)" --quiet | grep -q .; then
    printf "%s" "${value}" | gcloud secrets versions add "${name}" --data-file=- --project="${PROJECT_ID}" --quiet >/dev/null
    echo "  Seeded initial version for ${name}"
  else
    echo "  Secret ${name} already has a version; skipping."
  fi
}

seed_secret "agy-litellm-master-key-${ENV_NAME}" "sk-agy-master-$(openssl rand -hex 24)"
seed_secret "agy-litellm-salt-key-${ENV_NAME}" "salt-$(openssl rand -hex 24)"
seed_secret "agy-pg-password-${ENV_NAME}" "$(openssl rand -base64 24 | tr -d '\n')"
# Seed a placeholder OIDC client secret version so Cloud Run starts cleanly out-of-the-box;
# replace with your Entra ID / Google Cloud Identity client secret for production OIDC SSO.
seed_secret "agy-oidc-client-secret-${ENV_NAME}" "${OIDC_CLIENT_SECRET_INITIAL:-placeholder-oidc-client-secret-replace-me}"

GW_IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${AR_REPO}/agy-litellm-gateway:${GW_IMAGE_TAG}"
CP_IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${AR_REPO}/agy-control-plane:${CP_IMAGE_TAG}"

cat <<EOF

================================================================================
Bootstrap complete for project: ${PROJECT_ID} (${REGION}, env=${ENV_NAME})
================================================================================

Pre-flight 1-time items:
  1. Replace the placeholder Entra ID / Google Cloud Identity OIDC Client Secret (for production SSO):
     printf '%s' '<YOUR_OIDC_CLIENT_SECRET>' | gcloud secrets versions add agy-oidc-client-secret-${ENV_NAME} --data-file=- --project=${PROJECT_ID} --quiet
  2. Enable 3P partner models (Anthropic Claude, OpenAI) in Vertex AI Model Garden console.
  3. Enable Data Access audit logs (DATA_READ / DATA_WRITE) for aiplatform.googleapis.com to verify Enterprise Gateway attribution.

Next — Exact 3-Step Build & Terraform Deployment (copy-paste ready):

--- Step 1: Build & Push Gateway (base: ${LITELLM_BASE_IMAGE}) + Control Plane Images ---
gcloud builds submit ./gateway \\
  --region="${REGION}" \\
  --tag "${GW_IMAGE}" \\
  --project "${PROJECT_ID}" \\
  --quiet

gcloud builds submit . \\
  --region="${REGION}" \\
  --project "${PROJECT_ID}" \\
  --quiet \\
  --config /dev/stdin <<'CBEOF'
steps:
  - name: gcr.io/cloud-builders/docker
    args: ["build", "-f", "apps/api/Dockerfile", "-t", "${CP_IMAGE}", "."]
images:
  - "${CP_IMAGE}"
options:
  logging: CLOUD_LOGGING_ONLY
CBEOF

--- Step 2: Configure Terraform Variables & Import Pre-Seeded Secret Shells ---
cd infra/terraform
cp terraform.tfvars.example terraform.tfvars
# Edit terraform.tfvars (project_id, gateway_image, control_plane_image, IAM groups, OIDC)
terraform init
for s in agy-litellm-master-key agy-litellm-salt-key agy-pg-password agy-oidc-client-secret; do
  terraform import "module.security.google_secret_manager_secret.secrets[\"\${s}\"]" "projects/${PROJECT_ID}/secrets/\${s}-${ENV_NAME}" || true
done

--- Step 3: Validate, Plan & Apply Modular Terraform ---
terraform validate
terraform plan
terraform apply
EOF
