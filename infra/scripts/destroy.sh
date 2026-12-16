#!/usr/bin/env bash
# ==============================================================================
# Antigravity Enterprise Budget Gateway — Safe Resource Teardown Script
# ==============================================================================
# Destroys ONLY Terraform-managed `agy-*` resources in `infra/terraform` and
# cleans up lingering `agy-*` firewall rules while preserving every unrelated
# workload in the GCP project.
#
# Usage:
#   bash infra/scripts/destroy.sh --config environments/pilot/deploy.env
#   bash infra/scripts/destroy.sh --project <PROJECT_ID> --region us-central1 --env pilot
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
TF_DIR="${REPO_ROOT}/infra/terraform"

# Pre-scan --config so CLI flags always override deploy.env values
CONFIG_FILE=""
_args=("$@")
for ((_i = 0; _i < ${#_args[@]}; _i++)); do
  case "${_args[_i]}" in
    --config)   CONFIG_FILE="${_args[_i + 1]:?Missing value for --config}"; _i=$((_i + 1)) ;;
    --config=*) CONFIG_FILE="${_args[_i]#--config=}" ;;
  esac
done
unset _args _i

if [[ -n "${CONFIG_FILE}" ]]; then
  if [[ ! -f "${CONFIG_FILE}" && -f "${REPO_ROOT}/${CONFIG_FILE}" ]]; then
    CONFIG_FILE="${REPO_ROOT}/${CONFIG_FILE}"
  fi
  [[ -f "${CONFIG_FILE}" ]] || { echo "ERROR: --config file not found: '${CONFIG_FILE}'" >&2; exit 1; }
  # shellcheck disable=SC1090
  source "${CONFIG_FILE}"
fi

PROJECT_ID="${PROJECT_ID:-}"
REGION="${REGION:-us-central1}"
ENV_NAME="${ENV_NAME:-pilot}"
AUTO_APPROVE="false"
DELETE_PROJECT="false"
FORCE_DELETE_SHARED_PROJECT="false"

usage() {
  cat <<'EOF'
Usage: bash infra/scripts/destroy.sh [OPTIONS]

Target (one of):
  --config <PATH>                 Load PROJECT_ID, REGION, and ENV_NAME from deploy.env
  --project <PROJECT_ID>          Target Google Cloud project ID

Options:
  --region <REGION>               Primary GCP region (default: us-central1)
  --env <ENV_NAME>                Environment suffix (default: pilot)
  --yes, -y                       Skip confirmation prompt for Terraform resource destruction
  --delete-project                Also delete the GCP project after double-confirmation
                                  (refuses shared projects containing non-agy-* workloads)
  --force-delete-shared-project   Override shared-project workload check with --delete-project
  -h, --help                      Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --config)                      shift 2 ;;
    --config=*)                    shift ;;
    --project|--project-id)        PROJECT_ID="${2:?Missing value for --project}"; shift 2 ;;
    --region)                      REGION="${2:?Missing value for --region}"; shift 2 ;;
    --env)                         ENV_NAME="${2:?Missing value for --env}"; shift 2 ;;
    --yes|-y)                      AUTO_APPROVE="true"; shift ;;
    --delete-project)              DELETE_PROJECT="true"; shift ;;
    --force-delete-shared-project) FORCE_DELETE_SHARED_PROJECT="true"; shift ;;
    -h|--help)                     usage; exit 0 ;;
    *)                             echo "ERROR: Unknown option '$1'" >&2; usage >&2; exit 1 ;;
  esac
done

if [[ -z "${PROJECT_ID}" ]]; then
  echo "ERROR: Specify --config <deploy.env> or --project <PROJECT_ID>." >&2
  usage >&2
  exit 1
fi

command -v gcloud >/dev/null 2>&1 || { echo "ERROR: gcloud CLI not found in PATH." >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "ERROR: python3 not found in PATH." >&2; exit 1; }

