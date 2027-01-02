#!/usr/bin/env bash
# AI Enterprise Gateway — Day-0 Preflight & Setup Wizard
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
for extra_bin in "${HOME}/.local/bin" "${HOME}/.antigravity/bin" "${HOME}/google-cloud-sdk/bin" "/usr/local/bin"; do
  if [[ -d "${extra_bin}" && ":${PATH}:" != *":${extra_bin}:"* ]]; then export PATH="${extra_bin}:${PATH}"; fi
done

MODE_DOCTOR="false"; NON_INTERACTIVE="false"; AUTO_YES="false"; DRY_RUN="false"
STARTER_MODE="false"; BOOTSTRAP_SKIP_WIZARD="false"; ALLOW_BOOTSTRAP_RECOVERY="false"
ENV_NAME=""; PROJECT_ID=""; REGION=""; MODEL_ARMOR_LOCATION=""; AUTH_MODE=""; IDP_PROVIDER=""
ORG_NAME=""; MONTHLY_CAP=""; DOMAIN=""; GCP_CUSTOMER_ID=""
OIDC_ISSUER=""; OIDC_CLIENT_ID=""; ENTRA_TENANT_ID=""
OIDC_CLIENT_SECRET_INITIAL="${OIDC_CLIENT_SECRET_INITIAL:-}"
IDP_CLIENT_SECRET_IDS=""
SIZING=""; ACCESS_MODE=""; ENABLE_CONTROL_PLANE_IAP=""; IAP_MEMBERS=""; ALLOWED_DOMAINS=""; ADMIN_EMAIL=""

usage() {
  cat <<'EOF'
Usage: ./setup.sh [--doctor | --starter | --non-interactive OPTIONS]
  --doctor                     Check deploy prerequisites (exit 0 if ready, 1 if missing required tools)
  --starter                    Quick Starter (Platform Auth First): ask only for GCP Project ID, Region,
                               and Admin Email (AUTH_MODE=local_pilot, IDP_PROVIDER=standalone_local,
                               ENABLE_CONTROL_PLANE_IAP=false, BOOTSTRAP_SKIP_WIZARD=true, MODE=multi_device)
  --gcp-identity               Opt-in shortcut for --auth-mode gcp_identity --idp-provider gcp_cloud_identity --enable-iap
  --oidc                       Opt-in shortcut for --auth-mode oidc_sso (Day-0 OIDC SSO)
  --dry-run                    Print planned deploy.env and bootstrap summary without writing files
  --non-interactive            Generate environments/<env>/{deploy.env,bootstrap.json} without prompts
                               (defaults to Platform Auth First: local_pilot + standalone_local + IAP off)
  --env <name>                 Environment name: pilot, staging, prod (default: pilot)
  --project <id>               GCP Project ID (required in --non-interactive)
  --region <region>            GCP Region (default: us-central1)
  --model-armor-location <loc> Model Armor / DLP location (auto-mapped for APAC regions if omitted)
  --auth-mode <mode>           local_pilot (default) | oidc_sso | gcp_identity
  --idp-provider <p>           standalone_local (default) | gcp_cloud_identity | entra_id | generic_oidc | saml_sso
  --org-name <name>            Organization display name (default: Enterprise AI Platform)
  --monthly-cap <usd>          Monthly USD budget cap (default: 5000)
  --domain <domain>            Corporate email domain (e.g. company.com)
  --gcp-customer-id <id>       Cloud Identity Customer ID (e.g. C01234567)
  --entra-tenant-id <uuid>     Microsoft Entra ID Tenant GUID
  --oidc-issuer <url>          OIDC Issuer URL          --oidc-client-id <id>   OIDC Client ID
  --idp-secret-ids <csv>       Optional customer-managed agy-idp-*/agy-oidc-* Secret Manager IDs
  --sizing <pilot|ha_prod>     Sizing (default: pilot)  --access-mode <mode>    multi_device (default) | internal_vpc
  --enable-iap                 Opt in to Google Cloud Run built-in IAP on Control Plane
  --disable-iap                Keep Cloud Run IAP disabled (default)
  --iap-members <csv>          IAP principals           --allowed-domains <csv> Local self-reg domains
  --admin-email <email>        Initial platform admin email
  --skip-wizard                Land directly in Admin Console on first login (BOOTSTRAP_SKIP_WIZARD=true)
  --yes, -y                    Skip confirmation prompts (for CI / --non-interactive)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --doctor)          MODE_DOCTOR="true"; shift ;;
    --starter)         STARTER_MODE="true"; AUTH_MODE="local_pilot"; IDP_PROVIDER="standalone_local"; ENABLE_CONTROL_PLANE_IAP="false"; BOOTSTRAP_SKIP_WIZARD="true"; shift ;;
    --gcp-identity)    AUTH_MODE="gcp_identity"; IDP_PROVIDER="gcp_cloud_identity"; ENABLE_CONTROL_PLANE_IAP="true"; shift ;;
    --oidc)            AUTH_MODE="oidc_sso"; ENABLE_CONTROL_PLANE_IAP="false"; shift ;;
    --skip-wizard)     BOOTSTRAP_SKIP_WIZARD="true"; shift ;;
    --enable-iap)      ENABLE_CONTROL_PLANE_IAP="true"; shift ;;
    --disable-iap)     ENABLE_CONTROL_PLANE_IAP="false"; shift ;;
    --dry-run)         DRY_RUN="true"; shift ;;
    --non-interactive) NON_INTERACTIVE="true"; shift ;;
    --env)             ENV_NAME="${2:?Missing --env}"; shift 2 ;;
    --project)         PROJECT_ID="${2:?Missing --project}"; shift 2 ;;
    --region)          REGION="${2:?Missing --region}"; shift 2 ;;
    --model-armor-location) MODEL_ARMOR_LOCATION="${2:?Missing --model-armor-location}"; shift 2 ;;
    --auth-mode)       AUTH_MODE="${2:?Missing --auth-mode}"; shift 2 ;;
    --idp-provider)    IDP_PROVIDER="${2:?Missing --idp-provider}"; shift 2 ;;
    --org-name)        ORG_NAME="${2:?Missing --org-name}"; shift 2 ;;
    --monthly-cap)     MONTHLY_CAP="${2:?Missing --monthly-cap}"; shift 2 ;;
    --domain)          DOMAIN="${2:?Missing --domain}"; shift 2 ;;
    --gcp-customer-id) GCP_CUSTOMER_ID="${2:?Missing --gcp-customer-id}"; shift 2 ;;
    --entra-tenant-id) ENTRA_TENANT_ID="${2:?Missing --entra-tenant-id}"; shift 2 ;;
    --oidc-issuer)     OIDC_ISSUER="${2:?Missing --oidc-issuer}"; shift 2 ;;
    --oidc-client-id)  OIDC_CLIENT_ID="${2:?Missing --oidc-client-id}"; shift 2 ;;
    --idp-secret-ids)  IDP_CLIENT_SECRET_IDS="${2:?Missing --idp-secret-ids}"; shift 2 ;;
    --sizing)          SIZING="${2:?Missing --sizing}"; shift 2 ;;
    --access-mode)     ACCESS_MODE="${2:?Missing --access-mode}"; shift 2 ;;
    --iap-members)     IAP_MEMBERS="${2:?Missing --iap-members}"; shift 2 ;;
    --allowed-domains) ALLOWED_DOMAINS="${2:?Missing --allowed-domains}"; shift 2 ;;
    --admin-email)     ADMIN_EMAIL="${2:?Missing --admin-email}"; shift 2 ;;
    --yes|-y)          AUTO_YES="true"; shift ;;
    -h|--help)         usage; exit 0 ;;
    *)                 echo "ERROR: Unknown option '$1'" >&2; usage >&2; exit 1 ;;
  esac
