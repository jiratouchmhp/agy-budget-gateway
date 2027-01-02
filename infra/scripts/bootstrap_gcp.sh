#!/usr/bin/env bash
# Bootstrap required Google Cloud APIs (including Cloud Scheduler, IAP, Cloud Identity & Cloud DNS),
# Artifact Registry, region-aware Model Armor baseline template, and initial Secret Manager
# secret versions prior to Terraform apply.
set -euo pipefail

PROJECT_ID="${GCP_PROJECT_ID:?Set GCP_PROJECT_ID (e.g. export GCP_PROJECT_ID=my-corp-agy-prod)}"
REGION="${GCP_REGION:-us-central1}"
resolve_model_armor_location() {
  case "$1" in
    australia-southeast1)                    printf '%s' "australia-southeast2" ;;
    asia-southeast2|asia-east1|asia-east2)   printf '%s' "asia-southeast1" ;;
    asia-northeast2)                         printf '%s' "asia-northeast1" ;;
    *)                                       printf '%s' "$1" ;;
  esac
}
MODEL_ARMOR_LOCATION="${MODEL_ARMOR_LOCATION:-$(resolve_model_armor_location "${REGION}")}"
ENV_NAME="${ENV_NAME:-prod}"
AUTH_MODE="${AUTH_MODE:-local_pilot}"
OIDC_CLIENT_ID="${OIDC_CLIENT_ID:-}"
OIDC_CLIENT_SECRET_INITIAL="${OIDC_CLIENT_SECRET_INITIAL:-}"
MODEL_ARMOR_TEMPLATE="${MODEL_ARMOR_TEMPLATE_ID:-agy-enterprise-sdp-template-${ENV_NAME}}"
AR_REPO="${AR_REPO:-agy-governance}"
AR_CMEK_KEY_ID="${AR_CMEK_KEY_ID:-}"
SECRET_REPLICATION_POLICY="${SECRET_REPLICATION_POLICY:-user-managed}"
SECRET_REPLICATION_LOCATIONS="${SECRET_REPLICATION_LOCATIONS:-${REGION}}"
SECRET_CMEK_KEY_ID="${SECRET_CMEK_KEY_ID:-}"
# Pin to an immutable @sha256 digest in production (OPS-03 / INFRA-06), e.g.:
#   crane digest --platform=linux/amd64 ghcr.io/berriai/litellm:main-stable
LITELLM_BASE_IMAGE="${LITELLM_BASE_IMAGE:-ghcr.io/berriai/litellm:main-stable@sha256:3da50b8ad7c69c7188b1da1bde3c42f0b60d87abdf4d931a374e916dfc041c31}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
GIT_SHA="$(git -C "${REPO_ROOT}" rev-parse --short=12 HEAD 2>/dev/null || echo "nogit")"
GW_IMAGE_TAG="${GW_IMAGE_TAG:-${ENV_NAME}-${GIT_SHA}}"
CP_IMAGE_TAG="${CP_IMAGE_TAG:-${ENV_NAME}-${GIT_SHA}}"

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
  monitoring.googleapis.com
  serviceusage.googleapis.com
  cloudquotas.googleapis.com
  certificatemanager.googleapis.com
  networksecurity.googleapis.com
  servicenetworking.googleapis.com
  artifactregistry.googleapis.com
  cloudscheduler.googleapis.com
  cloudbuild.googleapis.com
  iap.googleapis.com
  cloudidentity.googleapis.com
  dns.googleapis.com
  iam.googleapis.com
  cloudresourcemanager.googleapis.com
)

echo "==> [1/5] Enabling required Google Cloud APIs in project ${PROJECT_ID}..."
# Service Usage API enforces a hard maximum batch size of 20 services per call.
BATCH_SIZE=15
TOTAL_APIS="${#REQUIRED_APIS[@]}"
for ((idx = 0; idx < TOTAL_APIS; idx += BATCH_SIZE)); do
  batch=("${REQUIRED_APIS[@]:idx:BATCH_SIZE}")
  gcloud services enable "${batch[@]}" --project="${PROJECT_ID}" --quiet
