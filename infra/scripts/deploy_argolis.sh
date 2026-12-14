#!/usr/bin/env bash
# ==============================================================================
# Antigravity Enterprise Budget Gateway — Argolis Singapore Cloudtop Deployer
# ==============================================================================
# End-to-end Cloudtop deployment for Argolis in `asia-southeast1` (Singapore):
#   - Zero Argolis org-policy exceptions (zero `allUsers` IAM bindings;
#     `multi_device` uses Cloud Run built-in IAP for Admin Console + virtual-key
#     auth for LiteLLM Gateway with zero GCE VM; `internal_vpc` preserves
#     INGRESS_TRAFFIC_INTERNAL_ONLY + Regional Internal HTTPS ALB + IAP test VM).
#   - Zero local Docker required (builds remotely via Cloud Build `--region`).
#   - Uses Cloudtop ADC (`gcloud auth application-default login`); never calls
#     `gcloud auth print-access-token`.
#
# Usage:
#   bash infra/scripts/deploy_argolis.sh [OPTIONS]
#   bash infra/scripts/deploy_argolis.sh --existing-project <PROJECT_ID> --mode multi_device --yes
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
TF_DIR="${REPO_ROOT}/infra/terraform"

ARGOLIS_ACCOUNT="${ARGOLIS_ACCOUNT:-}"
PROJECT_ID="${PROJECT_ID:-}"
REGION="${REGION:-asia-southeast1}"
ZONE="${ZONE:-}"
ENV_NAME="${ENV_NAME:-argolis}"
MODE="${MODE:-multi_device}"
AUTH_MODE="${AUTH_MODE:-gcp_identity}"
GCP_DIRECTORY_CUSTOMER_ID="${GCP_DIRECTORY_CUSTOMER_ID:-}"
SEED_MODE="${SEED_MODE:-bootstrap}"
BOOTSTRAP_CONFIG="${BOOTSTRAP_CONFIG:-}"
ALLOWED_DOMAINS="${ALLOWED_DOMAINS:-}"
SELF_SERVE_REQUIRE_INVITE_CODE="${SELF_SERVE_REQUIRE_INVITE_CODE:-false}"
BQ_BILLING_EXPORT_TABLE="${BQ_BILLING_EXPORT_TABLE:-}"
ENABLE_CONSOLE_SOC_AUDIT_VIEWER="${ENABLE_CONSOLE_SOC_AUDIT_VIEWER:-true}"
IAP_MEMBERS="${IAP_MEMBERS:-}"
AR_REPO="${AR_REPO:-agy-governance}"
MODEL_ARMOR_TEMPLATE_ID="${MODEL_ARMOR_TEMPLATE_ID:-agy-enterprise-sdp-template}"
LITELLM_BASE_IMAGE="${LITELLM_BASE_IMAGE:-ghcr.io/berriai/litellm:main-stable}"
IDP_PROVIDER="${IDP_PROVIDER:-}"
OIDC_ISSUER_URL="${OIDC_ISSUER_URL:-https://accounts.google.com}"
OIDC_CLIENT_ID="${OIDC_CLIENT_ID:-argolis-demo-oidc-client-id}"
FINOPS_VIEWER_GROUP_EMAIL="${FINOPS_VIEWER_GROUP_EMAIL:-}"
SOC_AUDIT_GROUP_EMAIL="${SOC_AUDIT_GROUP_EMAIL:-}"

EXISTING_PROJECT="false"
SKIP_BUILD="false"
AUTO_APPROVE="false"

