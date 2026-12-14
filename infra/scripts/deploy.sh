#!/usr/bin/env bash
# ==============================================================================
# Antigravity Enterprise Budget Gateway — Unified 1-Command GCP Deployer
# ==============================================================================
# Customer-friendly, idempotent 1-command deployer supporting ANY GCP project
# (customer enterprise orgs or Argolis sandboxes) with zero local Docker:
#   - `multi_device` (default): Zero-VM Cloud Run Admin Console behind Google
#     Cloud Run built-in IAP + direct HTTPS LiteLLM Gateway with virtual keys
#     (zero `allUsers` IAM bindings, zero custom CA cert needed on laptops).
#   - `internal_vpc`: Strict private VPC deployment behind a Regional Internal
#     HTTPS ALB (`*.corp.internal`) and optional private IAP test VM.
#
# Usage:
#   bash infra/scripts/deploy.sh --project <PROJECT_ID> [OPTIONS]
#   bash infra/scripts/deploy.sh --create-project --region asia-southeast1 --yes
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
TF_DIR="${REPO_ROOT}/infra/terraform"

PROJECT_ID="${PROJECT_ID:-}"
CREATE_PROJECT="false"
REGION="${REGION:-asia-southeast1}"
ZONE="${ZONE:-}"
ENV_NAME="${ENV_NAME:-pilot}"
MODE="${MODE:-multi_device}"
AUTH_MODE="${AUTH_MODE:-gcp_identity}"
GCP_DIRECTORY_CUSTOMER_ID="${GCP_DIRECTORY_CUSTOMER_ID:-}"
SEED_MODE="${SEED_MODE:-bootstrap}"
BOOTSTRAP_CONFIG="${BOOTSTRAP_CONFIG:-}"
ALLOWED_DOMAINS="${ALLOWED_DOMAINS:-}"
SELF_SERVE_REQUIRE_INVITE_CODE="${SELF_SERVE_REQUIRE_INVITE_CODE:-false}"
BQ_BILLING_EXPORT_TABLE="${BQ_BILLING_EXPORT_TABLE:-}"
ENABLE_CONSOLE_SOC_AUDIT_VIEWER="${ENABLE_CONSOLE_SOC_AUDIT_VIEWER:-true}"
SIZING="${SIZING:-pilot}"
IAP_MEMBERS="${IAP_MEMBERS:-}"
GATEWAY_URL="${GATEWAY_URL:-}"
PORTAL_URL="${PORTAL_URL:-}"
OIDC_ENFORCE="${OIDC_ENFORCE:-}"
ENABLE_TEST_VM="false"
SKIP_BUILD="false"
AUTO_APPROVE="false"

# Optional environment overrides
AR_REPO="${AR_REPO:-agy-governance}"
MODEL_ARMOR_TEMPLATE_ID="${MODEL_ARMOR_TEMPLATE_ID:-agy-enterprise-sdp-template}"
LITELLM_BASE_IMAGE="${LITELLM_BASE_IMAGE:-ghcr.io/berriai/litellm:main-stable}"
IDP_PROVIDER="${IDP_PROVIDER:-}"
OIDC_ISSUER_URL="${OIDC_ISSUER_URL:-https://accounts.google.com}"
OIDC_CLIENT_ID="${OIDC_CLIENT_ID:-agy-gateway-oidc-client-id}"
FINOPS_VIEWER_GROUP_EMAIL="${FINOPS_VIEWER_GROUP_EMAIL:-}"
SOC_AUDIT_GROUP_EMAIL="${SOC_AUDIT_GROUP_EMAIL:-}"
ADMIN_USER_EMAIL="${ADMIN_USER_EMAIL:-}"
INTERNAL_ALB_SSL_CERT_ID="${INTERNAL_ALB_SSL_CERT_ID:-}"
PROMPT_AUDIT_RETENTION_DAYS="${PROMPT_AUDIT_RETENTION_DAYS:-}"
ORG_ID="${ORG_ID:-}"
FOLDER_ID="${FOLDER_ID:-}"
BILLING_ACCOUNT_ID="${BILLING_ACCOUNT_ID:-}"