done

echo "==> [2/5] Verifying critical APIs (including Cloud Scheduler, IAP, Cloud Identity & Cloud DNS) are active..."
ENABLED_SERVICES="$(gcloud services list --enabled --project="${PROJECT_ID}" --format='value(config.name)' --quiet)"
for api in \
  "cloudscheduler.googleapis.com" \
  "run.googleapis.com" \
  "aiplatform.googleapis.com" \
  "modelarmor.googleapis.com" \
  "dlp.googleapis.com" \
  "sqladmin.googleapis.com" \
  "redis.googleapis.com" \
  "cloudkms.googleapis.com" \
  "servicenetworking.googleapis.com" \
  "secretmanager.googleapis.com" \
  "iap.googleapis.com" \
  "cloudidentity.googleapis.com" \
  "dns.googleapis.com" \
  "monitoring.googleapis.com" \
  "serviceusage.googleapis.com" \
  "cloudquotas.googleapis.com" \
  "certificatemanager.googleapis.com" \
  "networksecurity.googleapis.com"; do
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
  AR_CREATE_ARGS=(
    --repository-format=docker
    --location="${REGION}"
    --description="AI Enterprise Gateway & Control Plane images"
    --project="${PROJECT_ID}"
    --quiet
  )
  if [[ -n "${AR_CMEK_KEY_ID}" ]]; then
    AR_CREATE_ARGS+=(--kms-key="${AR_CMEK_KEY_ID}")
  fi
  gcloud artifacts repositories create "${AR_REPO}" "${AR_CREATE_ARGS[@]}"
fi

echo "==> [4/5] Configuring Advanced Cloud DLP SDP templates & regional Model Armor template (${MODEL_ARMOR_TEMPLATE} in ${MODEL_ARMOR_LOCATION})..."
if [[ "${MODEL_ARMOR_LOCATION}" != "${REGION}" ]]; then
  echo "  [INFO] Cloud Run region '${REGION}' does not host a Model Armor REP; using '${MODEL_ARMOR_LOCATION}' for DLP & Model Armor templates."
fi
# Ensure the Model Armor service agent exists and holds Cloud DLP reader/user roles
# required for inline Advanced SDP de-identification on prompts and streamed responses.
gcloud beta services identity create \
  --service=modelarmor.googleapis.com \
  --project="${PROJECT_ID}" \
  --quiet >/dev/null 2>&1 || true

PROJECT_NUMBER="$(gcloud projects describe "${PROJECT_ID}" --format='value(projectNumber)' --quiet)"
MA_SERVICE_AGENT="service-${PROJECT_NUMBER}@gcp-sa-modelarmor.iam.gserviceaccount.com"
for dlp_role in roles/dlp.reader roles/dlp.user; do
  gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
    --member="serviceAccount:${MA_SERVICE_AGENT}" \
    --role="${dlp_role}" \
    --condition=None \
    --quiet >/dev/null
done
echo "  [OK] Verified ${MA_SERVICE_AGENT} holds roles/dlp.reader and roles/dlp.user."

DLP_INSPECT_TEMPLATE_ID="${DLP_INSPECT_TEMPLATE_ID:-agy-sdp-inspect-${ENV_NAME}}"
DLP_DEIDENTIFY_TEMPLATE_ID="${DLP_DEIDENTIFY_TEMPLATE_ID:-agy-sdp-deidentify-${ENV_NAME}}"
DLP_INSPECT_TEMPLATE_NAME="projects/${PROJECT_ID}/locations/${MODEL_ARMOR_LOCATION}/inspectTemplates/${DLP_INSPECT_TEMPLATE_ID}"
DLP_DEIDENTIFY_TEMPLATE_NAME="projects/${PROJECT_ID}/locations/${MODEL_ARMOR_LOCATION}/deidentifyTemplates/${DLP_DEIDENTIFY_TEMPLATE_ID}"

