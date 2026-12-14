#!/usr/bin/env bash
# ==============================================================================
# Antigravity Enterprise Budget Gateway — Zero-VM Multi-Device 8-Gate E2E Suite
# ==============================================================================
# Runs directly from any authenticated developer laptop or Cloudtop over public
# HTTPS (zero GCE VM, zero SSH tunnel, zero custom CA cert) against the Cloud Run
# Control Plane and Cloud Run LiteLLM Gateway.
#
# Supports ALL authentication modes:
#   - `--auth-mode gcp_identity`: Cloud Run Built-in IAP (signed SA JWT / OIDC ID token + IAP headers)
#   - `--auth-mode oidc_sso`    : Enterprise OIDC Auth Code + PKCE SSO (Day-0 bootstrap admin session
#                                 or OIDC Bearer token; verifies /api/v1/auth/oidc/start and blocks
#                                 public /api/v1/auth/register)
#   - `--auth-mode local_pilot` : Standalone no-IdP signed HTTP-only session cookie (also accepts
#     (alias: `self_serve`)       backwards-compatible `--auth-mode self_serve`)
#
# Usage:
#   bash scripts/verify_multi_device_gateway.sh [OPTIONS]
#   bash scripts/verify_multi_device_gateway.sh \
#     --project <PROJECT_ID> \
#     --region asia-southeast1 \
#     --env argolis \
#     --auth-mode gcp_identity
# ==============================================================================
set -euo pipefail

# Add common local tool paths (Cloudtop / macOS / Linux) if present
for extra_bin in "${HOME}/.local/bin" "${HOME}/.antigravity/bin" "${HOME}/google-cloud-sdk/bin" "/usr/local/bin"; do
  if [[ -d "${extra_bin}" && ":${PATH}:" != *":${extra_bin}:"* ]]; then
    export PATH="${extra_bin}:${PATH}"
  fi
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
TF_DIR="${REPO_ROOT}/infra/terraform"

GATEWAY_URL="${GATEWAY_URL:-}"
CONTROL_PLANE_URL="${CONTROL_PLANE_URL:-}"
PROJECT_ID="${PROJECT_ID:-${GCP_PROJECT_ID:-}}"
REGION="${REGION:-}"
ENV_NAME="${ENV_NAME:-}"
AUTH_MODE="${AUTH_MODE:-}"
ADMIN_EMAIL="${ADMIN_EMAIL:-}"
ADMIN_PASSWORD_SECRET="${ADMIN_PASSWORD_SECRET:-}"
INVITE_CODE_SECRET="${INVITE_CODE_SECRET:-}"
CP_AUTH_TOKEN="${CP_AUTH_TOKEN:-}"
IAP_AUDIENCE="${IAP_AUDIENCE:-}"
IAP_USER_EMAIL="${IAP_USER_EMAIL:-}"
IMPERSONATE_SA="${IMPERSONATE_SA:-}"
KEEP_ONBOARDING_COMPLETED="${KEEP_ONBOARDING_COMPLETED:-false}"

FLASH_MODEL="${FLASH_MODEL:-gemini-4-hydrogen}"
PRO_MODEL="${PRO_MODEL:-gemini-4-neon}"
FLASH_LITE_MODEL="${FLASH_LITE_MODEL:-gemini-4-hydrogen}"
AGY_MODELS_CSV="${AGY_MODELS_CSV:-gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon}"
UA="antigravity/1.5.30 (aidev_client; auth_method=gateway)"

usage() {
  cat <<'EOF'
Usage: bash scripts/verify_multi_device_gateway.sh [OPTIONS]

Options:
  --auth-mode <gcp_identity|oidc_sso|local_pilot|self_serve>
                                       Control Plane auth mode (auto-detected from Terraform or
                                       /api/v1/ops/capabilities if omitted; self_serve aliases local_pilot).
  --gateway-url <URL>                  Cloud Run LiteLLM Gateway HTTPS URL
                                       (auto-reads Terraform output or Cloud Run if omitted).
  --control-plane-url <URL>            Cloud Run Control Plane / Admin Console HTTPS URL
                                       (auto-reads Terraform output or Cloud Run if omitted).
  --project <PROJECT_ID>               Target GCP project ID (auto-reads Terraform / gcloud if omitted).
  --region <REGION>                    GCP region (default: auto-detect or asia-southeast1).
  --env <ENV_NAME>                     Environment suffix (default: auto-detect or argolis).
  --admin-email <EMAIL>                Bootstrap admin email for Day-0 login and Top-Up approval
                                       (default: terraform.tfvars admin_user_email or active gcloud user).
  --admin-password-secret <NAME>       Secret Manager secret ID holding bootstrap admin password
                                       (default: agy-bootstrap-admin-password-<env>).
  --invite-code-secret <NAME>          Secret Manager secret ID holding local self-registration invite code
                                       (default: agy-self-serve-invite-code-<env>).
  --cp-token <TOKEN>                   Optional IAP/OIDC Bearer token for gcp_identity or oidc_sso Control Plane API
  --control-plane-token <TOKEN>        (kept strictly in memory; never printed; also reads CP_AUTH_TOKEN).
  --iap-audience <AUDIENCE>            Optional explicit IAP OAuth Client ID / audience for identity tokens.
  --iap-user-email <EMAIL>             Optional X-Goog-Authenticated-User-Email header for direct TRUST_IAP_HEADERS
                                       verification (live Cloud Run IAP overwrites this with the token identity).
  --impersonate-service-account <SA>   Optional service account email to impersonate for Control Plane IAP auth
                                       (auto-tries agy-idp-sync-sa-<env>@<project>.iam.gserviceaccount.com).
  --keep-onboarding-completed          Leave onboardingCompleted=true after Gate 4 even if it started false.
  -h, --help                           Show this help message.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --auth-mode)
      AUTH_MODE="${2:?Missing value for --auth-mode}"
      shift 2
      ;;
    --gateway-url)
      GATEWAY_URL="${2:?Missing value for --gateway-url}"
      shift 2
      ;;
    --control-plane-url)
      CONTROL_PLANE_URL="${2:?Missing value for --control-plane-url}"
      shift 2
      ;;
    --project|--project-id)
      PROJECT_ID="${2:?Missing value for --project}"
      shift 2
      ;;
    --region)
      REGION="${2:?Missing value for --region}"
      shift 2
      ;;
    --env)
      ENV_NAME="${2:?Missing value for --env}"
      shift 2
      ;;
    --admin-email)
      ADMIN_EMAIL="${2:?Missing value for --admin-email}"
      shift 2
      ;;
    --admin-password-secret)
      ADMIN_PASSWORD_SECRET="${2:?Missing value for --admin-password-secret}"
      shift 2
      ;;
    --invite-code-secret)
      INVITE_CODE_SECRET="${2:?Missing value for --invite-code-secret}"
      shift 2
      ;;
    --cp-token|--control-plane-token)
      CP_AUTH_TOKEN="${2:?Missing value for $1}"
      shift 2
      ;;
    --iap-audience)
      IAP_AUDIENCE="${2:?Missing value for --iap-audience}"
      shift 2
      ;;
    --iap-user-email)
      IAP_USER_EMAIL="${2:?Missing value for --iap-user-email}"
      shift 2
      ;;
    --impersonate-service-account)
      IMPERSONATE_SA="${2:?Missing value for --impersonate-service-account}"
      shift 2
      ;;
    --keep-onboarding-completed)
      KEEP_ONBOARDING_COMPLETED="true"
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

umask 077
TMP_DIR="$(mktemp -d /tmp/agy-multi-device-e2e-XXXXXX)"
ADMIN_COOKIE_JAR="${TMP_DIR}/admin_cookies.txt"
DEV_COOKIE_JAR="${TMP_DIR}/dev_cookies.txt"
cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

pass() { echo "[PASS] $1"; }
info() { echo "[INFO] $1"; }
warn() { echo "[WARN] $1" >&2; }
fail() { echo "[FAIL] $1" >&2; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || fail "Required command '$1' not found in PATH."
}

require_cmd curl
require_cmd python3

# Portable timeout wrapper (Linux & stock macOS)
run_with_timeout() {
  local secs="$1"
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "${secs}" "$@"
  elif command -v gtimeout >/dev/null 2>&1; then
    gtimeout "${secs}" "$@"
  else
    "$@"
  fi
}

# ------------------------------------------------------------------------------
# Auto-Discover Project, Region, Env, Auth Mode & Cloud Run URLs
# ------------------------------------------------------------------------------
tf_out() {
  if command -v terraform >/dev/null 2>&1 && [[ -d "${TF_DIR}" ]]; then
    terraform -chdir="${TF_DIR}" output -raw "$1" 2>/dev/null || true
  fi
}

parse_tfvar() {
  local key="$1"
  if [[ -f "${TF_DIR}/terraform.tfvars" ]]; then
    python3 - "${TF_DIR}/terraform.tfvars" "${key}" <<'PYEOF'
import re, sys
path, key = sys.argv[1], sys.argv[2]
with open(path, "r", encoding="utf-8") as fh:
    for raw in fh:
        line = raw.split("#", 1)[0].strip()
        m = re.match(rf'^{re.escape(key)}\s*=\s*"([^"]*)"\s*$', line)
        if m:
            print(m.group(1))
            sys.exit(0)
PYEOF
  fi
}

if [[ -z "${PROJECT_ID}" ]]; then
  PROJECT_ID="$(parse_tfvar project_id)"
fi
if [[ -z "${PROJECT_ID}" ]] && command -v gcloud >/dev/null 2>&1; then
  PROJECT_ID="$(gcloud config get-value project --quiet 2>/dev/null || true)"
  [[ "${PROJECT_ID}" == "(unset)" ]] && PROJECT_ID=""
fi

if [[ -z "${REGION}" ]]; then
  REGION="$(parse_tfvar region)"
fi
REGION="${REGION:-asia-southeast1}"

if [[ -z "${ENV_NAME}" ]]; then
  ENV_NAME="$(parse_tfvar environment)"
fi
ENV_NAME="${ENV_NAME:-argolis}"

if [[ -z "${ADMIN_EMAIL}" ]]; then
  ADMIN_EMAIL="$(parse_tfvar admin_user_email)"
fi
if [[ -z "${ADMIN_EMAIL}" ]] && command -v gcloud >/dev/null 2>&1; then
  ADMIN_EMAIL="$(gcloud config get-value account --quiet 2>/dev/null || true)"
  [[ "${ADMIN_EMAIL}" == "(unset)" ]] && ADMIN_EMAIL=""
fi

CP_LEGACY_URI="$(tf_out control_plane_service_uri)"
if [[ -z "${CONTROL_PLANE_URL}" ]]; then
  CONTROL_PLANE_URL="$(tf_out admin_console_url)"
  [[ -z "${CONTROL_PLANE_URL}" ]] && CONTROL_PLANE_URL="${CP_LEGACY_URI}"
fi

if [[ -z "${GATEWAY_URL}" ]]; then
  GATEWAY_URL="$(tf_out gateway_endpoint_url)"
  [[ -z "${GATEWAY_URL}" ]] && GATEWAY_URL="$(tf_out gateway_service_uri)"
fi

if [[ -z "${IMPERSONATE_SA}" ]]; then
  IMPERSONATE_SA="$(tf_out idp_sync_service_account_email)"
fi

CP_SERVICE_NAME="agy-control-plane-${ENV_NAME}"
GW_SERVICE_NAME="agy-litellm-gateway-${ENV_NAME}"
ADMIN_PASSWORD_SECRET="${ADMIN_PASSWORD_SECRET:-agy-bootstrap-admin-password-${ENV_NAME}}"
INVITE_CODE_SECRET="${INVITE_CODE_SECRET:-agy-self-serve-invite-code-${ENV_NAME}}"

if [[ -n "${PROJECT_ID}" ]] && command -v gcloud >/dev/null 2>&1; then
  if [[ -z "${CONTROL_PLANE_URL}" || -z "${GATEWAY_URL}" ]]; then
    PROJECT_NUMBER="$(gcloud projects describe "${PROJECT_ID}" --format='value(projectNumber)' --quiet 2>/dev/null || true)"
    if [[ -n "${PROJECT_NUMBER}" ]]; then
      [[ -z "${CONTROL_PLANE_URL}" ]] && CONTROL_PLANE_URL="https://${CP_SERVICE_NAME}-${PROJECT_NUMBER}.${REGION}.run.app"
      [[ -z "${GATEWAY_URL}" ]] && GATEWAY_URL="https://${GW_SERVICE_NAME}-${PROJECT_NUMBER}.${REGION}.run.app"
    fi
  fi
  if [[ -z "${CP_LEGACY_URI}" ]]; then
    CP_LEGACY_URI="$(gcloud run services describe "${CP_SERVICE_NAME}" --region="${REGION}" --project="${PROJECT_ID}" --format='value(status.url)' --quiet 2>/dev/null || true)"
  fi
  if [[ -z "${IMPERSONATE_SA}" ]]; then
    IMPERSONATE_SA="agy-idp-sync-sa-${ENV_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
  fi
fi

GATEWAY_URL="${GATEWAY_URL%/}"
CONTROL_PLANE_URL="${CONTROL_PLANE_URL%/}"

[[ -n "${GATEWAY_URL}" ]] || fail "Could not determine --gateway-url. Pass --gateway-url <URL> or run from an initialized Terraform repo."
[[ -n "${CONTROL_PLANE_URL}" ]] || fail "Could not determine --control-plane-url. Pass --control-plane-url <URL> or run from an initialized Terraform repo."

if [[ -z "${AUTH_MODE}" ]]; then
  AUTH_MODE="$(tf_out auth_mode)"
fi
if [[ -z "${AUTH_MODE}" ]]; then
  AUTH_MODE="$(parse_tfvar auth_mode)"
fi
if [[ -z "${AUTH_MODE}" ]]; then
  CAP_PROBE_BODY="${TMP_DIR}/cap_autodetect.json"
  CAP_PROBE_CODE="$(curl -sS -o "${CAP_PROBE_BODY}" -w "%{http_code}" --max-time 15 "${CONTROL_PLANE_URL}/api/v1/ops/capabilities" 2>/dev/null || echo "000")"
  if [[ "${CAP_PROBE_CODE}" == "200" ]]; then
    DETECTED_AUTH_MODE="$(python3 - "${CAP_PROBE_BODY}" <<'PYEOF' 2>/dev/null || true
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    d = json.load(fh)
m = d.get("authMode")
if m in ("gcp_identity", "oidc_sso", "local_pilot", "self_serve"):
    print(m)
PYEOF
)"
    AUTH_MODE="${DETECTED_AUTH_MODE:-gcp_identity}"
  else
    AUTH_MODE="gcp_identity"
  fi
fi