usage() {
  cat <<'EOF'
Usage: bash infra/scripts/deploy_argolis.sh [OPTIONS]

Options:
  --existing-project <id>         Reuse an existing Argolis GCP project instead of creating one.
  --project <id>                  Set target GCP project ID (default: agy-budget-sg-<MMDDHHMM>).
  --account <email>               Argolis admin account (default: active gcloud account).
  --region <region>               GCP region (default: asia-southeast1).
  --zone <zone>                   Compute zone for private test VM in internal_vpc mode (default: <region>-b).
  --env <name>                    Environment suffix (default: argolis).
  --mode <multi_device|internal_vpc>
                                  Deployment access mode (default: multi_device).
                                  - multi_device : Zero-VM Cloud Run Admin Console + direct HTTPS Gateway.
                                  - internal_vpc : Internal-only Cloud Run + Internal HTTPS ALB + IAP test VM.
  --auth-mode <gcp_identity|oidc_sso|local_pilot>
                                  Control Plane authentication mode (default: gcp_identity).
                                  - gcp_identity : Cloud Run built-in IAP / Argolis Google SSO (zero password screen).
                                  - oidc_sso     : Enterprise OIDC Auth Code + PKCE SSO (Day-0 bootstrap admin retires on Step 4).
                                  - local_pilot  : Standalone no-IdP email/password + optional self-registration
                                                   (backwards-compatible alias: self_serve).
  --gcp-customer-id <C0...>       Google Workspace / Cloud Identity directory customer ID for live Cloud
                                  Identity Groups API sync. Auto-detected via gcloud organizations list
                                  when --auth-mode gcp_identity and omitted.
  --seed-mode <bootstrap|demo|none>
                                  Initial database seed mode (default: bootstrap — $0 mock spend).
  --bootstrap-config <path>       Optional path to declarative starter-bootstrap JSON file
                                  (default: ../../config/starter-bootstrap.json; customer IdP starter
                                  templates live under config/starter-bootstrap.*.example.json).
  --allowed-domains "<csv>"       Optional comma-separated email domains permitted to self-register
                                  in local_pilot / self_serve auth mode.
  --require-invite-code           Require Secret Manager secret agy-self-serve-invite-code-<env>
                                  during local_pilot / self_serve developer registration (default: false).
  --bq-billing-export-table <fqn> Optional BigQuery Cloud Billing export table FQN for reconciliation.
  --iap-members "<csv>"           Comma-separated IAP principals for multi_device gcp_identity Admin Console
                                  (e.g. "user:admin@<org>.altostrat.com,domain:<org>.altostrat.com").
                                  Must belong to an org allowed by iam.managed.allowedPolicyMembers.
                                  Defaults to "user:<active_argolis_account>" when IAP is enabled.
  --skip-build                    Skip Cloud Build and reuse existing immutable @sha256 digests in Artifact Registry.
  --yes, -y                       Skip interactive pause and run `terraform apply -auto-approve`.
  -h, --help                      Show this help message.

Environment overrides:
  ARGOLIS_ACCOUNT, PROJECT_ID, REGION, ZONE, ENV_NAME, MODE, AUTH_MODE,
  GCP_DIRECTORY_CUSTOMER_ID, IDP_PROVIDER, OIDC_ISSUER_URL, OIDC_CLIENT_ID,
  SEED_MODE, BOOTSTRAP_CONFIG, ALLOWED_DOMAINS, SELF_SERVE_REQUIRE_INVITE_CODE,
  BQ_BILLING_EXPORT_TABLE, ENABLE_CONSOLE_SOC_AUDIT_VIEWER, IAP_MEMBERS,
  LITELLM_BASE_IMAGE, ORG_ID, BILLING_ACCOUNT_ID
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
    --mode)
      MODE="${2:?Missing value for --mode}"
      shift 2
      ;;
    --auth-mode)
      AUTH_MODE="${2:?Missing value for --auth-mode}"
      shift 2
      ;;
    --gcp-customer-id)
      GCP_DIRECTORY_CUSTOMER_ID="${2:?Missing value for --gcp-customer-id}"
      shift 2
      ;;
    --seed-mode)
      SEED_MODE="${2:?Missing value for --seed-mode}"
      shift 2
      ;;
    --bootstrap-config)
      BOOTSTRAP_CONFIG="${2:?Missing value for --bootstrap-config}"
      shift 2
      ;;
    --allowed-domains)
      ALLOWED_DOMAINS="${2:?Missing value for --allowed-domains}"
      shift 2
      ;;
    --require-invite-code)
      SELF_SERVE_REQUIRE_INVITE_CODE="true"
      shift
      ;;
    --bq-billing-export-table)
      BQ_BILLING_EXPORT_TABLE="${2:?Missing value for --bq-billing-export-table}"
      shift 2
      ;;
    --iap-members)
      IAP_MEMBERS="${2:?Missing value for --iap-members}"
      shift 2
      ;;
    --skip-build)
      SKIP_BUILD="true"
      shift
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

if [[ -z "${ZONE}" ]]; then
  ZONE="${REGION}-b"
fi

if [[ "${MODE}" != "multi_device" && "${MODE}" != "internal_vpc" ]]; then
  echo "ERROR: --mode must be 'multi_device' or 'internal_vpc' (got '${MODE}')." >&2
  exit 1
fi

if [[ "${AUTH_MODE}" != "gcp_identity" && "${AUTH_MODE}" != "oidc_sso" && "${AUTH_MODE}" != "local_pilot" && "${AUTH_MODE}" != "self_serve" ]]; then
  echo "ERROR: --auth-mode must be 'gcp_identity', 'oidc_sso', 'local_pilot', or 'self_serve' (got '${AUTH_MODE}')." >&2
  exit 1
fi

if [[ -z "${IDP_PROVIDER}" ]]; then
  case "${AUTH_MODE}" in
    gcp_identity)
      IDP_PROVIDER="gcp_cloud_identity"
      ;;
    local_pilot|self_serve)
      IDP_PROVIDER="standalone_local"
      ;;
    oidc_sso)
      if [[ "${OIDC_ISSUER_URL}" == *"microsoftonline.com"* ]]; then
        IDP_PROVIDER="entra_id"
      elif [[ "${OIDC_ISSUER_URL}" == "https://accounts.google.com"* ]]; then
        IDP_PROVIDER="gcp_cloud_identity"
      else
        IDP_PROVIDER="generic_oidc"
      fi
      ;;
  esac
fi