# Create regional Cloud DLP inspect & deidentify templates idempotently via ADC
# (never prints tokens or invokes `gcloud auth print-access-token`).
GCLOUD_SDK_ROOT="$(gcloud info --format='value(installation.sdk_root)' 2>/dev/null || true)"
if [[ -z "${GCLOUD_SDK_ROOT}" && -d "${HOME}/google-cloud-sdk" ]]; then
  GCLOUD_SDK_ROOT="${HOME}/google-cloud-sdk"
fi

python3 - "${PROJECT_ID}" "${MODEL_ARMOR_LOCATION}" "${DLP_INSPECT_TEMPLATE_ID}" "${DLP_DEIDENTIFY_TEMPLATE_ID}" "${GCLOUD_SDK_ROOT}" <<'PYEOF'
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

project_id, region, inspect_id, deid_id, sdk_root = sys.argv[1:6]
if sdk_root:
    tp = os.path.join(sdk_root, "lib", "third_party")
    if os.path.isdir(tp) and tp not in sys.path:
        sys.path.insert(0, tp)


def get_adc_access_token() -> str:
    try:
        import google.auth
        from google.auth.transport.requests import Request as GoogleAuthRequest

        creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
        if hasattr(creds, "with_quota_project"):
            creds = creds.with_quota_project(project_id)
        creds.refresh(GoogleAuthRequest())
        if creds.token:
            return str(creds.token)
    except Exception:
        pass

    # Pure stdlib ADC fallback (authorized_user JSON or GCE metadata server)
    adc_path = os.environ.get(
        "GOOGLE_APPLICATION_CREDENTIALS",
        os.path.expanduser("~/.config/gcloud/application_default_credentials.json"),
    )
    if os.path.isfile(adc_path):
        with open(adc_path, "r", encoding="utf-8") as fh:
            adc = json.load(fh)
        if adc.get("type") == "authorized_user":
            form = urllib.parse.urlencode(
                {
                    "client_id": adc["client_id"],
                    "client_secret": adc["client_secret"],
                    "refresh_token": adc["refresh_token"],
                    "grant_type": "refresh_token",
                }
            ).encode("utf-8")
            req = urllib.request.Request(
                "https://oauth2.googleapis.com/token",
                data=form,
                headers={"Content-Type": "application/x-www-form-urlencoded"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=15) as resp:
                return str(json.loads(resp.read().decode("utf-8"))["access_token"])

    meta_req = urllib.request.Request(
        "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
        headers={"Metadata-Flavor": "Google"},
    )
    with urllib.request.urlopen(meta_req, timeout=5) as resp:
        return str(json.loads(resp.read().decode("utf-8"))["access_token"])


token = get_adc_access_token()
base_headers = {
    "Authorization": f"Bearer {token}",
    "x-goog-user-project": project_id,
    "Content-Type": "application/json",
}


def api_request(method: str, url: str, body: dict | None = None) -> tuple[int, str]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, headers=base_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.status, resp.read().decode("utf-8")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", errors="replace")


def ensure_template(kind: str, template_id: str, payload: dict) -> None:
    parent = f"https://dlp.googleapis.com/v2/projects/{project_id}/locations/{region}/{kind}"
    status, _ = api_request("GET", f"{parent}/{template_id}")
    if status == 200:
        print(f"  Cloud DLP {kind}/{template_id} already exists in {region}.")
        return
    if status != 404:
        sys.stderr.write(f"ERROR: Failed checking Cloud DLP {kind}/{template_id} (HTTP {status}).\n")
        sys.exit(1)
    create_status, create_body = api_request("POST", parent, payload)
    if create_status in (200, 201, 409):
        print(f"  [OK] Created Cloud DLP {kind}/{template_id} in {region}.")
        return
    sys.stderr.write(
        f"ERROR: Failed creating Cloud DLP {kind}/{template_id} (HTTP {create_status}): {create_body[:400]}\n"
    )
    sys.exit(1)


inspect_payload = {
    "templateId": inspect_id,
    "inspectTemplate": {
        "displayName": "Antigravity Gateway SDP Inspect",
        "description": "Detects PII and cloud credentials for Model Armor inline SDP de-identification.",
        "inspectConfig": {
            "infoTypes": [
                {"name": "US_SOCIAL_SECURITY_NUMBER"},
                {"name": "CREDIT_CARD_NUMBER"},
                {"name": "EMAIL_ADDRESS"},
                {"name": "PHONE_NUMBER"},
                {"name": "GCP_CREDENTIALS"},
                {"name": "GCP_API_KEY"},
                {"name": "AUTH_TOKEN"},
                {"name": "ENCRYPTION_KEY"},
                {"name": "IBAN_CODE"},
                {"name": "PASSPORT"},
                {"name": "STREET_ADDRESS"},
            ],
            "minLikelihood": "POSSIBLE",
        },
    },
}

deidentify_payload = {
    "templateId": deid_id,
    "deidentifyTemplate": {
        "displayName": "Antigravity Gateway SDP De-identify",
        "description": "Masks detected PII/credentials with their infoType label for inline Model Armor streaming.",
        "deidentifyConfig": {
            "infoTypeTransformations": {
                "transformations": [
                    {
                        "primitiveTransformation": {
                            "replaceWithInfoTypeConfig": {}
                        }
                    }
                ]
            }
        },
    },
}

ensure_template("inspectTemplates", inspect_id, inspect_payload)
ensure_template("deidentifyTemplates", deid_id, deidentify_payload)
PYEOF

# Regional Model Armor commands require the regional endpoint override whenever MODEL_ARMOR_LOCATION != global.
run_ma_gcloud() {
  if [[ "${MODEL_ARMOR_LOCATION}" != "global" ]]; then
    CLOUDSDK_API_ENDPOINT_OVERRIDES_MODELARMOR="https://modelarmor.${MODEL_ARMOR_LOCATION}.rep.googleapis.com/" \
      gcloud "$@"
  else
    gcloud "$@"
  fi
}

# Malicious URI filtering is only supported in full-support Model Armor regions;
# limited-support regions (such as asia-southeast1 / Singapore) omit that flag.
if EXISTING_DEID="$(run_ma_gcloud model-armor templates describe "${MODEL_ARMOR_TEMPLATE}" \
  --location="${MODEL_ARMOR_LOCATION}" \
  --project="${PROJECT_ID}" \
  --format="value(filterConfig.sdpSettings.advancedConfig.deidentifyTemplate)" \
  --quiet 2>/dev/null)"; then
  if [[ -n "${EXISTING_DEID}" ]]; then
    echo "  Model Armor template '${MODEL_ARMOR_TEMPLATE}' already exists in ${MODEL_ARMOR_LOCATION} with Advanced SDP (${EXISTING_DEID})."
  else
    echo "  Model Armor template '${MODEL_ARMOR_TEMPLATE}' exists in ${MODEL_ARMOR_LOCATION} without Advanced SDP de-identification; upgrading..."
    run_ma_gcloud model-armor templates update "${MODEL_ARMOR_TEMPLATE}" \
      --location="${MODEL_ARMOR_LOCATION}" \
      --project="${PROJECT_ID}" \
      --advanced-config-inspect-template="${DLP_INSPECT_TEMPLATE_NAME}" \
      --advanced-config-deidentify-template="${DLP_DEIDENTIFY_TEMPLATE_NAME}" \
      --template-metadata-log-sanitize-operations \
      --quiet
    echo "  [OK] Upgraded '${MODEL_ARMOR_TEMPLATE}' to Advanced SDP de-identification."
  fi
else
  MA_CREATE_ARGS=(
    --location="${MODEL_ARMOR_LOCATION}"
    --project="${PROJECT_ID}"
    --pi-and-jailbreak-filter-settings-enforcement=enabled
    --pi-and-jailbreak-filter-settings-confidence-level=medium-and-above
    --advanced-config-inspect-template="${DLP_INSPECT_TEMPLATE_NAME}"
    --advanced-config-deidentify-template="${DLP_DEIDENTIFY_TEMPLATE_NAME}"
    --template-metadata-log-sanitize-operations
    --quiet
  )
  case "${MODEL_ARMOR_LOCATION}" in
    us-central1|us-east1|us-east4|us-west1|europe-west1|europe-west3|europe-west4|europe-west9|europe-southwest1|us|eu|global)
      MA_CREATE_ARGS+=(--malicious-uri-filter-settings-enforcement=enabled)
      echo "  Using full Model Armor filter set (PI/Jailbreak + Malicious URI + Advanced SDP) for ${MODEL_ARMOR_LOCATION}."
      ;;
    *)
      echo "  Using regional Model Armor filter set (PI/Jailbreak + Advanced SDP; Malicious URI omitted) for ${MODEL_ARMOR_LOCATION}."
      ;;
  esac
  run_ma_gcloud model-armor templates create "${MODEL_ARMOR_TEMPLATE}" "${MA_CREATE_ARGS[@]}"