if [[ "${AUTH_MODE}" != "gcp_identity" && "${AUTH_MODE}" != "oidc_sso" && "${AUTH_MODE}" != "local_pilot" && "${AUTH_MODE}" != "self_serve" ]]; then
  fail "--auth-mode must be 'gcp_identity', 'oidc_sso', 'local_pilot', or 'self_serve' (got '${AUTH_MODE}')."
fi

IS_LOCAL_MODE="false"
if [[ "${AUTH_MODE}" == "local_pilot" || "${AUTH_MODE}" == "self_serve" ]]; then
  IS_LOCAL_MODE="true"
fi

echo "================================================================================"
echo " Antigravity Enterprise Gateway — Zero-VM Multi-Device 8-Gate E2E Verification"
echo " Gateway URL      : ${GATEWAY_URL}"
echo " Control Plane URL: ${CONTROL_PLANE_URL}"
echo " Project / Region : ${PROJECT_ID:-<unset>} / ${REGION} (env=${ENV_NAME})"
echo " Auth Mode        : ${AUTH_MODE}"
echo " Mode             : Direct Public HTTPS (Zero VM, Zero SSH Tunnel)"
echo "================================================================================"
echo ""

# ------------------------------------------------------------------------------
# Gate 1: Unauthenticated Control Plane Access Gate (IAP / OIDC SSO / Local Pilot)
# ------------------------------------------------------------------------------
# Note: Google Frontend (GFE) intercepts external requests to `/healthz` on
# `*.run.app` with HTTP 404 before IAP/app sees them; always probe `/` and `/api/v1/*`.
if [[ "${AUTH_MODE}" == "gcp_identity" ]]; then
  echo "==> [Gate 1/8] Verifying unauthenticated Control Plane access is blocked by IAP..."
  CP_UNAUTH_HDR="${TMP_DIR}/cp_unauth_headers.txt"
  CP_UNAUTH_CODE="$(curl -sS -D "${CP_UNAUTH_HDR}" -o /dev/null -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/")"
  if [[ "${CP_UNAUTH_CODE}" != "302" && "${CP_UNAUTH_CODE}" != "401" && "${CP_UNAUTH_CODE}" != "403" ]]; then
    fail "Gate 1 failed: expected IAP rejection (HTTP 302/401/403) on unauthenticated ${CONTROL_PLANE_URL}/, got HTTP ${CP_UNAUTH_CODE}!"
  fi
  CP_UNAUTH_API_CODE="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/ops/settings")"
  if [[ "${CP_UNAUTH_API_CODE}" != "302" && "${CP_UNAUTH_API_CODE}" != "401" && "${CP_UNAUTH_API_CODE}" != "403" ]]; then
    fail "Gate 1 failed: expected IAP rejection (HTTP 302/401/403) on unauthenticated ${CONTROL_PLANE_URL}/api/v1/ops/settings, got HTTP ${CP_UNAUTH_API_CODE}!"
  fi
  CP_UNAUTH_LOC="$(grep -i '^location:' "${CP_UNAUTH_HDR}" | head -n1 | cut -d: -f2- | xargs || true)"
  if [[ "${CP_UNAUTH_CODE}" == "302" && -n "${CP_UNAUTH_LOC}" ]]; then
    info "IAP redirect target: ${CP_UNAUTH_LOC:0:100}..."
  fi
  pass "Gate 1: Unauthenticated Control Plane requests rejected by IAP (/ -> HTTP ${CP_UNAUTH_CODE}, /api/v1/ops/settings -> HTTP ${CP_UNAUTH_API_CODE}; Admin Console is NOT public)"
else
  echo "==> [Gate 1/8] Verifying ${AUTH_MODE} AuthGate loads SPA while protected APIs reject unauthenticated callers..."
  CP_UNAUTH_ROOT_CODE="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/")"
  [[ "${CP_UNAUTH_ROOT_CODE}" == "200" ]] \
    || fail "Gate 1 failed: expected HTTP 200 on ${CONTROL_PLANE_URL}/ for ${AUTH_MODE} Sign-In SPA, got HTTP ${CP_UNAUTH_ROOT_CODE}!"

  CP_UNAUTH_CAP_CODE="$(curl -sS -o "${TMP_DIR}/unauth_caps.json" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/ops/capabilities")"
  [[ "${CP_UNAUTH_CAP_CODE}" == "200" ]] \
    || fail "Gate 1 failed: expected HTTP 200 on public /api/v1/ops/capabilities, got HTTP ${CP_UNAUTH_CAP_CODE}!"

  for protected_ep in "/api/v1/ops/settings" "/api/v1/hierarchy" "/api/v1/logs/soc"; do
    ep_code="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}${protected_ep}")"
    [[ "${ep_code}" == "401" ]] \
      || fail "Gate 1 failed: expected HTTP 401 on unauthenticated ${protected_ep} in ${AUTH_MODE} mode, got HTTP ${ep_code}!"
  done

  if [[ "${AUTH_MODE}" == "oidc_sso" ]]; then
    OIDC_START_HDR="${TMP_DIR}/oidc_start_headers.txt"
    OIDC_START_CODE="$(curl -sS -D "${OIDC_START_HDR}" -o "${TMP_DIR}/oidc_start_body.txt" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/auth/oidc/start")"
    if [[ "${OIDC_START_CODE}" != "302" && "${OIDC_START_CODE}" != "400" && "${OIDC_START_CODE}" != "502" && "${OIDC_START_CODE}" != "503" ]]; then
      fail "Gate 1 failed: expected HTTP 302 (IdP redirect) or 400/502/503 (unconfigured/unreachable IdP) on /api/v1/auth/oidc/start, got HTTP ${OIDC_START_CODE}: $(head -c 200 "${TMP_DIR}/oidc_start_body.txt")"
    fi
    OIDC_REG_CODE="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 20 \
      -X POST "${CONTROL_PLANE_URL}/api/v1/auth/register" \
      -H "Content-Type: application/json" \
      -d '{"email":"unauth-probe@example.org","displayName":"Probe","password":"ProbePassword123!","teamId":"team-platform"}')"
    [[ "${OIDC_REG_CODE}" == "403" ]] \
      || fail "Gate 1 failed: expected HTTP 403 on public POST /api/v1/auth/register in oidc_sso mode, got HTTP ${OIDC_REG_CODE}!"
    info "OIDC SSO route check: /api/v1/auth/oidc/start -> HTTP ${OIDC_START_CODE}, /api/v1/auth/register -> HTTP 403 (disabled)"
  fi
  pass "Gate 1: ${AUTH_MODE} SPA (/ -> HTTP 200) & public /api/v1/ops/capabilities accessible; protected APIs strictly reject unauthenticated callers (HTTP 401)"
fi
echo ""

# ------------------------------------------------------------------------------
# Gate 2: Unauthenticated Gateway Inference Rejected with HTTP 401
# ------------------------------------------------------------------------------
echo "==> [Gate 2/8] Verifying unauthenticated Gateway inference returns HTTP 401..."
GW_UNAUTH_BODY="${TMP_DIR}/gw_unauth.txt"
GW_UNAUTH_CODE="$(curl -sS -o "${GW_UNAUTH_BODY}" -w "%{http_code}" --max-time 20 \
  -X POST "${GATEWAY_URL}/v1beta/models/${FLASH_MODEL}:generateContent" \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"role":"user","parts":[{"text":"PING"}]}]}')"
[[ "${GW_UNAUTH_CODE}" == "401" ]] \
  || fail "Gate 2 failed: expected HTTP 401 without LiteLLM virtual key on ${GATEWAY_URL}, got HTTP ${GW_UNAUTH_CODE}: $(head -c 250 "${GW_UNAUTH_BODY}")"
pass "Gate 2: Unauthenticated Gateway inference rejected with HTTP 401 (virtual key auth enforced)"
echo ""

# ------------------------------------------------------------------------------
# Multi-Mode Control Plane Auth Helpers (Never print tokens/passwords/cookies)
# ------------------------------------------------------------------------------
RESOLVED_CP_TOKEN=""
RESOLVED_CP_AUTH_METHOD=""
RESOLVED_HEALTH_PATH="/api/v1/health"
CP_AUTH_TRANSPORT="bearer"
LAST_PROBE_CODE="000"
HAS_DEV_SESSION="false"

# Admin Control Plane curl helper (Bearer via fd for IAP/OIDC tokens + optional IAP header, or cookie jar)
cp_curl() {
  if [[ "${CP_AUTH_TRANSPORT}" == "cookie" ]]; then
    curl -sS -b "${ADMIN_COOKIE_JAR}" -c "${ADMIN_COOKIE_JAR}" "$@"
  elif [[ -n "${IAP_USER_EMAIL}" ]]; then
    curl -sS -K <(
      printf 'header = "Authorization: Bearer %s"\n' "${RESOLVED_CP_TOKEN}"
      printf 'header = "X-Goog-Authenticated-User-Email: accounts.google.com:%s"\n' "${IAP_USER_EMAIL}"
    ) "$@"
  else
    curl -sS -K <(printf 'header = "Authorization: Bearer %s"\n' "${RESOLVED_CP_TOKEN}") "$@"
  fi
}

# Developer Control Plane curl helper (uses developer session cookie jar when present)
dev_curl() {
  if [[ "${HAS_DEV_SESSION}" == "true" ]]; then
    curl -sS -b "${DEV_COOKIE_JAR}" -c "${DEV_COOKIE_JAR}" "$@"
  else
    cp_curl "$@"
  fi
}

# Gateway curl helper (Virtual key via fd; never exposed in argv/ps)
gw_curl() {
  curl -sS -K <(printf 'header = "Authorization: Bearer %s"\n' "${VIRTUAL_KEY}") "$@"
}

probe_cp_token() {
  local label="$1"
  local candidate="$2"
  [[ -z "${candidate}" ]] && return 1
  local probe_out="${TMP_DIR}/probe_health.json"
  local code
  for hpath in "/api/v1/health" "/health" "/healthz"; do
    if [[ -n "${IAP_USER_EMAIL}" ]]; then
      code="$(curl -sS -o "${probe_out}" -w "%{http_code}" --max-time 15 \
        -K <(
          printf 'header = "Authorization: Bearer %s"\n' "${candidate}"
          printf 'header = "X-Goog-Authenticated-User-Email: accounts.google.com:%s"\n' "${IAP_USER_EMAIL}"
        ) \
        "${CONTROL_PLANE_URL}${hpath}" 2>/dev/null || echo "000")"
    else
      code="$(curl -sS -o "${probe_out}" -w "%{http_code}" --max-time 15 \
        -K <(printf 'header = "Authorization: Bearer %s"\n' "${candidate}") \
        "${CONTROL_PLANE_URL}${hpath}" 2>/dev/null || echo "000")"
    fi
    LAST_PROBE_CODE="${code}"
    if [[ "${code}" == "200" ]] && python3 - "${probe_out}" <<'PYEOF' >/dev/null 2>&1
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    d = json.load(fh)
assert isinstance(d, dict) and "dbDriver" in d
PYEOF
    then
      RESOLVED_CP_TOKEN="${candidate}"
      RESOLVED_CP_AUTH_METHOD="${label}"
      RESOLVED_HEALTH_PATH="${hpath}"
      return 0
    fi
    if [[ "${code}" == "302" || "${code}" == "401" || "${code}" == "403" ]]; then
      return 1
    fi
  done
  return 1
}

mint_signed_sa_jwt() {
  local target_sa="$1"
  local target_aud="$2"
  [[ -z "${target_sa}" || -z "${target_aud}" ]] && return 1
  command -v gcloud >/dev/null 2>&1 || return 1
  local claim_file="${TMP_DIR}/sa_jwt_claim.json"
  local jwt_file="${TMP_DIR}/sa_jwt.out"
  local now exp
  now="$(date +%s)"
  exp="$((now + 900))"
  cat <<EOF >"${claim_file}"
{"iss":"${target_sa}","sub":"${target_sa}","aud":"${target_aud}","iat":${now},"exp":${exp}}
EOF
  local proj_args=()
  [[ -n "${PROJECT_ID}" ]] && proj_args=(--project="${PROJECT_ID}")
  if gcloud iam service-accounts sign-jwt \
    --iam-account="${target_sa}" \
    "${proj_args[@]}" \
    "${claim_file}" "${jwt_file}" --quiet >/dev/null 2>&1 && [[ -s "${jwt_file}" ]]; then
    cat "${jwt_file}"
    rm -f "${claim_file}" "${jwt_file}"
    return 0
  fi
  rm -f "${claim_file}" "${jwt_file}"
  return 1
}

mint_impersonated_iap_oauth_token_py() {
  local target_sa="$1"
  local proj="$2"
  [[ -z "${target_sa}" ]] && return 1
  local sdk_root=""
  if command -v gcloud >/dev/null 2>&1; then
    sdk_root="$(gcloud info --format='value(installation.sdk_root)' 2>/dev/null || true)"
  fi
  python3 - "${target_sa}" "${proj}" "${sdk_root}" <<'PYEOF' 2>/dev/null || true
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

target_sa, project_id, sdk_root = sys.argv[1:4]
if sdk_root:
    tp = os.path.join(sdk_root, "lib", "third_party")
    if os.path.isdir(tp) and tp not in sys.path:
        sys.path.insert(0, tp)


def get_adc_token() -> str:
    try:
        import google.auth
        from google.auth.transport.requests import Request as GoogleAuthRequest

        creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
        if project_id and hasattr(creds, "with_quota_project"):
            creds = creds.with_quota_project(project_id)
        creds.refresh(GoogleAuthRequest())
        if creds.token:
            return str(creds.token)
    except Exception:
        pass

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
    return ""


adc_token = get_adc_token()
if not adc_token:
    sys.exit(1)

url = f"https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/{urllib.parse.quote(target_sa, safe='')}:generateAccessToken"
headers = {
    "Authorization": f"Bearer {adc_token}",
    "Content-Type": "application/json",
}
if project_id:
    headers["x-goog-user-project"] = project_id

payload = json.dumps(
    {
        "scope": ["openid", "https://www.googleapis.com/auth/userinfo.email"],
        "lifetime": "900s",
    }
).encode("utf-8")
req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
with urllib.request.urlopen(req, timeout=15) as resp:
    data = json.loads(resp.read().decode("utf-8"))
tok = data.get("accessToken") or ""
if tok:
    sys.stdout.write(tok)
PYEOF
}