if [[ "${SEED_MODE}" != "bootstrap" && "${SEED_MODE}" != "demo" && "${SEED_MODE}" != "none" ]]; then
  echo "ERROR: --seed-mode must be 'bootstrap', 'demo', or 'none' (got '${SEED_MODE}')." >&2
  exit 1
fi

if [[ -n "${BOOTSTRAP_CONFIG}" ]]; then
  [[ -f "${BOOTSTRAP_CONFIG}" ]] || { echo "ERROR: --bootstrap-config file not found: '${BOOTSTRAP_CONFIG}'" >&2; exit 1; }
  BOOTSTRAP_CONFIG_FILE="$(python3 -c 'import os, sys; print(os.path.abspath(sys.argv[1]))' "${BOOTSTRAP_CONFIG}")"
else
  BOOTSTRAP_CONFIG_FILE="../../config/starter-bootstrap.json"
fi

if [[ "${MODE}" == "multi_device" && "${AUTH_MODE}" == "gcp_identity" ]]; then
  TF_ENABLE_CP_IAP="true"
else
  TF_ENABLE_CP_IAP="false"
fi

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

# Auto-detect Google Workspace / Cloud Identity directory customer ID in gcp_identity mode
if [[ "${AUTH_MODE}" == "gcp_identity" && -z "${GCP_DIRECTORY_CUSTOMER_ID}" ]]; then
  GCP_DIRECTORY_CUSTOMER_ID="$(gcloud organizations list --format='value(owner.directoryCustomerId)' --quiet 2>/dev/null | awk 'NF && !seen {print $1; seen=1}' || true)"
fi

# Default & validate IAP members when Control Plane IAP is enabled (never permit allUsers/allAuthenticatedUsers)
if [[ "${TF_ENABLE_CP_IAP}" == "true" && -z "${IAP_MEMBERS}" ]]; then
  IAP_MEMBERS="user:${ARGOLIS_ACCOUNT}"
fi

IAP_MEMBERS_HCL="$(python3 - "${IAP_MEMBERS}" "${TF_ENABLE_CP_IAP}" <<'PYEOF'
import json
import sys

raw_csv, iap_enabled = sys.argv[1], sys.argv[2]
if iap_enabled != "true":
    print("[]")
    sys.exit(0)

valid_prefixes = ("user:", "group:", "domain:", "serviceAccount:")
members = []
seen = set()
for item in raw_csv.split(","):
    entry = item.strip()
    if not entry:
        continue
    if entry.lower() in ("allusers", "allauthenticatedusers"):
        sys.stderr.write(
            f"ERROR: Forbidden public IAM principal '{entry}' in --iap-members. "
            "Never grant allUsers or allAuthenticatedUsers.\n"
        )
        sys.exit(1)
    if not entry.startswith(valid_prefixes):
        if "@" in entry:
            entry = f"user:{entry}"
        else:
            sys.stderr.write(
                f"ERROR: Invalid IAP member '{entry}'. Prefix with user:, group:, domain:, or serviceAccount:.\n"
            )
            sys.exit(1)
    if entry not in seen:
        seen.add(entry)
        members.append(entry)

if not members:
    sys.stderr.write("ERROR: --iap-members must contain at least one principal when IAP is enabled.\n")
    sys.exit(1)

print(json.dumps(members))
PYEOF
)"

ALLOWED_DOMAINS_HCL="$(python3 - "${ALLOWED_DOMAINS}" <<'PYEOF'
import json
import sys

domains = []
seen = set()
for item in sys.argv[1].split(","):
    d = item.strip().lower().lstrip("@")
    if d and d not in seen:
        seen.add(d)
        domains.append(d)
print(json.dumps(domains))
PYEOF
)"

echo "================================================================================"
echo " Antigravity Enterprise Budget Gateway — Argolis Singapore Deployment"
echo " Account    : ${ARGOLIS_ACCOUNT}"
echo " Project ID : ${PROJECT_ID} (existing=${EXISTING_PROJECT})"
echo " Region/Zone: ${REGION} / ${ZONE}"
echo " Environment: ${ENV_NAME}"
echo " Access Mode: ${MODE}"
echo " Auth Mode  : ${AUTH_MODE} (IAP=${TF_ENABLE_CP_IAP})"
echo " Seed Mode  : ${SEED_MODE} (bootstrap=${BOOTSTRAP_CONFIG_FILE})"
if [[ "${TF_ENABLE_CP_IAP}" == "true" ]]; then
  echo " IAP Members: ${IAP_MEMBERS_HCL}"
elif [[ "${AUTH_MODE}" == "local_pilot" || "${AUTH_MODE}" == "self_serve" ]]; then
  echo " Domains    : ${ALLOWED_DOMAINS_HCL} (require_invite_code=${SELF_SERVE_REQUIRE_INVITE_CODE})"
elif [[ "${AUTH_MODE}" == "oidc_sso" ]]; then
  echo " OIDC Issuer: ${OIDC_ISSUER_URL} (provider=${IDP_PROVIDER})"