usage() {
  cat <<'EOF'
Usage: bash infra/scripts/deploy.sh [OPTIONS]

Required (one of):
  --project <PROJECT_ID>          Target existing GCP project ID (or desired ID with --create-project).
  --create-project                Auto-discover GCP organization & open billing account, then create/link project.

Deployment Options:
  --region <REGION>               Primary GCP region (default: asia-southeast1).
  --zone <ZONE>                   Compute zone for optional test VM (default: <region>-b).
  --env <ENV_NAME>                Environment suffix (default: pilot).
  --mode <multi_device|internal_vpc>
                                  Deployment access mode (default: multi_device).
                                  - multi_device : Zero-VM Cloud Run Admin Console + direct HTTPS Gateway.
                                  - internal_vpc : Private VPC + Regional Internal HTTPS ALB (*.corp.internal).
  --auth-mode <gcp_identity|oidc_sso|local_pilot>
                                  Control Plane authentication mode (default: gcp_identity).
                                  - gcp_identity : Cloud Run built-in IAP / Google Cloud Identity SSO (zero password screen).
                                  - oidc_sso     : Enterprise OIDC Auth Code + PKCE SSO (Entra ID / Okta / Google OAuth;
                                                   Day-0 bootstrap admin retires on Step 4).
                                  - local_pilot  : Standalone no-IdP email/password + optional self-registration
                                                   (backwards-compatible alias: self_serve).
  --gcp-customer-id <C0...>       Google Workspace / Cloud Identity directory customer ID for live Cloud
                                  Identity Groups API sync. Auto-detected via gcloud organizations list
                                  when --auth-mode gcp_identity and omitted.
  --seed-mode <bootstrap|demo|none>
                                  Initial database seed mode (default: bootstrap — $0 mock spend).
  --bootstrap-config <PATH>       Optional path to declarative starter-bootstrap JSON file
                                  (default: ../../config/starter-bootstrap.json; customer IdP starter
                                  templates live under config/starter-bootstrap.*.example.json).
  --allowed-domains "<csv>"       Optional comma-separated email domains permitted to self-register
                                  in local_pilot / self_serve auth mode (e.g. "corp.com,partner.org").
  --require-invite-code           Require Secret Manager secret agy-self-serve-invite-code-<env>
                                  during local_pilot / self_serve developer registration (default: false).
  --bq-billing-export-table <FQN> Optional BigQuery Cloud Billing export table FQN
                                  (project.dataset.gcp_billing_export_v1_...) for reconciliation.
  --sizing <pilot|ha_prod>        Data plane sizing profile (default: pilot).
                                  - pilot   : Zonal PG db-custom-2-7680 + Basic 1 GiB Redis.
                                  - ha_prod : Regional HA PG db-custom-4-15360 + Standard HA 4 GiB Redis.
  --iap-members "<csv>"           Comma-separated IAP principals granted roles/iap.httpsResourceAccessor
                                  (e.g. "user:admin@corp.com,domain:corp.com").
                                  Defaults to "user:<active_gcloud_user>" when mode is multi_device and empty.
  --gateway-url <URL>             Optional custom HTTPS Gateway URL (default: empty in multi_device so
                                  Terraform derives deterministic *.run.app URL).
  --portal-url <URL>              Optional custom HTTPS Admin Console URL (default: empty in multi_device
                                  so Terraform derives deterministic *.run.app URL).
  --oidc-enforce <true|false>     Enforce cryptographic OIDC verification on Control Plane
                                  (default: false in pilot, true in ha_prod).
  --enable-test-vm                Opt-in to provision a private no-public-IP IAP test VM (default: false).
  --skip-build                    Skip Cloud Build and reuse existing immutable @sha256 image digests in Artifact Registry.
  --yes, -y                       Skip interactive pause and run `terraform apply -auto-approve`.
  -h, --help                      Show this help message.

Environment Overrides:
  LITELLM_BASE_IMAGE (default: ghcr.io/berriai/litellm:main-stable)
  AR_REPO, MODEL_ARMOR_TEMPLATE_ID, IDP_PROVIDER, GCP_DIRECTORY_CUSTOMER_ID,
  OIDC_ISSUER_URL, OIDC_CLIENT_ID,
  AUTH_MODE, SEED_MODE, BOOTSTRAP_CONFIG, ALLOWED_DOMAINS, SELF_SERVE_REQUIRE_INVITE_CODE,
  BQ_BILLING_EXPORT_TABLE, ENABLE_CONSOLE_SOC_AUDIT_VIEWER,
  FINOPS_VIEWER_GROUP_EMAIL, SOC_AUDIT_GROUP_EMAIL, ADMIN_USER_EMAIL,
  INTERNAL_ALB_SSL_CERT_ID, PROMPT_AUDIT_RETENTION_DAYS, ORG_ID, FOLDER_ID, BILLING_ACCOUNT_ID

Examples:
  # 1. Zero-VM Multi-Device Cloud Run + IAP pilot on an existing project
  bash infra/scripts/deploy.sh \
    --project my-corp-agy-pilot \
    --region asia-southeast1 \
    --mode multi_device \
    --iap-members "user:admin@corp.com,domain:corp.com" \
    --yes

  # 2. Production HA multi-device deployment with custom domains & strict OIDC
  bash infra/scripts/deploy.sh \
    --project my-corp-agy-prod \
    --env prod \
    --region us-central1 \
    --mode multi_device \
    --sizing ha_prod \
    --iap-members "group:eng-developers@corp.com" \
    --oidc-enforce true

  # 3. Auto-create a brand-new project and deploy a multi-device pilot
  bash infra/scripts/deploy.sh --create-project --region asia-southeast1 --yes
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project|--project-id)
      PROJECT_ID="${2:?Missing value for --project}"
      shift 2
      ;;
    --create-project)
      CREATE_PROJECT="true"
      shift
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
    --sizing)
      SIZING="${2:?Missing value for --sizing}"
      shift 2
      ;;
    --iap-members)
      IAP_MEMBERS="${2:?Missing value for --iap-members}"
      shift 2
      ;;
    --gateway-url)
      GATEWAY_URL="${2:?Missing value for --gateway-url}"
      shift 2
      ;;
    --portal-url)
      PORTAL_URL="${2:?Missing value for --portal-url}"
      shift 2
      ;;
    --oidc-enforce)
      OIDC_ENFORCE="${2:?Missing value for --oidc-enforce}"
      shift 2
      ;;
    --enable-test-vm)
      ENABLE_TEST_VM="true"
      shift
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

