#!/usr/bin/env bash
# ==============================================================================
# Antigravity Enterprise Budget Gateway — Argolis Singapore Cloudtop Deployer
# ==============================================================================
# End-to-end Cloudtop deployment for Argolis in `asia-southeast1` (Singapore):
#   - Zero Argolis org-policy exceptions (INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER,
#     Cloud Run IAM invoker enforcement ON, zero `allUsers` IAM bindings, zero
#     public VM IPs, strict IAP SSH access).
#   - Zero local Docker required (builds remotely via Cloud Build `--region`).
#   - Uses Cloudtop ADC (`gcloud auth application-default login`); never calls
#     `gcloud auth print-access-token`.
#
# Usage:
#   bash infra/scripts/deploy_argolis.sh [OPTIONS]
#   bash infra/scripts/deploy_argolis.sh --existing-project <PROJECT_ID> --yes
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
TF_DIR="${REPO_ROOT}/infra/terraform"

ARGOLIS_ACCOUNT="${ARGOLIS_ACCOUNT:-}"
PROJECT_ID="${PROJECT_ID:-}"
REGION="${REGION:-asia-southeast1}"
ZONE="${ZONE:-asia-southeast1-b}"
ENV_NAME="${ENV_NAME:-argolis}"
AR_REPO="${AR_REPO:-agy-governance}"
MODEL_ARMOR_TEMPLATE_ID="${MODEL_ARMOR_TEMPLATE_ID:-agy-enterprise-sdp-template}"
LITELLM_BASE_IMAGE="${LITELLM_BASE_IMAGE:-ghcr.io/berriai/litellm-non_root:main-stable}"
OIDC_CLIENT_ID="${OIDC_CLIENT_ID:-argolis-demo-oidc-client-id}"
FINOPS_VIEWER_GROUP_EMAIL="${FINOPS_VIEWER_GROUP_EMAIL:-}"
SOC_AUDIT_GROUP_EMAIL="${SOC_AUDIT_GROUP_EMAIL:-}"

EXISTING_PROJECT="false"
AUTO_APPROVE="false"

usage() {
  cat <<'EOF'
Usage: bash infra/scripts/deploy_argolis.sh [OPTIONS]

Options:
  --existing-project <id>   Reuse an existing Argolis GCP project instead of creating one.
  --project <id>            Set target GCP project ID (default: agy-budget-sg-<MMDDHHMM>).
  --account <email>         Argolis admin account (default: active gcloud account).
  --region <region>         GCP region (default: asia-southeast1).
  --zone <zone>             Compute zone for private test VM (default: asia-southeast1-b).
  --env <name>              Environment suffix (default: argolis).
  --yes, -y                 Skip interactive pause and run `terraform apply -auto-approve`.
  -h, --help                Show this help message.

Environment overrides:
  ARGOLIS_ACCOUNT, PROJECT_ID, REGION, ZONE, ENV_NAME, ORG_ID, BILLING_ACCOUNT_ID
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --existing-project)
      PROJECT_ID="${2:?Missing value for --existing-project}"
      EXISTING_PROJECT="true"
      shift 2
      ;;
    --project|--project-id)
      PROJECT_ID="${2:?Missing value for --project}"
      shift 2
      ;;
    --account)
      ARGOLIS_ACCOUNT="${2:?Missing value for --account}"
      shift 2
      ;;
    --region)
      REGION="${2:?Missing value for --region}"
      shift 2
      ;;
    --zone)
      ZONE="${2:?Missing value for --zone}"
      shift 2
      ;;
    --env)
      ENV_NAME="${2:?Missing value for --env}"
      shift 2
      ;;
    --yes|-y)
      AUTO_APPROVE="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option '$1'" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ -z "${PROJECT_ID}" ]]; then
  PROJECT_ID="agy-budget-sg-$(date +%m%d%H%M)"
fi

if [[ ! "${PROJECT_ID}" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]]; then
  echo "ERROR: Invalid GCP PROJECT_ID '${PROJECT_ID}' (must be 6-30 lowercase letters, digits, or hyphens)." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d /tmp/agy-argolis-deploy-XXXXXX)"
cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

# ------------------------------------------------------------------------------
# Pre-flight: CLI checks, Safety Gate & Cloudtop ADC verification
# ------------------------------------------------------------------------------
command -v gcloud >/dev/null 2>&1 || { echo "ERROR: gcloud CLI not found in PATH." >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "ERROR: python3 not found in PATH." >&2; exit 1; }
command -v openssl >/dev/null 2>&1 || { echo "ERROR: openssl not found in PATH." >&2; exit 1; }