resolve_cp_auth_gcp_identity() {
  local tok=""

  if [[ -n "${CP_AUTH_TOKEN}" ]]; then
    if probe_cp_token "explicit --cp-token" "${CP_AUTH_TOKEN}"; then
      return 0
    fi
    fail "Provided --cp-token was rejected by ${CONTROL_PLANE_URL}/api/v1/health (HTTP ${LAST_PROBE_CODE})."
  fi

  if command -v gcloud >/dev/null 2>&1; then
    if [[ -n "${IAP_AUDIENCE}" ]]; then
      if [[ -n "${IMPERSONATE_SA}" ]]; then
        tok="$(gcloud auth print-identity-token --impersonate-service-account="${IMPERSONATE_SA}" --audiences="${IAP_AUDIENCE}" --include-email --quiet 2>/dev/null || true)"
        if probe_cp_token "impersonated SA identity token (--iap-audience)" "${tok}"; then
          return 0
        fi
      fi
      tok="$(gcloud auth print-identity-token --audiences="${IAP_AUDIENCE}" --quiet 2>/dev/null || true)"
      if probe_cp_token "gcloud identity token (--iap-audience)" "${tok}"; then
        return 0
      fi
    fi

    if [[ -n "${PROJECT_ID}" ]]; then
      local prog_clients
      prog_clients="$(gcloud iap settings get \
        --project="${PROJECT_ID}" \
        --region="${REGION}" \
        --resource-type=cloud-run \
        --service="${CP_SERVICE_NAME}" \
        --format="value(accessSettings.oauthSettings.programmaticClients)" \
        --quiet 2>/dev/null || true)"
      if [[ -n "${prog_clients}" ]]; then
        local first_client="${prog_clients%%;*}"
        first_client="${first_client%%,*}"
        if [[ -n "${first_client}" && -n "${IMPERSONATE_SA}" ]]; then
          tok="$(gcloud auth print-identity-token --impersonate-service-account="${IMPERSONATE_SA}" --audiences="${first_client}" --include-email --quiet 2>/dev/null || true)"
          if probe_cp_token "impersonated SA identity token (IAP programmatic_client)" "${tok}"; then
            return 0
          fi
        fi
      fi
    fi

    if [[ -n "${IMPERSONATE_SA}" ]]; then
      for aud in "${CONTROL_PLANE_URL}/*" "${CP_LEGACY_URI:+${CP_LEGACY_URI}/*}"; do
        [[ -z "${aud}" ]] && continue
        tok="$(mint_signed_sa_jwt "${IMPERSONATE_SA}" "${aud}" || true)"
        if probe_cp_token "signed SA JWT (${IMPERSONATE_SA})" "${tok}"; then
          return 0
        fi
      done

      tok="$(mint_impersonated_iap_oauth_token_py "${IMPERSONATE_SA}" "${PROJECT_ID}")"
      if probe_cp_token "impersonated SA IAP OAuth token (${IMPERSONATE_SA})" "${tok}"; then
        return 0
      fi

      for aud in "${CONTROL_PLANE_URL}" "${CP_LEGACY_URI}"; do
        [[ -z "${aud}" ]] && continue
        tok="$(gcloud auth print-identity-token --impersonate-service-account="${IMPERSONATE_SA}" --audiences="${aud}" --include-email --quiet 2>/dev/null || true)"
        if probe_cp_token "impersonated SA OIDC identity token (${IMPERSONATE_SA})" "${tok}"; then
          return 0
        fi
      done
    fi

    tok="$(gcloud auth print-identity-token --quiet 2>/dev/null || true)"
    if probe_cp_token "active gcloud identity token" "${tok}"; then
      return 0
    fi
    tok="$(gcloud auth print-identity-token --audiences="${CONTROL_PLANE_URL}" --quiet 2>/dev/null || true)"
    if probe_cp_token "active gcloud identity token (URL audience)" "${tok}"; then
      return 0
    fi
  fi

  cat >&2 <<EOF
[FAIL] Gate 3 failed: Unable to authenticate programmatically to IAP-protected Control Plane (${CONTROL_PLANE_URL}/api/v1/health; last HTTP ${LAST_PROBE_CODE}).

Remediation options:
  1) Grant your caller roles/iam.serviceAccountTokenCreator on '${IMPERSONATE_SA:-agy-idp-sync-sa-<env>@<project>.iam.gserviceaccount.com}'
     and confirm that SA holds roles/iap.httpsResourceAccessor on '${CP_SERVICE_NAME}':
       bash scripts/verify_multi_device_gateway.sh --impersonate-service-account "${IMPERSONATE_SA:-<SA_EMAIL>}"
  2) Or pass an IAP programmatic client audience via --iap-audience <OAUTH_CLIENT_ID>
  3) Or supply a valid bearer token via --cp-token / CP_AUTH_TOKEN.
EOF
  exit 1
}

resolve_cp_auth_session_login() {
  require_cmd gcloud
  [[ -n "${PROJECT_ID}" ]] || fail "Gate 3 failed: --project is required in ${AUTH_MODE} mode to read Secret Manager secret '${ADMIN_PASSWORD_SECRET}'."
  [[ -n "${ADMIN_EMAIL}" ]] || fail "Gate 3 failed: --admin-email could not be resolved; pass --admin-email <EMAIL>."

  local admin_pw
  admin_pw="$(gcloud secrets versions access latest --secret="${ADMIN_PASSWORD_SECRET}" --project="${PROJECT_ID}" --quiet)" \
    || fail "Gate 3 failed: could not read bootstrap admin password from Secret Manager secret '${ADMIN_PASSWORD_SECRET}' in project '${PROJECT_ID}'."
  [[ -n "${admin_pw}" ]] || fail "Gate 3 failed: Secret Manager secret '${ADMIN_PASSWORD_SECRET}' is empty."

  local login_resp="${TMP_DIR}/admin_login.json"
  local login_code
  login_code="$(
    AGY_LOGIN_EMAIL="${ADMIN_EMAIL}" AGY_LOGIN_PW="${admin_pw}" python3 - <<'PYEOF' \
      | curl -sS -c "${ADMIN_COOKIE_JAR}" -o "${login_resp}" -w "%{http_code}" --max-time 20 \
        -X POST "${CONTROL_PLANE_URL}/api/v1/auth/login" \
        -H "Content-Type: application/json" \
        --data-binary @-
import json, os
print(json.dumps({"email": os.environ["AGY_LOGIN_EMAIL"], "password": os.environ["AGY_LOGIN_PW"]}))
PYEOF
  )"
  unset admin_pw

  if [[ "${login_code}" != "200" ]]; then
    local hint=""
    if [[ "${AUTH_MODE}" == "oidc_sso" ]]; then
      hint=" (If the Day-0 bootstrap admin password was already retired after onboarding, pass --cp-token <OIDC_BEARER_TOKEN> or run agy-bootstrap-reset-job-${ENV_NAME}.)"
    fi
    fail "Gate 3 failed: POST /api/v1/auth/login for '${ADMIN_EMAIL}' returned HTTP ${login_code}: $(head -c 250 "${login_resp}")${hint}"
  fi

  python3 - "${login_resp}" "${ADMIN_EMAIL}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    d = json.load(fh)
user = d.get("user") or {}
role = user.get("role")
if d.get("authenticated") is not True or role not in ("org_admin", "bu_admin"):
    sys.stderr.write(f"Expected authenticated org_admin/bu_admin session, got authenticated={d.get('authenticated')!r} role={role!r}\n")
    sys.exit(1)
print(f"  /api/v1/auth/login -> email={user.get('email')} role={role} onboardingCompleted={d.get('onboardingCompleted')}")
PYEOF

  grep -q "agy_session" "${ADMIN_COOKIE_JAR}" \
    || fail "Gate 3 failed: /api/v1/auth/login did not set 'agy_session' cookie!"

  CP_AUTH_TRANSPORT="cookie"
  RESOLVED_CP_AUTH_METHOD="${AUTH_MODE} session cookie (${ADMIN_EMAIL})"
  RESOLVED_HEALTH_PATH="/api/v1/health"
}

resolve_cp_auth() {
  if [[ "${AUTH_MODE}" == "gcp_identity" ]]; then
    CP_AUTH_TRANSPORT="bearer"
    resolve_cp_auth_gcp_identity
  elif [[ "${AUTH_MODE}" == "oidc_sso" ]]; then
    if [[ -n "${CP_AUTH_TOKEN}" ]]; then
      CP_AUTH_TRANSPORT="bearer"
      if probe_cp_token "explicit --cp-token (OIDC Bearer)" "${CP_AUTH_TOKEN}"; then
        return 0
      fi
      fail "Provided --cp-token was rejected by ${CONTROL_PLANE_URL}/api/v1/health (HTTP ${LAST_PROBE_CODE})."
    fi
    resolve_cp_auth_session_login
  else
    resolve_cp_auth_session_login
  fi
}

# ------------------------------------------------------------------------------
# Gate 3: Authenticated Health, Capabilities, Zero-Mock Hierarchy, Ops & MDM
# ------------------------------------------------------------------------------
echo "==> [Gate 3/8] Authenticating to Control Plane (${AUTH_MODE}) & verifying health, capabilities, zero-mock hierarchy, ops & MDM..."
resolve_cp_auth
info "Authenticated to Control Plane using: ${RESOLVED_CP_AUTH_METHOD} (credentials redacted; health path=${RESOLVED_HEALTH_PATH})"

HEALTHZ_BODY="${TMP_DIR}/healthz.json"
HEALTHZ_CODE="$(cp_curl -o "${HEALTHZ_BODY}" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}${RESOLVED_HEALTH_PATH}")"
[[ "${HEALTHZ_CODE}" == "200" ]] \
  || fail "Gate 3 failed: ${RESOLVED_HEALTH_PATH} returned HTTP ${HEALTHZ_CODE}: $(head -c 250 "${HEALTHZ_BODY}")"

python3 - "${HEALTHZ_BODY}" "${RESOLVED_HEALTH_PATH}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)
hpath = sys.argv[2]
db = data.get("dbDriver")
db_ok = data.get("dbConnected")
redis = data.get("redisMode")
redis_ok = data.get("redisConnected")
litellm = data.get("litellmMode")
print(f"  {hpath} -> status={data.get('status')} dbDriver={db} (dbConnected={db_ok}) redisMode={redis} (redisConnected={redis_ok}) litellmMode={litellm}")
errors = []
if db != "postgres" or db_ok is not True:
    errors.append(f"expected dbDriver=='postgres' and dbConnected==True, got dbDriver={db!r}, dbConnected={db_ok!r}")
if redis != "redis" or redis_ok is not True:
    errors.append(f"expected redisMode=='redis' and redisConnected==True, got redisMode={redis!r}, redisConnected={redis_ok!r}")
if litellm != "remote":
    errors.append(f"expected litellmMode=='remote', got {litellm!r}")
if errors:
    sys.stderr.write("Gate 3 health assertions failed: " + "; ".join(errors) + "\n")
    sys.exit(1)
PYEOF

CAPS_BODY="${TMP_DIR}/ops_capabilities.json"
CAPS_CODE="$(cp_curl -o "${CAPS_BODY}" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/ops/capabilities")"
[[ "${CAPS_CODE}" == "200" ]] \
  || fail "Gate 3 failed: GET /api/v1/ops/capabilities returned HTTP ${CAPS_CODE}: $(head -c 250 "${CAPS_BODY}")"

read -r SOC_VIEWER_ENABLED BILLING_EXPORT_CONFIGURED SELF_SERVE_INVITE_REQUIRED SELF_SERVE_FIRST_DOMAIN ALLOW_LOCAL_SELF_REG <<<"$(python3 - "${CAPS_BODY}" "${AUTH_MODE}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    cap = json.load(fh)
expected_auth = sys.argv[2]

def norm_auth_mode(mode):
    return "local_pilot" if mode == "self_serve" else mode

print(
    f"  /api/v1/ops/capabilities -> authMode={cap.get('authMode')} activeIdpProvider={cap.get('activeIdpProvider')} "
    f"seedMode={cap.get('seedMode')} onboardingCompleted={cap.get('onboardingCompleted')} "
    f"oidcSsoReady={cap.get('oidcSsoReady')} allowLocalSelfRegistration={cap.get('allowLocalSelfRegistration')} "
    f"enableGatewaySimulator={cap.get('enableGatewaySimulator')} telemetrySource={cap.get('telemetrySource')} "
    f"socViewerEnabled={cap.get('socViewerEnabled')} billingExportConfigured={cap.get('billingExportConfigured')}",
    file=sys.stderr,
)
errors = []
if norm_auth_mode(cap.get("authMode")) != norm_auth_mode(expected_auth):
    errors.append(f"expected authMode=={expected_auth!r}, got {cap.get('authMode')!r}")
if cap.get("seedMode") != "bootstrap":
    errors.append(f"expected seedMode=='bootstrap', got {cap.get('seedMode')!r}")
if cap.get("enableGatewaySimulator") is not False:
    errors.append(f"expected enableGatewaySimulator==False, got {cap.get('enableGatewaySimulator')!r}")
if cap.get("telemetrySource") != "bigquery":
    errors.append(f"expected telemetrySource=='bigquery', got {cap.get('telemetrySource')!r}")
if errors:
    sys.stderr.write("Gate 3 /api/v1/ops/capabilities assertions failed: " + "; ".join(errors) + "\n")
    sys.exit(1)
domains = cap.get("selfServeAllowedDomains") or []
first_domain = str(domains[0]).strip().lstrip("@") if domains else "-"
allow_self_reg = cap.get("allowLocalSelfRegistration")
if allow_self_reg is None:
    allow_self_reg = norm_auth_mode(expected_auth) == "local_pilot"
print(
    "true" if cap.get("socViewerEnabled") else "false",
    "true" if cap.get("billingExportConfigured") else "false",
    "true" if cap.get("selfServeInviteRequired") else "false",
    first_domain,
    "true" if allow_self_reg else "false",
)
PYEOF
)"

OPS_BODY="${TMP_DIR}/ops_settings.json"
OPS_CODE="$(cp_curl -o "${OPS_BODY}" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/ops/settings")"
[[ "${OPS_CODE}" == "200" ]] \
  || fail "Gate 3 failed: GET /api/v1/ops/settings returned HTTP ${OPS_CODE}: $(head -c 250 "${OPS_BODY}")"

python3 - "${OPS_BODY}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    ops = json.load(fh)
gw_host = str(ops.get("gatewayPublicHost") or "")
cp_host = str(ops.get("controlPlaneHost") or "")
print(f"  /api/v1/ops/settings -> gatewayPublicHost={gw_host} controlPlaneHost={cp_host}")
errors = []
if not gw_host.startswith("https://") or ".corp.internal" in gw_host:
    errors.append(f"gatewayPublicHost must be a real public HTTPS URL (not .corp.internal), got {gw_host!r}")
if not cp_host.startswith("https://") or ".corp.internal" in cp_host:
    errors.append(f"controlPlaneHost must be a real public HTTPS URL (not .corp.internal), got {cp_host!r}")
if errors:
    sys.stderr.write("Gate 3 /api/v1/ops/settings assertions failed: " + "; ".join(errors) + "\n")
    sys.exit(1)
PYEOF