done

version_ge() {
  local a1 b1 a2 b2
  IFS='.' read -r a1 b1 _ <<<"${1#v}"
  IFS='.' read -r a2 b2 _ <<<"${2#v}"
  (( ${a1:-0} > ${a2:-0} || (${a1:-0} == ${a2:-0} && ${b1:-0} >= ${b2:-0}) ))
}
row() { printf "  [%-4s] %-18s %s\n" "$1" "$2" "$3"; }

DETECTED_ACCOUNT=""; DETECTED_PROJECT=""; DETECTED_CUSTOMER_ID=""; DETECTED_DOMAIN=""

run_doctor() {
  local fails=0 ver="" cfg=""
  echo "AI Enterprise Gateway — Preflight Check"
  echo "------------------------------------------------------------"
  if command -v gcloud >/dev/null 2>&1; then
    ver="$(gcloud --version 2>/dev/null | head -n1 || echo "installed")"
    row PASS "gcloud" "${ver}"
  else row FAIL "gcloud" "missing — install Google Cloud SDK"; fails=$((fails + 1)); fi

  if command -v terraform >/dev/null 2>&1; then
    ver="$(terraform version 2>/dev/null | head -n1 | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' || echo "0.0.0")"
    if version_ge "${ver}" "1.11"; then row PASS "terraform" "v${ver} (>= 1.11)"
    else row FAIL "terraform" "v${ver} — upgrade to >= 1.11"; fails=$((fails + 1)); fi
  else row FAIL "terraform" "missing — install Terraform >= 1.11"; fails=$((fails + 1)); fi

  if command -v python3 >/dev/null 2>&1; then
    ver="$(python3 -c 'import sys; print(f"{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}")' 2>/dev/null || echo "0.0.0")"
    if version_ge "${ver}" "3.10"; then row PASS "python3" "${ver} (>= 3.10)"
    else row FAIL "python3" "${ver} — upgrade to >= 3.10"; fails=$((fails + 1)); fi
  else row FAIL "python3" "missing — install Python >= 3.10"; fails=$((fails + 1)); fi

  if command -v openssl >/dev/null 2>&1; then
    row PASS "openssl" "$(openssl version 2>/dev/null | awk '{print $1" "$2}' || echo "installed")"
  else row FAIL "openssl" "missing — required for secret generation"; fails=$((fails + 1)); fi

  if command -v gcloud >/dev/null 2>&1; then
    cfg="$(gcloud config list --format='value(core.account,core.project)' --quiet 2>/dev/null || true)"
    IFS=$'\t' read -r DETECTED_ACCOUNT DETECTED_PROJECT <<<"${cfg}"
    if [[ -z "${DETECTED_ACCOUNT}" ]]; then
      DETECTED_ACCOUNT="$(gcloud auth list --filter=status:ACTIVE --format='value(account)' --quiet 2>/dev/null | head -n1 || true)"
    fi
    if [[ "${DETECTED_PROJECT}" == "(unset)" ]]; then DETECTED_PROJECT=""; fi
  fi
  if [[ -n "${DETECTED_ACCOUNT}" ]]; then row PASS "gcloud account" "${DETECTED_ACCOUNT}"
  else row WARN "gcloud account" "not signed in — run: gcloud auth login && gcloud auth application-default login"; fi
  if [[ -n "${DETECTED_PROJECT}" ]]; then row PASS "gcloud project" "${DETECTED_PROJECT}"
  else row WARN "gcloud project" "unset — set in wizard or run: gcloud config set project <ID>"; fi

  local adc_file="${GOOGLE_APPLICATION_CREDENTIALS:-${HOME}/.config/gcloud/application_default_credentials.json}"
  if [[ -f "${adc_file}" ]]; then
    row PASS "gcloud ADC" "${adc_file}"
  elif command -v curl >/dev/null 2>&1 && curl -sS --max-time 2 -H "Metadata-Flavor: Google" \
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email" >/dev/null 2>&1; then
    row PASS "gcloud ADC" "GCE metadata service account"
  else
    row WARN "gcloud ADC" "not configured — run: gcloud auth application-default login (required by Terraform)"
  fi

  for opt in node pnpm agy; do
    if command -v "${opt}" >/dev/null 2>&1; then
      row PASS "${opt} (optional)" "$("${opt}" --version 2>/dev/null | head -n1 || echo "installed")"
    else
      row WARN "${opt} (optional)" "not installed (optional for local dev / CLI verify)"
    fi
  done
  echo "------------------------------------------------------------"
  if [[ "${fails}" -gt 0 ]]; then
    echo "Preflight failed: ${fails} required tool(s) missing or outdated." >&2
    return 1
  fi
  echo "All required deployment tools are ready."
}