fi

# Non-blocking read-only check of the project's Model Armor RequestsPerMinute quota.
# Uses only Bash 3.2 features (no associative arrays, readarray, or lowercase expansion).
echo "  Checking Model Armor RequestsPerMinute quota (read-only)..."
MA_QUOTA_RAW="$(CLOUDSDK_CORE_DISABLE_PROMPTS=1 gcloud beta quotas info list \
  --service=modelarmor.googleapis.com \
  --project="${PROJECT_ID}" \
  --format="value(quotaId,dimensionsInfos.details.value,metric)" \
  --quiet </dev/null 2>/dev/null || true)"
MA_QUOTA_OUTPUT="$(printf '%s\n' "${MA_QUOTA_RAW}" | grep -i "RequestsPerMinute" || true)"
if [[ -z "${MA_QUOTA_OUTPUT}" ]]; then
  MA_QUOTA_RAW="$(CLOUDSDK_CORE_DISABLE_PROMPTS=1 gcloud beta services quota list \
    --service=modelarmor.googleapis.com \
    --consumer="projects/${PROJECT_ID}" \
    --format="value(metric,consumerQuotaLimits.quotaBuckets.effectiveLimit)" \
    --quiet </dev/null 2>/dev/null || true)"
  MA_QUOTA_OUTPUT="$(printf '%s\n' "${MA_QUOTA_RAW}" | grep -i "RequestsPerMinute" || true)"