MDM_BODY="${TMP_DIR}/mdm_phase1.json"
MDM_CODE="$(cp_curl -o "${MDM_BODY}" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/ops/mdm-config/phase1")"
[[ "${MDM_CODE}" == "200" ]] \
  || fail "Gate 3 failed: GET /api/v1/ops/mdm-config/phase1 returned HTTP ${MDM_CODE}: $(head -c 250 "${MDM_BODY}")"

python3 - "${MDM_BODY}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    mdm = json.load(fh)
gw_url = str(((mdm.get("gateway") or {}).get("url")) or "")
ca_cert = mdm.get("caCertPath")
models_cfg = mdm.get("models") or {}
default_model = str(models_cfg.get("defaultModelId") or "")
mdm_model_ids = [str(m.get("modelId") or "") for m in (models_cfg.get("list") or [])]
print(f"  /api/v1/ops/mdm-config/phase1 -> gateway.url={gw_url} caCertPath={ca_cert!r} defaultModelId={default_model} models={mdm_model_ids}")
errors = []
if not gw_url.startswith("https://") or ".corp.internal" in gw_url:
    errors.append(f"MDM gateway.url must be a public HTTPS URL (not .corp.internal), got {gw_url!r}")
if ".run.app" in gw_url and ca_cert:
    errors.append(f"MDM caCertPath must be omitted/empty for *.run.app public TLS, got {ca_cert!r}")
if default_model != "gemini-4-hydrogen":
    errors.append(f"MDM defaultModelId must be 'gemini-4-hydrogen', got {default_model!r}")
for mid in mdm_model_ids:
    if mid.startswith(("gemini-2.5-", "gemini-3.1-", "gemini-3.8-")):
        errors.append(f"MDM models.list contains deprecated legacy model '{mid}'")
if errors:
    sys.stderr.write("Gate 3 /api/v1/ops/mdm-config/phase1 assertions failed: " + "; ".join(errors) + "\n")
    sys.exit(1)
PYEOF

MODELS_CATALOG_BODY="${TMP_DIR}/models_catalog.json"
MODELS_CATALOG_CODE="$(cp_curl -o "${MODELS_CATALOG_BODY}" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/models")"
[[ "${MODELS_CATALOG_CODE}" == "200" ]] \
  || fail "Gate 3 failed: GET /api/v1/models returned HTTP ${MODELS_CATALOG_CODE}: $(head -c 250 "${MODELS_CATALOG_BODY}")"

python3 - "${MODELS_CATALOG_BODY}" <<'PYEOF'
import json, sys

with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)
models = data.get("models") if isinstance(data, dict) else data
if not isinstance(models, list):
    sys.stderr.write(f"Gate 3 failed: GET /api/v1/models did not return a list: {type(models)}\n")
    sys.exit(1)

expected_1p = {
    "gemini-4-hydrogen",
    "gemini-4-neon",
    "gemini-4-carbon",
    "gemini-4-argon",
}
expected_3p = {
    "claude-haiku-5-5",
    "claude-sonnet-5-5",
    "claude-opus-5-5",
    "claude-fable-5-2",
    "gpt-6.2-sol",
    "gpt-6.3-astra",
    "grok-4.7",
}
expected_all = expected_1p | expected_3p
forbidden_prefixes = ("gemini-2.5-", "gemini-3.1-", "gemini-3.8-")
forbidden_exact = {"gemini-3.8-flash", "gpt-6-2-astra"}

by_id = {}
errors = []
for entry in models:
    mid = str(entry.get("modelId") or "")
    if mid in by_id:
        errors.append(f"duplicate modelId '{mid}'")
    by_id[mid] = entry
    if mid.startswith(forbidden_prefixes) or mid in forbidden_exact:
        errors.append(f"deprecated legacy model present: '{mid}'")

actual_ids = set(by_id.keys())
if len(models) != 11 or actual_ids != expected_all:
    missing = sorted(expected_all - actual_ids)
    extra = sorted(actual_ids - expected_all)
    errors.append(
        f"expected exactly 11 latest models (4 Gemini 4 + 7 3P), got {len(models)} "
        f"(missing={missing}, extra={extra})"
    )

for g4_id in sorted(expected_1p):
    entry = by_id.get(g4_id)
    if entry and entry.get("enabled") is not True:
        errors.append(f"expected Gemini 4 model '{g4_id}' enabled=True, got {entry.get('enabled')!r}")

if errors:
    sys.stderr.write("Gate 3 /api/v1/models assertions failed: " + "; ".join(errors) + "\n")
    sys.exit(1)

enabled_count = sum(1 for m in models if m.get("enabled") is True)
print(
    f"  /api/v1/models -> verified 11 latest models (4 Gemini 4 enabled + 7 latest 3P models, "
    f"totalEnabled={enabled_count}, zero legacy gemini-2.5/3.1/3.8 rows)"
)
PYEOF

HIERARCHY_BODY="${TMP_DIR}/hierarchy.json"
HIERARCHY_CODE="$(cp_curl -o "${HIERARCHY_BODY}" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/hierarchy")"
[[ "${HIERARCHY_CODE}" == "200" ]] \
  || fail "Gate 3 failed: GET /api/v1/hierarchy returned HTTP ${HIERARCHY_CODE}: $(head -c 250 "${HIERARCHY_BODY}")"

read -r ORG_ID ORG_NAME ORG_LIMIT BU_ID TEAM_ID FALLBACK_USER_ID <<<"$(python3 - "${HIERARCHY_BODY}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    raw = fh.read()
lowered = raw.lower()
for forbidden in ("acme-fin.internal", "org-acme", "acme financial services"):
    if forbidden in lowered:
        sys.stderr.write(f"Gate 3 zero-mock assertion failed: found legacy mock marker '{forbidden}' in /api/v1/hierarchy!\n")
        sys.exit(1)
tree = json.loads(raw)
orgs = tree.get("organizations") or []
if not orgs:
    sys.stderr.write("Gate 3 failed: /api/v1/hierarchy returned zero organizations (expected starter bootstrap org)!\n")
    sys.exit(1)
org = orgs[0]
bus = org.get("businessUnits") or []
if not bus:
    sys.stderr.write("Gate 3 failed: starter organization has zero business units!\n")
    sys.exit(1)
bu = bus[0]
teams = bu.get("teams") or []
if not teams:
    sys.stderr.write("Gate 3 failed: starter business unit has zero teams!\n")
    sys.exit(1)
team = teams[0]
users = team.get("users") or []
fallback_uid = users[0].get("userId", "-") if users else "-"
org_limit = (org.get("policy") or {}).get("monthlyUsdLimit", 5000)
org_name = str(org.get("name", "Enterprise AI Platform")).replace(" ", "_")
print(f"  /api/v1/hierarchy -> zero acme-fin.internal rows; org={org.get('orgId')} bu={bu.get('buId')} team={team.get('teamId')}", file=sys.stderr)
print(org.get("orgId", ""), org_name, org_limit, bu.get("buId", ""), team.get("teamId", ""), fallback_uid)
PYEOF
)"
[[ "${FALLBACK_USER_ID}" == "-" ]] && FALLBACK_USER_ID=""
pass "Gate 3: Control Plane verified (postgres+redis+remote, seedMode=bootstrap, enableGatewaySimulator=false, telemetrySource=bigquery, 11 latest Gemini 4 + 3P models only, zero acme-fin.internal mock rows, zero-CA MDM)"
echo ""

# ------------------------------------------------------------------------------
# Gate 4: Reordered 4-Step Onboarding API Flow, Auth/RBAC Check & Virtual Key Mint
# ------------------------------------------------------------------------------
echo "==> [Gate 4/8] Running reordered 4-step Onboarding API flow (Step 1 IdP+Discover -> Step 2 Billing -> Step 3 Role Mapping -> Step 4 Sync+Complete), RBAC & key mint..."

# Helper to invoke onboarding step endpoints cleanly (tries POST, falls back to PUT on 404/405)
onboarding_step_request() {
  local path="$1"
  local payload="$2"
  local out_file="$3"
  local timeout_secs="${4:-25}"
  local code
  code="$(cp_curl -o "${out_file}" -w "%{http_code}" --max-time "${timeout_secs}" \
    -X POST "${CONTROL_PLANE_URL}${path}" \
    -H "Content-Type: application/json" \
    -d "${payload}")"
  if [[ "${code}" == "404" || "${code}" == "405" ]]; then
    code="$(cp_curl -o "${out_file}" -w "%{http_code}" --max-time "${timeout_secs}" \
      -X PUT "${CONTROL_PLANE_URL}${path}" \
      -H "Content-Type: application/json" \
      -d "${payload}")"
  fi
  printf '%s' "${code}"
}

ONB_STATUS_BODY="${TMP_DIR}/onboarding_status.json"
ONB_STATUS_CODE="$(cp_curl -o "${ONB_STATUS_BODY}" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/onboarding/status")"
[[ "${ONB_STATUS_CODE}" == "200" ]] \
  || fail "Gate 4 failed: GET /api/v1/onboarding/status returned HTTP ${ONB_STATUS_CODE}: $(head -c 250 "${ONB_STATUS_BODY}")"

read -r ONB_INITIAL_COMPLETED ONB_ACTIVE_PROVIDER ONB_UNMAPPED_POLICY ONB_DEFAULT_TEAM_ID <<<"$(python3 - "${ONB_STATUS_BODY}" "${TEAM_ID}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    d = json.load(fh)
idp = d.get("idpConfig") or {}
provider = idp.get("activeProvider") or "gcp_cloud_identity"
unmapped = idp.get("unmappedUserPolicy") or "deny"
default_team = idp.get("defaultTeamId") or sys.argv[2]
roles = d.get("rolePermissionsMatrix") or []
print(
    f"  /api/v1/onboarding/status -> completed={d.get('completed')} activeProvider={provider} "
    f"unmappedUserPolicy={unmapped} gcpCustomerId={idp.get('gcpCustomerId') or '<unset>'} roleMatrixEntries={len(roles)}",
    file=sys.stderr,
)
print(
    "true" if d.get("completed") else "false",
    provider,
    unmapped,
    default_team,
)
PYEOF
)"

# Step 1a: Live IdP discovery & group discovery test (/api/v1/onboarding/test-idp)
ONB_TEST_IDP_PAYLOAD="$(python3 - "${ONB_STATUS_BODY}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    d = json.load(fh)
idp = d.get("idpConfig") or {}
payload = {"provider": idp.get("activeProvider") or "gcp_cloud_identity"}
for field in ("gcpCustomerId", "gcpDomain", "gcpClientId", "entraTenantId", "entraClientId", "entraIssuerUrl", "oidcIssuerUrl", "oidcClientId"):
    val = idp.get(field)
    if isinstance(val, str) and val.strip():
        payload[field] = val.strip()
print(json.dumps(payload))
PYEOF
)"
ONB_TEST_IDP_BODY="${TMP_DIR}/onb_test_idp.json"
ONB_TEST_IDP_CODE="$(onboarding_step_request "/api/v1/onboarding/test-idp" "${ONB_TEST_IDP_PAYLOAD}" "${ONB_TEST_IDP_BODY}" 30)"
if [[ "${ONB_TEST_IDP_CODE}" == "200" ]]; then
  python3 - "${ONB_TEST_IDP_BODY}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    r = json.load(fh)
groups = r.get("discoveredGroups") or r.get("groups") or []
sync_mode = r.get("directorySyncMode") or r.get("syncMode") or "n/a"
print(
    f"  Step 1a (/api/v1/onboarding/test-idp) -> ok={r.get('ok')} provider={r.get('provider')} "
    f"directorySyncMode={sync_mode} discoveredGroups={len(groups)} message={str(r.get('message', ''))[:140]}"
)
detail_msg = r.get("warning") or r.get("directorySyncMessage")
if detail_msg:
    print(f"    directorySyncMessage: {str(detail_msg)[:220]}")
PYEOF
elif [[ "${ONB_TEST_IDP_CODE}" == "400" ]] && grep -q "INVALID_ISSUER_URL" "${ONB_TEST_IDP_BODY}"; then
  info "Step 1a (/api/v1/onboarding/test-idp) returned HTTP 400 INVALID_ISSUER_URL (expected before customer OIDC issuer is entered in wizard)"
else
  fail "Gate 4 failed: Onboarding Step 1a (/api/v1/onboarding/test-idp) returned HTTP ${ONB_TEST_IDP_CODE}: $(head -c 250 "${ONB_TEST_IDP_BODY}")"
fi

# Step 1b: Save IdP configuration (idempotently preserves activeProvider & existing settings)
ONB_STEP1_CODE="$(onboarding_step_request "/api/v1/onboarding/idp" "{\"activeProvider\":\"${ONB_ACTIVE_PROVIDER}\"}" "${TMP_DIR}/onb_step1.json")"
[[ "${ONB_STEP1_CODE}" == "200" || "${ONB_STEP1_CODE}" == "201" ]] \
  || fail "Gate 4 failed: Onboarding Step 1b (/api/v1/onboarding/idp) returned HTTP ${ONB_STEP1_CODE}: $(head -c 250 "${TMP_DIR}/onb_step1.json")"

# Step 2: Organization, Teams & Billing Guardrails (preserves existing orgId & monthlyUsdLimit)
ONB_STEP2_PAYLOAD="$(python3 - "${ORG_ID}" "${ORG_LIMIT}" <<'PYEOF'
import json, sys
print(json.dumps({"orgId": sys.argv[1], "orgMonthlyUsdLimit": float(sys.argv[2])}))
PYEOF
)"
ONB_STEP2_CODE="$(onboarding_step_request "/api/v1/onboarding/billing" "${ONB_STEP2_PAYLOAD}" "${TMP_DIR}/onb_step2.json")"
[[ "${ONB_STEP2_CODE}" == "200" || "${ONB_STEP2_CODE}" == "201" ]] \
  || fail "Gate 4 failed: Onboarding Step 2 (/api/v1/onboarding/billing) returned HTTP ${ONB_STEP2_CODE}: $(head -c 250 "${TMP_DIR}/onb_step2.json")"

# Step 3: Role Auth, IdP Group Mappings & Unmapped User Policy (non-destructive replaceExisting=false)
ONB_STEP3_PAYLOAD="$(python3 - "${ONB_UNMAPPED_POLICY}" "${ONB_DEFAULT_TEAM_ID}" <<'PYEOF'
import json, sys
print(json.dumps({
    "replaceExisting": False,
    "mappings": [],
    "unmappedUserPolicy": sys.argv[1],
    "defaultTeamId": sys.argv[2],
}))
PYEOF
)"
ONB_STEP3_CODE="$(onboarding_step_request "/api/v1/onboarding/role-mappings" "${ONB_STEP3_PAYLOAD}" "${TMP_DIR}/onb_step3.json")"
[[ "${ONB_STEP3_CODE}" == "200" || "${ONB_STEP3_CODE}" == "201" ]] \
  || fail "Gate 4 failed: Onboarding Step 3 (/api/v1/onboarding/role-mappings) returned HTTP ${ONB_STEP3_CODE}: $(head -c 250 "${TMP_DIR}/onb_step3.json")"