# ------------------------------------------------------------------------------
# Validate CLI Flags & Derive Defaults
# ------------------------------------------------------------------------------
if [[ -z "${PROJECT_ID}" && "${CREATE_PROJECT}" != "true" ]]; then
  echo "ERROR: --project <PROJECT_ID> is required unless --create-project is specified." >&2
  usage >&2
  exit 1
fi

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

if [[ "${SIZING}" != "pilot" && "${SIZING}" != "ha_prod" ]]; then
  echo "ERROR: --sizing must be 'pilot' or 'ha_prod' (got '${SIZING}')." >&2
  exit 1
fi

if [[ -z "${OIDC_ENFORCE}" ]]; then
  if [[ "${SIZING}" == "ha_prod" ]]; then
    OIDC_ENFORCE="true"
  else
    OIDC_ENFORCE="false"
  fi
fi

if [[ "${OIDC_ENFORCE}" != "true" && "${OIDC_ENFORCE}" != "false" ]]; then
  echo "ERROR: --oidc-enforce must be 'true' or 'false' (got '${OIDC_ENFORCE}')." >&2
  exit 1
fi

if [[ ! "${ENV_NAME}" =~ ^[a-z][a-z0-9-]{0,14}$ ]]; then
  echo "ERROR: Invalid --env '${ENV_NAME}' (must be lowercase letters, digits, or hyphens, max 15 chars)." >&2
  exit 1
fi

if [[ -z "${PROJECT_ID}" ]]; then
  PROJECT_ID="agy-budget-${ENV_NAME}-$(date +%m%d%H%M)"
  PROJECT_ID="${PROJECT_ID:0:30}"
  PROJECT_ID="${PROJECT_ID%-}"
fi

if [[ ! "${PROJECT_ID}" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]]; then
  echo "ERROR: Invalid GCP PROJECT_ID '${PROJECT_ID}' (must be 6-30 lowercase letters, digits, or hyphens)." >&2
  exit 1
fi

if [[ "${SIZING}" == "ha_prod" ]]; then
  PG_AVAILABILITY_TYPE="REGIONAL"
  PG_TIER="db-custom-4-15360"
  PG_DELETION_PROTECTION="true"
  REDIS_TIER="STANDARD_HA"
  REDIS_MEMORY_SIZE_GB="4"
  PROMPT_AUDIT_RETENTION_DAYS="${PROMPT_AUDIT_RETENTION_DAYS:-90}"
else
  PG_AVAILABILITY_TYPE="ZONAL"
  PG_TIER="db-custom-2-7680"
  PG_DELETION_PROTECTION="false"
  REDIS_TIER="BASIC"
  REDIS_MEMORY_SIZE_GB="1"
  PROMPT_AUDIT_RETENTION_DAYS="${PROMPT_AUDIT_RETENTION_DAYS:-30}"
fi

if [[ "${MODE}" == "multi_device" ]]; then
  ENABLE_INTERNAL_ALB="false"
  if [[ "${AUTH_MODE}" == "gcp_identity" ]]; then
    ENABLE_CONTROL_PLANE_IAP="true"
  else
    ENABLE_CONTROL_PLANE_IAP="false"
  fi
  CREATE_SELF_SIGNED_CERT="false"
  # Leave URLs empty by default so Terraform derives deterministic *.run.app URLs
  GATEWAY_PUBLIC_URL="${GATEWAY_URL}"
  CONTROL_PLANE_PUBLIC_URL="${PORTAL_URL}"
else
  ENABLE_INTERNAL_ALB="true"
  ENABLE_CONTROL_PLANE_IAP="false"
  if [[ -n "${INTERNAL_ALB_SSL_CERT_ID}" ]]; then
    CREATE_SELF_SIGNED_CERT="false"
  else
    CREATE_SELF_SIGNED_CERT="true"
  fi
  GATEWAY_PUBLIC_URL="${GATEWAY_URL:-https://agy-gateway.corp.internal}"
  CONTROL_PLANE_PUBLIC_URL="${PORTAL_URL:-https://ai-portal.corp.internal}"
fi

TMP_DIR="$(mktemp -d /tmp/agy-deploy-XXXXXX)"
cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

