#!/usr/bin/env bash
# ==============================================================================
# Antigravity Enterprise Budget Gateway — Argolis Teardown Script
# ==============================================================================
# Cleanly destroys Terraform-managed resources in `infra/terraform`, removes any
# lingering custom firewall rules on the Antigravity VPC, and optionally deletes
# the Argolis sandbox GCP project for $0 ongoing spend.
#
# Usage:
#   bash infra/scripts/destroy_argolis.sh <PROJECT_ID> [--delete-project]
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
TF_DIR="${REPO_ROOT}/infra/terraform"

PROJECT_ID="${PROJECT_ID:-}"
ENV_NAME="${ENV_NAME:-argolis}"
DELETE_PROJECT="false"

usage() {
  cat <<'EOF'
Usage: bash infra/scripts/destroy_argolis.sh <PROJECT_ID> [OPTIONS]

Arguments:
  <PROJECT_ID>          Target Argolis GCP project ID to tear down.

Options:
  --delete-project      Also run `gcloud projects delete <PROJECT_ID> --quiet` for $0 ongoing spend.
  --env <name>          Environment suffix (default: argolis).
  -h, --help            Show this help message.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --delete-project)
      DELETE_PROJECT="true"
      shift
      ;;
    --env)
      ENV_NAME="${2:?Missing value for --env}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "ERROR: Unknown option '$1'" >&2
      usage >&2
      exit 1
      ;;
    *)
      if [[ -z "${PROJECT_ID}" ]]; then
        PROJECT_ID="$1"
        shift
      else
        echo "ERROR: Unexpected extra argument '$1'" >&2
        usage >&2
        exit 1
      fi
      ;;
  esac
done

if [[ -z "${PROJECT_ID}" ]]; then
  echo "ERROR: PROJECT_ID is required." >&2
  usage >&2
  exit 1
fi

command -v gcloud >/dev/null 2>&1 || { echo "ERROR: gcloud CLI not found." >&2; exit 1; }

# Safety Gate: never run Argolis teardown against a @google.com or service account config
ACTIVE_ACCOUNT="$(gcloud config get-value account --quiet 2>/dev/null || true)"
if [[ "${ACTIVE_ACCOUNT}" == "(unset)" ]]; then
  ACTIVE_ACCOUNT=""
fi
if [[ -z "${ACTIVE_ACCOUNT}" || "${ACTIVE_ACCOUNT}" == *"@google.com" || "${ACTIVE_ACCOUNT}" == *"gserviceaccount.com" ]]; then
  cat >&2 <<'EOF'
ERROR: Safety Gate blocked teardown!
Active gcloud account is missing, a @google.com corp identity, or a service account.
Switch to your isolated Argolis gcloud configuration first:
  gcloud config configurations activate argolis-agy
EOF
  exit 1
fi

# Always use Cloudtop ADC (never print or pass access tokens)
unset GOOGLE_OAUTH_ACCESS_TOKEN || true

echo "================================================================================"
echo " Antigravity Enterprise Gateway — Argolis Teardown"
echo " Account       : ${ACTIVE_ACCOUNT}"
echo " Project ID    : ${PROJECT_ID}"
echo " Environment   : ${ENV_NAME}"
echo " Delete Project: ${DELETE_PROJECT}"
echo "================================================================================"
echo ""

echo "==> [1/3] Running Terraform destroy in ${TF_DIR}..."
if command -v terraform >/dev/null 2>&1; then
  if [[ -f "${TF_DIR}/terraform.tfvars" ]]; then
    if [[ ! -d "${TF_DIR}/.terraform" ]]; then
      terraform -chdir="${TF_DIR}" init -input=false
    fi
    terraform -chdir="${TF_DIR}" destroy -auto-approve -input=false
  else
    echo "  [WARN] ${TF_DIR}/terraform.tfvars not found; skipping terraform destroy."
  fi
else
  echo "  [WARN] terraform binary not found; skipping terraform destroy."
fi

echo ""
echo "==> [2/3] Checking for lingering custom firewall rules on agy-gateway-vpc-${ENV_NAME}..."
LINGERING_FW_RULES="$(gcloud compute firewall-rules list \
  --project="${PROJECT_ID}" \
  --filter="network~agy-gateway-vpc-${ENV_NAME}$ OR name~^agy-" \
  --format="value(name)" \
  --quiet 2>/dev/null || true)"

if [[ -n "${LINGERING_FW_RULES}" ]]; then
  while IFS= read -r fw_rule; do
    [[ -z "${fw_rule}" ]] && continue
    echo "  Deleting firewall rule: ${fw_rule}"
    gcloud compute firewall-rules delete "${fw_rule}" --project="${PROJECT_ID}" --quiet || true
  done <<<"${LINGERING_FW_RULES}"
else
  echo "  [OK] No lingering custom firewall rules found."
fi

echo ""
echo "==> [3/3] Project deletion check..."
if [[ "${DELETE_PROJECT}" == "true" ]]; then
  echo "  Deleting Argolis sandbox project '${PROJECT_ID}' for \$0 ongoing spend..."
  gcloud projects delete "${PROJECT_ID}" --quiet
  echo "  [OK] Project '${PROJECT_ID}' scheduled for deletion."
else
  cat <<EOF
  [INFO] Terraform resources and custom firewall rules removed, but project '${PROJECT_ID}' was kept.
  To delete the entire project for \$0 ongoing spend (including KMS/Artifact Registry/logs), run:
    bash infra/scripts/destroy_argolis.sh "${PROJECT_ID}" --delete-project
  (or directly: gcloud projects delete "${PROJECT_ID}" --quiet)
EOF
fi

echo ""
echo "Teardown complete for project: ${PROJECT_ID}"