run_doctor || exit 1
if [[ "${MODE_DOCTOR}" == "true" ]]; then exit 0; fi
echo ""

# Best-effort Cloud Identity Customer ID discovery only when needed (skipped for Platform-Auth-First)
if [[ "${STARTER_MODE}" != "true" && -z "${GCP_CUSTOMER_ID}" && ( "${NON_INTERACTIVE}" != "true" || "${AUTH_MODE:-local_pilot}" == "gcp_identity" ) ]] && command -v gcloud >/dev/null 2>&1; then
  DETECTED_CUSTOMER_ID="$(gcloud organizations list --format='value(owner.directoryCustomerId)' --quiet 2>/dev/null | awk 'NF{print $1; exit}' || true)"
fi
if [[ "${DETECTED_ACCOUNT}" == *"@"* && "${DETECTED_ACCOUNT}" != *"gserviceaccount.com" ]]; then
  DETECTED_DOMAIN="${DETECTED_ACCOUNT#*@}"
fi

ask() {
  local prompt="$1" def="$2" ans=""
  if [[ -n "${def}" ]]; then read -r -p "${prompt} [${def}]: " ans; printf '%s' "${ans:-${def}}"
  else read -r -p "${prompt}: " ans; printf '%s' "${ans}"; fi
}

if [[ "${NON_INTERACTIVE}" != "true" && "${AUTO_YES}" != "true" ]]; then
  if [[ "${STARTER_MODE}" == "true" ]]; then
    echo "AI Enterprise Gateway — Platform Auth First Quick Starter"
    echo "============================================================"
    echo "Zero fake data, zero IdP/IAP prereqs. Forced first-login password rotation + 2FA; connect OIDC/SAML IdP later in UI."
    echo ""
    PROJECT_ID="$(ask "1. Target GCP Project ID" "${PROJECT_ID:-${DETECTED_PROJECT}}")"
    REGION="$(ask "2. Primary GCP Region" "${REGION:-us-central1}")"
    ADMIN_EMAIL="$(ask "3. Initial Admin Email" "${ADMIN_EMAIL:-${DETECTED_ACCOUNT:-admin@local.dev}}")"
    ENV_NAME="${ENV_NAME:-pilot}"
    AUTH_MODE="local_pilot"
    IDP_PROVIDER="standalone_local"
    ENABLE_CONTROL_PLANE_IAP="false"
    BOOTSTRAP_SKIP_WIZARD="true"
    SIZING="${SIZING:-pilot}"
    ACCESS_MODE="${ACCESS_MODE:-multi_device}"
  else
    echo "AI Enterprise Gateway — Environment Setup"
    echo "============================================================"
    ENV_NAME="$(ask "1. Environment name (pilot, staging, prod)" "${ENV_NAME:-pilot}")"
    PROJECT_ID="$(ask "2. Target GCP Project ID" "${PROJECT_ID:-${DETECTED_PROJECT}}")"
    REGION="$(ask "   Primary GCP Region" "${REGION:-us-central1}")"
    echo "3. Control Plane Authentication Mode:"
    echo "   1) Platform Auth First (Recommended) — Zero IdP/IAP prereqs; connect OIDC/SAML IdP & switch to IdP-Only in UI"
    echo "   2) gcp_identity (IAP Opt-In)         — Google Cloud Identity / Workspace behind Cloud Run IAP"
    echo "   3) oidc_sso (Day-0 OIDC)             — Microsoft Entra ID / Okta / Generic OIDC on Day 0"
    echo "   4) local_pilot (Custom Setup)        — Platform Auth with custom sizing, ingress, or domain rules"
    case "$(ask "   Select auth mode [1-4]" "1")" in
      1|starter)
        STARTER_MODE="true"
        AUTH_MODE="local_pilot"
        IDP_PROVIDER="standalone_local"
        ENABLE_CONTROL_PLANE_IAP="false"
        BOOTSTRAP_SKIP_WIZARD="true"
        ADMIN_EMAIL="$(ask "   Initial Admin Email" "${ADMIN_EMAIL:-${DETECTED_ACCOUNT:-admin@local.dev}}")"
        SIZING="${SIZING:-pilot}"
        ACCESS_MODE="${ACCESS_MODE:-multi_device}" ;;
      2|gcp_identity) AUTH_MODE="gcp_identity"; IDP_PROVIDER="gcp_cloud_identity"; ENABLE_CONTROL_PLANE_IAP="true" ;;
      3|oidc_sso)
        AUTH_MODE="oidc_sso"
        ENABLE_CONTROL_PLANE_IAP="false"
        if [[ "$(ask "   OIDC provider: 1) Entra ID  2) Okta/Generic OIDC [1-2]" "1")" == "2" ]]; then
          IDP_PROVIDER="generic_oidc"
        else IDP_PROVIDER="entra_id"; fi ;;
      4|local_pilot|self_serve) AUTH_MODE="local_pilot"; IDP_PROVIDER="standalone_local"; ENABLE_CONTROL_PLANE_IAP="false" ;;
      *) echo "ERROR: Invalid auth mode selection." >&2; exit 1 ;;
    esac
    if [[ "${STARTER_MODE}" != "true" ]]; then
      if [[ "${AUTH_MODE}" == "gcp_identity" ]]; then
        DOMAIN="$(ask "   Primary Workspace domain" "${DOMAIN:-${DETECTED_DOMAIN:-company.example}}")"
        GCP_CUSTOMER_ID="$(ask "   Cloud Identity Customer ID (C0xxxxxxx)" "${GCP_CUSTOMER_ID:-${DETECTED_CUSTOMER_ID}}")"
        IAP_DEF="${IAP_MEMBERS:-${DETECTED_ACCOUNT:+user:${DETECTED_ACCOUNT}}}"
        if [[ -z "${IAP_DEF}" && -n "${DOMAIN}" ]]; then IAP_DEF="domain:${DOMAIN}"; fi
        IAP_MEMBERS="$(ask "   IAP allowed members (csv)" "${IAP_DEF}")"
      elif [[ "${AUTH_MODE}" == "oidc_sso" ]]; then
        DOMAIN="$(ask "   Corporate email domain" "${DOMAIN:-${DETECTED_DOMAIN:-company.example}}")"
        if [[ "${IDP_PROVIDER}" == "entra_id" ]]; then
          ENTRA_TENANT_ID="$(ask "   Entra ID Tenant GUID" "${ENTRA_TENANT_ID:-00000000-0000-0000-0000-000000000000}")"
          OIDC_ISSUER="${OIDC_ISSUER:-https://login.microsoftonline.com/${ENTRA_TENANT_ID}/v2.0}"
        else OIDC_ISSUER="$(ask "   OIDC Issuer URL" "${OIDC_ISSUER:-https://sso.${DOMAIN}/oauth2/default}")"; fi
        OIDC_CLIENT_ID="$(ask "   OIDC Client ID" "${OIDC_CLIENT_ID:-agy-enterprise-gateway-oidc}")"
        if [[ -z "${OIDC_CLIENT_SECRET_INITIAL}" ]]; then
          read -r -s -p "   OIDC Client Secret (optional, leave blank to upload later — never written to deploy.env): " _oidc_secret_in
          echo ""
          if [[ -n "${_oidc_secret_in}" ]]; then
            OIDC_CLIENT_SECRET_INITIAL="${_oidc_secret_in}"
          fi
          unset _oidc_secret_in
        fi
      else
        ALLOWED_DOMAINS="$(ask "   Allowed self-registration domains (optional csv)" "${ALLOWED_DOMAINS}")"
      fi
      SIZING="$(ask "4. Sizing profile (pilot | ha_prod)" "${SIZING:-pilot}")"
      ACCESS_MODE="$(ask "   Ingress mode (multi_device | internal_vpc)" "${ACCESS_MODE:-multi_device}")"
      ORG_NAME="$(ask "5. Organization display name" "${ORG_NAME:-Enterprise AI Platform}")"
      MONTHLY_CAP="$(ask "   Organization monthly USD cap" "${MONTHLY_CAP:-5000}")"
    fi
  fi
fi

ENV_NAME="${ENV_NAME:-pilot}"; PROJECT_ID="${PROJECT_ID:-${DETECTED_PROJECT}}"; REGION="${REGION:-us-central1}"
AUTH_MODE="${AUTH_MODE:-local_pilot}"; SIZING="${SIZING:-pilot}"; ACCESS_MODE="${ACCESS_MODE:-multi_device}"
ORG_NAME="${ORG_NAME:-Enterprise AI Platform}"; MONTHLY_CAP="${MONTHLY_CAP:-5000}"
if [[ "${STARTER_MODE}" == "true" || "${AUTH_MODE}" == "local_pilot" || "${AUTH_MODE}" == "self_serve" ]]; then
  ADMIN_EMAIL="${ADMIN_EMAIL:-${DETECTED_ACCOUNT:-admin@local.dev}}"
else
  ADMIN_EMAIL="${ADMIN_EMAIL:-${DETECTED_ACCOUNT}}"
fi
if [[ -z "${ENABLE_CONTROL_PLANE_IAP}" ]]; then
  if [[ "${AUTH_MODE}" == "gcp_identity" && "${ACCESS_MODE}" == "multi_device" ]]; then
    ENABLE_CONTROL_PLANE_IAP="true"
  else
    ENABLE_CONTROL_PLANE_IAP="false"
  fi
fi

resolve_model_armor_location() {
  case "$1" in
    australia-southeast1)                    printf '%s' "australia-southeast2" ;;
    asia-southeast2|asia-east1|asia-east2)   printf '%s' "asia-southeast1" ;;
    asia-northeast2)                         printf '%s' "asia-northeast1" ;;
    *)                                       printf '%s' "$1" ;;
  esac
}
if [[ -z "${MODEL_ARMOR_LOCATION}" ]]; then
  MODEL_ARMOR_LOCATION="$(resolve_model_armor_location "${REGION}")"