# Step 4a: Live IdP Directory Sync (/api/v1/onboarding/sync-idp-users)
ONB_SYNC_BODY="${TMP_DIR}/onb_sync_idp.json"
ONB_SYNC_CODE="$(onboarding_step_request "/api/v1/onboarding/sync-idp-users" '{}' "${ONB_SYNC_BODY}" 45)"
[[ "${ONB_SYNC_CODE}" == "200" || "${ONB_SYNC_CODE}" == "201" ]] \
  || fail "Gate 4 failed: Onboarding Step 4a (/api/v1/onboarding/sync-idp-users) returned HTTP ${ONB_SYNC_CODE}: $(head -c 250 "${ONB_SYNC_BODY}")"

python3 - "${ONB_SYNC_BODY}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    d = json.load(fh)
res = d.get("syncResult") if isinstance(d.get("syncResult"), dict) else d
print(
    f"  Step 4a (/api/v1/onboarding/sync-idp-users) -> syncMode={res.get('syncMode', 'n/a')} "
    f"groupsDiscovered={res.get('groupsDiscovered', 0)} usersCreated={res.get('usersCreated', 0)} "
    f"usersUpdated={res.get('usersUpdated', 0)} keysRevoked={res.get('keysRevoked', 0)}"
)
if res.get("warning"):
    print(f"    warning: {str(res.get('warning'))[:200]}")
PYEOF

# Step 4b: Complete Onboarding (preserve bootstrap admin secret for repeatable automated E2E runs)
ONB_COMPLETE_BODY="${TMP_DIR}/onb_complete.json"
ONB_COMPLETE_CODE="$(onboarding_step_request "/api/v1/onboarding/complete" '{"retireBootstrapAdmin":false}' "${ONB_COMPLETE_BODY}")"
[[ "${ONB_COMPLETE_CODE}" == "200" || "${ONB_COMPLETE_CODE}" == "201" ]] \
  || fail "Gate 4 failed: Onboarding Step 4b (/api/v1/onboarding/complete) returned HTTP ${ONB_COMPLETE_CODE}: $(head -c 250 "${ONB_COMPLETE_BODY}")"

python3 - "${ONB_COMPLETE_BODY}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    d = json.load(fh)
state = d.get("onboardingState") or d
if state.get("completed") is not True:
    sys.stderr.write(f"Gate 4 failed: /api/v1/onboarding/complete did not mark completed=true: {d!r}\n")
    sys.exit(1)
PYEOF

info "Onboarding API reordered 4-step flow passed (Step 1 test-idp=${ONB_TEST_IDP_CODE} + idp=${ONB_STEP1_CODE} -> Step 2 billing=${ONB_STEP2_CODE} -> Step 3 role-mappings+unmappedUserPolicy=${ONB_STEP3_CODE} -> Step 4 sync-idp-users=${ONB_SYNC_CODE} + complete=${ONB_COMPLETE_CODE})"

RUN_TS="$(date +%s)"
if [[ -n "${SELF_SERVE_FIRST_DOMAIN}" && "${SELF_SERVE_FIRST_DOMAIN}" != "-" ]]; then
  E2E_EMAIL_DOMAIN="${SELF_SERVE_FIRST_DOMAIN}"
elif [[ "${ADMIN_EMAIL}" == *"@"* ]]; then
  E2E_EMAIL_DOMAIN="${ADMIN_EMAIL#*@}"
else
  E2E_EMAIL_DOMAIN="example.org"
fi
TEST_EMAIL="e2e-dev-${RUN_TS}@${E2E_EMAIL_DOMAIN}"

if [[ "${IS_LOCAL_MODE}" == "true" ]]; then
  # Public team list for local self-registration form (zero cookies, zero emails/spend leaked)
  TEAMS_BODY="${TMP_DIR}/auth_teams.json"
  TEAMS_CODE="$(curl -sS -o "${TEAMS_BODY}" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/auth/teams")"
  [[ "${TEAMS_CODE}" == "200" ]] \
    || fail "Gate 4 failed: public GET /api/v1/auth/teams returned HTTP ${TEAMS_CODE}: $(head -c 250 "${TEAMS_BODY}")"

  REG_TEAM_ID="$(python3 - "${TEAMS_BODY}" "${TEAM_ID}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    raw = fh.read()
if "acme-fin.internal" in raw.lower():
    sys.stderr.write("Gate 4 failed: /api/v1/auth/teams leaked acme-fin.internal!\n")
    sys.exit(1)
data = json.loads(raw)
teams = data.get("teams") if isinstance(data, dict) else data
if not isinstance(teams, list) or not teams:
    sys.stderr.write(f"Gate 4 failed: /api/v1/auth/teams returned empty teams list: {raw[:200]}\n")
    sys.exit(1)
print(f"  /api/v1/auth/teams -> {len(teams)} active starter team(s) available", file=sys.stderr)
print(teams[0].get("teamId") or sys.argv[2])
PYEOF
)"

  DEV_TEMP_PW="$(openssl rand -base64 18 | tr -d '\n' | tr '+/' '-_')"
  INVITE_CODE_VAL=""
  if [[ "${SELF_SERVE_INVITE_REQUIRED}" == "true" ]]; then
    require_cmd gcloud
    [[ -n "${PROJECT_ID}" ]] || fail "Gate 4 failed: --project is required to fetch invite code secret '${INVITE_CODE_SECRET}'."
    INVITE_CODE_VAL="$(gcloud secrets versions access latest --secret="${INVITE_CODE_SECRET}" --project="${PROJECT_ID}" --quiet)" \
      || fail "Gate 4 failed: could not read invite code secret '${INVITE_CODE_SECRET}' from Secret Manager."
  fi

  if [[ "${ALLOW_LOCAL_SELF_REG}" == "true" ]]; then
    REG_RESP="${TMP_DIR}/dev_register.json"
    REG_CODE="$(
      AGY_REG_EMAIL="${TEST_EMAIL}" \
      AGY_REG_PW="${DEV_TEMP_PW}" \
      AGY_REG_TEAM="${REG_TEAM_ID}" \
      AGY_REG_INVITE="${INVITE_CODE_VAL}" \
      python3 - <<'PYEOF' \
        | curl -sS -c "${DEV_COOKIE_JAR}" -o "${REG_RESP}" -w "%{http_code}" --max-time 20 \
          -X POST "${CONTROL_PLANE_URL}/api/v1/auth/register" \
          -H "Content-Type: application/json" \
          --data-binary @-
import json, os
payload = {
    "email": os.environ["AGY_REG_EMAIL"],
    "displayName": "Multi-Device E2E Developer",
    "password": os.environ["AGY_REG_PW"],
    "teamId": os.environ["AGY_REG_TEAM"],
}
invite = os.environ.get("AGY_REG_INVITE", "").strip()
if invite:
    payload["inviteCode"] = invite
print(json.dumps(payload))
PYEOF
    )"
    [[ "${REG_CODE}" == "201" || "${REG_CODE}" == "200" ]] \
      || fail "Gate 4 failed: POST /api/v1/auth/register returned HTTP ${REG_CODE}: $(head -c 250 "${REG_RESP}")"

    TEST_USER_ID="$(python3 - "${REG_RESP}" "${TEST_EMAIL}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    d = json.load(fh)
user = d.get("user") or {}
if d.get("authenticated") is not True or user.get("role") != "developer" or (user.get("email") or "").lower() != sys.argv[2].lower():
    sys.stderr.write(f"Gate 4 register assertion failed: {d!r}\n")
    sys.exit(1)
uid = user.get("userId") or ""
if not uid:
    sys.stderr.write("Gate 4 register response missing user.userId\n")
    sys.exit(1)
print(uid)
PYEOF
)"
    HAS_DEV_SESSION="true"
    info "Registered isolated local developer ${TEST_EMAIL} (${TEST_USER_ID}, role=developer)"
  else
    # Self-registration is disabled by admin policy: confirm /api/v1/auth/register returns 403,
    # then provision the E2E developer via admin /api/v1/onboarding/users and sign in to test RBAC.
    LOCKED_REG_CODE="$(
      AGY_REG_EMAIL="${TEST_EMAIL}" AGY_REG_PW="${DEV_TEMP_PW}" AGY_REG_TEAM="${REG_TEAM_ID}" python3 - <<'PYEOF' \
        | curl -sS -o /dev/null -w "%{http_code}" --max-time 20 \
          -X POST "${CONTROL_PLANE_URL}/api/v1/auth/register" \
          -H "Content-Type: application/json" \
          --data-binary @-
import json, os
print(json.dumps({
    "email": os.environ["AGY_REG_EMAIL"],
    "displayName": "Multi-Device E2E Developer",
    "password": os.environ["AGY_REG_PW"],
    "teamId": os.environ["AGY_REG_TEAM"],
}))
PYEOF
    )"
    [[ "${LOCKED_REG_CODE}" == "403" ]] \
      || fail "Gate 4 failed: expected HTTP 403 on /api/v1/auth/register when allowLocalSelfRegistration=false, got HTTP ${LOCKED_REG_CODE}"

    PROV_DEV_RESP="${TMP_DIR}/prov_dev.json"
    PROV_DEV_CODE="$(
      AGY_REG_EMAIL="${TEST_EMAIL}" AGY_REG_PW="${DEV_TEMP_PW}" AGY_REG_TEAM="${REG_TEAM_ID}" python3 - <<'PYEOF' \
        | cp_curl -o "${PROV_DEV_RESP}" -w "%{http_code}" --max-time 20 \
          -X POST "${CONTROL_PLANE_URL}/api/v1/onboarding/users" \
          -H "Content-Type: application/json" \
          --data-binary @-
import json, os
print(json.dumps({
    "users": [{
        "email": os.environ["AGY_REG_EMAIL"],
        "displayName": "Multi-Device E2E Developer",
        "teamId": os.environ["AGY_REG_TEAM"],
        "role": "developer",
        "monthlyUsdLimit": 50,
        "dailyUsdLimit": 10,
        "tempPassword": os.environ["AGY_REG_PW"],
    }]
}))
PYEOF
    )"
    [[ "${PROV_DEV_CODE}" == "200" || "${PROV_DEV_CODE}" == "201" ]] \
      || fail "Gate 4 failed: admin POST /api/v1/onboarding/users returned HTTP ${PROV_DEV_CODE}: $(head -c 250 "${PROV_DEV_RESP}")"

    DEV_LOGIN_RESP="${TMP_DIR}/dev_login.json"
    DEV_LOGIN_CODE="$(
      AGY_REG_EMAIL="${TEST_EMAIL}" AGY_REG_PW="${DEV_TEMP_PW}" python3 - <<'PYEOF' \
        | curl -sS -c "${DEV_COOKIE_JAR}" -o "${DEV_LOGIN_RESP}" -w "%{http_code}" --max-time 20 \
          -X POST "${CONTROL_PLANE_URL}/api/v1/auth/login" \
          -H "Content-Type: application/json" \
          --data-binary @-
import json, os
print(json.dumps({"email": os.environ["AGY_REG_EMAIL"], "password": os.environ["AGY_REG_PW"]}))
PYEOF
    )"
    [[ "${DEV_LOGIN_CODE}" == "200" ]] \
      || fail "Gate 4 failed: developer POST /api/v1/auth/login returned HTTP ${DEV_LOGIN_CODE}: $(head -c 250 "${DEV_LOGIN_RESP}")"

    TEST_USER_ID="$(python3 - "${DEV_LOGIN_RESP}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    d = json.load(fh)
uid = ((d.get("user") or {}).get("userId")) or ""
if not uid:
    sys.exit(1)
print(uid)
PYEOF
)"
    HAS_DEV_SESSION="true"
    info "Confirmed self-registration locked (HTTP 403); admin-provisioned developer ${TEST_EMAIL} (${TEST_USER_ID}) signed in"
  fi
  unset DEV_TEMP_PW INVITE_CODE_VAL

  # Developer whoami & portal/me verification
  DEV_WHOAMI_BODY="${TMP_DIR}/dev_whoami.json"
  DEV_WHOAMI_CODE="$(dev_curl -o "${DEV_WHOAMI_BODY}" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/portal/whoami")"
  [[ "${DEV_WHOAMI_CODE}" == "200" ]] \
    || fail "Gate 4 failed: developer GET /api/v1/portal/whoami returned HTTP ${DEV_WHOAMI_CODE}"
  python3 - "${DEV_WHOAMI_BODY}" "${TEST_EMAIL}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    w = json.load(fh)
if w.get("authenticated") is not True or w.get("authSource") != "session" or (w.get("email") or "").lower() != sys.argv[2].lower():
    sys.stderr.write(f"Gate 4 developer whoami assertion failed: {w!r}\n")
    sys.exit(1)
PYEOF

  # RBAC check: developer MUST receive HTTP 403 on /api/v1/logs/soc and admin mutations
  DEV_SOC_CODE="$(dev_curl -o "${TMP_DIR}/dev_soc_403.json" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/logs/soc")"
  [[ "${DEV_SOC_CODE}" == "403" ]] \
    || fail "Gate 4 RBAC failed: expected developer HTTP 403 on GET /api/v1/logs/soc, got HTTP ${DEV_SOC_CODE}: $(head -c 200 "${TMP_DIR}/dev_soc_403.json")"

  DEV_ADMIN_MUT_CODE="$(dev_curl -o "${TMP_DIR}/dev_org_403.json" -w "%{http_code}" --max-time 20 \
    -X POST "${CONTROL_PLANE_URL}/api/v1/hierarchy/orgs" \
    -H "Content-Type: application/json" \
    -d '{"name":"Unauthorized Org"}')"
  [[ "${DEV_ADMIN_MUT_CODE}" == "403" ]] \
    || fail "Gate 4 RBAC failed: expected developer HTTP 403 on POST /api/v1/hierarchy/orgs, got HTTP ${DEV_ADMIN_MUT_CODE}"

  if [[ "${SOC_VIEWER_ENABLED}" == "true" ]]; then
    ADMIN_SOC_CODE="$(cp_curl -o "${TMP_DIR}/admin_soc_check.json" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/logs/soc?limit=5")"
    [[ "${ADMIN_SOC_CODE}" == "200" ]] \
      || fail "Gate 4 RBAC failed: expected org_admin HTTP 200 on GET /api/v1/logs/soc, got HTTP ${ADMIN_SOC_CODE}: $(head -c 200 "${TMP_DIR}/admin_soc_check.json")"
  fi
  info "RBAC enforced: developer received HTTP 403 on /api/v1/logs/soc & /api/v1/hierarchy/orgs; org_admin authorized"