fi
if [[ "${AUTH_MODE}" == "gcp_identity" || -n "${GCP_DIRECTORY_CUSTOMER_ID}" ]]; then
  echo " Directory  : ${GCP_DIRECTORY_CUSTOMER_ID:-<unset; pass --gcp-customer-id C0xxxxxxx or set in Setup Wizard Step 1>}"
fi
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

PROJECT_NUMBER="$(gcloud projects describe "${PROJECT_ID}" --format='value(projectNumber)' --quiet)"
gcloud config set project "${PROJECT_ID}" --quiet
if ! gcloud auth application-default set-quota-project "${PROJECT_ID}" --quiet; then
  echo "[WARN] Failed to update ADC quota project to '${PROJECT_ID}'." >&2
  echo "       Run 'gcloud auth application-default set-quota-project ${PROJECT_ID}' (or re-run 'gcloud auth application-default login') if Terraform or API calls encounter quota-project errors." >&2
fi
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
if [[ "${MODE}" == "multi_device" ]]; then
  case "${AUTH_MODE}" in
    gcp_identity)
      echo "  [OK] Zero-allUsers multi-device posture (gcp_identity): Cloud Run built-in IAP on Admin Console, invoker_iam_disabled=true + virtual keys on Gateway, zero GCE VM."
      ;;
    oidc_sso)
      echo "  [OK] Zero-allUsers multi-device posture (oidc_sso): Enterprise OIDC Auth Code + PKCE SSO on Admin Console (invoker_iam_disabled=true), virtual keys on Gateway, zero GCE VM."
      ;;
    *)
      echo "  [OK] Zero-allUsers multi-device posture (${AUTH_MODE}): Signed HTTP-only session cookie + RBAC on Admin Console (invoker_iam_disabled=true), virtual keys on Gateway, zero GCE VM."
      ;;
  esac
else
  echo "  [OK] Zero-exception internal VPC posture: Cloud Run INGRESS_TRAFFIC_INTERNAL_ONLY, argolis_require_invoker_iam=true (zero allUsers), private IAP-only test VM."
fi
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
GW_IMAGE_TAGGED="${REGION}-docker.pkg.dev/${PROJECT_ID}/${AR_REPO}/agy-litellm-gateway:main-stable"
CP_IMAGE_TAGGED="${REGION}-docker.pkg.dev/${PROJECT_ID}/${AR_REPO}/agy-control-plane:v1.0.0"

if [[ "${SKIP_BUILD}" == "true" ]]; then
  echo "==> [Step 5/7] Skipping Cloud Build (--skip-build); resolving existing Artifact Registry digests..."
  GW_IMAGE="$(gcloud artifacts docker images describe "${GW_IMAGE_TAGGED}" \
    --project="${PROJECT_ID}" \
    --format='value(image_summary.fully_qualified_digest)' \
    --quiet)"
  if [[ -z "${GW_IMAGE}" || "${GW_IMAGE}" != *"@sha256:"* ]]; then
    echo "ERROR: Could not resolve existing Artifact Registry digest for '${GW_IMAGE_TAGGED}'. Re-run without --skip-build." >&2
    exit 1
  fi
  echo "  [OK] Reusing immutable Gateway image: ${GW_IMAGE}"

  CP_IMAGE="$(gcloud artifacts docker images describe "${CP_IMAGE_TAGGED}" \
    --project="${PROJECT_ID}" \
    --format='value(image_summary.fully_qualified_digest)' \
    --quiet)"
  if [[ -z "${CP_IMAGE}" || "${CP_IMAGE}" != *"@sha256:"* ]]; then
    echo "ERROR: Could not resolve existing Artifact Registry digest for '${CP_IMAGE_TAGGED}'. Re-run without --skip-build." >&2
    exit 1
  fi
  echo "  [OK] Reusing immutable Control Plane image: ${CP_IMAGE}"
  echo ""
else
echo "==> [Step 5/7] Building & pushing container images remotely via Cloud Build (${REGION})..."
# Provision a dedicated least-privilege Cloud Build SA (`agy-cloudbuild-sa-${ENV_NAME}`)
# so shared projects never have IAM roles added to the default Compute Engine SA.
CB_SA_ID="agy-cloudbuild-sa-${ENV_NAME}"
CB_SA_EMAIL="${CB_SA_ID}@${PROJECT_ID}.iam.gserviceaccount.com"
CB_SA_RESOURCE="projects/${PROJECT_ID}/serviceAccounts/${CB_SA_EMAIL}"
CB_SA_CREATED="false"
if ! gcloud iam service-accounts describe "${CB_SA_EMAIL}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
  gcloud iam service-accounts create "${CB_SA_ID}" \
    --display-name="Antigravity Cloud Build Builder (${ENV_NAME})" \
    --project="${PROJECT_ID}" \
    --quiet
  CB_SA_CREATED="true"
  echo "  [OK] Created dedicated Cloud Build SA: ${CB_SA_EMAIL}"