fi

[[ -n "${PROJECT_ID}" ]] || { echo "ERROR: --project <GCP_PROJECT_ID> is required." >&2; exit 1; }
[[ "${ENV_NAME}" =~ ^[a-z][a-z0-9-]{0,14}$ ]] || { echo "ERROR: Invalid --env '${ENV_NAME}' (must start with a lowercase letter, contain only lowercase letters, digits, or hyphens, max 15 chars)." >&2; exit 1; }
[[ "${AUTH_MODE}" =~ ^(gcp_identity|oidc_sso|local_pilot|self_serve)$ ]] || { echo "ERROR: Invalid --auth-mode '${AUTH_MODE}'." >&2; exit 1; }
[[ "${SIZING}" =~ ^(pilot|ha_prod)$ ]] || { echo "ERROR: Invalid --sizing '${SIZING}'." >&2; exit 1; }
[[ "${ACCESS_MODE}" =~ ^(multi_device|internal_vpc)$ ]] || { echo "ERROR: Invalid --access-mode '${ACCESS_MODE}'." >&2; exit 1; }
[[ "${MONTHLY_CAP}" =~ ^[0-9]+(\.[0-9]+)?$ ]] || { echo "ERROR: --monthly-cap must be numeric." >&2; exit 1; }

if [[ -z "${IDP_PROVIDER}" ]]; then
  case "${AUTH_MODE}" in
    gcp_identity)           IDP_PROVIDER="gcp_cloud_identity" ;;
    local_pilot|self_serve) IDP_PROVIDER="standalone_local" ;;
    oidc_sso)
      if [[ -n "${ENTRA_TENANT_ID}" || "${OIDC_ISSUER}" == *"microsoftonline.com"* ]]; then IDP_PROVIDER="entra_id"
      else IDP_PROVIDER="generic_oidc"; fi ;;
  esac