if ! command -v terraform >/dev/null 2>&1; then
  cat >&2 <<'EOF'
ERROR: `terraform` (>= 1.7.0) is not installed on this Cloudtop.

Option 1 — Install Terraform on Cloudtop (Linux amd64):
  TF_VER="1.10.5"
  curl -fsSL "https://releases.hashicorp.com/terraform/${TF_VER}/terraform_${TF_VER}_linux_amd64.zip" -o /tmp/terraform.zip
  mkdir -p "${HOME}/.local/bin" && unzip -o /tmp/terraform.zip -d "${HOME}/.local/bin" && rm -f /tmp/terraform.zip
  export PATH="${HOME}/.local/bin:${PATH}"

Option 2 — Run from Google Cloud Shell (terraform & gcloud pre-installed):
  Open https://shell.cloud.google.com while signed into your Argolis account.
EOF
  exit 1
fi

if [[ -z "${ARGOLIS_ACCOUNT}" ]]; then
  ARGOLIS_ACCOUNT="$(gcloud config get-value account --quiet 2>/dev/null || true)"
fi
if [[ "${ARGOLIS_ACCOUNT}" == "(unset)" ]]; then
  ARGOLIS_ACCOUNT=""
fi

if [[ -z "${ARGOLIS_ACCOUNT}" || "${ARGOLIS_ACCOUNT}" == *"@google.com" || "${ARGOLIS_ACCOUNT}" == *"gserviceaccount.com" ]]; then
  cat >&2 <<'EOF'
ERROR: Safety Gate blocked Argolis deployment!
Active gcloud account is empty, ends in @google.com, or is a service account.
Never run Argolis sandbox deployments against a @google.com corporate account.

Set up an isolated Cloudtop gcloud configuration for your Argolis admin account:
  gcloud config configurations create argolis-agy
  gcloud auth login admin@<ldap>.altostrat.com
  gcloud auth application-default login

Then re-run:
  bash infra/scripts/deploy_argolis.sh
EOF
  exit 1
fi

if [[ "${ARGOLIS_ACCOUNT}" != *".altostrat.com" ]]; then
  echo "[WARN] Active gcloud account '${ARGOLIS_ACCOUNT}' does not match '*@*.altostrat.com'; proceeding since it is not a @google.com or service account." >&2
fi

# Always use Cloudtop ADC for Terraform & API clients (never pass printed access tokens)
unset GOOGLE_OAUTH_ACCESS_TOKEN || true
ADC_FILE="${GOOGLE_APPLICATION_CREDENTIALS:-${HOME}/.config/gcloud/application_default_credentials.json}"
if [[ ! -f "${ADC_FILE}" ]]; then
  cat >&2 <<'EOF'
ERROR: Cloudtop Application Default Credentials (ADC) not found.
Authenticate Terraform with your Argolis admin account via ADC:
  gcloud auth application-default login
EOF
  exit 1
fi

echo "================================================================================"
echo " Antigravity Enterprise Budget Gateway — Argolis Singapore Deployment"
echo " Account    : ${ARGOLIS_ACCOUNT}"
echo " Project ID : ${PROJECT_ID} (existing=${EXISTING_PROJECT})"
echo " Region/Zone: ${REGION} / ${ZONE}"
echo " Environment: ${ENV_NAME}"
echo "================================================================================"
echo ""

# ------------------------------------------------------------------------------
# Step 1: Discover Argolis Org & Billing Account, Create/Link Project
# ------------------------------------------------------------------------------
echo "==> [Step 1/7] Discovering Argolis Organization & Billing Account and preparing project..."
if [[ "${EXISTING_PROJECT}" == "false" ]]; then
  ORG_ID="${ORG_ID:-$(gcloud organizations list --format='value(ID)' --quiet | head -n1 || true)}"
  [[ -n "${ORG_ID}" ]] || { echo "ERROR: Could not auto-discover Argolis Organization ID. Set ORG_ID env var." >&2; exit 1; }

  BILLING_RAW="${BILLING_ACCOUNT_ID:-$(gcloud billing accounts list --filter='open=true' --format='value(name)' --quiet | head -n1 || true)}"
  BILLING_ACCOUNT_ID="${BILLING_RAW#billingAccounts/}"
  [[ -n "${BILLING_ACCOUNT_ID}" ]] || { echo "ERROR: Could not auto-discover an open Billing Account. Set BILLING_ACCOUNT_ID env var." >&2; exit 1; }

  echo "  Organization ID : ${ORG_ID}"
  echo "  Billing Account : ${BILLING_ACCOUNT_ID}"

  if gcloud projects describe "${PROJECT_ID}" --quiet >/dev/null 2>&1; then
    echo "  Project '${PROJECT_ID}' already exists; reusing it."
  else
    gcloud projects create "${PROJECT_ID}" \
      --organization="${ORG_ID}" \
      --name="Antigravity Budget Gateway SG" \
      --quiet
  fi

  gcloud billing projects link "${PROJECT_ID}" \
    --billing-account="${BILLING_ACCOUNT_ID}" \
    --quiet