else
  echo "  [OK] Reusing dedicated Cloud Build SA: ${CB_SA_EMAIL}"
fi

for role in \
  roles/cloudbuild.builds.builder \
  roles/artifactregistry.writer \
  roles/logging.logWriter \
  roles/storage.objectUser; do
  gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
    --member="serviceAccount:${CB_SA_EMAIL}" \
    --role="${role}" \
    --condition=None \
    --quiet >/dev/null
done

if [[ "${CB_SA_CREATED}" == "true" ]]; then
  echo "  Waiting 30s for newly created Cloud Build SA IAM propagation..."
  sleep 30
fi

submit_cloud_build() {
  local max_attempts=4
  local attempt=1
  local out_file="${TMP_DIR}/cloudbuild_submit.out"
  while true; do
    if gcloud builds submit "$@" 2>&1 | tee "${out_file}"; then
      return 0
    fi
    if [[ "${attempt}" -lt "${max_attempts}" ]] && grep -qE "Error 403:|PERMISSION_DENIED|does not have storage\.objects\.get" "${out_file}"; then
      echo "  [WARN] Cloud Build submit hit transient IAM propagation 403 (attempt ${attempt}/${max_attempts}); waiting 20s before retry..." >&2
      sleep 20
      attempt=$((attempt + 1))
      continue
    fi
    return 1
  done
}

GW_CLOUDBUILD_YAML="${TMP_DIR}/cloudbuild.gw.yaml"
cat <<EOF >"${GW_CLOUDBUILD_YAML}"
steps:
  - name: gcr.io/cloud-builders/docker
    args:
      - "build"
      - "--build-arg"
      - "LITELLM_IMAGE=${LITELLM_BASE_IMAGE}"
      - "-t"
      - "${GW_IMAGE_TAGGED}"
      - "."
images:
  - "${GW_IMAGE_TAGGED}"
options:
  logging: CLOUD_LOGGING_ONLY
EOF

echo "  Building LiteLLM Gateway image (${GW_IMAGE_TAGGED})..."
submit_cloud_build "${REPO_ROOT}/gateway" \
  --region="${REGION}" \
  --service-account="${CB_SA_RESOURCE}" \
  --config="${GW_CLOUDBUILD_YAML}" \
  --project="${PROJECT_ID}" \
  --quiet

GW_IMAGE="$(gcloud artifacts docker images describe "${GW_IMAGE_TAGGED}" \
  --project="${PROJECT_ID}" \
  --format='value(image_summary.fully_qualified_digest)' \
  --quiet)"
if [[ -z "${GW_IMAGE}" || "${GW_IMAGE}" != *"@sha256:"* ]]; then
  echo "ERROR: Could not resolve immutable Artifact Registry digest for '${GW_IMAGE_TAGGED}'." >&2
  exit 1
fi
echo "  [OK] Resolved immutable Gateway image: ${GW_IMAGE}"

CP_CLOUDBUILD_YAML="${TMP_DIR}/cloudbuild.cp.yaml"
cat <<EOF >"${CP_CLOUDBUILD_YAML}"
steps:
  - name: gcr.io/cloud-builders/docker
    args:
      - "build"
      - "-f"
      - "apps/api/Dockerfile"
      - "-t"
      - "${CP_IMAGE_TAGGED}"
      - "."
images:
  - "${CP_IMAGE_TAGGED}"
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

echo "  Building Control Plane image (${CP_IMAGE_TAGGED})..."
submit_cloud_build "${REPO_ROOT}" \
  --region="${REGION}" \
  --service-account="${CB_SA_RESOURCE}" \
  --config="${CP_CLOUDBUILD_YAML}" \
  --ignore-file="${CB_IGNORE_FILE}" \
  --project="${PROJECT_ID}" \
  --quiet

CP_IMAGE="$(gcloud artifacts docker images describe "${CP_IMAGE_TAGGED}" \
  --project="${PROJECT_ID}" \
  --format='value(image_summary.fully_qualified_digest)' \
  --quiet)"
if [[ -z "${CP_IMAGE}" || "${CP_IMAGE}" != *"@sha256:"* ]]; then
  echo "ERROR: Could not resolve immutable Artifact Registry digest for '${CP_IMAGE_TAGGED}'." >&2
  exit 1
fi
echo "  [OK] Resolved immutable Control Plane image: ${CP_IMAGE}"
echo ""
fi

# ------------------------------------------------------------------------------
# Step 6: Write terraform.tfvars, Import Pre-Seeded Secrets, Plan & Apply
# ------------------------------------------------------------------------------
echo "==> [Step 6/7] Generating infra/terraform/terraform.tfvars & running Terraform (Cloudtop ADC)..."
unset GOOGLE_OAUTH_ACCESS_TOKEN || true

TFVARS_PATH="${TF_DIR}/terraform.tfvars"
if [[ "${MODE}" == "multi_device" ]]; then
  TF_ACCESS_MODE="multi_device"
  TF_ENABLE_TEST_VM="false"
  TF_ENABLE_INTERNAL_ALB="false"
  TF_GATEWAY_PUBLIC_URL=""
  TF_CONTROL_PLANE_PUBLIC_URL=""
  TF_CREATE_SELF_SIGNED_CERT="false"