fi
if [[ "${AUTH_MODE}" == "gcp_identity" ]]; then
  GCP_CUSTOMER_ID="${GCP_CUSTOMER_ID:-${DETECTED_CUSTOMER_ID}}"
  if [[ -z "${IAP_MEMBERS}" ]]; then
    if [[ -n "${ADMIN_EMAIL}" ]]; then IAP_MEMBERS="user:${ADMIN_EMAIL}"
    elif [[ -n "${DOMAIN}" ]]; then IAP_MEMBERS="domain:${DOMAIN}"; fi
  fi
  OIDC_ISSUER="${OIDC_ISSUER:-https://accounts.google.com}"
elif [[ "${AUTH_MODE}" == "oidc_sso" && "${IDP_PROVIDER}" == "entra_id" && -z "${OIDC_ISSUER}" && -n "${ENTRA_TENANT_ID}" ]]; then
  OIDC_ISSUER="https://login.microsoftonline.com/${ENTRA_TENANT_ID}/v2.0"
fi

case "${IDP_PROVIDER}" in
  gcp_cloud_identity) TEMPLATE_FILE="${REPO_ROOT}/config/templates/gcp-identity.json" ;;
  entra_id)           TEMPLATE_FILE="${REPO_ROOT}/config/templates/entra-id.json" ;;
  generic_oidc)       TEMPLATE_FILE="${REPO_ROOT}/config/templates/oidc.json" ;;
  *)                  TEMPLATE_FILE="${REPO_ROOT}/config/templates/standalone.json" ;;