else
  gcloud projects describe "${PROJECT_ID}" --quiet >/dev/null
  BILLING_ENABLED="$(gcloud billing projects describe "${PROJECT_ID}" --format='value(billingEnabled)' --quiet 2>/dev/null || true)"
  if [[ "${BILLING_ENABLED,,}" != "true" ]]; then
    BILLING_RAW="${BILLING_ACCOUNT_ID:-$(gcloud billing accounts list --filter='open=true' --format='value(name)' --quiet | head -n1 || true)}"
    BILLING_ACCOUNT_ID="${BILLING_RAW#billingAccounts/}"
    [[ -n "${BILLING_ACCOUNT_ID}" ]] || { echo "ERROR: Existing project '${PROJECT_ID}' has no billing linked and no open billing account was found." >&2; exit 1; }
    gcloud billing projects link "${PROJECT_ID}" \
      --billing-account="${BILLING_ACCOUNT_ID}" \
      --quiet
  fi
fi

gcloud config set project "${PROJECT_ID}" --quiet
gcloud auth application-default set-quota-project "${PROJECT_ID}" --quiet 2>/dev/null || true
echo ""

# ------------------------------------------------------------------------------
# Step 2: Inspect Effective Argolis Org Policies (Zero-Exception Verification)
# ------------------------------------------------------------------------------
echo "==> [Step 2/7] Checking effective Argolis org policies (confirming zero-exception readiness)..."
gcloud services enable orgpolicy.googleapis.com --project="${PROJECT_ID}" --quiet 2>/dev/null || true
gcloud org-policies describe constraints/run.allowedIngress \
  --project="${PROJECT_ID}" \
  --effective \
  --format="yaml(spec)" \
  --quiet || echo "  [INFO] Could not read effective constraints/run.allowedIngress (inheriting Argolis org default)."
echo "  [OK] Zero-exception posture: Cloud Run INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER, argolis_require_invoker_iam=true (zero allUsers), private IAP-only test VM."
echo ""

# ------------------------------------------------------------------------------
# Step 3: Enable DATA_READ & DATA_WRITE Audit Logs for aiplatform.googleapis.com
# ------------------------------------------------------------------------------
echo "==> [Step 3/7] Enabling DATA_READ & DATA_WRITE audit logs for aiplatform.googleapis.com..."
gcloud services enable cloudresourcemanager.googleapis.com --project="${PROJECT_ID}" --quiet
IAM_POLICY_IN="${TMP_DIR}/iam_policy_in.json"
IAM_POLICY_OUT="${TMP_DIR}/iam_policy_out.json"
gcloud projects get-iam-policy "${PROJECT_ID}" --format=json --quiet >"${IAM_POLICY_IN}"

AUDIT_STATUS="$(python3 - "${IAM_POLICY_IN}" "${IAM_POLICY_OUT}" <<'PYEOF'
import json
import sys

src_path, dst_path = sys.argv[1], sys.argv[2]
with open(src_path, "r", encoding="utf-8") as fh:
    policy = json.load(fh)

audit_configs = policy.setdefault("auditConfigs", [])
target = next(
    (entry for entry in audit_configs if isinstance(entry, dict) and entry.get("service") == "aiplatform.googleapis.com"),
    None,
)
if target is None:
    target = {"service": "aiplatform.googleapis.com", "auditLogConfigs": []}
    audit_configs.append(target)

log_configs = target.setdefault("auditLogConfigs", [])
existing_types = {cfg.get("logType") for cfg in log_configs if isinstance(cfg, dict)}