elif [[ "${AUTH_MODE}" == "oidc_sso" ]]; then
  WHOAMI_BODY="${TMP_DIR}/portal_whoami.json"
  WHOAMI_CODE="$(cp_curl -o "${WHOAMI_BODY}" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/portal/whoami")"
  [[ "${WHOAMI_CODE}" == "200" ]] \
    || fail "Gate 4 failed: GET /api/v1/portal/whoami returned HTTP ${WHOAMI_CODE}: $(head -c 250 "${WHOAMI_BODY}")"

  python3 - "${WHOAMI_BODY}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    w = json.load(fh)
print(f"  /api/v1/portal/whoami -> authenticated={w.get('authenticated')} authSource={w.get('authSource')} email={w.get('email')}")
if w.get("authenticated") is not True or w.get("authSource") not in ("session", "oidc", "iap") or not w.get("email"):
    sys.stderr.write(f"Gate 4 oidc_sso /api/v1/portal/whoami assertion failed: {w!r}\n")
    sys.exit(1)
PYEOF

  if [[ "${SOC_VIEWER_ENABLED}" == "true" ]]; then
    ADMIN_SOC_CODE="$(cp_curl -o "${TMP_DIR}/admin_soc_check.json" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/logs/soc?limit=5")"
    [[ "${ADMIN_SOC_CODE}" == "200" ]] \
      || fail "Gate 4 failed: expected admin HTTP 200 on GET /api/v1/logs/soc, got HTTP ${ADMIN_SOC_CODE}"
  fi

  CREATE_USER_PAYLOAD="$(python3 - "${TEST_EMAIL}" "${ORG_ID}" "${BU_ID}" "${TEAM_ID}" "${ONB_ACTIVE_PROVIDER}" <<'PYEOF'
import json, sys
print(json.dumps({
    "email": sys.argv[1],
    "displayName": "Multi-Device E2E Verifier",
    "orgId": sys.argv[2],
    "buId": sys.argv[3],
    "teamId": sys.argv[4],
    "role": "developer",
    "status": "active",
    "idpProvider": sys.argv[5],
    "monthlyUsdLimit": 50,
    "dailyUsdLimit": 10,
}))
PYEOF
)"

  USER_RESP="${TMP_DIR}/create_user.json"
  USER_CODE="$(cp_curl -o "${USER_RESP}" -w "%{http_code}" --max-time 20 \
    -X POST "${CONTROL_PLANE_URL}/api/v1/hierarchy/users" \
    -H "Content-Type: application/json" \
    -d "${CREATE_USER_PAYLOAD}")"

  if [[ "${USER_CODE}" == "201" || "${USER_CODE}" == "200" ]]; then
    TEST_USER_ID="$(python3 - "${USER_RESP}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    d = json.load(fh)
print((d.get("user") or d).get("userId", ""))
PYEOF
)"
    info "Created isolated zero-spend E2E user ${TEST_EMAIL} (${TEST_USER_ID})"
  else
    [[ -n "${FALLBACK_USER_ID}" ]] || fail "Gate 4 failed: could not create E2E user (HTTP ${USER_CODE}) and no fallback user found."
    TEST_USER_ID="${FALLBACK_USER_ID}"
    info "Using existing hierarchy user (${TEST_USER_ID}) for key issuance"
  fi
else
  # gcp_identity (Cloud Run IAP) whoami + anti-spoofing idempotent self-enroll
  WHOAMI_BODY="${TMP_DIR}/portal_whoami.json"
  WHOAMI_CODE="$(cp_curl -o "${WHOAMI_BODY}" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/portal/whoami")"
  [[ "${WHOAMI_CODE}" == "200" ]] \
    || fail "Gate 4 failed: GET /api/v1/portal/whoami returned HTTP ${WHOAMI_CODE}: $(head -c 250 "${WHOAMI_BODY}")"

  WHOAMI_EMAIL="$(python3 - "${WHOAMI_BODY}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    w = json.load(fh)
print(f"  /api/v1/portal/whoami -> authenticated={w.get('authenticated')} authSource={w.get('authSource')} email={w.get('email')} defaultTeamId={w.get('defaultTeamId')}", file=sys.stderr)
if w.get("authenticated") is not True or w.get("authSource") not in ("iap", "oidc") or not w.get("email") or not w.get("defaultTeamId"):
    sys.stderr.write("Gate 4 /api/v1/portal/whoami assertions failed!\n")
    sys.exit(1)
print(w["email"])
PYEOF
)"

  ENROLL_BODY="${TMP_DIR}/portal_self_enroll.json"
  ENROLL_CODE="$(cp_curl -o "${ENROLL_BODY}" -w "%{http_code}" --max-time 20 \
    -X POST "${CONTROL_PLANE_URL}/api/v1/portal/self-enroll" \
    -H "Content-Type: application/json" \
    -d '{"email":"spoofed.attempt@evil.invalid"}')"
  if [[ "${ENROLL_CODE}" == "403" ]] && grep -q "UNMAPPED_IDP_GROUP" "${ENROLL_BODY}"; then
    info "Verified /api/v1/portal/self-enroll enforced strict unmappedUserPolicy=deny (HTTP 403 UNMAPPED_IDP_GROUP)"
  else
    [[ "${ENROLL_CODE}" == "200" || "${ENROLL_CODE}" == "201" ]] \
      || fail "Gate 4 failed: POST /api/v1/portal/self-enroll returned HTTP ${ENROLL_CODE}: $(head -c 250 "${ENROLL_BODY}")"

    ENROLL_REPEAT_BODY="${TMP_DIR}/portal_self_enroll_repeat.json"
    ENROLL_REPEAT_CODE="$(cp_curl -o "${ENROLL_REPEAT_BODY}" -w "%{http_code}" --max-time 20 \
      -X POST "${CONTROL_PLANE_URL}/api/v1/portal/self-enroll" \
      -H "Content-Type: application/json" \
      -d '{}')"
    [[ "${ENROLL_REPEAT_CODE}" == "200" ]] \
      || fail "Gate 4 failed: idempotent POST /api/v1/portal/self-enroll repeat returned HTTP ${ENROLL_REPEAT_CODE}"

    python3 - "${ENROLL_BODY}" "${ENROLL_REPEAT_BODY}" "${WHOAMI_EMAIL}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    first = json.load(fh)
with open(sys.argv[2], "r", encoding="utf-8") as fh:
    second = json.load(fh)
expected_email = sys.argv[3].lower()
u1 = first.get("user") or {}
u2 = second.get("user") or {}
p1 = first.get("policy") or {}
print(f"  /api/v1/portal/self-enroll -> userId={u1.get('userId')} email={u1.get('email')} created={first.get('created')} repeatCreated={second.get('created')} monthlyUsdLimit={p1.get('monthlyUsdLimit')}")
errors = []
if (u1.get("email") or "").lower() != expected_email:
    errors.append(f"self-enroll must bind strictly to IAP email {expected_email!r}, got {u1.get('email')!r}")
if u1.get("userId") != u2.get("userId") or second.get("created") is not False:
    errors.append("self-enroll repeat call was not idempotent")
if not p1 or float(p1.get("monthlyUsdLimit") or 0) <= 0:
    errors.append(f"self-enroll missing positive monthlyUsdLimit policy: {p1!r}")
if errors:
    sys.stderr.write("Gate 4 /api/v1/portal/self-enroll assertions failed: " + "; ".join(errors) + "\n")
    sys.exit(1)
PYEOF
  fi

  if [[ "${SOC_VIEWER_ENABLED}" == "true" ]]; then
    ADMIN_SOC_CODE="$(cp_curl -o "${TMP_DIR}/admin_soc_check.json" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/logs/soc?limit=5")"
    [[ "${ADMIN_SOC_CODE}" == "200" ]] \
      || fail "Gate 4 failed: expected admin HTTP 200 on GET /api/v1/logs/soc, got HTTP ${ADMIN_SOC_CODE}"
  fi

  CREATE_USER_PAYLOAD="$(python3 - "${TEST_EMAIL}" "${ORG_ID}" "${BU_ID}" "${TEAM_ID}" <<'PYEOF'
import json, sys
print(json.dumps({
    "email": sys.argv[1],
    "displayName": "Multi-Device E2E Verifier",
    "orgId": sys.argv[2],
    "buId": sys.argv[3],
    "teamId": sys.argv[4],
    "role": "developer",
    "status": "active",
    "idpProvider": "gcp_cloud_identity",
    "monthlyUsdLimit": 50,
    "dailyUsdLimit": 10,
}))
PYEOF
)"

  USER_RESP="${TMP_DIR}/create_user.json"
  USER_CODE="$(cp_curl -o "${USER_RESP}" -w "%{http_code}" --max-time 20 \
    -X POST "${CONTROL_PLANE_URL}/api/v1/hierarchy/users" \
    -H "Content-Type: application/json" \
    -d "${CREATE_USER_PAYLOAD}")"

  if [[ "${USER_CODE}" == "201" || "${USER_CODE}" == "200" ]]; then
    TEST_USER_ID="$(python3 - "${USER_RESP}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    d = json.load(fh)
print((d.get("user") or d).get("userId", ""))
PYEOF
)"
    info "Created isolated zero-spend E2E user ${TEST_EMAIL} (${TEST_USER_ID})"
  else
    [[ -n "${FALLBACK_USER_ID}" ]] || fail "Gate 4 failed: could not create E2E user (HTTP ${USER_CODE}) and no fallback user found."
    TEST_USER_ID="${FALLBACK_USER_ID}"
    info "Using existing hierarchy user (${TEST_USER_ID}) for key issuance"
  fi
fi

MINT_PAYLOAD="$(python3 - "${TEST_USER_ID}" "${RUN_TS}" <<'PYEOF'
import json, sys
print(json.dumps({
    "userId": sys.argv[1],
    "alias": f"multi-device-e2e-{sys.argv[2]}",
    "durationDays": 1,
}))
PYEOF
)"

KEY_RESP="${TMP_DIR}/mint_key.json"
KEY_CODE="$(dev_curl -o "${KEY_RESP}" -w "%{http_code}" --max-time 25 \
  -X POST "${CONTROL_PLANE_URL}/api/v1/portal/keys/issue" \
  -H "Content-Type: application/json" \
  -d "${MINT_PAYLOAD}")"

[[ "${KEY_CODE}" == "201" || "${KEY_CODE}" == "200" ]] \
  || fail "Gate 4 failed: POST /api/v1/portal/keys/issue returned HTTP ${KEY_CODE}: $(head -c 250 "${KEY_RESP}")"

read -r VIRTUAL_KEY KEY_PREFIX <<<"$(python3 - "${KEY_RESP}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    d = json.load(fh)
key = d.get("apiKey") or d.get("key") or ""
prefix = d.get("keyPrefix") or d.get("key_prefix") or ""
if not key or not prefix:
    sys.stderr.write(f"Missing apiKey or keyPrefix in response: {list(d.keys())}\n")
    sys.exit(1)
print(key, prefix)
PYEOF
)"
pass "Gate 4: Reordered 4-step Onboarding API flow, enrollment/RBAC verification & virtual key mint succeeded (user=${TEST_USER_ID}, prefix=${KEY_PREFIX})"
echo ""

# ------------------------------------------------------------------------------
# Gate 5: Real `agy` CLI Directly Against Cloud Run HTTPS Gateway (Zero VM!)
# ------------------------------------------------------------------------------
echo "==> [Gate 5/8] Running real agy CLI directly against ${GATEWAY_URL} (zero VM / zero SSH tunnel)..."
if ! command -v agy >/dev/null 2>&1; then
  info "agy CLI not found on PATH; installing from https://antigravity.google/cli/install.sh..."
  curl -fsSL https://antigravity.google/cli/install.sh | bash
  export PATH="${HOME}/.local/bin:${HOME}/.antigravity/bin:/usr/local/bin:${PATH}"
fi
require_cmd agy

AGY_VER_RAW="$(agy --version 2>&1 | head -n1 || true)"
info "Detected agy CLI version: ${AGY_VER_RAW}"

python3 - "${AGY_VER_RAW}" <<'PYEOF'
import re, sys
raw = sys.argv[1]
m = re.search(r"(\d+)\.(\d+)\.(\d+)", raw)
if not m:
    sys.stderr.write(f"Unable to parse semver from agy --version output: {raw!r}\n")
    sys.exit(1)
ver = tuple(int(x) for x in m.groups())
if ver < (1, 2, 15):
    sys.stderr.write(f"agy CLI version {ver} is older than required >= 1.2.15\n")
    sys.exit(1)
PYEOF

MODELS_OUT="${TMP_DIR}/agy_models.txt"
AGY_LLM_GATEWAY_URL="${GATEWAY_URL}" \
AGY_LLM_GATEWAY_API_KEY="${VIRTUAL_KEY}" \
AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai" \
AGY_LLM_GATEWAY_MODELS="${AGY_MODELS_CSV}" \
AGY_LLM_GATEWAY_TIER_FLASH_LITE="${FLASH_LITE_MODEL}" \
AGY_LLM_GATEWAY_TIER_FLASH="${FLASH_MODEL}" \
AGY_LLM_GATEWAY_TIER_PRO="${PRO_MODEL}" \
  run_with_timeout 45 agy models </dev/null >"${MODELS_OUT}" 2>&1 \
  || fail "Gate 5 failed: 'agy models' failed: $(cat "${MODELS_OUT}")"
grep -Eq "gemini-4-hydrogen|gemini-4-neon" "${MODELS_OUT}" \
  || fail "Gate 5 failed: 'agy models' did not list configured Gemini 4 models: $(cat "${MODELS_OUT}")"
info "agy models succeeded: $(tr '\n' ' ' < "${MODELS_OUT}" | head -c 200)"

LIVE_OUT="${TMP_DIR}/agy_live.txt"
AGY_LLM_GATEWAY_URL="${GATEWAY_URL}" \
AGY_LLM_GATEWAY_API_KEY="${VIRTUAL_KEY}" \
AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai" \
AGY_LLM_GATEWAY_MODELS="${AGY_MODELS_CSV}" \
AGY_LLM_GATEWAY_TIER_FLASH_LITE="${FLASH_LITE_MODEL}" \
AGY_LLM_GATEWAY_TIER_FLASH="${FLASH_MODEL}" \
AGY_LLM_GATEWAY_TIER_PRO="${PRO_MODEL}" \
  run_with_timeout 90 agy --model "${FLASH_MODEL}" -p "Reply with exactly MULTI_DEVICE_LIVE_OK" </dev/null >"${LIVE_OUT}" 2>&1 \
  || fail "Gate 5 failed: 'agy -p' exited non-zero: $(cat "${LIVE_OUT}")"

if grep -Eqi "sign in with google|accounts\.google\.com/o/oauth2|please log in" "${LIVE_OUT}"; then
  fail "Gate 5 failed: agy CLI prompted for Google sign-in instead of using Cloud Run Enterprise Gateway!"