fi
if [[ -n "${MA_QUOTA_OUTPUT}" ]]; then
  echo "  [INFO] Current Model Armor RequestsPerMinute quota entries:"
  printf '%s\n' "${MA_QUOTA_OUTPUT}" | while IFS= read -r quota_line; do
    if [[ -n "${quota_line}" ]]; then
      printf '    - %s\n' "${quota_line}"
    fi
  done
else
  echo "  [INFO] Could not read Model Armor quota automatically (gcloud beta quotas or the Cloud Quotas API may be unavailable)."
fi
echo "  [NOTE] Google's default Model Armor limit is 1,200 checks/minute per project."
echo "         Companies beyond a small pilot should request a RequestsPerMinute quota increase from Google Cloud Customer Care before rollout (typically 24-48 hours for triage). See docs/infrastructure.md for sizing."

echo "==> [5/5] Seeding Secret Manager secret versions (if absent)..."
create_secret_shell() {
  local name="$1"
  local args=(--project="${PROJECT_ID}" --quiet)
  if [[ "${SECRET_REPLICATION_POLICY}" == "automatic" ]]; then
    args+=(--replication-policy="automatic")
  else
    args+=(--replication-policy="user-managed" --locations="${SECRET_REPLICATION_LOCATIONS}")
  fi
  if [[ -n "${SECRET_CMEK_KEY_ID}" ]]; then
    args+=(--kms-key-name="${SECRET_CMEK_KEY_ID}")
  fi
  gcloud secrets create "${name}" "${args[@]}"
}