esac
[[ -f "${TEMPLATE_FILE}" ]] || { echo "ERROR: Missing template ${TEMPLATE_FILE}" >&2; exit 1; }

ENV_DIR="${REPO_ROOT}/environments/${ENV_NAME}"
BOOTSTRAP_OUT="${ENV_DIR}/bootstrap.json"
DEPLOY_ENV_OUT="${ENV_DIR}/deploy.env"

if [[ "${DRY_RUN}" == "true" ]]; then
  echo ""
  echo "[DRY RUN] No files written. Planned configuration for '${ENV_NAME}':"
  echo "  PROJECT_ID=${PROJECT_ID}"
  echo "  REGION=${REGION} (MODEL_ARMOR_LOCATION=${MODEL_ARMOR_LOCATION})"
  echo "  MODE=${ACCESS_MODE}  SIZING=${SIZING}"
  echo "  AUTH_MODE=${AUTH_MODE}  IDP_PROVIDER=${IDP_PROVIDER}  ENABLE_CONTROL_PLANE_IAP=${ENABLE_CONTROL_PLANE_IAP}"
  echo "  SEED_MODE=bootstrap  BOOTSTRAP_SKIP_WIZARD=${BOOTSTRAP_SKIP_WIZARD}  ALLOW_BOOTSTRAP_RECOVERY=${ALLOW_BOOTSTRAP_RECOVERY}"
  echo "  ADMIN_USER_EMAIL=${ADMIN_EMAIL}"
  echo "  TEMPLATE=${TEMPLATE_FILE}"
  echo "  OUTPUTS=${DEPLOY_ENV_OUT}, ${BOOTSTRAP_OUT}"
  exit 0
fi

mkdir -p "${ENV_DIR}"
chmod 0700 "${ENV_DIR}"

if [[ -f "${DEPLOY_ENV_OUT}" ]]; then
  if [[ "${NON_INTERACTIVE}" != "true" && "${AUTO_YES}" != "true" ]]; then
    read -r -p "Overwrite existing ${DEPLOY_ENV_OUT}? A timestamped backup will be saved. [y/N]: " OVERWRITE_ANS
    if [[ ! "${OVERWRITE_ANS}" =~ ^[Yy]$ ]]; then
      echo "Aborted; existing ${DEPLOY_ENV_OUT} was left untouched."
      exit 0
    fi
  fi
  BACKUP_SUFFIX="$(date -u +%Y%m%d%H%M%S)"
  (
    umask 077
    cp "${DEPLOY_ENV_OUT}" "${DEPLOY_ENV_OUT}.bak.${BACKUP_SUFFIX}"
  )
  chmod 0600 "${DEPLOY_ENV_OUT}.bak.${BACKUP_SUFFIX}"
  echo "  [INFO] Backed up existing deploy.env to ${DEPLOY_ENV_OUT}.bak.${BACKUP_SUFFIX}"
fi