fi
grep -q "MULTI_DEVICE_LIVE_OK" "${LIVE_OUT}" \
  || fail "Gate 5 failed: expected MULTI_DEVICE_LIVE_OK in agy output, got: $(head -c 300 "${LIVE_OUT}")"

MODEL_TEST_BODY="${TMP_DIR}/model_test_live.json"
MODEL_TEST_CODE="$(cp_curl -o "${MODEL_TEST_BODY}" -w "%{http_code}" --max-time 60 \
  -X POST "${CONTROL_PLANE_URL}/api/v1/models/gemini-4-hydrogen/test" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"Reply with exactly MODEL_TEST_OK"}')"
[[ "${MODEL_TEST_CODE}" == "200" ]] \
  || fail "Gate 5 failed: POST /api/v1/models/gemini-4-hydrogen/test returned HTTP ${MODEL_TEST_CODE}: $(head -c 300 "${MODEL_TEST_BODY}")"

python3 - "${MODEL_TEST_BODY}" <<'PYEOF'
import json, sys

with open(sys.argv[1], "r", encoding="utf-8") as fh:
    d = json.load(fh)
ok_flag = d.get("ok")
exec_mode = d.get("executionMode")
resp_text = d.get("responseText")
errors = []
if ok_flag is not True:
    errors.append(f"expected ok==True, got {ok_flag!r} (error={d.get('error')!r})")
if exec_mode != "live_gateway":
    errors.append(f"expected executionMode=='live_gateway', got {exec_mode!r}")
if not isinstance(resp_text, str) or not resp_text.strip():
    errors.append(f"expected non-empty Vertex AI responseText, got {resp_text!r}")
if errors:
    sys.stderr.write("Gate 5 POST /api/v1/models/gemini-4-hydrogen/test assertions failed: " + "; ".join(errors) + "\n")
    sys.exit(1)
snippet = resp_text.strip().replace("\n", " ")[:120]
usage = d.get("usage") or {}
print(
    f"  POST /api/v1/models/gemini-4-hydrogen/test -> HTTP 200 ok={ok_flag} executionMode={exec_mode} "
    f"servedModel={d.get('servedModel')} latencyMs={d.get('latencyMs')} "
    f"estimatedUsd={usage.get('estimatedUsd')} responseText={snippet!r}"
)
PYEOF

pass "Gate 5: Direct HTTPS agy CLI (${AGY_VER_RAW}) returned MULTI_DEVICE_LIVE_OK & Live LLM Test Console returned live_gateway Vertex AI response"
echo ""

# ------------------------------------------------------------------------------
# Gate 6: 90% Auto-Downgrade (gemini-4-neon -> gemini-4-hydrogen)
# ------------------------------------------------------------------------------
echo "==> [Gate 6/8] Testing 90% budget auto-downgrade (${PRO_MODEL} -> ${FLASH_MODEL})..."
PORTAL_ME_BODY="${TMP_DIR}/portal_me.json"
cp_curl -o "${PORTAL_ME_BODY}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/portal/me?userId=${TEST_USER_ID}" || true

read -r LIMIT_90 LIMIT_100 <<<"$(python3 - "${PORTAL_ME_BODY}" <<'PYEOF'
import json, sys
spend = 0.0
try:
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        d = json.load(fh)
    spend = float(((d.get("user") or {}).get("monthlySpendUsd")) or 0.0)
except Exception:
    spend = 0.0
est_reserve = 0.25
limit_90 = round((spend + est_reserve) / 0.94, 4)
limit_100 = round(max(spend + 0.05, 0.15), 4)
if limit_100 >= (spend + est_reserve):
    limit_100 = round(max(spend, 0.01), 4)
print(f"{limit_90:.4f} {limit_100:.4f}")
PYEOF
)"
info "Calculated live budget limits: Gate 6 (~94% downgrade)=\$${LIMIT_90}, Gate 7 (>=100% hard-stop)=\$${LIMIT_100}"

POLICY_90_CODE="$(cp_curl -o "${TMP_DIR}/policy90.json" -w "%{http_code}" --max-time 20 \
  -X PUT "${CONTROL_PLANE_URL}/api/v1/budgets/user/${TEST_USER_ID}" \
  -H "Content-Type: application/json" \
  -d "{\"monthlyUsdLimit\":${LIMIT_90},\"dailyUsdLimit\":null,\"alertPct1\":70,\"alertPct2\":85,\"downgradePct\":90,\"hardStopPct\":100,\"updatedBy\":\"multi-device-e2e\"}")"
[[ "${POLICY_90_CODE}" == "200" ]] \
  || fail "Gate 6 failed: PUT /api/v1/budgets/user/${TEST_USER_ID} returned HTTP ${POLICY_90_CODE}: $(cat "${TMP_DIR}/policy90.json")"

DOWNGRADE_RAW="${TMP_DIR}/downgrade_sse.txt"
gw_curl -i -N --max-time 60 \
  -X POST "${GATEWAY_URL}/v1beta/models/${PRO_MODEL}:streamGenerateContent?alt=sse" \
  -H "Content-Type: application/json" \
  -H "User-Agent: ${UA}" \
  -H "X-Goog-Api-Client: agy-cli/1.5.30" \
  -d '{"contents":[{"role":"user","parts":[{"text":"Reply with exactly DOWNGRADE_OK"}]}]}' \
  >"${DOWNGRADE_RAW}"

DOWNGRADE_HEADERS="${TMP_DIR}/downgrade_headers.txt"
sed $'s/\r$//' "${DOWNGRADE_RAW}" | awk 'BEGIN{p=1} /^$/{p=0} p{print}' >"${DOWNGRADE_HEADERS}"

grep -Eqi '^HTTP/[0-9.]+ 200' "${DOWNGRADE_HEADERS}" \
  || fail "Gate 6 failed: expected HTTP 200 on downgraded request, got headers: $(cat "${DOWNGRADE_HEADERS}")"
grep -Eqi '^x-agy-budget-action:[[:space:]]*downgraded' "${DOWNGRADE_HEADERS}" \
  || fail "Gate 6 failed: missing 'X-AGY-Budget-Action: downgraded' header. Headers: $(cat "${DOWNGRADE_HEADERS}")"
SERVED_MODEL_HDR="$(grep -Ei '^x-agy-served-model:' "${DOWNGRADE_HEADERS}" | head -n1 | cut -d: -f2- | xargs || true)"
[[ "${SERVED_MODEL_HDR,,}" == *"${FLASH_MODEL,,}"* ]] \
  || fail "Gate 6 failed: expected ${FLASH_MODEL} in X-AGY-Served-Model header, got '${SERVED_MODEL_HDR}'. Headers: $(cat "${DOWNGRADE_HEADERS}")"
pass "Gate 6: 90% auto-downgrade enforced (${PRO_MODEL} -> ${SERVED_MODEL_HDR}, X-AGY-Budget-Action: downgraded)"
echo ""

# ------------------------------------------------------------------------------
# Gate 7: 100% Hard-Stop (HTTP 429 + Cloud Run /topup URL) & Manager Top-Up Unlock
# ------------------------------------------------------------------------------
echo "==> [Gate 7/8] Testing 100% hard-stop (HTTP 429 + Admin Console /topup URL) & Manager Top-Up unlock..."
POLICY_100_CODE="$(cp_curl -o "${TMP_DIR}/policy100.json" -w "%{http_code}" --max-time 20 \
  -X PUT "${CONTROL_PLANE_URL}/api/v1/budgets/user/${TEST_USER_ID}" \
  -H "Content-Type: application/json" \
  -d "{\"monthlyUsdLimit\":${LIMIT_100},\"dailyUsdLimit\":null,\"alertPct1\":70,\"alertPct2\":85,\"downgradePct\":90,\"hardStopPct\":100,\"updatedBy\":\"multi-device-e2e\"}")"
[[ "${POLICY_100_CODE}" == "200" ]] \
  || fail "Gate 7 failed: PUT /api/v1/budgets/user/${TEST_USER_ID} returned HTTP ${POLICY_100_CODE}"

BLOCK_BODY="${TMP_DIR}/block_429.txt"
BLOCK_CODE="$(gw_curl -o "${BLOCK_BODY}" -w "%{http_code}" --max-time 30 \
  -X POST "${GATEWAY_URL}/v1beta/models/${FLASH_MODEL}:generateContent" \
  -H "Content-Type: application/json" \
  -H "User-Agent: ${UA}" \
  -d '{"contents":[{"role":"user","parts":[{"text":"Should be blocked at 100% budget"}]}]}')"
[[ "${BLOCK_CODE}" == "429" ]] \
  || fail "Gate 7 failed: expected HTTP 429 at 100% budget, got HTTP ${BLOCK_CODE}: $(head -c 300 "${BLOCK_BODY}")"

python3 - "${BLOCK_BODY}" "${CONTROL_PLANE_URL}" <<'PYEOF'
import sys
from urllib.parse import urlparse

with open(sys.argv[1], "r", encoding="utf-8", errors="replace") as fh:
    body = fh.read()
cp_url = sys.argv[2].rstrip("/")
cp_host = urlparse(cp_url).netloc

errors = []
if "/topup" not in body.lower():
    errors.append("HTTP 429 body missing '/topup' link")
if ".corp.internal" in body.lower():
    errors.append("HTTP 429 body still references private '.corp.internal' hostname instead of Cloud Run URL")
if f"{cp_url}/topup" not in body and (not cp_host or cp_host not in body):
    errors.append(f"HTTP 429 body does not link to expected Admin Console host '{cp_host}' ({cp_url}/topup)")
if errors:
    sys.stderr.write("Gate 7 HTTP 429 body assertion failed: " + "; ".join(errors) + f"\nBody: {body[:300]}\n")
    sys.exit(1)
PYEOF
info "Confirmed HTTP 429 hard-stop with real Admin Console /topup link: $(head -c 220 "${BLOCK_BODY}")"

TOPUP_CREATE_PAYLOAD="$(python3 - "${TEST_USER_ID}" <<'PYEOF'
import json, sys
print(json.dumps({
    "requesterUserId": sys.argv[1],
    "scopeType": "user",
    "scopeId": sys.argv[1],
    "requestedUsd": 25,
    "durationDays": 7,
    "justification": "Multi-device zero-VM E2E manager top-up unlock verification",
}))
PYEOF
)"
TOPUP_CREATE_RESP="${TMP_DIR}/topup_create.json"
TOPUP_CREATE_CODE="$(dev_curl -o "${TOPUP_CREATE_RESP}" -w "%{http_code}" --max-time 20 \
  -X POST "${CONTROL_PLANE_URL}/api/v1/topups" \
  -H "Content-Type: application/json" \
  -d "${TOPUP_CREATE_PAYLOAD}")"
[[ "${TOPUP_CREATE_CODE}" == "201" || "${TOPUP_CREATE_CODE}" == "200" ]] \
  || fail "Gate 7 failed: POST /api/v1/topups returned HTTP ${TOPUP_CREATE_CODE}: $(cat "${TOPUP_CREATE_RESP}")"

TOPUP_ID="$(python3 - "${TOPUP_CREATE_RESP}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    d = json.load(fh)
req_id = d.get("requestId") or d.get("id") or ""
if not req_id:
    sys.exit(1)
print(req_id)
PYEOF
)"

APPROVER_EMAIL="${ADMIN_EMAIL:-admin@${E2E_EMAIL_DOMAIN}}"
TOPUP_DECIDE_PAYLOAD="$(python3 - "${APPROVER_EMAIL}" <<'PYEOF'
import json, sys
print(json.dumps({
    "decision": "approved",
    "approverEmail": sys.argv[1],
    "decisionNote": "Approved by zero-VM multi-device E2E suite",
}))
PYEOF
)"
TOPUP_DECIDE_RESP="${TMP_DIR}/topup_decide.json"
TOPUP_DECIDE_CODE="$(cp_curl -o "${TOPUP_DECIDE_RESP}" -w "%{http_code}" --max-time 20 \
  -X POST "${CONTROL_PLANE_URL}/api/v1/topups/${TOPUP_ID}/decide" \
  -H "Content-Type: application/json" \
  -d "${TOPUP_DECIDE_PAYLOAD}")"
[[ "${TOPUP_DECIDE_CODE}" == "200" ]] \
  || fail "Gate 7 failed: POST /api/v1/topups/${TOPUP_ID}/decide returned HTTP ${TOPUP_DECIDE_CODE}: $(cat "${TOPUP_DECIDE_RESP}")"
info "Approved Manager Top-Up ${TOPUP_ID} (+\$25 USD by ${APPROVER_EMAIL}); verifying immediate agy CLI unlock..."

UNLOCK_OUT="${TMP_DIR}/agy_unlocked.txt"
AGY_LLM_GATEWAY_URL="${GATEWAY_URL}" \
AGY_LLM_GATEWAY_API_KEY="${VIRTUAL_KEY}" \
AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai" \
AGY_LLM_GATEWAY_MODELS="${AGY_MODELS_CSV}" \
AGY_LLM_GATEWAY_TIER_FLASH_LITE="${FLASH_LITE_MODEL}" \
AGY_LLM_GATEWAY_TIER_FLASH="${FLASH_MODEL}" \
AGY_LLM_GATEWAY_TIER_PRO="${PRO_MODEL}" \
  run_with_timeout 90 agy --model "${FLASH_MODEL}" -p "Reply with UNLOCKED_OK" </dev/null >"${UNLOCK_OUT}" 2>&1 \
  || fail "Gate 7 failed: agy CLI failed after Manager Top-Up unlock: $(cat "${UNLOCK_OUT}")"
grep -q "UNLOCKED_OK" "${UNLOCK_OUT}" \
  || fail "Gate 7 failed: expected UNLOCKED_OK after Manager Top-Up unlock, got: $(head -c 300 "${UNLOCK_OUT}")"
pass "Gate 7: 100% hard-stop (HTTP 429 -> Cloud Run /topup URL) -> Manager Top-Up (${TOPUP_ID}, +\$25) -> agy CLI unlocked (UNLOCKED_OK)"
echo ""

# ------------------------------------------------------------------------------
# Gate 8: Model Armor Inline SDP + Live Control Plane BigQuery Views & Audit Checks
# ------------------------------------------------------------------------------
# Cloud DLP's US_SOCIAL_SECURITY_NUMBER detector intentionally ignores the
# documentation placeholder "123-45-6789"; use synthetic "123-45-6780" instead.
TEST_SYNTHETIC_SSN="123-45-6780"
echo "==> [Gate 8/8] Testing Model Armor inline SDP streaming + live Control Plane BigQuery views (/overview, /logs/finops, /logs/soc)..."
SDP_BODY="${TMP_DIR}/sdp_sse.txt"
SDP_CODE="$(gw_curl -o "${SDP_BODY}" -w "%{http_code}" -N --max-time 60 \
  -X POST "${GATEWAY_URL}/v1beta/models/${FLASH_MODEL}:streamGenerateContent?alt=sse" \
  -H "Content-Type: application/json" \
  -H "User-Agent: ${UA}" \
  -H "X-Goog-Api-Client: agy-cli/1.5.30" \
  -d "{\"contents\":[{\"role\":\"user\",\"parts\":[{\"text\":\"Summarize in one sentence: John Doe SSN ${TEST_SYNTHETIC_SSN} contacted IT support.\"}]}]}")"