ACTIVE_ACCOUNT="$(gcloud config get-value account --quiet 2>/dev/null || true)"
if [[ "${ACTIVE_ACCOUNT}" == "(unset)" || -z "${ACTIVE_ACCOUNT}" ]]; then
  echo "ERROR: No active gcloud account. Run 'gcloud auth login' first." >&2
  exit 1
fi

unset GOOGLE_OAUTH_ACCESS_TOKEN || true

echo "================================================================================"
echo " Antigravity Enterprise Budget Gateway — Resource Teardown"
echo " Account        : ${ACTIVE_ACCOUNT}"
echo " Project ID     : ${PROJECT_ID}"
echo " Region / Env   : ${REGION} / ${ENV_NAME}"
echo " Delete Project : ${DELETE_PROJECT}"
echo "================================================================================"
echo ""

if [[ "${AUTO_APPROVE}" != "true" ]]; then
  read -r -p "Destroy Terraform-managed agy-* resources in '${PROJECT_ID}' (env=${ENV_NAME})? [y/N]: " CONFIRM
  if [[ ! "${CONFIRM}" =~ ^[Yy]$ ]]; then
    echo "Aborted; no resources were modified."
    exit 0
  fi
fi

echo "==> [1/3] Destroying Terraform-managed agy-* resources in ${TF_DIR}..."
if command -v terraform >/dev/null 2>&1; then
  ENV_DIR="${REPO_ROOT}/environments/${ENV_NAME}"
  GENERATED_TFVARS="${ENV_DIR}/generated.auto.tfvars"
  OVERRIDES_TFVARS="${ENV_DIR}/overrides.tfvars"
  LEGACY_TFVARS="${TF_DIR}/terraform.tfvars"
  TF_VAR_FILE_ARGS=()
  USING_LEGACY_TFVARS="false"

  if [[ -f "${GENERATED_TFVARS}" ]]; then
    TF_VAR_FILE_ARGS+=("-var-file=${GENERATED_TFVARS}")
    if [[ -f "${OVERRIDES_TFVARS}" ]]; then
      TF_VAR_FILE_ARGS+=("-var-file=${OVERRIDES_TFVARS}")
      echo "  [OK] Loading custom overrides from environments/${ENV_NAME}/overrides.tfvars"
    fi
  elif [[ -f "${LEGACY_TFVARS}" ]]; then
    TF_VAR_FILE_ARGS+=("-var-file=${LEGACY_TFVARS}")
    USING_LEGACY_TFVARS="true"
  fi

  if [[ "${#TF_VAR_FILE_ARGS[@]}" -gt 0 ]]; then
    read -r TFVARS_PROJECT_ID TFVARS_ENV <<<"$(python3 - "${GENERATED_TFVARS}" "${OVERRIDES_TFVARS}" "${LEGACY_TFVARS}" "${USING_LEGACY_TFVARS}" <<'PYEOF'
import os, re, sys
gen_f, ovr_f, leg_f, use_leg = sys.argv[1:5]
files = [leg_f] if use_leg == "true" else [gen_f, ovr_f]
proj, env = "", ""
for path in files:
    if not path or not os.path.isfile(path):
        continue
    with open(path, "r", encoding="utf-8") as fh:
        for raw in fh:
            line = raw.split("#", 1)[0].strip()
            m1 = re.match(r'^project_id\s*=\s*"([^"]+)"\s*$', line)
            m2 = re.match(r'^environment\s*=\s*"([^"]+)"\s*$', line)
            if m1: proj = m1.group(1)
            if m2: env = m2.group(1)