# ------------------------------------------------------------------------------
# Pre-flight: CLI Checks, Active gcloud Account & ADC Verification
# ------------------------------------------------------------------------------
command -v gcloud >/dev/null 2>&1 || { echo "ERROR: gcloud CLI not found in PATH." >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "ERROR: python3 not found in PATH." >&2; exit 1; }
command -v openssl >/dev/null 2>&1 || { echo "ERROR: openssl not found in PATH." >&2; exit 1; }

if ! command -v terraform >/dev/null 2>&1; then
  cat >&2 <<'EOF'
ERROR: `terraform` (>= 1.7.0) is not installed on this machine.

Install Terraform (>= 1.7.0) or run from Google Cloud Shell:
  https://developer.hashicorp.com/terraform/install
EOF
  exit 1
fi

ACTIVE_ACCOUNT="$(gcloud config get-value account --quiet 2>/dev/null || true)"
if [[ "${ACTIVE_ACCOUNT}" == "(unset)" || -z "${ACTIVE_ACCOUNT}" ]]; then
  cat >&2 <<'EOF'
ERROR: No active gcloud account detected.
Sign in first:
  gcloud auth login
  gcloud auth application-default login
EOF
  exit 1
fi

# Always use ADC for Terraform & Python GCP clients (never pass printed access tokens)
unset GOOGLE_OAUTH_ACCESS_TOKEN || true
ADC_FILE="${GOOGLE_APPLICATION_CREDENTIALS:-${HOME}/.config/gcloud/application_default_credentials.json}"
if [[ ! -f "${ADC_FILE}" ]]; then
  if ! curl -sS --max-time 2 -H "Metadata-Flavor: Google" \
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email" >/dev/null 2>&1; then
    cat >&2 <<'EOF'
ERROR: Application Default Credentials (ADC) not found.
Authenticate Terraform via ADC:
  gcloud auth application-default login
EOF
    exit 1
  fi
fi

# Default admin email when active account is a human user
if [[ -z "${ADMIN_USER_EMAIL}" && "${ACTIVE_ACCOUNT}" != *"gserviceaccount.com" ]]; then
  ADMIN_USER_EMAIL="${ACTIVE_ACCOUNT}"
fi

# Auto-detect Google Workspace / Cloud Identity directory customer ID in gcp_identity mode
if [[ "${AUTH_MODE}" == "gcp_identity" && -z "${GCP_DIRECTORY_CUSTOMER_ID}" ]]; then
  GCP_DIRECTORY_CUSTOMER_ID="$(gcloud organizations list --format='value(owner.directoryCustomerId)' --quiet 2>/dev/null | awk 'NF && !seen {print $1; seen=1}' || true)"
fi

# Default IAP members when Control Plane IAP is enabled and --iap-members is empty
if [[ "${ENABLE_CONTROL_PLANE_IAP}" == "true" && -z "${IAP_MEMBERS}" ]]; then
  if [[ "${ACTIVE_ACCOUNT}" == *"gserviceaccount.com" ]]; then
    IAP_MEMBERS="serviceAccount:${ACTIVE_ACCOUNT}"
  else
    IAP_MEMBERS="user:${ACTIVE_ACCOUNT}"
  fi
fi

# Parse, normalize, and validate IAP members into an HCL list string (strictly blocking public IAM bindings)
IAP_MEMBERS_HCL="$(python3 - "${IAP_MEMBERS}" "${ENABLE_CONTROL_PLANE_IAP}" <<'PYEOF'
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
            "Never grant allUsers or allAuthenticatedUsers; use user:, group:, domain:, or serviceAccount:.\n"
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
echo " Antigravity Enterprise Budget Gateway — Unified GCP Deployment"
echo " Account    : ${ACTIVE_ACCOUNT}"
echo " Project ID : ${PROJECT_ID} (create=${CREATE_PROJECT})"
echo " Region/Zone: ${REGION} / ${ZONE}"
echo " Environment: ${ENV_NAME}"
echo " Access Mode: ${MODE}"
echo " Auth Mode  : ${AUTH_MODE} (IAP=${ENABLE_CONTROL_PLANE_IAP})"
echo " Seed Mode  : ${SEED_MODE} (bootstrap=${BOOTSTRAP_CONFIG_FILE})"
echo " Sizing     : ${SIZING} (PG=${PG_AVAILABILITY_TYPE}/${PG_TIER}, Redis=${REDIS_TIER}/${REDIS_MEMORY_SIZE_GB}GiB)"
echo " OIDC Guard : ${OIDC_ENFORCE}"
echo " Test VM    : ${ENABLE_TEST_VM}"
if [[ "${ENABLE_CONTROL_PLANE_IAP}" == "true" ]]; then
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

TOTAL_STEPS=6
if [[ "${ENABLE_TEST_VM}" == "true" ]]; then
  TOTAL_STEPS=7
fi