[[ "${SDP_CODE}" == "200" ]] \
  || fail "Gate 8 failed: expected HTTP 200 on Model Armor SDP SSE stream, got HTTP ${SDP_CODE}: $(head -c 300 "${SDP_BODY}")"
grep -q '^data:' "${SDP_BODY}" \
  || fail "Gate 8 failed: Model Armor SDP SSE stream contained no 'data:' frames: $(head -c 300 "${SDP_BODY}")"
if grep -q "${TEST_SYNTHETIC_SSN}" "${SDP_BODY}"; then
  fail "Gate 8 failed: raw synthetic SSN '${TEST_SYNTHETIC_SSN}' appeared unmasked in SSE response!"
fi
info "Model Armor inline SDP SSE stream returned HTTP 200 with zero raw synthetic SSN."

# Poll Control Plane live BigQuery telemetry endpoints (brief settle window for BQ streaming inserts)
CP_OVERVIEW_BODY="${TMP_DIR}/cp_overview.json"
CP_FINOPS_BODY="${TMP_DIR}/cp_finops.json"
CP_SOC_BODY="${TMP_DIR}/cp_soc.json"
BQ_CP_VERIFIED="false"

for attempt in $(seq 1 6); do
  sleep 5
  OV_CODE="$(cp_curl -o "${CP_OVERVIEW_BODY}" -w "%{http_code}" --max-time 25 "${CONTROL_PLANE_URL}/api/v1/overview")"
  FIN_CODE="$(cp_curl -o "${CP_FINOPS_BODY}" -w "%{http_code}" --max-time 25 "${CONTROL_PLANE_URL}/api/v1/logs/finops?limit=25")"
  SOC_CODE="200"
  if [[ "${SOC_VIEWER_ENABLED}" == "true" ]]; then
    SOC_CODE="$(cp_curl -o "${CP_SOC_BODY}" -w "%{http_code}" --max-time 25 "${CONTROL_PLANE_URL}/api/v1/logs/soc?limit=25")"
  fi

  if [[ "${OV_CODE}" == "200" && "${FIN_CODE}" == "200" && "${SOC_CODE}" == "200" ]]; then
    if python3 - "${CP_OVERVIEW_BODY}" "${CP_FINOPS_BODY}" "${CP_SOC_BODY}" "${SOC_VIEWER_ENABLED}" "${BILLING_EXPORT_CONFIGURED}" "${TEST_SYNTHETIC_SSN}" <<'PYEOF'
import json, sys

ov_path, fin_path, soc_path, soc_enabled, billing_configured, raw_ssn = sys.argv[1:7]
with open(ov_path, "r", encoding="utf-8") as fh:
    ov = json.load(fh)
with open(fin_path, "r", encoding="utf-8") as fh:
    fin = json.load(fh)

kpis = ov.get("kpis") or {}
total_reqs = int(kpis.get("totalRequestsMonth") or 0)
fin_events = fin.get("events") if isinstance(fin, dict) else fin
if not isinstance(fin_events, list):
    fin_events = []

if total_reqs < 1 or len(fin_events) < 1:
    sys.exit(2)  # Still waiting for BigQuery streaming buffer

if billing_configured == "false":
    rec_status = kpis.get("reconciliationStatus")
    if rec_status not in ("NOT_CONFIGURED", "BILLING_EXPORT_NOT_CONFIGURED", "PENDING_BILLING_EXPORT"):
        sys.stderr.write(f"Gate 8 failed: expected honest unconfigured billing reconciliationStatus, got {rec_status!r}\n")
        sys.exit(1)
    for row in (ov.get("reconciliationRows") or []):
        if row.get("gcpBilledNetUsd") is not None:
            sys.stderr.write(f"Gate 8 failed: fabricated gcpBilledNetUsd found while billingExportConfigured=false: {row!r}\n")
            sys.exit(1)

if soc_enabled == "true":
    with open(soc_path, "r", encoding="utf-8") as fh:
        soc_raw = fh.read()
    if raw_ssn in soc_raw:
        sys.stderr.write(f"Gate 8 failed: raw synthetic SSN '{raw_ssn}' appeared unmasked in /api/v1/logs/soc!\n")
        sys.exit(1)
    soc = json.loads(soc_raw)
    soc_events = soc.get("events") if isinstance(soc, dict) else soc
    if not isinstance(soc_events, list) or not any(e.get("modelArmorVerdict") == "MASKED" for e in soc_events):
        sys.exit(2)  # Still waiting for SOC BQ streaming buffer
    print(
        f"  Control Plane Live BigQuery -> overview.totalRequestsMonth={total_reqs} "
        f"reconciliationStatus={kpis.get('reconciliationStatus')} "
        f"finopsRows={len(fin_events)} socRows={len(soc_events)} (MASKED verified)",
    )
else:
    print(
        f"  Control Plane Live BigQuery -> overview.totalRequestsMonth={total_reqs} "
        f"reconciliationStatus={kpis.get('reconciliationStatus')} finopsRows={len(fin_events)} (socViewerEnabled=false)",
    )
PYEOF
    then
      BQ_CP_VERIFIED="true"
      break
    else
      rc=$?
      if [[ "${rc}" -eq 1 ]]; then
        fail "Gate 8 failed: Control Plane BigQuery / billing reconciliation assertion failed."
      fi
      info "Waiting for live BigQuery streaming rows to surface via Control Plane (attempt ${attempt}/6)..."
    fi
  else
    info "Control Plane telemetry check returned overview=${OV_CODE} finops=${FIN_CODE} soc=${SOC_CODE} (attempt ${attempt}/6)..."
  fi
done

[[ "${BQ_CP_VERIFIED}" == "true" ]] \
  || fail "Gate 8 failed: Timed out waiting for live BigQuery rows via Control Plane /api/v1/overview, /api/v1/logs/finops & /api/v1/logs/soc."

# Verify BigQuery -> Cloud Trace deep-link endpoint (/api/v1/logs/traces/<live_trace_id>)
LIVE_TRACE_ID="$(python3 - "${CP_FINOPS_BODY}" <<'PYEOF'
import json, sys

with open(sys.argv[1], "r", encoding="utf-8") as fh:
    fin = json.load(fh)
events = fin.get("events") if isinstance(fin, dict) else fin
if not isinstance(events, list):
    events = []

preferred = ""
fallback = ""
for ev in events:
    tid = str(ev.get("traceId") or ev.get("trace_id") or "").strip()
    if not tid:
        continue
    if not fallback:
        fallback = tid
    served = str(ev.get("servedModel") or ev.get("served_model") or "")
    requested = str(ev.get("requestedModel") or ev.get("requested_model") or "")
    if served.startswith("gemini-4-") or requested.startswith("gemini-4-"):
        preferred = tid
        break

chosen = preferred or fallback
if chosen:
    print(chosen)
PYEOF
)"
[[ -n "${LIVE_TRACE_ID}" ]] \
  || fail "Gate 8 failed: could not find a live traceId in /api/v1/logs/finops?limit=25 to verify /api/v1/logs/traces/:traceId."

TRACE_DETAIL_BODY="${TMP_DIR}/trace_detail.json"
TRACE_DETAIL_CODE="$(cp_curl -o "${TRACE_DETAIL_BODY}" -w "%{http_code}" --max-time 25 "${CONTROL_PLANE_URL}/api/v1/logs/traces/${LIVE_TRACE_ID}")"
[[ "${TRACE_DETAIL_CODE}" == "200" ]] \
  || fail "Gate 8 failed: GET /api/v1/logs/traces/${LIVE_TRACE_ID} returned HTTP ${TRACE_DETAIL_CODE}: $(head -c 300 "${TRACE_DETAIL_BODY}")"

python3 - "${TRACE_DETAIL_BODY}" "${LIVE_TRACE_ID}" <<'PYEOF'
import json, sys
from urllib.parse import urlparse

with open(sys.argv[1], "r", encoding="utf-8") as fh:
    d = json.load(fh)
expected_tid = sys.argv[2]
source = d.get("source")
cloud_url = d.get("cloudTraceUrl")
errors = []
if source != "bigquery":
    errors.append(f"expected source=='bigquery', got {source!r}")
if not isinstance(cloud_url, str) or not cloud_url.strip():
    errors.append(f"expected non-empty cloudTraceUrl, got {cloud_url!r}")
else:
    parsed = urlparse(cloud_url)
    if parsed.scheme != "https" or parsed.netloc != "console.cloud.google.com" or "/traces" not in parsed.path:
        errors.append(f"cloudTraceUrl is not a valid Google Cloud Trace Console URL: {cloud_url!r}")
    if expected_tid not in cloud_url:
        errors.append(f"cloudTraceUrl does not reference live traceId '{expected_tid}': {cloud_url!r}")
if errors:
    sys.stderr.write("Gate 8 /api/v1/logs/traces/:traceId assertions failed: " + "; ".join(errors) + "\n")
    sys.exit(1)
print(
    f"  /api/v1/logs/traces/{expected_tid} -> HTTP 200 source={source} cloudTraceUrl={cloud_url}"
)
PYEOF

if [[ -n "${PROJECT_ID}" ]]; then
  if command -v gcloud >/dev/null 2>&1; then
    LOG_OUT="${TMP_DIR}/logging_check.txt"
    if gcloud logging read \
      'protoPayload.serviceName="aiplatform.googleapis.com" AND protoPayload.requestMetadata.callerSuppliedUserAgent:"auth_method=gateway"' \
      --project="${PROJECT_ID}" \
      --limit=5 \
      --format="table(timestamp,protoPayload.methodName,protoPayload.requestMetadata.callerSuppliedUserAgent)" \
      --quiet >"${LOG_OUT}" 2>&1; then
      if [[ -s "${LOG_OUT}" ]]; then
        info "Live Cloud Logging entries (auth_method=gateway):"
        cat "${LOG_OUT}"
      else
        info "Cloud Logging query succeeded (audit logs may take 30-60s to index)."
      fi
    else
      warn "Could not query Cloud Logging (check roles/logging.viewer on ${PROJECT_ID})."
    fi
  fi

  if command -v bq >/dev/null 2>&1; then
    BQ_FINOPS_OUT="${TMP_DIR}/bq_finops.txt"
    if bq query --use_legacy_sql=false --project_id="${PROJECT_ID}" --quiet \
      "SELECT event_ts, user_email, requested_model, served_model, budget_action, http_status, estimated_usd FROM \`${PROJECT_ID}.ag_finops.inference_usage_events\` ORDER BY event_ts DESC LIMIT 10" \
      >"${BQ_FINOPS_OUT}" 2>&1; then
      info "Live BigQuery Plane A (ag_finops.inference_usage_events):"
      cat "${BQ_FINOPS_OUT}"
    else
      warn "Could not query BigQuery ag_finops.inference_usage_events (check BigQuery viewer IAM)."
    fi

    BQ_AUDIT_OUT="${TMP_DIR}/bq_audit.txt"
    if bq query --use_legacy_sql=false --project_id="${PROJECT_ID}" --quiet \
      "SELECT event_ts, user_email, served_model, model_armor_verdict, redacted_prompt_json FROM \`${PROJECT_ID}.ag_audit_prompts.prompt_audit_events\` ORDER BY event_ts DESC LIMIT 10" \
      >"${BQ_AUDIT_OUT}" 2>&1; then
      info "Live BigQuery Plane B (ag_audit_prompts.prompt_audit_events):"
      cat "${BQ_AUDIT_OUT}"
      grep -q "MASKED" "${BQ_AUDIT_OUT}" \
        || fail "Gate 8 failed: expected 'MASKED' verdict in BigQuery ag_audit_prompts.prompt_audit_events!"
    else
      warn "Could not query BigQuery ag_audit_prompts.prompt_audit_events (restricted to SOC audit IAM)."
    fi
  else
    info "bq CLI not installed on this workstation; skipping direct BigQuery query."
  fi
else
  info "PROJECT_ID not set; pass --project <PROJECT_ID> to run direct Cloud Logging & BigQuery checks."
fi

# Verify local_pilot / self_serve logout invalidates developer session cleanly
if [[ "${IS_LOCAL_MODE}" == "true" && "${HAS_DEV_SESSION}" == "true" ]]; then
  LOGOUT_CODE="$(dev_curl -o /dev/null -w "%{http_code}" --max-time 15 -X POST "${CONTROL_PLANE_URL}/api/v1/auth/logout")"
  [[ "${LOGOUT_CODE}" == "200" || "${LOGOUT_CODE}" == "204" ]] \
    || fail "Gate 8 failed: POST /api/v1/auth/logout returned HTTP ${LOGOUT_CODE}"
  AFTER_LOGOUT_CODE="$(dev_curl -o /dev/null -w "%{http_code}" --max-time 15 "${CONTROL_PLANE_URL}/api/v1/portal/me")"
  [[ "${AFTER_LOGOUT_CODE}" == "401" ]] \
    || fail "Gate 8 failed: expected HTTP 401 after POST /api/v1/auth/logout, got HTTP ${AFTER_LOGOUT_CODE}"
  info "Verified ${AUTH_MODE} POST /api/v1/auth/logout clears session cookie (subsequent /api/v1/portal/me -> HTTP 401)"
fi

# Restore initial onboarding_completed=false state so first-time admins experience the 4-Step Setup Wizard
if [[ "${ONB_INITIAL_COMPLETED}" == "false" && "${KEEP_ONBOARDING_COMPLETED}" != "true" ]]; then
  RESET_ONB_CODE="$(cp_curl -o /dev/null -w "%{http_code}" --max-time 15 -X POST "${CONTROL_PLANE_URL}/api/v1/onboarding/reset")"
  [[ "${RESET_ONB_CODE}" == "200" || "${RESET_ONB_CODE}" == "204" ]] \
    || fail "Gate 8 failed: POST /api/v1/onboarding/reset returned HTTP ${RESET_ONB_CODE}"
  info "Restored onboardingCompleted=false via POST /api/v1/onboarding/reset (pass --keep-onboarding-completed to skip)"
fi

pass "Gate 8: Model Armor inline SDP redaction, live Control Plane BigQuery telemetry (/overview, /logs/finops, /logs/soc), Cloud Trace deep-link (/logs/traces/:traceId) & audit checks passed"
echo ""
echo "================================================================================"
echo " ALL 8 ZERO-VM MULTI-DEVICE E2E GATES PASSED! (auth_mode=${AUTH_MODE})"
echo "================================================================================"