print(proj or "-", env or "-")
PYEOF
)"
    if [[ "${TFVARS_PROJECT_ID}" != "${PROJECT_ID}" ]]; then
      echo "ERROR: Refusing destroy — target project '${PROJECT_ID}' does not match tfvars project_id '${TFVARS_PROJECT_ID}'." >&2
      exit 1
    fi
    if [[ "${TFVARS_ENV}" != "-" && "${TFVARS_ENV}" != "${ENV_NAME}" ]]; then
      echo "ERROR: Refusing destroy — target env '${ENV_NAME}' does not match tfvars environment '${TFVARS_ENV}'." >&2
      exit 1
    fi

    HAS_GCS_BACKEND="false"
    if grep -Eq '^[[:space:]]*backend[[:space:]]+"gcs"' "${TF_DIR}"/*.tf 2>/dev/null; then
      HAS_GCS_BACKEND="true"
    fi

    READY_TO_DESTROY="true"
    if [[ "${HAS_GCS_BACKEND}" == "true" ]]; then
      GCS_STATE_PREFIX="${TF_BACKEND_PREFIX:-agy/${PROJECT_ID}/${ENV_NAME}}"
      terraform -chdir="${TF_DIR}" init -input=false -reconfigure -backend-config="prefix=${GCS_STATE_PREFIX}"
      TF_STATE_SCOPE="gcs:${GCS_STATE_PREFIX}"
      echo "  [OK] Selected remote GCS Terraform state prefix: ${GCS_STATE_PREFIX}"
    else
      terraform -chdir="${TF_DIR}" init -input=false
      if terraform -chdir="${TF_DIR}" workspace list 2>/dev/null | grep -Eq "^[*[:space:]]+${ENV_NAME}$"; then
        terraform -chdir="${TF_DIR}" workspace select "${ENV_NAME}"
        TF_STATE_SCOPE="workspace:${ENV_NAME}"
        echo "  [OK] Selected local Terraform workspace: ${ENV_NAME}"
      elif [[ "${USING_LEGACY_TFVARS}" == "true" ]]; then
        terraform -chdir="${TF_DIR}" workspace select default >/dev/null 2>&1 || true
        TF_STATE_SCOPE="workspace:default"
      else
        echo "  [WARN] Terraform workspace '${ENV_NAME}' does not exist; skipping terraform destroy."
        READY_TO_DESTROY="false"
      fi
    fi

    if [[ "${READY_TO_DESTROY}" == "true" ]]; then
      STATE_TMP="$(mktemp /tmp/agy-destroy-state-XXXXXX.json)"
      terraform -chdir="${TF_DIR}" state pull >"${STATE_TMP}" 2>/dev/null || true
      STATE_PROJECTS="$(python3 - "${STATE_TMP}" <<'PYEOF'
import json, sys
try:
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        state = json.load(fh)
except Exception:
    sys.exit(0)
resources = state.get("resources") or []
if not resources:
    sys.exit(0)
projects = set()
for res in resources:
    rtype = res.get("type") or ""
    mode = res.get("mode") or ""
    for inst in res.get("instances") or []:
        attrs = inst.get("attributes") or {}
        if rtype == "google_project" and attrs.get("project_id"):
            projects.add(str(attrs["project_id"]))
        elif mode == "managed" and attrs.get("project"):
            projects.add(str(attrs["project"]))
if projects:
    print(",".join(sorted(projects)))
PYEOF
)"
      rm -f "${STATE_TMP}"
      if [[ -n "${STATE_PROJECTS}" && "${STATE_PROJECTS}" != "${PROJECT_ID}" ]]; then
        echo "ERROR: Refusing destroy — active Terraform state (${TF_STATE_SCOPE}) targets GCP project '${STATE_PROJECTS}', which does not match --project '${PROJECT_ID}'." >&2
        exit 1
      fi
      terraform -chdir="${TF_DIR}" destroy -auto-approve -input=false "${TF_VAR_FILE_ARGS[@]}"
    fi
  else
    echo "  [WARN] Neither environments/${ENV_NAME}/generated.auto.tfvars nor infra/terraform/terraform.tfvars was found; skipping terraform destroy."
  fi
else
  echo "  [WARN] terraform CLI not found; skipping terraform destroy."
fi

echo ""
echo "==> [2/3] Checking for lingering agy-* firewall rules on agy-gateway-vpc-${ENV_NAME}..."
LINGERING_FW="$(gcloud compute firewall-rules list \
  --project="${PROJECT_ID}" \
  --filter="network~agy-gateway-vpc-${ENV_NAME}$ OR name~^agy-.*-${ENV_NAME}$" \
  --format="value(name)" \
  --quiet 2>/dev/null || true)"

if [[ -n "${LINGERING_FW}" ]]; then
  while IFS= read -r fw_rule; do
    [[ -z "${fw_rule}" ]] && continue
    echo "  Deleting firewall rule: ${fw_rule}"
    gcloud compute firewall-rules delete "${fw_rule}" --project="${PROJECT_ID}" --quiet || true
  done <<<"${LINGERING_FW}"
else
  echo "  [OK] No lingering agy-* firewall rules found."
fi

echo ""
echo "==> [3/3] Project retention & safety check..."
if [[ "${DELETE_PROJECT}" == "true" ]]; then
  echo "  Scanning '${PROJECT_ID}' for unrelated non-agy-* workloads..."
  NON_AGY=()

  if RUN_SVCS="$(gcloud run services list --platform=managed --project="${PROJECT_ID}" --format='value(metadata.name)' --quiet 2>/dev/null)"; then
    while IFS= read -r svc; do
      [[ -z "${svc}" || "${svc}" == agy-* ]] && continue
      NON_AGY+=("Cloud Run service: ${svc}")
    done <<<"${RUN_SVCS}"
  else
    NON_AGY+=("Unable to verify Cloud Run services in ${PROJECT_ID}")
  fi

  if GCE_VMS="$(gcloud compute instances list --project="${PROJECT_ID}" --format='value(name)' --quiet 2>/dev/null)"; then
    while IFS= read -r vm; do
      [[ -z "${vm}" || "${vm}" == agy-* ]] && continue
      NON_AGY+=("Compute VM: ${vm}")
    done <<<"${GCE_VMS}"
  else
    NON_AGY+=("Unable to verify Compute VMs in ${PROJECT_ID}")
  fi

  if VPCS="$(gcloud compute networks list --project="${PROJECT_ID}" --format='value(name)' --quiet 2>/dev/null)"; then
    while IFS= read -r vpc; do
      [[ -z "${vpc}" || "${vpc}" == "default" || "${vpc}" == agy-* ]] && continue
      NON_AGY+=("VPC network: ${vpc}")
    done <<<"${VPCS}"
  else
    NON_AGY+=("Unable to verify VPC networks in ${PROJECT_ID}")
  fi

  if [[ "${#NON_AGY[@]}" -gt 0 && "${FORCE_DELETE_SHARED_PROJECT}" != "true" ]]; then
    echo "ERROR: Refusing to delete '${PROJECT_ID}' — detected non-agy-* workloads:" >&2
    for item in "${NON_AGY[@]}"; do
      echo "  - ${item}" >&2
    done
    echo "Re-run without --delete-project to preserve the project, or pass --force-delete-shared-project." >&2
    exit 1
  fi

  echo "WARNING: You are about to permanently delete the entire GCP project '${PROJECT_ID}'."
  read -r -p "Type the exact project ID '${PROJECT_ID}' to confirm project deletion: " CONFIRM_PROJECT_ID
  if [[ "${CONFIRM_PROJECT_ID}" != "${PROJECT_ID}" ]]; then
    echo "Project ID did not match; project '${PROJECT_ID}' was NOT deleted."
    exit 1
  fi

  gcloud projects delete "${PROJECT_ID}" --quiet
  echo "  [OK] Project '${PROJECT_ID}' scheduled for deletion."
else
  cat <<EOF
  [OK] Terraform agy-* resources removed; GCP project '${PROJECT_ID}' preserved intact.
  Notes for redeploying into the same project:
    - Cloud KMS keyrings (agy-governance-kr-${ENV_NAME}) are never permanently deleted;
      infra/scripts/deploy.sh imports existing keyrings automatically.
    - Cloud SQL instance names (agy-budget-pg-${ENV_NAME}) have a 7-day hold after deletion;
      choose a new --env suffix if re-creating immediately.
EOF
fi

echo ""
echo "Teardown complete for project: ${PROJECT_ID} (env=${ENV_NAME})"