# ------------------------------------------------------------------------------
# Step 1: Prepare GCP Project & Billing Link
# ------------------------------------------------------------------------------
echo "==> [Step 1/${TOTAL_STEPS}] Preparing GCP project '${PROJECT_ID}' and verifying billing..."
if [[ "${CREATE_PROJECT}" == "true" ]]; then
  if gcloud projects describe "${PROJECT_ID}" --quiet >/dev/null 2>&1; then
    echo "  Project '${PROJECT_ID}' already exists; reusing it."
  else
    CREATE_ARGS=("--name=Antigravity Budget Gateway (${ENV_NAME})" "--quiet")
    if [[ -n "${FOLDER_ID}" ]]; then
      CREATE_ARGS+=("--folder=${FOLDER_ID}")
      echo "  Folder ID       : ${FOLDER_ID}"
    else
      ORG_ID="${ORG_ID:-$(gcloud organizations list --limit=1 --format='value(ID)' --quiet | head -n1 || true)}"
      if [[ -n "${ORG_ID}" ]]; then
        CREATE_ARGS+=("--organization=${ORG_ID}")
        echo "  Organization ID : ${ORG_ID}"
      else
        echo "  [INFO] No GCP Organization discovered; creating standalone project."
      fi
    fi
    gcloud projects create "${PROJECT_ID}" "${CREATE_ARGS[@]}"
  fi

  BILLING_ENABLED="$(gcloud billing projects describe "${PROJECT_ID}" --format='value(billingEnabled)' --quiet 2>/dev/null || true)"
  if [[ "${BILLING_ENABLED,,}" != "true" ]]; then
    BILLING_RAW="${BILLING_ACCOUNT_ID:-$(gcloud billing accounts list --filter='open=true' --limit=1 --format='value(name)' --quiet | head -n1 || true)}"
    BILLING_ACCOUNT_ID="${BILLING_RAW#billingAccounts/}"
    [[ -n "${BILLING_ACCOUNT_ID}" ]] || { echo "ERROR: Could not auto-discover an open Billing Account. Set BILLING_ACCOUNT_ID env var." >&2; exit 1; }
    echo "  Billing Account : ${BILLING_ACCOUNT_ID}"
    gcloud billing projects link "${PROJECT_ID}" \
      --billing-account="${BILLING_ACCOUNT_ID}" \
      --quiet
  else
    echo "  [OK] Billing is already enabled on '${PROJECT_ID}'."
  fi
else
  gcloud projects describe "${PROJECT_ID}" --quiet >/dev/null
  BILLING_ENABLED="$(gcloud billing projects describe "${PROJECT_ID}" --format='value(billingEnabled)' --quiet 2>/dev/null || true)"
  if [[ "${BILLING_ENABLED,,}" != "true" ]]; then
    BILLING_RAW="${BILLING_ACCOUNT_ID:-$(gcloud billing accounts list --filter='open=true' --limit=1 --format='value(name)' --quiet | head -n1 || true)}"
    BILLING_ACCOUNT_ID="${BILLING_RAW#billingAccounts/}"
    [[ -n "${BILLING_ACCOUNT_ID}" ]] || { echo "ERROR: Project '${PROJECT_ID}' has no billing linked and no open billing account was found." >&2; exit 1; }
    echo "  Linking open Billing Account ${BILLING_ACCOUNT_ID} to '${PROJECT_ID}'..."
    gcloud billing projects link "${PROJECT_ID}" \
      --billing-account="${BILLING_ACCOUNT_ID}" \
      --quiet
  else
    echo "  [OK] Existing project '${PROJECT_ID}' verified with active billing."
  fi
fi

PROJECT_NUMBER="$(gcloud projects describe "${PROJECT_ID}" --format='value(projectNumber)' --quiet)"
gcloud config set project "${PROJECT_ID}" --quiet
if ! gcloud auth application-default set-quota-project "${PROJECT_ID}" --quiet 2>/dev/null; then
  echo "  [WARN] Could not update ADC quota project to '${PROJECT_ID}'; continuing with existing ADC context." >&2
fi
echo ""

# ------------------------------------------------------------------------------
# Step 2: Merge DATA_READ & DATA_WRITE Audit Logs for aiplatform.googleapis.com
# ------------------------------------------------------------------------------
echo "==> [Step 2/${TOTAL_STEPS}] Enabling DATA_READ & DATA_WRITE audit logs for aiplatform.googleapis.com..."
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
# Step 3: Bootstrap GCP APIs, Artifact Registry, Model Armor & Secrets
# ------------------------------------------------------------------------------
echo "==> [Step 3/${TOTAL_STEPS}] Bootstrapping APIs, Artifact Registry, Model Armor & Secrets (${REGION})..."
GCP_PROJECT_ID="${PROJECT_ID}" \
GCP_REGION="${REGION}" \
ENV_NAME="${ENV_NAME}" \
AR_REPO="${AR_REPO}" \
MODEL_ARMOR_TEMPLATE_ID="${MODEL_ARMOR_TEMPLATE_ID}" \
LITELLM_BASE_IMAGE="${LITELLM_BASE_IMAGE}" \
  bash "${REPO_ROOT}/infra/scripts/bootstrap_gcp.sh"
echo ""