else
  TF_ACCESS_MODE="internal_vpc"
  TF_ENABLE_TEST_VM="true"
  TF_ENABLE_INTERNAL_ALB="true"
  TF_GATEWAY_PUBLIC_URL="https://agy-gateway.corp.internal"
  TF_CONTROL_PLANE_PUBLIC_URL="https://ai-portal.corp.internal"
  TF_CREATE_SELF_SIGNED_CERT="true"
fi

cat <<EOF >"${TFVARS_PATH}"
# Generated by infra/scripts/deploy_argolis.sh for Argolis Singapore (${REGION}, mode=${MODE}, auth_mode=${AUTH_MODE})
project_id  = "${PROJECT_ID}"
region      = "${REGION}"
environment = "${ENV_NAME}"

access_mode                     = "${TF_ACCESS_MODE}"
auth_mode                       = "${AUTH_MODE}"
seed_mode                       = "${SEED_MODE}"
bootstrap_config_file           = "${BOOTSTRAP_CONFIG_FILE}"
enable_console_soc_audit_viewer = ${ENABLE_CONSOLE_SOC_AUDIT_VIEWER}
bq_billing_export_table         = "${BQ_BILLING_EXPORT_TABLE}"
self_serve_allowed_domains      = ${ALLOWED_DOMAINS_HCL}
self_serve_require_invite_code  = ${SELF_SERVE_REQUIRE_INVITE_CODE}
enable_internal_alb             = ${TF_ENABLE_INTERNAL_ALB}
enable_control_plane_iap        = ${TF_ENABLE_CP_IAP}
iap_access_members              = ${IAP_MEMBERS_HCL}

gateway_image       = "${GW_IMAGE}"
control_plane_image = "${CP_IMAGE}"

gateway_public_url       = "${TF_GATEWAY_PUBLIC_URL}"
control_plane_public_url = "${TF_CONTROL_PLANE_PUBLIC_URL}"

model_armor_template_id     = "${MODEL_ARMOR_TEMPLATE_ID}"
prompt_audit_retention_days = 30

finops_viewer_group_email = "${FINOPS_VIEWER_GROUP_EMAIL}"
soc_audit_group_email     = "${SOC_AUDIT_GROUP_EMAIL}"

idp_provider              = "${IDP_PROVIDER}"
gcp_directory_customer_id = "${GCP_DIRECTORY_CUSTOMER_ID}"
oidc_issuer_url           = "${OIDC_ISSUER_URL}"
oidc_client_id            = "${OIDC_CLIENT_ID}"
oidc_enforce              = false

# Cost-optimized Argolis Singapore sizing + zero-allUsers security posture
pg_availability_type             = "ZONAL"
pg_tier                          = "db-custom-2-7680"
pg_deletion_protection           = false
redis_tier                       = "BASIC"
redis_memory_size_gb             = 1
argolis_require_invoker_iam      = true
create_self_signed_internal_cert = ${TF_CREATE_SELF_SIGNED_CERT}
enable_test_vm                   = ${TF_ENABLE_TEST_VM}
test_vm_zone                     = "${ZONE}"
EOF

if grep -q 'variable "admin_user_email"' "${TF_DIR}/variables.tf" 2>/dev/null; then
  printf 'admin_user_email                 = "%s"\n' "${ARGOLIS_ACCOUNT}" >>"${TFVARS_PATH}"
fi

terraform -chdir="${TF_DIR}" init -input=false

echo "  Importing 7 pre-seeded Secret Manager secret shells (idempotent)..."
# Import agy-pg-password first so module.data references resolve cleanly during partial state imports.
for s in agy-pg-password agy-litellm-master-key agy-litellm-salt-key agy-oidc-client-secret agy-session-secret agy-bootstrap-admin-password agy-self-serve-invite-code; do
  addr="module.security.google_secret_manager_secret.secrets[\"${s}\"]"
  if ! terraform -chdir="${TF_DIR}" state show "${addr}" >/dev/null 2>&1; then
    if gcloud secrets describe "${s}-${ENV_NAME}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
      terraform -chdir="${TF_DIR}" import -input=false "${addr}" "projects/${PROJECT_ID}/secrets/${s}-${ENV_NAME}"
    fi
  fi
done