seed_secret() {
  local name="$1"
  local value="$2"
  if ! gcloud secrets describe "${name}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
    create_secret_shell "${name}"
  fi
  if ! gcloud secrets versions list "${name}" --project="${PROJECT_ID}" --filter="state=ENABLED" --format="value(name)" --quiet | grep -q .; then
    printf "%s" "${value}" | gcloud secrets versions add "${name}" --data-file=- --project="${PROJECT_ID}" --quiet >/dev/null
    echo "  Seeded initial version for ${name}"
  else
    echo "  Secret ${name} already has an enabled version; skipping."
  fi
}

ensure_secret_shell() {
  local name="$1"
  if ! gcloud secrets describe "${name}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
    create_secret_shell "${name}"
    echo "  Created optional secret shell ${name} (no version seeded yet)"
  else
    echo "  Secret shell ${name} already exists; skipping."
  fi
}

seed_secret "agy-litellm-master-key-${ENV_NAME}" "sk-agy-master-$(openssl rand -hex 24)"
seed_secret "agy-litellm-salt-key-${ENV_NAME}" "salt-$(openssl rand -hex 24)"
seed_secret "agy-pg-password-${ENV_NAME}" "$(openssl rand -base64 24 | tr -d '\n')"
# Optional OIDC client secret: only seed a version when explicitly provided or when Day-0 OIDC is configured.
# In Platform-Auth-First mode (default AUTH_MODE=local_pilot with no Day-0 OIDC_CLIENT_ID), create only the
# secret shell so no misleading placeholder secret is injected into Cloud Run before you connect an IdP.
if [[ -n "${OIDC_CLIENT_SECRET_INITIAL}" ]]; then
  seed_secret "agy-oidc-client-secret-${ENV_NAME}" "${OIDC_CLIENT_SECRET_INITIAL}"
elif [[ "${AUTH_MODE}" == "oidc_sso" || -n "${OIDC_CLIENT_ID}" ]]; then
  echo "  [WARN] OIDC configured without OIDC_CLIENT_SECRET_INITIAL; seeding backend-filtered placeholder for agy-oidc-client-secret-${ENV_NAME} so Cloud Run boots cleanly until replaced."
  seed_secret "agy-oidc-client-secret-${ENV_NAME}" "placeholder-oidc-client-secret-replace-me"
else
  ensure_secret_shell "agy-oidc-client-secret-${ENV_NAME}"
  echo "  [INFO] Skipping OIDC client secret version on Day 0 (Platform Auth First). Upload later when connecting OIDC, or use dedicated agy-idp-* secrets via Terraform idp_client_secret_ids."
fi
# Seed Control Plane session signing secret, initial bootstrap admin password, and optional
# self-serve registration invite code (values are never printed to stdout).
seed_secret "agy-session-secret-${ENV_NAME}" "$(openssl rand -hex 32)"
seed_secret "agy-bootstrap-admin-password-${ENV_NAME}" "$(openssl rand -base64 24 | tr -d '\n' | tr '+/' '-_')"
seed_secret "agy-self-serve-invite-code-${ENV_NAME}" "${SELF_SERVE_INVITE_CODE_INITIAL:-agy-invite-$(openssl rand -hex 12)}"

# Seed Zero-Key-Exposure ES256 P-256 broker signing key and HMAC-SHA256 citizen ID pepper
# idempotently (only creates an initial version when no ENABLED version exists).
BROKER_KEY_SECRET="agy-broker-signing-key-${ENV_NAME}"
if ! gcloud secrets describe "${BROKER_KEY_SECRET}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
  create_secret_shell "${BROKER_KEY_SECRET}"
fi
if ! gcloud secrets versions list "${BROKER_KEY_SECRET}" --project="${PROJECT_ID}" --filter="state=ENABLED" --format="value(name)" --quiet | grep -q .; then
  openssl ecparam -name prime256v1 -genkey -noout 2>/dev/null \
    | gcloud secrets versions add "${BROKER_KEY_SECRET}" --data-file=- --project="${PROJECT_ID}" --quiet >/dev/null
  echo "  Seeded initial ES256 P-256 signing key version for ${BROKER_KEY_SECRET}"
else
  echo "  Secret ${BROKER_KEY_SECRET} already has an enabled version; skipping."