# ------------------------------------------------------------------------------
# Step 4: Remote Cloud Build for Gateway & Control Plane (Zero Local Docker)
# ------------------------------------------------------------------------------
GW_IMAGE_TAGGED="${REGION}-docker.pkg.dev/${PROJECT_ID}/${AR_REPO}/agy-litellm-gateway:main-stable"
CP_IMAGE_TAGGED="${REGION}-docker.pkg.dev/${PROJECT_ID}/${AR_REPO}/agy-control-plane:v1.0.0"

if [[ "${SKIP_BUILD}" == "true" ]]; then
  echo "==> [Step 4/${TOTAL_STEPS}] Skipping Cloud Build (--skip-build); resolving existing Artifact Registry digests..."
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
  echo "==> [Step 4/${TOTAL_STEPS}] Building & pushing container images remotely via Cloud Build (${REGION})..."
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
    echo "  [OK] Created dedicated least-privilege Cloud Build SA: ${CB_SA_EMAIL}"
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

  echo "  Building LiteLLM Gateway image (${GW_IMAGE_TAGGED}, base=${LITELLM_BASE_IMAGE})..."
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
# Step 5: Generate terraform.tfvars & Import Pre-Seeded Secrets / KMS
# ------------------------------------------------------------------------------
echo "==> [Step 5/${TOTAL_STEPS}] Generating infra/terraform/terraform.tfvars & importing pre-seeded resources..."
unset GOOGLE_OAUTH_ACCESS_TOKEN || true

TFVARS_PATH="${TF_DIR}/terraform.tfvars"
cat <<EOF >"${TFVARS_PATH}"
# Generated by infra/scripts/deploy.sh (mode=${MODE}, sizing=${SIZING}, region=${REGION})
project_id  = "${PROJECT_ID}"
region      = "${REGION}"
environment = "${ENV_NAME}"

# Deployment access & auth profile
access_mode                     = "${MODE}"
auth_mode                       = "${AUTH_MODE}"
seed_mode                       = "${SEED_MODE}"
bootstrap_config_file           = "${BOOTSTRAP_CONFIG_FILE}"
enable_console_soc_audit_viewer = ${ENABLE_CONSOLE_SOC_AUDIT_VIEWER}
bq_billing_export_table         = "${BQ_BILLING_EXPORT_TABLE}"
self_serve_allowed_domains      = ${ALLOWED_DOMAINS_HCL}
self_serve_require_invite_code  = ${SELF_SERVE_REQUIRE_INVITE_CODE}
enable_internal_alb             = ${ENABLE_INTERNAL_ALB}
enable_control_plane_iap        = ${ENABLE_CONTROL_PLANE_IAP}
iap_access_members              = ${IAP_MEMBERS_HCL}

gateway_image       = "${GW_IMAGE}"
control_plane_image = "${CP_IMAGE}"

gateway_public_url       = "${GATEWAY_PUBLIC_URL}"
control_plane_public_url = "${CONTROL_PLANE_PUBLIC_URL}"

model_armor_template_id     = "${MODEL_ARMOR_TEMPLATE_ID}"
prompt_audit_retention_days = ${PROMPT_AUDIT_RETENTION_DAYS}

finops_viewer_group_email = "${FINOPS_VIEWER_GROUP_EMAIL}"
soc_audit_group_email     = "${SOC_AUDIT_GROUP_EMAIL}"
admin_user_email          = "${ADMIN_USER_EMAIL}"

idp_provider              = "${IDP_PROVIDER}"
gcp_directory_customer_id = "${GCP_DIRECTORY_CUSTOMER_ID}"
oidc_issuer_url           = "${OIDC_ISSUER_URL}"
oidc_client_id            = "${OIDC_CLIENT_ID}"
oidc_enforce              = ${OIDC_ENFORCE}

# Sizing profile (${SIZING})
pg_availability_type             = "${PG_AVAILABILITY_TYPE}"
pg_tier                          = "${PG_TIER}"
pg_deletion_protection           = ${PG_DELETION_PROTECTION}
redis_tier                       = "${REDIS_TIER}"
redis_memory_size_gb             = ${REDIS_MEMORY_SIZE_GB}
argolis_require_invoker_iam      = true
internal_alb_ssl_certificate_id  = "${INTERNAL_ALB_SSL_CERT_ID}"
create_self_signed_internal_cert = ${CREATE_SELF_SIGNED_CERT}
enable_test_vm                   = ${ENABLE_TEST_VM}
test_vm_zone                     = "${ZONE}"
EOF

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
echo ""

# ------------------------------------------------------------------------------
# Step 6: Terraform Validate, Plan & Apply
# ------------------------------------------------------------------------------
echo "==> [Step 6/${TOTAL_STEPS}] Running Terraform validate, plan & apply..."
terraform -chdir="${TF_DIR}" validate

TF_PLAN_FILE="${TMP_DIR}/deploy.tfplan"
terraform -chdir="${TF_DIR}" plan -input=false -out="${TF_PLAN_FILE}"