(
  umask 077
  python3 - "${TEMPLATE_FILE}" "${BOOTSTRAP_OUT}" "${ORG_NAME}" "${MONTHLY_CAP}" \
    "${DOMAIN}" "${GCP_CUSTOMER_ID}" "${IDP_PROVIDER}" "${ENTRA_TENANT_ID}" "${OIDC_ISSUER}" "${OIDC_CLIENT_ID}" <<'PYEOF'
import json, sys
tpl, out, org, cap_s, domain, cust, prov, tenant, issuer, cid = sys.argv[1:11]
with open(tpl, "r", encoding="utf-8") as fh: data = json.load(fh)
cap = float(cap_s)
data["organization"]["name"] = org
data["organization"]["monthlyUsdLimit"] = int(cap) if cap.is_integer() else round(cap, 2)
if domain:
    for bu in data.get("businessUnits", []):
        for t in bu.get("teams", []):
            if isinstance(t.get("managerEmail"), str): t["managerEmail"] = t["managerEmail"].replace("company.example", domain)
    for m in data.get("roleMappings", []):
        if isinstance(m.get("idpGroupId"), str): m["idpGroupId"] = m["idpGroupId"].replace("company.example", domain)
idp = data.setdefault("idp", {}); idp["activeProvider"] = prov
if prov == "gcp_cloud_identity":
    if domain: idp["gcpDomain"] = domain
    if cust: idp["gcpCustomerId"] = cust
elif prov == "entra_id":
    if tenant: idp["entraTenantId"], idp["entraIssuerUrl"] = tenant, issuer or f"https://login.microsoftonline.com/{tenant}/v2.0"
    elif issuer: idp["entraIssuerUrl"] = issuer
    if cid: idp["entraClientId"] = cid
elif prov == "generic_oidc":
    if issuer: idp["oidcIssuerUrl"] = issuer
    if cid: idp["oidcClientId"] = cid
with open(out, "w", encoding="utf-8") as fh: json.dump(data, fh, indent=2); fh.write("\n")
PYEOF
)
chmod 0600 "${BOOTSTRAP_OUT}"

DEFAULT_MG_MGMT='true'
if [[ "${SIZING}" == "ha_prod" ]]; then
  DEFAULT_MG_MGMT='false'
fi

sh_q() { printf "'%s'" "${1//\'/\'\\\'\'}"; }
(
  umask 077
  cat <<EOF >"${DEPLOY_ENV_OUT}"
# Generated by ./setup.sh — gitignored (do not commit real project settings)
# Place persistent custom Terraform variables (mTLS, VPC CIDR, monitoring alerts,
# oidc_service_account_roles, etc.) in environments/${ENV_NAME}/overrides.tfvars.
PROJECT_ID=$(sh_q "${PROJECT_ID}")
REGION=$(sh_q "${REGION}")
MODEL_ARMOR_LOCATION=$(sh_q "${MODEL_ARMOR_LOCATION}")
ENV_NAME=$(sh_q "${ENV_NAME}")
MODE=$(sh_q "${ACCESS_MODE}")
AUTH_MODE=$(sh_q "${AUTH_MODE}")
IDP_PROVIDER=$(sh_q "${IDP_PROVIDER}")
ENABLE_CONTROL_PLANE_IAP=$(sh_q "${ENABLE_CONTROL_PLANE_IAP}")
SIZING=$(sh_q "${SIZING}")
SEED_MODE='bootstrap'
BOOTSTRAP_SKIP_WIZARD=$(sh_q "${BOOTSTRAP_SKIP_WIZARD}")
ALLOW_BOOTSTRAP_RECOVERY=$(sh_q "${ALLOW_BOOTSTRAP_RECOVERY}")
BOOTSTRAP_CONFIG=$(sh_q "environments/${ENV_NAME}/bootstrap.json")
ADMIN_USER_EMAIL=$(sh_q "${ADMIN_EMAIL}")
GCP_DIRECTORY_CUSTOMER_ID=$(sh_q "${GCP_CUSTOMER_ID}")
IAP_MEMBERS=$(sh_q "${IAP_MEMBERS}")
OIDC_ISSUER_URL=$(sh_q "${OIDC_ISSUER}")
OIDC_CLIENT_ID=$(sh_q "${OIDC_CLIENT_ID}")
IDP_CLIENT_SECRET_IDS=$(sh_q "${IDP_CLIENT_SECRET_IDS}")
ALLOWED_DOMAINS=$(sh_q "${ALLOWED_DOMAINS}")
SELF_SERVE_REQUIRE_INVITE_CODE='false'
ENABLE_CONSOLE_SOC_AUDIT_VIEWER='true'
MODEL_GARDEN_MAAS_ONLY='true'
ENABLE_MODEL_GARDEN_MANAGEMENT=$(sh_q "${DEFAULT_MG_MGMT}")
ENABLE_BOOTSTRAP_RESET_JOB='false'
OIDC_SERVICE_ACCOUNT_ROLES=''
ALERT_EMAIL_WEBHOOK_URL_SECRET_ID=''
CLIENT_RELEASE_BASE_URL=''
# Production pinning (OPS-03 / INFRA-06): keep pinned to an immutable @sha256 digest in ha_prod.
LITELLM_BASE_IMAGE='ghcr.io/berriai/litellm:main-stable@sha256:3da50b8ad7c69c7188b1da1bde3c42f0b60d87abdf4d931a374e916dfc041c31'
BQ_BILLING_EXPORT_TABLE=''
FINOPS_VIEWER_GROUP_EMAIL=''
SOC_AUDIT_GROUP_EMAIL=''
EOF
)
chmod 0600 "${DEPLOY_ENV_OUT}"