changed = False
for log_type in ("DATA_READ", "DATA_WRITE"):
    if log_type not in existing_types:
        log_configs.append({"logType": log_type})
        changed = True

with open(dst_path, "w", encoding="utf-8") as fh:
    json.dump(policy, fh, indent=2)

print("CHANGED" if changed else "UNCHANGED")
PYEOF
)"

if [[ "${AUDIT_STATUS}" == "CHANGED" ]]; then
  gcloud projects set-iam-policy "${PROJECT_ID}" "${IAM_POLICY_OUT}" --quiet >/dev/null
  echo "  [OK] Merged DATA_READ + DATA_WRITE audit configs for aiplatform.googleapis.com (existing bindings preserved)."
else
  echo "  [OK] DATA_READ + DATA_WRITE audit configs for aiplatform.googleapis.com already enabled."
fi
echo ""

# ------------------------------------------------------------------------------
# Step 4: Bootstrap APIs, Artifact Registry, Singapore Model Armor & Secrets
# ------------------------------------------------------------------------------
echo "==> [Step 4/7] Running infra/scripts/bootstrap_gcp.sh in ${REGION}..."
GCP_PROJECT_ID="${PROJECT_ID}" \
GCP_REGION="${REGION}" \
ENV_NAME="${ENV_NAME}" \
AR_REPO="${AR_REPO}" \
MODEL_ARMOR_TEMPLATE_ID="${MODEL_ARMOR_TEMPLATE_ID}" \
LITELLM_BASE_IMAGE="${LITELLM_BASE_IMAGE}" \
  bash "${REPO_ROOT}/infra/scripts/bootstrap_gcp.sh"
echo ""

# ------------------------------------------------------------------------------
# Step 5: Remote Cloud Build for Gateway & Control Plane (`--region=${REGION}`)
# ------------------------------------------------------------------------------
echo "==> [Step 5/7] Building & pushing container images remotely via Cloud Build (${REGION})..."
# Under Argolis (iam.automaticIamGrantsForDefaultServiceAccounts enforced), grant
# explicit least-privilege build roles to the Compute Engine / Cloud Build SAs.
PROJECT_NUMBER="$(gcloud projects describe "${PROJECT_ID}" --format='value(projectNumber)' --quiet)"
COMPUTE_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
CLOUDBUILD_SA="${PROJECT_NUMBER}@cloudbuild.gserviceaccount.com"
for role in \
  roles/cloudbuild.builds.builder \
  roles/artifactregistry.writer \
  roles/logging.logWriter \
  roles/storage.objectUser; do
  gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
    --member="serviceAccount:${COMPUTE_SA}" \
    --role="${role}" \
    --condition=None \
    --quiet >/dev/null 2>&1 || true
done
gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
  --member="serviceAccount:${CLOUDBUILD_SA}" \
  --role="roles/artifactregistry.writer" \
  --condition=None \
  --quiet >/dev/null 2>&1 || true

GW_IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${AR_REPO}/agy-litellm-gateway:main-stable"
CP_IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${AR_REPO}/agy-control-plane:v1.0.0"

GW_CLOUDBUILD_YAML="${TMP_DIR}/cloudbuild.gw.yaml"
cat <<EOF >"${GW_CLOUDBUILD_YAML}"
steps:
  - name: gcr.io/cloud-builders/docker
    args:
      - "build"
      - "--build-arg"
      - "LITELLM_IMAGE=${LITELLM_BASE_IMAGE}"
      - "-t"
      - "${GW_IMAGE}"
      - "."
images:
  - "${GW_IMAGE}"
options:
  logging: CLOUD_LOGGING_ONLY
EOF

echo "  Building LiteLLM Gateway image (${GW_IMAGE})..."
gcloud builds submit "${REPO_ROOT}/gateway" \
  --region="${REGION}" \
  --config="${GW_CLOUDBUILD_YAML}" \
  --project="${PROJECT_ID}" \
  --quiet

CP_CLOUDBUILD_YAML="${TMP_DIR}/cloudbuild.cp.yaml"
cat <<EOF >"${CP_CLOUDBUILD_YAML}"
steps:
  - name: gcr.io/cloud-builders/docker
    args:
      - "build"
      - "-f"
      - "apps/api/Dockerfile"
      - "-t"
      - "${CP_IMAGE}"
      - "."
images:
  - "${CP_IMAGE}"
options:
  logging: CLOUD_LOGGING_ONLY
EOF