TF_APPLY_LOG="${TMP_DIR}/tf_apply.log"
run_tf_apply() {
  set +e
  terraform -chdir="${TF_DIR}" apply -input=false "$@" 2>&1 | tee "${TF_APPLY_LOG}"
  local rc=${PIPESTATUS[0]}
  set -e
  if [[ "${rc}" -ne 0 ]] && grep -qE "iam\.managed\.allowedPolicyMembers|iam\.allowedPolicyMemberDomains|CUSTOM_ORG_POLICY_VIOLATION" "${TF_APPLY_LOG}"; then
    cat >&2 <<EOF

[HINT] Domain Restricted Sharing org policy blocked one or more principals in --iap-members.
       Only principals belonging to organizations allowlisted by constraints/iam.managed.allowedPolicyMembers
       (or constraints/iam.allowedPolicyMemberDomains) can be granted roles/iap.httpsResourceAccessor.
       Re-run using principals from your project's own organization domain (with --skip-build to avoid rebuilding):
         bash infra/scripts/deploy.sh --project ${PROJECT_ID} --region ${REGION} --env ${ENV_NAME} --mode ${MODE} --sizing ${SIZING} --iap-members "user:${ACTIVE_ACCOUNT}" --skip-build --yes
       Or switch to Enterprise OIDC SSO or Standalone Local Pilot authentication (zero IAP domain restrictions):
         bash infra/scripts/deploy.sh --project ${PROJECT_ID} --region ${REGION} --env ${ENV_NAME} --mode ${MODE} --auth-mode oidc_sso --sizing ${SIZING} --skip-build --yes
         bash infra/scripts/deploy.sh --project ${PROJECT_ID} --region ${REGION} --env ${ENV_NAME} --mode ${MODE} --auth-mode local_pilot --sizing ${SIZING} --skip-build --yes
EOF
  fi
  return "${rc}"
}

if [[ "${AUTO_APPROVE}" == "true" ]]; then
  run_tf_apply -auto-approve "${TF_PLAN_FILE}"
else
  echo ""
  read -r -p "Review Terraform plan above. Proceed with terraform apply? [y/N]: " CONFIRM_APPLY
  if [[ ! "${CONFIRM_APPLY}" =~ ^[Yy]$ ]]; then
    echo "Aborted before terraform apply."
    exit 0
  fi
  run_tf_apply "${TF_PLAN_FILE}"
fi
echo ""

# ------------------------------------------------------------------------------
# Optional Step 7: Configure Private IAP Test VM (Only if --enable-test-vm)
# ------------------------------------------------------------------------------
if [[ "${ENABLE_TEST_VM}" == "true" ]]; then
  VM_NAME="agy-cli-test-vm-${ENV_NAME}"
  echo "==> [Step 7/${TOTAL_STEPS}] Waiting for opt-in test VM ${VM_NAME} (${ZONE}) IAP SSH readiness..."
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

  echo "  Uploading loopback helper & verification script to ${VM_NAME}..."
  gcloud compute scp \
    "${REPO_ROOT}/client/loopback_helper/agy_auth_helper.py" \
    "${REPO_ROOT}/scripts/verify_argolis_agy_cli.sh" \
    "${VM_NAME}:/tmp/" \
    --zone="${ZONE}" \
    --project="${PROJECT_ID}" \
    --tunnel-through-iap \
    --quiet
  gcloud compute ssh "${VM_NAME}" \
    --zone="${ZONE}" \
    --project="${PROJECT_ID}" \
    --tunnel-through-iap \
    --quiet \
    --command="sudo install -d -m 0755 /opt/agy-helper && sudo install -m 0644 /tmp/agy_auth_helper.py /opt/agy-helper/agy_auth_helper.py && chmod +x /tmp/verify_argolis_agy_cli.sh && sudo systemctl daemon-reload && sudo systemctl enable agy-argolis-proxy.service && sudo systemctl restart agy-argolis-proxy.service"
  echo ""
fi

# ------------------------------------------------------------------------------
# Resolve Live Endpoint URLs & Print Customer Onboarding Summary
# ------------------------------------------------------------------------------
tf_out() {
  terraform -chdir="${TF_DIR}" output -raw "$1" 2>/dev/null || true
}

ADMIN_CONSOLE_URL="$(tf_out admin_console_url)"
GATEWAY_ENDPOINT_URL="$(tf_out gateway_endpoint_url)"

if [[ -z "${ADMIN_CONSOLE_URL}" ]]; then
  if [[ "${MODE}" == "multi_device" ]]; then
    ADMIN_CONSOLE_URL="${CONTROL_PLANE_PUBLIC_URL:-https://agy-control-plane-${ENV_NAME}-${PROJECT_NUMBER}.${REGION}.run.app}"
  else
    ADMIN_CONSOLE_URL="${CONTROL_PLANE_PUBLIC_URL}"
  fi
fi

if [[ -z "${GATEWAY_ENDPOINT_URL}" ]]; then
  if [[ "${MODE}" == "multi_device" ]]; then
    GATEWAY_ENDPOINT_URL="${GATEWAY_PUBLIC_URL:-https://agy-litellm-gateway-${ENV_NAME}-${PROJECT_NUMBER}.${REGION}.run.app}"
  else
    GATEWAY_ENDPOINT_URL="${GATEWAY_PUBLIC_URL}"
  fi