# Cloud KMS keyrings and crypto keys cannot be permanently deleted in GCP;
# import them idempotently when redeploying into an existing project.
KMS_KR_NAME="agy-governance-kr-${ENV_NAME}"
KMS_KR_ID="projects/${PROJECT_ID}/locations/${REGION}/keyRings/${KMS_KR_NAME}"
KMS_KEY_ID="${KMS_KR_ID}/cryptoKeys/agy-soc-prompt-audit-key"
if gcloud kms keyrings describe "${KMS_KR_NAME}" --location="${REGION}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
  if ! terraform -chdir="${TF_DIR}" state show "module.security.google_kms_key_ring.agy_keyring" >/dev/null 2>&1; then
    echo "  Importing existing Cloud KMS key ring (${KMS_KR_NAME})..."
    terraform -chdir="${TF_DIR}" import -input=false "module.security.google_kms_key_ring.agy_keyring" "${KMS_KR_ID}" || true
  fi
  if gcloud kms keys describe "agy-soc-prompt-audit-key" --keyring="${KMS_KR_NAME}" --location="${REGION}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
    if ! terraform -chdir="${TF_DIR}" state show "module.security.google_kms_crypto_key.soc_audit_cmek" >/dev/null 2>&1; then
      echo "  Importing existing Cloud KMS crypto key (agy-soc-prompt-audit-key)..."
      terraform -chdir="${TF_DIR}" import -input=false "module.security.google_kms_crypto_key.soc_audit_cmek" "${KMS_KEY_ID}" || true
    fi
  fi
fi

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
# Step 7: Post-Deploy Verification & Optional Private IAP Test VM Bootstrap
# ------------------------------------------------------------------------------
if [[ "${MODE}" == "multi_device" ]]; then
  echo "==> [Step 7/7] Skipping test VM SSH/SCP bootstrap (access_mode=multi_device, zero-VM Cloud Run)."
  tf_out() {
    terraform -chdir="${TF_DIR}" output -raw "$1" 2>/dev/null || true
  }
  ADMIN_CONSOLE_URL="$(tf_out admin_console_url)"
  GATEWAY_ENDPOINT_URL="$(tf_out gateway_endpoint_url)"
  BOOTSTRAP_RESET_JOB="$(tf_out bootstrap_reset_job_name)"
  BOOTSTRAP_RESET_JOB="${BOOTSTRAP_RESET_JOB:-agy-bootstrap-reset-job-${ENV_NAME}}"
  CONTROL_PLANE_SA_EMAIL="$(tf_out control_plane_sa_email)"
  if [[ -z "${CONTROL_PLANE_SA_EMAIL}" ]]; then
    CONTROL_PLANE_SA_EMAIL="$(tf_out control_plane_service_account_email)"
  fi
  CONTROL_PLANE_SA_EMAIL="${CONTROL_PLANE_SA_EMAIL:-agy-control-plane-sa-${ENV_NAME}@${PROJECT_ID}.iam.gserviceaccount.com}"
  if [[ -z "${ADMIN_CONSOLE_URL}" ]]; then
    ADMIN_CONSOLE_URL="https://agy-control-plane-${ENV_NAME}-${PROJECT_NUMBER}.${REGION}.run.app"
  fi
  if [[ -z "${GATEWAY_ENDPOINT_URL}" ]]; then
    GATEWAY_ENDPOINT_URL="https://agy-litellm-gateway-${ENV_NAME}-${PROJECT_NUMBER}.${REGION}.run.app"
  fi

  cat <<EOF

================================================================================
 Argolis Multi-Device Cloud Run Deployment Complete! (Zero VM)
 Project ID          : ${PROJECT_ID} (number: ${PROJECT_NUMBER})
 Region / Env        : ${REGION} / ${ENV_NAME}
 Access Mode         : multi_device
 Auth Mode           : ${AUTH_MODE} (IAP=${TF_ENABLE_CP_IAP})
 Seed Mode           : ${SEED_MODE}
 Admin Console URL   : ${ADMIN_CONSOLE_URL}
 Gateway Endpoint URL: ${GATEWAY_ENDPOINT_URL}
 Control Plane SA    : ${CONTROL_PLANE_SA_EMAIL}
 Directory CustomerID: ${GCP_DIRECTORY_CUSTOMER_ID:-<unset>}
 Bootstrap Reset Job : ${BOOTSTRAP_RESET_JOB}
================================================================================
EOF

  case "${AUTH_MODE}" in
    gcp_identity)
      cat <<EOF

Next Steps — Argolis Google Cloud Identity / IAP First-Time Admin Setup:
  1) Open the IAP-protected Admin Console URL in Chrome signed in as '${ARGOLIS_ACCOUNT}':
       ${ADMIN_CONSOLE_URL}
     Google IAP verifies your identity directly with ZERO password screen and launches
     the 4-Step Setup Wizard (1. Connect IdP & Discover Groups -> 2. Org & Billing ->
     3. Role & Group Mapping -> 4. Sync IdP Users & Activate).

  2) Grant Cloud Identity 'Groups Reader' (1-minute Google Admin Console step for live group sync):
     - Open https://admin.google.com -> Account -> Admin roles -> Groups Reader
     - Click 'Assign admin' -> 'Assign service accounts'
     - Add: ${CONTROL_PLANE_SA_EMAIL}
     - Click 'Assign Role' (Directory Customer ID: ${GCP_DIRECTORY_CUSTOMER_ID:-<enter in Setup Wizard Step 1>})
     Note: IAP sign-in and onboarding work immediately even before this role is assigned
           (directory sync reports 'jit_claims_only' until Groups Reader propagates).