fi
seed_secret "agy-citizen-id-pepper-${ENV_NAME}" "$(openssl rand -hex 32)"
seed_secret "agy-client-ip-hash-salt-${ENV_NAME}" "$(openssl rand -hex 32)"
seed_secret "agy-mfa-encryption-key-${ENV_NAME}" "$(openssl rand -hex 32)"

GW_IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${AR_REPO}/agy-litellm-gateway:${GW_IMAGE_TAG}"
CP_IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${AR_REPO}/agy-control-plane:${CP_IMAGE_TAG}"

cat <<EOF

================================================================================
Bootstrap complete for project: ${PROJECT_ID} (region=${REGION}, model_armor=${MODEL_ARMOR_LOCATION}, env=${ENV_NAME})
================================================================================

Pre-flight 1-time items:
  1. (Optional — Stage 2 when connecting an OIDC IdP such as Entra ID / Okta / Google OAuth)
     Upload your IdP client secret to Secret Manager (either the built-in shell below or a dedicated
     agy-idp-* secret listed in Terraform idp_client_secret_ids) and reference it via clientSecretRef in the UI:
       printf '%s' '<YOUR_OIDC_CLIENT_SECRET>' | gcloud secrets versions add agy-oidc-client-secret-${ENV_NAME} --data-file=- --project=${PROJECT_ID} --quiet
  2. Enable 3P partner models (Anthropic Claude, OpenAI) in Vertex AI Model Garden console.
  3. Enable Data Access audit logs (DATA_READ / DATA_WRITE) for aiplatform.googleapis.com to verify Enterprise Gateway attribution.
  4. Beyond a small pilot, request a Model Armor RequestsPerMinute quota increase from Google Cloud Customer Care before rollout (default is 1,200 checks/minute per project; typically 24-48 hours for triage).

Next — Exact 3-Step Build & Terraform Deployment (copy-paste ready):

--- Step 1: Build & Push Gateway (base: ${LITELLM_BASE_IMAGE}) + Control Plane Images ---
gcloud builds submit ./gateway \\
  --region="${REGION}" \\
  --project "${PROJECT_ID}" \\
  --quiet \\
  --config /dev/stdin <<'CBEOF'
steps:
  - name: gcr.io/cloud-builders/docker
    args: ["build", "--build-arg", "LITELLM_IMAGE=${LITELLM_BASE_IMAGE}", "-t", "${GW_IMAGE}", "."]
images:
  - "${GW_IMAGE}"
options:
  logging: CLOUD_LOGGING_ONLY
CBEOF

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
mkdir -p ../../environments/${ENV_NAME}
cp terraform.tfvars.example ../../environments/${ENV_NAME}/overrides.tfvars
# Edit environments/${ENV_NAME}/overrides.tfvars (or run infra/scripts/deploy.sh)
# Export the PostgreSQL password ephemerally so it never enters Terraform state or tfvars:
export TF_VAR_pg_password="\$(gcloud secrets versions access latest --secret=agy-pg-password-${ENV_NAME} --project=${PROJECT_ID})"
terraform init
terraform workspace select -or-create "${ENV_NAME}"
for s in agy-pg-password agy-litellm-master-key agy-litellm-salt-key agy-oidc-client-secret agy-session-secret agy-bootstrap-admin-password agy-self-serve-invite-code agy-broker-signing-key agy-citizen-id-pepper agy-client-ip-hash-salt agy-mfa-encryption-key; do
  terraform import -var-file="../../environments/${ENV_NAME}/overrides.tfvars" "module.security.google_secret_manager_secret.secrets[\"\${s}\"]" "projects/${PROJECT_ID}/secrets/\${s}-${ENV_NAME}" || true
done

--- Step 3: Validate, Plan & Apply Modular Terraform (requires Terraform >= 1.11.0) ---
terraform validate
terraform plan -var-file="../../environments/${ENV_NAME}/overrides.tfvars"
terraform apply -var-file="../../environments/${ENV_NAME}/overrides.tfvars"
EOF