fi

BOOTSTRAP_RESET_JOB="$(tf_out bootstrap_reset_job_name)"
BOOTSTRAP_RESET_JOB="${BOOTSTRAP_RESET_JOB:-agy-bootstrap-reset-job-${ENV_NAME}}"
CONTROL_PLANE_SA_EMAIL="$(tf_out control_plane_sa_email)"
if [[ -z "${CONTROL_PLANE_SA_EMAIL}" ]]; then
  CONTROL_PLANE_SA_EMAIL="$(tf_out control_plane_service_account_email)"
fi
CONTROL_PLANE_SA_EMAIL="${CONTROL_PLANE_SA_EMAIL:-agy-control-plane-sa-${ENV_NAME}@${PROJECT_ID}.iam.gserviceaccount.com}"

cat <<EOF
================================================================================
 Antigravity Enterprise Budget Gateway — Deployment Complete!
================================================================================
 Project ID          : ${PROJECT_ID} (number: ${PROJECT_NUMBER})
 Region / Env        : ${REGION} / ${ENV_NAME}
 Access Mode         : ${MODE}
 Auth Mode           : ${AUTH_MODE} (IAP=${ENABLE_CONTROL_PLANE_IAP})
 Seed Mode           : ${SEED_MODE}
 Sizing Profile      : ${SIZING}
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

Next Steps — Google Cloud Identity / IAP First-Time Admin Setup:
  1) Open the IAP-protected Admin Console URL in Chrome signed in as '${ADMIN_USER_EMAIL:-<BOOTSTRAP_ADMIN_EMAIL>}':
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
  Bootstrap Admin Email: ${ADMIN_USER_EMAIL:-admin@example.com}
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
  Bootstrap Admin Email: ${ADMIN_USER_EMAIL:-admin@example.com}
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

if [[ "${MODE}" == "multi_device" ]]; then
  case "${AUTH_MODE}" in
    gcp_identity)
      STEP1_LABEL="Open the Admin Console & Developer Portal in Chrome (Google SSO via IAP — zero password screen):"
      ;;
    oidc_sso)
      STEP1_LABEL="Open the Admin Console & Developer Portal in any browser (Enterprise OIDC SSO):"
      ;;
    *)
      STEP1_LABEL="Open the Admin Console & Developer Portal in any browser (Standalone Local Sign-In):"
      ;;
  esac
  cat <<EOF

3-Step Developer Laptop Onboarding (macOS / Linux / Windows — Zero VM):

  Step 1) ${STEP1_LABEL}
          ${ADMIN_CONSOLE_URL}

  Step 2) Navigate to "Developer Portal", self-enroll or select your developer profile,
          and click "Generate Key" to mint your personal LiteLLM virtual API key (sk-...).

  Step 3) Configure your laptop in 1 command and run a live smoke test:
          # macOS / Linux:
          bash client/setup/setup_laptop_unix.sh \\
            --gateway-url "${GATEWAY_ENDPOINT_URL}" \\
            --api-key "<PASTE_YOUR_VIRTUAL_KEY>"

          # Windows PowerShell:
          .\\client\\setup\\setup_laptop_windows.ps1 \`
            -GatewayUrl "${GATEWAY_ENDPOINT_URL}" \`
            -ApiKey "<PASTE_YOUR_VIRTUAL_KEY>"

Run Zero-VM Multi-Device End-to-End Verification directly from this machine:
  bash scripts/verify_multi_device_gateway.sh \\
    --project "${PROJECT_ID}" \\
    --region "${REGION}" \\
    --env "${ENV_NAME}" \\
    --auth-mode "${AUTH_MODE}" \\
    --gateway-url "${GATEWAY_ENDPOINT_URL}" \\
    --control-plane-url "${ADMIN_CONSOLE_URL}"

Optional — Purge legacy demo rows & re-bootstrap cleanly anytime:
  gcloud run jobs execute "${BOOTSTRAP_RESET_JOB}" --region="${REGION}" --project="${PROJECT_ID}" --wait
EOF
else
  cat <<EOF

Internal VPC Mode Next Steps:
  - Internal ALB IP: $(tf_out internal_alb_ip)
  - Distribute your internal CA cert (or Terraform self-signed CA) + Phase 1/2 MDM config
    to corporate endpoints connected via Cloud VPN / Interconnect.
EOF
  if [[ "${ENABLE_TEST_VM}" == "true" ]]; then
    cat <<EOF
  - Run 8-Gate E2E verification on test VM (agy-cli-test-vm-${ENV_NAME}):
    gcloud compute ssh agy-cli-test-vm-${ENV_NAME} --zone=${ZONE} --project=${PROJECT_ID} \\
      --tunnel-through-iap --command="bash /tmp/verify_argolis_agy_cli.sh ${PROJECT_ID}"
EOF
  fi
fi