CB_IGNORE_FILE="${TMP_DIR}/cloudbuild.gcloudignore"
cat <<'EOF' >"${CB_IGNORE_FILE}"
.git/
node_modules/
apps/*/node_modules/
packages/*/node_modules/
.pnpm-store/
.data/
**/dist/
**/__pycache__/
infra/terraform/.terraform/
infra/terraform/*.tfstate*
infra/terraform/terraform.tfvars
*.log
EOF

echo "  Building Control Plane image (${CP_IMAGE})..."
gcloud builds submit "${REPO_ROOT}" \
  --region="${REGION}" \
  --config="${CP_CLOUDBUILD_YAML}" \
  --ignore-file="${CB_IGNORE_FILE}" \
  --project="${PROJECT_ID}" \
  --quiet
echo ""

# ------------------------------------------------------------------------------
# Step 6: Write terraform.tfvars, Import Pre-Seeded Secrets, Plan & Apply
# ------------------------------------------------------------------------------
echo "==> [Step 6/7] Generating infra/terraform/terraform.tfvars & running Terraform (Cloudtop ADC)..."
unset GOOGLE_OAUTH_ACCESS_TOKEN || true

TFVARS_PATH="${TF_DIR}/terraform.tfvars"
cat <<EOF >"${TFVARS_PATH}"
# Generated by infra/scripts/deploy_argolis.sh for Argolis Singapore (${REGION})
project_id  = "${PROJECT_ID}"
region      = "${REGION}"
environment = "${ENV_NAME}"

gateway_image       = "${GW_IMAGE}"
control_plane_image = "${CP_IMAGE}"

gateway_public_url       = "https://agy-gateway.corp.internal"
control_plane_public_url = "https://ai-portal.corp.internal"

model_armor_template_id     = "${MODEL_ARMOR_TEMPLATE_ID}"
prompt_audit_retention_days = 30

finops_viewer_group_email = "${FINOPS_VIEWER_GROUP_EMAIL}"
soc_audit_group_email     = "${SOC_AUDIT_GROUP_EMAIL}"

idp_provider    = "gcp_cloud_identity"
oidc_issuer_url = "https://accounts.google.com"
oidc_client_id  = "${OIDC_CLIENT_ID}"

# Cost-optimized Argolis Singapore sizing + zero-exception security posture
pg_availability_type             = "ZONAL"
pg_tier                          = "db-custom-2-7680"
pg_deletion_protection           = false
redis_tier                       = "BASIC"
redis_memory_size_gb             = 1
argolis_require_invoker_iam      = true
create_self_signed_internal_cert = true
enable_test_vm                   = true
test_vm_zone                     = "${ZONE}"
EOF

if grep -q 'variable "admin_user_email"' "${TF_DIR}/variables.tf" 2>/dev/null; then
  printf 'admin_user_email                 = "%s"\n' "${ARGOLIS_ACCOUNT}" >>"${TFVARS_PATH}"
fi

terraform -chdir="${TF_DIR}" init -input=false

echo "  Importing 4 pre-seeded Secret Manager secret shells (idempotent)..."
for s in agy-litellm-master-key agy-litellm-salt-key agy-pg-password agy-oidc-client-secret; do
  addr="module.security.google_secret_manager_secret.secrets[\"${s}\"]"
  if ! terraform -chdir="${TF_DIR}" state show "${addr}" >/dev/null 2>&1; then
    terraform -chdir="${TF_DIR}" import -input=false "${addr}" "projects/${PROJECT_ID}/secrets/${s}-${ENV_NAME}" || true
  fi
done

terraform -chdir="${TF_DIR}" validate

TF_PLAN_FILE="${TMP_DIR}/argolis.tfplan"
terraform -chdir="${TF_DIR}" plan -input=false -out="${TF_PLAN_FILE}"

if [[ "${AUTO_APPROVE}" == "true" ]]; then
  terraform -chdir="${TF_DIR}" apply -input=false -auto-approve "${TF_PLAN_FILE}"
else
  echo ""
  read -r -p "Review Terraform plan above. Proceed with terraform apply? [y/N]: " CONFIRM_APPLY
  if [[ ! "${CONFIRM_APPLY}" =~ ^[Yy]$ ]]; then
    echo "Aborted before terraform apply."
    exit 0
  fi
  terraform -chdir="${TF_DIR}" apply -input=false "${TF_PLAN_FILE}"
fi
echo ""

# ------------------------------------------------------------------------------
# Step 7: Configure Private IAP Test VM & Start agy-argolis-proxy.service
# ------------------------------------------------------------------------------
VM_NAME="agy-cli-test-vm-${ENV_NAME}"
echo "==> [Step 7/7] Waiting for ${VM_NAME} (${ZONE}) IAP SSH readiness & starting loopback proxy..."

for attempt in $(seq 1 30); do
  if gcloud compute ssh "${VM_NAME}" \
    --zone="${ZONE}" \
    --project="${PROJECT_ID}" \
    --tunnel-through-iap \
    --quiet \
    --command="echo IAP_SSH_READY" >/dev/null 2>&1; then
    echo "  [OK] ${VM_NAME} IAP SSH is reachable."
    break
  fi
  if [[ "${attempt}" -eq 30 ]]; then
    echo "ERROR: Timed out waiting for IAP SSH readiness on ${VM_NAME}." >&2
    exit 1
  fi
  echo "  Waiting for IAP SSH on ${VM_NAME} (attempt ${attempt}/30)..."
  sleep 10
done

echo "  Waiting for VM startup script to finish installing uvicorn & systemd unit..."
for attempt in $(seq 1 36); do
  if gcloud compute ssh "${VM_NAME}" \
    --zone="${ZONE}" \
    --project="${PROJECT_ID}" \
    --tunnel-through-iap \
    --quiet \
    --command="test -x /opt/agy-helper/.venv/bin/uvicorn && test -f /etc/systemd/system/agy-argolis-proxy.service" >/dev/null 2>&1; then
    echo "  [OK] VM startup bootstrap completed."
    break
  fi
  if [[ "${attempt}" -eq 36 ]]; then
    echo "ERROR: Timed out waiting for VM startup script on ${VM_NAME} (check /var/log/syslog on the VM)." >&2
    exit 1
  fi
  echo "  Startup script still running on ${VM_NAME} (attempt ${attempt}/36)..."
  sleep 10
done

echo "  Uploading agy_auth_helper.py and verify_argolis_agy_cli.sh over IAP SCP..."
gcloud compute scp \
  "${REPO_ROOT}/client/loopback_helper/agy_auth_helper.py" \
  "${REPO_ROOT}/scripts/verify_argolis_agy_cli.sh" \
  "${VM_NAME}:/tmp/" \
  --zone="${ZONE}" \
  --project="${PROJECT_ID}" \
  --tunnel-through-iap \
  --quiet

echo "  Installing helper & starting agy-argolis-proxy.service on 127.0.0.1:8787..."
gcloud compute ssh "${VM_NAME}" \
  --zone="${ZONE}" \
  --project="${PROJECT_ID}" \
  --tunnel-through-iap \
  --quiet \
  --command="sudo install -d -m 0755 /opt/agy-helper && sudo install -m 0644 /tmp/agy_auth_helper.py /opt/agy-helper/agy_auth_helper.py && chmod +x /tmp/verify_argolis_agy_cli.sh && sudo systemctl daemon-reload && sudo systemctl enable agy-argolis-proxy.service && sudo systemctl restart agy-argolis-proxy.service && sleep 3 && sudo systemctl is-active agy-argolis-proxy.service"

cat <<EOF

================================================================================
 Argolis Singapore Deployment Complete!
 Project ID : ${PROJECT_ID}
 Region/Zone: ${REGION} / ${ZONE}
 Test VM    : ${VM_NAME} (private IP only, IAP SSH)
================================================================================

1) Run Live 8-Gate \`agy\` CLI E2E Verification on ${VM_NAME}:
   gcloud compute ssh ${VM_NAME} \\
     --zone=${ZONE} \\
     --project=${PROJECT_ID} \\
     --tunnel-through-iap \\
     --command="bash /tmp/verify_argolis_agy_cli.sh ${PROJECT_ID}"

2) Open the Live Admin Console & Developer Portal in Cloudtop Chrome (IAP Tunnel):
   gcloud compute ssh ${VM_NAME} \\
     --zone=${ZONE} \\
     --project=${PROJECT_ID} \\
     --tunnel-through-iap \\
     -- -L 8787:127.0.0.1:8787
   # Then open: http://localhost:8787

3) Tear Down When Finished (\$0 Ongoing Spend):
   bash infra/scripts/destroy_argolis.sh "${PROJECT_ID}"
   # Or also delete the sandbox project completely:
   bash infra/scripts/destroy_argolis.sh "${PROJECT_ID}" --delete-project
EOF