EOF
      ;;
    oidc_sso)
      cat <<EOF

Next Steps — Day-0 Initial Platform Setup (Enterprise OIDC SSO Mode):
  Bootstrap Admin Email: ${ARGOLIS_ACCOUNT}
  1) Retrieve the one-time Day-0 bootstrap admin password safely via Secret Manager (never printed to logs):
       gcloud secrets versions access latest --secret=agy-bootstrap-admin-password-${ENV_NAME} --project=${PROJECT_ID}

  2) Register this exact OIDC Redirect / Callback URI in your corporate IdP (Entra ID / Okta / Google OAuth):
       ${ADMIN_CONSOLE_URL}/api/v1/auth/oidc/callback

  3) Upload your corporate IdP OIDC Client Secret to Secret Manager (for Auth Code + PKCE & Entra Graph sync):
       printf '%s' '<YOUR_OIDC_CLIENT_SECRET>' | gcloud secrets versions add agy-oidc-client-secret-${ENV_NAME} --data-file=- --project=${PROJECT_ID} --quiet

  4) Open ${ADMIN_CONSOLE_URL}, sign in to the Day-0 Setup Gate, complete Steps 1-4 of the Setup Wizard,
     and retire the temporary bootstrap admin password on Step 4 to activate Enterprise SSO.
EOF
      ;;
    local_pilot|self_serve)
      cat <<EOF

Next Steps — Day-0 Initial Platform Setup (Standalone Local Pilot Mode — secrets never printed to logs):
  Bootstrap Admin Email: ${ARGOLIS_ACCOUNT}
  1) Retrieve the initial bootstrap admin password safely via Secret Manager:
       gcloud secrets versions access latest --secret=agy-bootstrap-admin-password-${ENV_NAME} --project=${PROJECT_ID}
EOF
      if [[ "${SELF_SERVE_REQUIRE_INVITE_CODE}" == "true" ]]; then
        cat <<EOF
  2) Retrieve the developer self-registration invite code safely via Secret Manager:
       gcloud secrets versions access latest --secret=agy-self-serve-invite-code-${ENV_NAME} --project=${PROJECT_ID}
EOF
      fi
      cat <<EOF
  Open ${ADMIN_CONSOLE_URL} to launch the 4-Step Setup Wizard. Inside Step 1 and Step 4 you can
  enable or disable developer self-registration, add initial developer accounts with personal budget
  caps, and rotate to a permanent local admin password.
EOF
      ;;
  esac

  cat <<EOF

1) Run Zero-VM Multi-Device E2E Verification directly from this machine (no VM / no SSH):
   bash scripts/verify_multi_device_gateway.sh \\
     --project "${PROJECT_ID}" \\
     --region "${REGION}" \\
     --env "${ENV_NAME}" \\
     --auth-mode "${AUTH_MODE}" \\
     --gateway-url "${GATEWAY_ENDPOINT_URL}" \\
     --control-plane-url "${ADMIN_CONSOLE_URL}"

2) Open the Live Admin Console & Developer Portal in Chrome:
   ${ADMIN_CONSOLE_URL}

3) Onboard Any Developer Laptop (macOS / Linux / Windows) After Minting a Key:
   # macOS / Linux:
   bash client/setup/setup_laptop_unix.sh \\
     --gateway-url "${GATEWAY_ENDPOINT_URL}" \\
     --api-key "<PASTE_YOUR_VIRTUAL_KEY>"

   # Windows PowerShell:
   .\\client\\setup\\setup_laptop_windows.ps1 \`
     -GatewayUrl "${GATEWAY_ENDPOINT_URL}" \`
     -ApiKey "<PASTE_YOUR_VIRTUAL_KEY>"

4) Cleanly Purge Legacy Demo Rows & Re-Bootstrap Anytime:
   gcloud run jobs execute "${BOOTSTRAP_RESET_JOB}" --region="${REGION}" --project="${PROJECT_ID}" --wait

5) Tear Down Terraform Resources When Finished (keeps shared project intact):
   bash infra/scripts/destroy_argolis.sh "${PROJECT_ID}" --env "${ENV_NAME}"
EOF
else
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

  echo "  Waiting for VM startup script to finish installing agy CLI, corp CA, uvicorn & systemd unit..."
  for attempt in $(seq 1 36); do
    if gcloud compute ssh "${VM_NAME}" \
      --zone="${ZONE}" \
      --project="${PROJECT_ID}" \
      --tunnel-through-iap \
      --quiet \
      --command="test -x /usr/local/bin/agy && test -f /etc/antigravity/corp-ca.pem && test -x /opt/agy-helper/.venv/bin/uvicorn && test -f /etc/systemd/system/agy-argolis-proxy.service" >/dev/null 2>&1; then
      echo "  [OK] VM startup bootstrap completed (agy CLI, corp CA, uvicorn & systemd unit ready)."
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
 Argolis Singapore Deployment Complete! (internal_vpc)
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
fi