OIDC_SECRET_UPLOADED="false"
if [[ "${AUTH_MODE}" == "oidc_sso" && -n "${OIDC_CLIENT_SECRET_INITIAL}" ]] && command -v gcloud >/dev/null 2>&1; then
  if [[ "${SECRET_REPLICATION_POLICY:-user-managed}" == "automatic" ]]; then
    _sm_repl_args=(--replication-policy="automatic")
  else
    _sm_repl_args=(--replication-policy="user-managed" --locations="${SECRET_REPLICATION_LOCATIONS:-${REGION}}")
  fi
  if gcloud secrets describe "agy-oidc-client-secret-${ENV_NAME}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1 || \
     gcloud secrets create "agy-oidc-client-secret-${ENV_NAME}" "${_sm_repl_args[@]}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
    if printf '%s' "${OIDC_CLIENT_SECRET_INITIAL}" | gcloud secrets versions add "agy-oidc-client-secret-${ENV_NAME}" --data-file=- --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
      OIDC_SECRET_UPLOADED="true"
    fi
  fi
fi

echo ""
echo "Environment '${ENV_NAME}' created:"
echo "  - environments/${ENV_NAME}/deploy.env"
echo "  - environments/${ENV_NAME}/bootstrap.json"
echo "  - Optional custom Terraform overrides: environments/${ENV_NAME}/overrides.tfvars"
if [[ "${MODEL_ARMOR_LOCATION}" != "${REGION}" ]]; then
  echo "  - Model Armor / DLP auto-mapped: ${REGION} -> ${MODEL_ARMOR_LOCATION} (nearest supported regional endpoint)"
fi
if [[ "${AUTH_MODE}" == "oidc_sso" ]]; then
  echo ""
  if [[ "${OIDC_SECRET_UPLOADED}" == "true" ]]; then
    echo "OIDC client secret uploaded directly to Secret Manager (agy-oidc-client-secret-${ENV_NAME}; never written to deploy.env)."
    echo "If Control Plane is already deployed, roll a fresh revision to mount the new secret version:"
    echo "  gcloud run services update agy-control-plane-${ENV_NAME} --region=${REGION} --project=${PROJECT_ID} --update-labels=secret-rev=\$(date +%s)"
  else
    echo "OIDC client secret (upload to Secret Manager after/before deploy, then roll Control Plane):"
    echo "  printf '%s' '<YOUR_OIDC_CLIENT_SECRET>' | gcloud secrets versions add agy-oidc-client-secret-${ENV_NAME} --data-file=- --project=${PROJECT_ID} --quiet"
    echo "  gcloud run services update agy-control-plane-${ENV_NAME} --region=${REGION} --project=${PROJECT_ID} --update-labels=secret-rev=\$(date +%s)"
  fi
fi
if [[ "${AUTH_MODE}" == "local_pilot" || "${AUTH_MODE}" == "self_serve" ]]; then
  echo ""
  echo "Platform Auth First enabled (AUTH_MODE=local_pilot, IDP_PROVIDER=standalone_local, IAP=false, self-registration=false)."
  echo "After deploy, fetch your one-time bootstrap password from Secret Manager and sign in as ${ADMIN_EMAIL}:"
  echo "  gcloud secrets versions access latest --secret=agy-bootstrap-admin-password-${ENV_NAME} --project=${PROJECT_ID}"
  echo "First sign-in prompts for password rotation (plus optional TOTP 2FA). Connect Google Workspace, Entra ID, Okta, ThaID, or SAML 2.0 anytime under Identity and access -> Sign-in, then switch to IdP-Only."
fi
echo ""
echo "Next steps:"
echo "  make deploy ENV=${ENV_NAME}"
echo "  make verify ENV=${ENV_NAME}        # full 8-gate pilot check"
echo "  make verify-prod ENV=${ENV_NAME}   # read-only production check (safe after closing Phase 1)"
if [[ "${NON_INTERACTIVE}" != "true" && "${AUTO_YES}" != "true" ]]; then
  echo ""
  read -r -p "Run deployment now (make deploy ENV=${ENV_NAME})? [y/N]: " RUN_NOW
  if [[ "${RUN_NOW}" =~ ^[Yy]$ ]]; then
    export OIDC_CLIENT_SECRET_INITIAL
    exec bash "${REPO_ROOT}/infra/scripts/deploy.sh" --config "${DEPLOY_ENV_OUT}"
  fi
fi
