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
FORCE_DELETE_SHARED_PROJECT="false"

usage() {
  cat <<'EOF'
Usage: bash infra/scripts/destroy_argolis.sh <PROJECT_ID> [OPTIONS]

Arguments:
  <PROJECT_ID>                    Target Argolis GCP project ID to tear down.

Options:
  --delete-project                Also run `gcloud projects delete <PROJECT_ID> --quiet` for $0 ongoing spend
                                  (refuses shared projects hosting non-`agy-*` workloads unless forced).
  --force-delete-shared-project   Explicitly override the shared-project safety check when used with --delete-project.
  --env <name>                    Environment suffix (default: argolis).
  -h, --help                      Show this help message.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --delete-project)
      DELETE_PROJECT="true"
      shift
      ;;
    --force-delete-shared-project)
      FORCE_DELETE_SHARED_PROJECT="true"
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
command -v python3 >/dev/null 2>&1 || { echo "ERROR: python3 not found." >&2; exit 1; }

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
    TFVARS_PROJECT_ID="$(python3 - "${TF_DIR}/terraform.tfvars" <<'PYEOF'
import re, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    for raw in fh:
        line = raw.split("#", 1)[0].strip()
        m = re.match(r'^project_id\s*=\s*"([^"]+)"\s*$', line)
        if m:
            print(m.group(1))
            sys.exit(0)
PYEOF
)"
    if [[ -z "${TFVARS_PROJECT_ID}" ]]; then
      echo "ERROR: Could not parse project_id from ${TF_DIR}/terraform.tfvars; refusing to run terraform destroy." >&2
      exit 1
    fi
    if [[ "${TFVARS_PROJECT_ID}" != "${PROJECT_ID}" ]]; then
      echo "ERROR: Project mismatch! CLI target is '${PROJECT_ID}', but ${TF_DIR}/terraform.tfvars targets '${TFVARS_PROJECT_ID}'." >&2
      echo "       Refusing to run terraform destroy to prevent tearing down the wrong project." >&2
      exit 1
    fi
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
  echo "  Scanning '${PROJECT_ID}' for active non-agy-* workloads before project deletion..."
  NON_AGY_FINDINGS=()

  if RUN_SERVICES="$(gcloud run services list --platform=managed --project="${PROJECT_ID}" --format='value(metadata.name)' --quiet 2>/dev/null)"; then
    while IFS= read -r svc; do
      [[ -z "${svc}" || "${svc}" == agy-* ]] && continue
      NON_AGY_FINDINGS+=("Cloud Run service: ${svc}")
    done <<<"${RUN_SERVICES}"
  else
    NON_AGY_FINDINGS+=("Unable to verify Cloud Run services in ${PROJECT_ID}")
  fi

  if GCE_VMS="$(gcloud compute instances list --project="${PROJECT_ID}" --format='value(name)' --quiet 2>/dev/null)"; then
    while IFS= read -r vm; do
      [[ -z "${vm}" || "${vm}" == agy-* ]] && continue
      NON_AGY_FINDINGS+=("Compute VM: ${vm}")
    done <<<"${GCE_VMS}"
  else
    NON_AGY_FINDINGS+=("Unable to verify Compute Engine VMs in ${PROJECT_ID}")
  fi

  if VPCS="$(gcloud compute networks list --project="${PROJECT_ID}" --format='value(name)' --quiet 2>/dev/null)"; then
    while IFS= read -r vpc; do
      [[ -z "${vpc}" || "${vpc}" == "default" || "${vpc}" == agy-* ]] && continue
      NON_AGY_FINDINGS+=("VPC network: ${vpc}")
    done <<<"${VPCS}"
  else
    NON_AGY_FINDINGS+=("Unable to verify VPC networks in ${PROJECT_ID}")
  fi

  if [[ "${#NON_AGY_FINDINGS[@]}" -gt 0 && "${FORCE_DELETE_SHARED_PROJECT}" != "true" ]]; then
    echo "ERROR: Refusing to delete project '${PROJECT_ID}' — detected non-agy-* workloads:" >&2
    for item in "${NON_AGY_FINDINGS[@]}"; do
      echo "  - ${item}" >&2
    done
    echo "  Re-run WITHOUT --delete-project to keep the shared project intact, or pass --force-delete-shared-project ONLY if you intentionally want to destroy the entire project." >&2
    exit 1
  fi

  echo "  Deleting Argolis sandbox project '${PROJECT_ID}' for \$0 ongoing spend..."
  gcloud projects delete "${PROJECT_ID}" --quiet
  echo "  [OK] Project '${PROJECT_ID}' scheduled for deletion."
else
  cat <<EOF
  [INFO] Terraform resources and custom firewall rules removed, but project '${PROJECT_ID}' was kept.
  [NOTE] When re-provisioning into the same project later:
         - Cloud KMS keyrings (agy-governance-kr-${ENV_NAME}) cannot be deleted; deploy_argolis.sh imports them automatically.
         - Cloud SQL instance names (agy-budget-pg-${ENV_NAME}) have a 7-day soft-delete hold; use a new --env suffix if re-creating immediately.
  To delete a dedicated sandbox project completely for \$0 ongoing spend, run:
    bash infra/scripts/destroy_argolis.sh "${PROJECT_ID}" --delete-project
EOF
fi

echo ""
echo "Teardown complete for project: ${PROJECT_ID}"
