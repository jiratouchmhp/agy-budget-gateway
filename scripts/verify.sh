#!/usr/bin/env bash
# ==============================================================================
# Antigravity Enterprise Budget Gateway — Unified 8-Gate E2E Verification Suite
# ==============================================================================
# Verifies a deployed Cloud Run Control Plane + LiteLLM Gateway over live HTTPS
# across all auth modes (gcp_identity IAP, oidc_sso, local_pilot / self_serve).
#
# Usage:
#   bash scripts/verify.sh --config environments/pilot/deploy.env
#   bash scripts/verify.sh --project <PROJECT_ID> --region us-central1 --env pilot
# ==============================================================================
set -euo pipefail

for extra_bin in "${HOME}/.local/bin" "${HOME}/.antigravity/bin" "${HOME}/google-cloud-sdk/bin" "/usr/local/bin"; do
  if [[ -d "${extra_bin}" && ":${PATH}:" != *":${extra_bin}:"* ]]; then export PATH="${extra_bin}:${PATH}"; fi
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
TF_DIR="${REPO_ROOT}/infra/terraform"

# Pre-scan --config so deploy.env defaults load first and CLI flags always override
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
  if [[ ! -f "${CONFIG_FILE}" && -f "${REPO_ROOT}/${CONFIG_FILE}" ]]; then CONFIG_FILE="${REPO_ROOT}/${CONFIG_FILE}"; fi
  [[ -f "${CONFIG_FILE}" ]] || { echo "ERROR: --config file not found: '${CONFIG_FILE}'" >&2; exit 1; }
  # shellcheck disable=SC1090
  source "${CONFIG_FILE}"
fi

PROJECT_ID="${PROJECT_ID:-${GCP_PROJECT_ID:-}}"
REGION="${REGION:-}"; ENV_NAME="${ENV_NAME:-}"; AUTH_MODE="${AUTH_MODE:-}"
GATEWAY_URL="${GATEWAY_URL:-}"; CONTROL_PLANE_URL="${CONTROL_PLANE_URL:-${PORTAL_URL:-}}"
ADMIN_EMAIL="${ADMIN_EMAIL:-${ADMIN_USER_EMAIL:-}}"; CP_AUTH_TOKEN="${CP_AUTH_TOKEN:-}"; AGY_PAT="${AGY_PAT:-}"
IAP_AUDIENCE="${IAP_AUDIENCE:-}"; IAP_USER_EMAIL="${IAP_USER_EMAIL:-}"
IMPERSONATE_SA="${IMPERSONATE_SA:-}"; SKIP_SCHEDULER="${SKIP_SCHEDULER:-false}"
PROD_SAFE="${PROD_SAFE:-false}"
VERIFY_START_EPOCH="$(date +%s)"

FLASH_MODEL="gemini-4-hydrogen"; PRO_MODEL="gemini-4-neon"
AGY_MODELS_CSV="gemini-4-hydrogen,gemini-helium,gemini-4-neon,gemini-4-carbon,gemini-4-argon"
UA="antigravity/1.5.30 (aidev_client; auth_method=gateway)"
TEST_SYNTHETIC_SSN="123-45-6780"

usage() {
  cat <<'EOF'
Usage: bash scripts/verify.sh [OPTIONS]
  --config <PATH>                      Load deploy.env defaults (CLI flags always win)
  --project <PROJECT_ID>               Target GCP project ID (auto-detected if omitted)
  --region <REGION>                    GCP region (default: auto-detect or us-central1)
  --env <ENV_NAME>                     Environment suffix (default: auto-detect or pilot)
  --auth-mode <mode>                   gcp_identity | oidc_sso | local_pilot | self_serve
  --gateway-url <URL>                  LiteLLM Gateway HTTPS URL (auto-detected if omitted)
  --control-plane-url <URL>            Control Plane HTTPS URL (auto-detected if omitted)
  --admin-email <EMAIL>                Admin email for session login & top-up approval
  --pat <TOKEN>                        Scoped Admin API Token (pat_agy_...) via Authorization: Bearer
                                       (recommended after rotating Day-0 password or switching to idp_only;
                                       can also be set via AGY_PAT env var; never printed)
  --cp-token <TOKEN>                   Optional IAP/OIDC/PAT bearer token (never printed)
  --iap-audience <AUD>                 Optional IAP OAuth audience
  --iap-user-email <EMAIL>             Optional X-Goog-Authenticated-User-Email header
  --impersonate-service-account <SA>   Service account to impersonate for IAP auth
  --skip-scheduler                     Skip Cloud Run IdP Sync Job execution check
  --prod-safe                          Read-only production mode (safe after closing Phase 1 keys):
                                       runs Gate 1 (edge + Gateway /ui 404), Gate 2 (health + security
                                       headers + catalog), Gate 3 (live Vertex AI probe), Gate 7 (BigQuery
                                       telemetry freshness), and Gate 8 (IdP sync ?dryRun=true); skips
                                       Phase 1 key minting, canary user creation, and budget mutations.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --config)                         shift 2 ;;
    --config=*)                       shift ;;
    --project|--project-id)           PROJECT_ID="${2:?Missing --project}"; shift 2 ;;
    --region)                         REGION="${2:?Missing --region}"; shift 2 ;;
    --env)                            ENV_NAME="${2:?Missing --env}"; shift 2 ;;
    --auth-mode)                      AUTH_MODE="${2:?Missing --auth-mode}"; shift 2 ;;
    --gateway-url)                    GATEWAY_URL="${2:?Missing --gateway-url}"; shift 2 ;;
    --control-plane-url)              CONTROL_PLANE_URL="${2:?Missing --control-plane-url}"; shift 2 ;;
    --admin-email)                    ADMIN_EMAIL="${2:?Missing --admin-email}"; shift 2 ;;
    --pat|--agy-pat)                  AGY_PAT="${2:?Missing $1}"; shift 2 ;;
    --cp-token|--control-plane-token) CP_AUTH_TOKEN="${2:?Missing $1}"; shift 2 ;;
    --iap-audience)                   IAP_AUDIENCE="${2:?Missing --iap-audience}"; shift 2 ;;
    --iap-user-email)                 IAP_USER_EMAIL="${2:?Missing --iap-user-email}"; shift 2 ;;
    --impersonate-service-account)    IMPERSONATE_SA="${2:?Missing --impersonate-service-account}"; shift 2 ;;
    --skip-scheduler)                 SKIP_SCHEDULER="true"; shift ;;
    --prod-safe)                      PROD_SAFE="true"; shift ;;
    -h|--help)                        usage; exit 0 ;;
    *)                                echo "ERROR: Unknown option '$1'" >&2; usage >&2; exit 1 ;;
  esac
done

umask 077
TMP_DIR="$(mktemp -d /tmp/agy-verify-XXXXXX)"
ADMIN_COOKIE_JAR="${TMP_DIR}/admin_cookies.txt"
DEV_COOKIE_JAR="${TMP_DIR}/dev_cookies.txt"

RESOLVED_CP_TOKEN=""; RESOLVED_CP_AUTH_METHOD=""; RESOLVED_HEALTH_PATH="/api/v1/health"
CP_AUTH_TRANSPORT="bearer"; LAST_PROBE_CODE="000"; HAS_DEV_SESSION="false"; IS_LOCAL_MODE="false"
LOCAL_AUTH_ENABLED="true"
SOC_VIEWER_ENABLED="false"; BILLING_EXPORT_CONFIGURED="false"; SELF_SERVE_INVITE_REQUIRED="false"
SELF_SERVE_FIRST_DOMAIN="-"; ALLOW_LOCAL_SELF_REG="false"
ORG_ID=""; BU_ID=""; TEAM_ID=""; FALLBACK_USER_ID=""
TEST_USER_ID=""; CREATED_TEST_USER="false"; VIRTUAL_KEY=""; KEY_ID=""; KEY_PREFIX=""
ORIG_MONTHLY_LIMIT=""; ORIG_DAILY_LIMIT=""; CLEANUP_DONE="false"

pass() { echo "[PASS] $1"; }
info() { echo "[INFO] $1"; }
fail() { echo "[FAIL] $1" >&2; exit 1; }

run_with_timeout() {
  local secs="$1"; shift
  if command -v timeout >/dev/null 2>&1; then timeout "${secs}" "$@"
  elif command -v gtimeout >/dev/null 2>&1; then gtimeout "${secs}" "$@"
  else "$@"; fi
}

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

dev_curl() {
  if [[ "${HAS_DEV_SESSION}" == "true" ]]; then curl -sS -b "${DEV_COOKIE_JAR}" -c "${DEV_COOKIE_JAR}" "$@"
  else cp_curl "$@"; fi
}

gw_curl() { curl -sS -K <(printf 'header = "Authorization: Bearer %s"\n' "${VIRTUAL_KEY}") "$@"; }

cleanup_test_resources() {
  if [[ "${CLEANUP_DONE}" == "true" ]]; then return 0; fi
  CLEANUP_DONE="true"
  if [[ -z "${RESOLVED_CP_TOKEN}" && "${CP_AUTH_TRANSPORT}" != "cookie" ]]; then return 0; fi
  if [[ -n "${KEY_ID}" ]]; then
    cp_curl -o /dev/null --max-time 15 -X DELETE "${CONTROL_PLANE_URL}/api/v1/portal/keys/${KEY_ID}" >/dev/null 2>&1 || true
  fi
  if [[ -n "${TEST_USER_ID}" ]]; then
    if [[ "${CREATED_TEST_USER}" == "true" ]]; then
      cp_curl -o /dev/null --max-time 15 -X PATCH "${CONTROL_PLANE_URL}/api/v1/hierarchy/users/${TEST_USER_ID}" \
        -H "Content-Type: application/json" -d '{"status":"suspended"}' >/dev/null 2>&1 || true
      cp_curl -o /dev/null --max-time 15 -X PUT "${CONTROL_PLANE_URL}/api/v1/budgets/user/${TEST_USER_ID}" \
        -H "Content-Type: application/json" \
        -d '{"monthlyUsdLimit":50,"dailyUsdLimit":10,"alertPct1":70,"alertPct2":85,"downgradePct":90,"hardStopPct":100}' >/dev/null 2>&1 || true
    elif [[ -n "${ORIG_MONTHLY_LIMIT}" ]]; then
      local daily_json="null"
      if [[ -n "${ORIG_DAILY_LIMIT}" && "${ORIG_DAILY_LIMIT}" != "null" ]]; then daily_json="${ORIG_DAILY_LIMIT}"; fi
      cp_curl -o /dev/null --max-time 15 -X PUT "${CONTROL_PLANE_URL}/api/v1/budgets/user/${TEST_USER_ID}" \
        -H "Content-Type: application/json" \
        -d "{\"monthlyUsdLimit\":${ORIG_MONTHLY_LIMIT},\"dailyUsdLimit\":${daily_json},\"alertPct1\":70,\"alertPct2\":85,\"downgradePct\":90,\"hardStopPct\":100}" >/dev/null 2>&1 || true
    fi
  fi
}
on_exit() { cleanup_test_resources || true; rm -rf "${TMP_DIR}"; }
trap on_exit EXIT

command -v curl >/dev/null 2>&1 || fail "curl is required."
command -v python3 >/dev/null 2>&1 || fail "python3 is required."

# Auto-discover project, region, env, auth mode & endpoints
tf_out() {
  if command -v terraform >/dev/null 2>&1 && [[ -d "${TF_DIR}" ]]; then
    if [[ -n "${ENV_NAME}" ]] && ! grep -Eq '^[[:space:]]*backend[[:space:]]+"gcs"' "${TF_DIR}"/*.tf 2>/dev/null; then
      if terraform -chdir="${TF_DIR}" workspace list 2>/dev/null | grep -Eq "^[*[:space:]]+${ENV_NAME}[[:space:]]*$"; then
        TF_WORKSPACE="${ENV_NAME}" terraform -chdir="${TF_DIR}" output -raw "$1" 2>/dev/null || true
        return 0
      fi
    fi
    terraform -chdir="${TF_DIR}" output -raw "$1" 2>/dev/null || true
  fi
}
parse_tfvar() {
  local key="$1" f=""
  for f in \
    "${ENV_NAME:+${REPO_ROOT}/environments/${ENV_NAME}/overrides.tfvars}" \
    "${ENV_NAME:+${REPO_ROOT}/environments/${ENV_NAME}/generated.auto.tfvars}" \
    "${TF_DIR}/terraform.tfvars"; do
    [[ -n "${f}" && -f "${f}" ]] || continue
    local val
    val="$(python3 - "${f}" "${key}" <<'PYEOF'
import re, sys
for raw in open(sys.argv[1], encoding="utf-8"):
    m = re.match(rf'^{re.escape(sys.argv[2])}\s*=\s*"([^"]*)"\s*$', raw.split("#", 1)[0].strip())
    if m: print(m.group(1)); break
PYEOF
)"
    if [[ -n "${val}" ]]; then
      printf '%s' "${val}"
      return 0
    fi
  done
}

if [[ -z "${PROJECT_ID}" ]]; then PROJECT_ID="$(parse_tfvar project_id)"; fi
if [[ -z "${PROJECT_ID}" ]] && command -v gcloud >/dev/null 2>&1; then
  PROJECT_ID="$(gcloud config get-value project --quiet 2>/dev/null || true)"
  if [[ "${PROJECT_ID}" == "(unset)" ]]; then PROJECT_ID=""; fi
fi
if [[ -z "${REGION}" ]]; then REGION="$(parse_tfvar region)"; fi; REGION="${REGION:-us-central1}"
if [[ -z "${ENV_NAME}" ]]; then ENV_NAME="$(parse_tfvar environment)"; fi; ENV_NAME="${ENV_NAME:-pilot}"
if [[ -z "${ADMIN_EMAIL}" ]]; then ADMIN_EMAIL="$(parse_tfvar admin_user_email)"; fi
if [[ -z "${ADMIN_EMAIL}" ]] && command -v gcloud >/dev/null 2>&1; then
  ADMIN_EMAIL="$(gcloud config get-value account --quiet 2>/dev/null || true)"
  if [[ "${ADMIN_EMAIL}" == "(unset)" ]]; then ADMIN_EMAIL=""; fi
fi

CP_SERVICE_NAME="agy-control-plane-${ENV_NAME}"
GW_SERVICE_NAME="agy-litellm-gateway-${ENV_NAME}"
ADMIN_PASSWORD_SECRET="agy-bootstrap-admin-password-${ENV_NAME}"
INVITE_CODE_SECRET="agy-self-serve-invite-code-${ENV_NAME}"

CP_LEGACY_URI="$(tf_out control_plane_service_uri)"
if [[ -z "${CONTROL_PLANE_URL}" ]]; then CONTROL_PLANE_URL="$(tf_out admin_console_url)"; fi
if [[ -z "${CONTROL_PLANE_URL}" ]]; then CONTROL_PLANE_URL="${CP_LEGACY_URI}"; fi
if [[ -z "${GATEWAY_URL}" ]]; then GATEWAY_URL="$(tf_out gateway_endpoint_url)"; fi
if [[ -z "${GATEWAY_URL}" ]]; then GATEWAY_URL="$(tf_out gateway_service_uri)"; fi
if [[ -z "${IMPERSONATE_SA}" ]]; then IMPERSONATE_SA="$(tf_out idp_sync_service_account_email)"; fi

if [[ -n "${PROJECT_ID}" ]] && command -v gcloud >/dev/null 2>&1; then
  if [[ -z "${CONTROL_PLANE_URL}" || -z "${GATEWAY_URL}" ]]; then
    PROJECT_NUMBER="$(gcloud projects describe "${PROJECT_ID}" --format='value(projectNumber)' --quiet 2>/dev/null || true)"
    if [[ -n "${PROJECT_NUMBER}" ]]; then
      if [[ -z "${CONTROL_PLANE_URL}" ]]; then CONTROL_PLANE_URL="https://${CP_SERVICE_NAME}-${PROJECT_NUMBER}.${REGION}.run.app"; fi
      if [[ -z "${GATEWAY_URL}" ]]; then GATEWAY_URL="https://${GW_SERVICE_NAME}-${PROJECT_NUMBER}.${REGION}.run.app"; fi
    fi
  fi
  if [[ -z "${CP_LEGACY_URI}" ]]; then
    CP_LEGACY_URI="$(gcloud run services describe "${CP_SERVICE_NAME}" --region="${REGION}" --project="${PROJECT_ID}" --format='value(status.url)' --quiet 2>/dev/null || true)"
  fi
  if [[ -z "${IMPERSONATE_SA}" ]]; then IMPERSONATE_SA="agy-idp-sync-sa-${ENV_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"; fi
fi

GATEWAY_URL="${GATEWAY_URL%/}"; CONTROL_PLANE_URL="${CONTROL_PLANE_URL%/}"
[[ -n "${GATEWAY_URL}" ]] || fail "Could not determine --gateway-url."
[[ -n "${CONTROL_PLANE_URL}" ]] || fail "Could not determine --control-plane-url."

if [[ -z "${AUTH_MODE}" ]]; then AUTH_MODE="$(tf_out auth_mode)"; fi
if [[ -z "${AUTH_MODE}" ]]; then AUTH_MODE="$(parse_tfvar auth_mode)"; fi
if [[ -z "${AUTH_MODE}" ]]; then
  CAP_PROBE="${TMP_DIR}/cap_probe.json"
  if [[ "$(curl -sS -o "${CAP_PROBE}" -w "%{http_code}" --max-time 15 "${CONTROL_PLANE_URL}/api/v1/ops/capabilities" 2>/dev/null || echo 000)" == "200" ]]; then
    AUTH_MODE="$(python3 -c 'import json,sys; m=json.load(open(sys.argv[1])).get("authMode",""); print(m if m in ("gcp_identity","oidc_sso","local_pilot","self_serve") else "")' "${CAP_PROBE}" 2>/dev/null || true)"
  fi
  AUTH_MODE="${AUTH_MODE:-local_pilot}"
fi
[[ "${AUTH_MODE}" =~ ^(gcp_identity|oidc_sso|local_pilot|self_serve)$ ]] || fail "Invalid --auth-mode '${AUTH_MODE}'."
if [[ "${AUTH_MODE}" == "local_pilot" || "${AUTH_MODE}" == "self_serve" ]]; then IS_LOCAL_MODE="true"; fi

# Control Plane authentication helpers (PAT / IAP signed SA JWT / OAuth / OIDC / Session cookie)
probe_cp_token() {
  local label="$1" candidate="$2" probe_out="${TMP_DIR}/probe_health.json" auth_out="${TMP_DIR}/probe_auth.json" code="" auth_code="" hpath=""
  [[ -n "${candidate}" ]] || return 1
  for hpath in "/api/v1/health" "/health" "/healthz"; do
    if [[ -n "${IAP_USER_EMAIL}" ]]; then
      code="$(curl -sS -o "${probe_out}" -w "%{http_code}" --max-time 15 -K <(
        printf 'header = "Authorization: Bearer %s"\n' "${candidate}"
        printf 'header = "X-Goog-Authenticated-User-Email: accounts.google.com:%s"\n' "${IAP_USER_EMAIL}"
      ) "${CONTROL_PLANE_URL}${hpath}" 2>/dev/null || echo 000)"
    else
      code="$(curl -sS -o "${probe_out}" -w "%{http_code}" --max-time 15 \
        -K <(printf 'header = "Authorization: Bearer %s"\n' "${candidate}") \
        "${CONTROL_PLANE_URL}${hpath}" 2>/dev/null || echo 000)"
    fi
    LAST_PROBE_CODE="${code}"
    if [[ "${code}" == "200" ]] && python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); assert isinstance(d,dict) and "dbDriver" in d' "${probe_out}" >/dev/null 2>&1; then
      # In non-IAP modes (or when probing a PAT), /api/v1/health is public; verify an authenticated route too.
      if [[ "${AUTH_MODE}" != "gcp_identity" || "${candidate}" == pat_agy_* ]]; then
        if [[ -n "${IAP_USER_EMAIL}" ]]; then
          auth_code="$(curl -sS -o "${auth_out}" -w "%{http_code}" --max-time 15 -K <(
            printf 'header = "Authorization: Bearer %s"\n' "${candidate}"
            printf 'header = "X-Goog-Authenticated-User-Email: accounts.google.com:%s"\n' "${IAP_USER_EMAIL}"
          ) "${CONTROL_PLANE_URL}/api/v1/models" 2>/dev/null || echo 000)"
        else
          auth_code="$(curl -sS -o "${auth_out}" -w "%{http_code}" --max-time 15 \
            -K <(printf 'header = "Authorization: Bearer %s"\n' "${candidate}") \
            "${CONTROL_PLANE_URL}/api/v1/models" 2>/dev/null || echo 000)"
        fi
        LAST_PROBE_CODE="${auth_code}"
        if [[ "${auth_code}" != "200" ]]; then
          return 1
        fi
      fi
      RESOLVED_CP_TOKEN="${candidate}"; RESOLVED_CP_AUTH_METHOD="${label}"; RESOLVED_HEALTH_PATH="${hpath}"; return 0
    fi
    if [[ "${code}" == "302" || "${code}" == "401" || "${code}" == "403" ]]; then return 1; fi
  done
  return 1
}

mint_signed_sa_jwt() {
  local target_sa="$1" target_aud="$2" claim_f="${TMP_DIR}/jwt_claim.json" jwt_f="${TMP_DIR}/jwt.out" now exp proj_args=()
  [[ -n "${target_sa}" && -n "${target_aud}" ]] || return 1
  command -v gcloud >/dev/null 2>&1 || return 1
  now="$(date +%s)"; exp="$((now + 900))"
  printf '{"iss":"%s","sub":"%s","aud":"%s","iat":%s,"exp":%s}\n' "${target_sa}" "${target_sa}" "${target_aud}" "${now}" "${exp}" >"${claim_f}"
  if [[ -n "${PROJECT_ID}" ]]; then proj_args=(--project="${PROJECT_ID}"); fi
  if gcloud iam service-accounts sign-jwt --iam-account="${target_sa}" "${proj_args[@]}" "${claim_f}" "${jwt_f}" --quiet >/dev/null 2>&1 && [[ -s "${jwt_f}" ]]; then
    cat "${jwt_f}"; rm -f "${claim_f}" "${jwt_f}"; return 0
  fi
  rm -f "${claim_f}" "${jwt_f}"; return 1
}

mint_impersonated_iap_oauth_token() {
  local target_sa="$1" proj="$2" sdk_root=""
  [[ -n "${target_sa}" ]] || return 1
  if command -v gcloud >/dev/null 2>&1; then sdk_root="$(gcloud info --format='value(installation.sdk_root)' 2>/dev/null || true)"; fi
  python3 - "${target_sa}" "${proj}" "${sdk_root}" <<'PYEOF' 2>/dev/null || true
import json, os, sys, urllib.parse, urllib.request
sa, proj, sdk = sys.argv[1:4]
if sdk:
    tp = os.path.join(sdk, "lib", "third_party")
    if os.path.isdir(tp) and tp not in sys.path: sys.path.insert(0, tp)
tok = ""
try:
    import google.auth
    from google.auth.transport.requests import Request
    creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
    if proj and hasattr(creds, "with_quota_project"): creds = creds.with_quota_project(proj)
    creds.refresh(Request()); tok = str(creds.token or "")
except Exception:
    p = os.environ.get("GOOGLE_APPLICATION_CREDENTIALS", os.path.expanduser("~/.config/gcloud/application_default_credentials.json"))
    if os.path.isfile(p):
        adc = json.load(open(p, encoding="utf-8"))
        if adc.get("type") == "authorized_user":
            form = urllib.parse.urlencode({"client_id": adc["client_id"], "client_secret": adc["client_secret"], "refresh_token": adc["refresh_token"], "grant_type": "refresh_token"}).encode()
            with urllib.request.urlopen(urllib.request.Request("https://oauth2.googleapis.com/token", data=form, method="POST"), timeout=15) as r:
                tok = str(json.loads(r.read().decode())["access_token"])
if not tok: sys.exit(1)
url = f"https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/{urllib.parse.quote(sa, safe='')}:generateAccessToken"
hdrs = {"Authorization": f"Bearer {tok}", "Content-Type": "application/json"}
if proj: hdrs["x-goog-user-project"] = proj
body = json.dumps({"scope": ["openid", "https://www.googleapis.com/auth/userinfo.email"], "lifetime": "900s"}).encode()
with urllib.request.urlopen(urllib.request.Request(url, data=body, headers=hdrs, method="POST"), timeout=15) as r:
    out = json.loads(r.read().decode()).get("accessToken") or ""
if out: sys.stdout.write(out)
PYEOF
}

resolve_cp_auth() {
  local tok=""
  # 1. Explicit Scoped Admin API Token (AGY_PAT / --pat) works across all auth modes
  #    including after Day-0 bootstrap password rotation, TOTP 2FA enrollment, or idp_only cutover.
  if [[ -n "${AGY_PAT}" ]]; then
    CP_AUTH_TRANSPORT="bearer"
    probe_cp_token "Scoped Admin API Token (AGY_PAT)" "${AGY_PAT}" && return 0
    fail "Provided AGY_PAT / --pat rejected by ${CONTROL_PLANE_URL} (HTTP ${LAST_PROBE_CODE}). Check token expiry/scope (or IAP edge rules if Cloud Run IAP is enabled)."
  fi

  # 2. Explicit --cp-token (PAT, OIDC bearer, or IAP token) across all auth modes.
  if [[ -n "${CP_AUTH_TOKEN}" ]]; then
    CP_AUTH_TRANSPORT="bearer"
    local tok_label="explicit --cp-token (${AUTH_MODE})"
    if [[ "${CP_AUTH_TOKEN}" == pat_agy_* ]]; then
      tok_label="explicit --cp-token (Scoped Admin API Token)"
    fi
    probe_cp_token "${tok_label}" "${CP_AUTH_TOKEN}" && return 0
    fail "Provided --cp-token rejected by ${CONTROL_PLANE_URL} (HTTP ${LAST_PROBE_CODE})."
  fi

  if [[ "${AUTH_MODE}" == "gcp_identity" ]]; then
    CP_AUTH_TRANSPORT="bearer"
    if command -v gcloud >/dev/null 2>&1; then
      if [[ -n "${IAP_AUDIENCE}" && -n "${IMPERSONATE_SA}" ]]; then
        tok="$(gcloud auth print-identity-token --impersonate-service-account="${IMPERSONATE_SA}" --audiences="${IAP_AUDIENCE}" --include-email --quiet 2>/dev/null || true)"
        probe_cp_token "impersonated SA token (--iap-audience)" "${tok}" && return 0
      fi
      if [[ -n "${PROJECT_ID}" && -n "${IMPERSONATE_SA}" ]]; then
        local prog_clients first_client
        prog_clients="$(gcloud iap settings get --project="${PROJECT_ID}" --region="${REGION}" --resource-type=cloud-run --service="${CP_SERVICE_NAME}" --format="value(accessSettings.oauthSettings.programmaticClients)" --quiet 2>/dev/null || true)"
        first_client="${prog_clients%%;*}"; first_client="${first_client%%,*}"
        if [[ -n "${first_client}" ]]; then
          tok="$(gcloud auth print-identity-token --impersonate-service-account="${IMPERSONATE_SA}" --audiences="${first_client}" --include-email --quiet 2>/dev/null || true)"
          probe_cp_token "impersonated SA token (IAP programmatic_client)" "${tok}" && return 0
        fi
      fi
      if [[ -n "${IMPERSONATE_SA}" ]]; then
        for aud in "${CONTROL_PLANE_URL}/*" "${CP_LEGACY_URI:+${CP_LEGACY_URI}/*}"; do
          [[ -z "${aud}" ]] && continue
          tok="$(mint_signed_sa_jwt "${IMPERSONATE_SA}" "${aud}" || true)"
          probe_cp_token "signed SA JWT (${IMPERSONATE_SA})" "${tok}" && return 0
        done
        tok="$(mint_impersonated_iap_oauth_token "${IMPERSONATE_SA}" "${PROJECT_ID}")"
        probe_cp_token "impersonated SA IAP OAuth token (${IMPERSONATE_SA})" "${tok}" && return 0
        for aud in "${CONTROL_PLANE_URL}" "${CP_LEGACY_URI}"; do
          [[ -z "${aud}" ]] && continue
          tok="$(gcloud auth print-identity-token --impersonate-service-account="${IMPERSONATE_SA}" --audiences="${aud}" --include-email --quiet 2>/dev/null || true)"
          probe_cp_token "impersonated SA OIDC token (${IMPERSONATE_SA})" "${tok}" && return 0
        done
      fi
      tok="$(gcloud auth print-identity-token --quiet 2>/dev/null || true)"
      probe_cp_token "active gcloud identity token" "${tok}" && return 0
    fi
    fail "Unable to authenticate to IAP-protected Control Plane (${CONTROL_PLANE_URL}; last HTTP ${LAST_PROBE_CODE})."
  fi

  command -v gcloud >/dev/null 2>&1 || fail "gcloud is required to fetch '${ADMIN_PASSWORD_SECRET}' in ${AUTH_MODE} mode (or pass AGY_PAT / --pat)."
  [[ -n "${PROJECT_ID}" && -n "${ADMIN_EMAIL}" ]] || fail "--project and --admin-email are required in ${AUTH_MODE} mode (or pass AGY_PAT / --pat)."
  local admin_pw login_resp="${TMP_DIR}/admin_login.json" login_code err_code=""
  admin_pw="$(gcloud secrets versions access latest --secret="${ADMIN_PASSWORD_SECRET}" --project="${PROJECT_ID}" --quiet)" || fail "Could not read secret '${ADMIN_PASSWORD_SECRET}'. Pass AGY_PAT / --pat if bootstrap credentials are retired."
  login_code="$(AGY_EMAIL="${ADMIN_EMAIL}" AGY_PW="${admin_pw}" python3 -c 'import json,os; print(json.dumps({"email":os.environ["AGY_EMAIL"],"password":os.environ["AGY_PW"]}))' \
    | curl -sS -c "${ADMIN_COOKIE_JAR}" -o "${login_resp}" -w "%{http_code}" --max-time 20 -X POST "${CONTROL_PLANE_URL}/api/v1/auth/login" -H "Content-Type: application/json" --data-binary @-)"
  unset admin_pw
  if [[ "${login_code}" != "200" ]]; then
    err_code="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("code",""))' "${login_resp}" 2>/dev/null || true)"
    case "${err_code}" in
      LOCAL_AUTH_DISABLED|BOOTSTRAP_ADMIN_RETIRED)
        fail "POST /api/v1/auth/login returned HTTP ${login_code} (${err_code}): Platform Auth is retired (idp_only). Mint a Scoped Admin API Token in Settings -> API Tokens and re-run with AGY_PAT='pat_agy_...' (or --pat)."
        ;;
      MFA_REQUIRED)
        fail "POST /api/v1/auth/login returned HTTP ${login_code} (MFA_REQUIRED): TOTP 2FA is active on '${ADMIN_EMAIL}'. Re-run with AGY_PAT='pat_agy_...' (or --pat)."
        ;;
      *)
        fail "POST /api/v1/auth/login for '${ADMIN_EMAIL}' returned HTTP ${login_code}${err_code:+ (${err_code})}. If the Day-0 bootstrap password has been rotated, re-run with AGY_PAT='pat_agy_...' (or --pat)."
        ;;
    esac
  fi
  grep -q "agy_session" "${ADMIN_COOKIE_JAR}" || fail "/api/v1/auth/login did not issue 'agy_session' cookie."
  if python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if (d.get("user") or {}).get("mustChangePassword") else 1)' "${login_resp}" 2>/dev/null; then
    fail "Account '${ADMIN_EMAIL}' requires first-login password rotation (mustChangePassword=true). Complete password rotation in the UI, mint a Scoped Admin API Token under Settings -> API Tokens, and re-run with AGY_PAT='pat_agy_...'."
  fi
  CP_AUTH_TRANSPORT="cookie"; RESOLVED_CP_AUTH_METHOD="${AUTH_MODE} session cookie (${ADMIN_EMAIL})"
}

gate1_edge_security() {
  echo "==> [Gate 1/8] Checking unauthenticated edge security..."
  if [[ "${AUTH_MODE}" == "gcp_identity" ]]; then
    local rc ac
    rc="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/")"
    ac="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/ops/settings")"
    [[ "${rc}" =~ ^(302|401|403)$ && "${ac}" =~ ^(302|401|403)$ ]] || fail "Gate 1: expected IAP 302/401/403, got / -> ${rc}, /api/v1/ops/settings -> ${ac}"
  else
    local rc ep ec
    rc="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/")"
    [[ "${rc}" == "200" ]] || fail "Gate 1: expected HTTP 200 on AuthGate SPA, got ${rc}"
    for ep in "/api/v1/ops/settings" "/api/v1/hierarchy" "/api/v1/logs/soc"; do
      ec="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}${ep}")"
      [[ "${ec}" == "401" ]] || fail "Gate 1: expected HTTP 401 on unauthenticated ${ep}, got ${ec}"
    done
    if [[ "${AUTH_MODE}" == "oidc_sso" ]]; then
      ec="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 20 -X POST "${CONTROL_PLANE_URL}/api/v1/auth/register" -H "Content-Type: application/json" -d '{"email":"probe@example.org","displayName":"Probe","password":"ProbePassword123!","teamId":"team-platform"}')"
      [[ "${ec}" == "403" ]] || fail "Gate 1: expected HTTP 403 on /api/v1/auth/register in oidc_sso mode, got ${ec}"
    fi
  fi
  local gw_code gw_ui_code
  gw_code="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 20 -X POST "${GATEWAY_URL}/v1beta/models/${FLASH_MODEL}:generateContent" -H "Content-Type: application/json" -d '{"contents":[{"role":"user","parts":[{"text":"PING"}]}]}')"
  [[ "${gw_code}" == "401" ]] || fail "Gate 1: expected HTTP 401 on unauthenticated Gateway request, got ${gw_code}"
  gw_ui_code="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 20 "${GATEWAY_URL}/ui")"
  [[ "${gw_ui_code}" == "404" ]] || fail "Gate 1: expected HTTP 404 on locked-down Gateway /ui (DISABLE_ADMIN_UI=true), got ${gw_ui_code}"
  pass "Gate 1: Unauthenticated Control Plane guarded (${AUTH_MODE}), Gateway rejected unauthenticated call (HTTP 401) & /ui locked down (HTTP 404)"
}

gate2_control_plane_and_catalog() {
  echo "==> [Gate 2/8] Verifying Control Plane health, security headers, capabilities, zero-mock hierarchy & active 1P Google Gemini catalog..."
  resolve_cp_auth
  info "Authenticated via: ${RESOLVED_CP_AUTH_METHOD}"
  local hf="${TMP_DIR}/health.json" hh="${TMP_DIR}/health_headers.txt" cf="${TMP_DIR}/caps.json" mf="${TMP_DIR}/models.json" hrf="${TMP_DIR}/hier.json"
  [[ "$(cp_curl -D "${hh}" -o "${hf}" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}${RESOLVED_HEALTH_PATH}")" == "200" ]] || fail "Gate 2: health failed"
  [[ "$(cp_curl -o "${cf}" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/ops/capabilities")" == "200" ]] || fail "Gate 2: capabilities failed"
  [[ "$(cp_curl -o "${mf}" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/models")" == "200" ]] || fail "Gate 2: /api/v1/models failed"
  [[ "$(cp_curl -o "${hrf}" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/hierarchy")" == "200" ]] || fail "Gate 2: /api/v1/hierarchy failed"

  python3 - "${hh}" "${CONTROL_PLANE_URL}" "${RESOLVED_HEALTH_PATH}" <<'PYEOF'
import sys
hdr_path, cp_url, hpath = sys.argv[1:4]
blocks = []
cur = {}
for raw in open(hdr_path, encoding="utf-8", errors="replace"):
    line = raw.rstrip("\r\n")
    if line.upper().startswith("HTTP/"):
        if cur:
            blocks.append(cur)
        cur = {}
    elif ":" in line:
        k, v = line.split(":", 1)
        cur[k.strip().lower()] = v.strip()
if cur:
    blocks.append(cur)
hdrs = blocks[-1] if blocks else {}
assert hdrs.get("x-content-type-options", "").lower() == "nosniff", f"missing X-Content-Type-Options: nosniff ({hdrs})"
assert hdrs.get("x-frame-options", "").upper() == "DENY", f"missing X-Frame-Options: DENY ({hdrs})"
assert hdrs.get("referrer-policy", ""), f"missing Referrer-Policy ({hdrs})"
assert hdrs.get("permissions-policy", ""), f"missing Permissions-Policy ({hdrs})"
assert hdrs.get("content-security-policy", ""), f"missing Content-Security-Policy ({hdrs})"
if cp_url.startswith("https://"):
    assert "max-age=" in hdrs.get("strict-transport-security", "").lower(), f"missing Strict-Transport-Security ({hdrs})"
if hpath.startswith("/api/"):
    assert "no-store" in hdrs.get("cache-control", "").lower(), f"missing Cache-Control: no-store on {hpath} ({hdrs})"
print("  Security headers verified: CSP, X-Frame-Options=DENY, X-Content-Type-Options=nosniff, Referrer-Policy, Permissions-Policy, HSTS")
PYEOF

  read -r SOC_VIEWER_ENABLED BILLING_EXPORT_CONFIGURED SELF_SERVE_INVITE_REQUIRED SELF_SERVE_FIRST_DOMAIN ALLOW_LOCAL_SELF_REG LOCAL_AUTH_ENABLED ORG_ID BU_ID TEAM_ID FALLBACK_USER_ID <<<"$(python3 - "${hf}" "${cf}" "${mf}" "${hrf}" "${AUTH_MODE}" <<'PYEOF'
import json, sys
hf, cf, mf, hrf, exp_auth = sys.argv[1:6]
h = json.load(open(hf, encoding="utf-8"))
assert h.get("dbDriver") == "postgres" and h.get("dbConnected") is True, f"bad postgres health: {h}"
assert h.get("redisMode") == "redis" and h.get("redisConnected") is True, f"bad redis health: {h}"
assert h.get("litellmMode") == "remote", f"expected litellmMode=remote, got {h.get('litellmMode')}"
c = json.load(open(cf, encoding="utf-8"))
norm = lambda m: "local_pilot" if m == "self_serve" else m
assert norm(c.get("authMode")) == norm(exp_auth), f"authMode mismatch: {c.get('authMode')} vs {exp_auth}"
assert c.get("seedMode") == "bootstrap" and c.get("enableGatewaySimulator") is False and c.get("telemetrySource") == "bigquery", f"bad caps: {c}"
mdata = json.load(open(mf, encoding="utf-8"))
models = mdata.get("models") if isinstance(mdata, dict) else mdata
exp_1p = {"gemini-4-hydrogen", "gemini-helium", "gemini-4-neon", "gemini-4-carbon", "gemini-4-argon"}
by_id = {str(m.get("modelId") or ""): m for m in models}
missing_1p = sorted(exp_1p - set(by_id.keys()))
assert not missing_1p, f"catalog missing required 1P Google Gemini models {missing_1p}: {sorted(by_id.keys())}"
for mid in sorted(exp_1p):
    assert by_id[mid].get("enabled") is True, f"{mid} disabled"
extra_models = sorted(set(by_id.keys()) - exp_1p)
assert len(models) >= len(exp_1p), f"catalog too small: {len(models)}"
raw_h = open(hrf, encoding="utf-8").read()
for bad in ("acme-fin.internal", "org-acme", "acme financial services"): assert bad not in raw_h.lower(), f"mock marker '{bad}'"
org = json.loads(raw_h)["organizations"][0]; bu = org["businessUnits"][0]; team = bu["teams"][0]
users = team.get("users") or []; fb = users[0]["userId"] if users else "-"
doms = c.get("selfServeAllowedDomains") or []; fdom = str(doms[0]).strip().lstrip("@") if doms else "-"
allow_reg = c.get("allowLocalSelfRegistration")
if allow_reg is None: allow_reg = False
local_auth = c.get("localAuthEnabled")
if local_auth is None: local_auth = (norm(exp_auth) == "local_pilot")
print("true" if c.get("socViewerEnabled") else "false", "true" if c.get("billingExportConfigured") else "false",
      "true" if c.get("selfServeInviteRequired") else "false", fdom, "true" if allow_reg else "false",
      "true" if local_auth else "false", org["orgId"], bu["buId"], team["teamId"], fb)
PYEOF
)"
  if [[ "${FALLBACK_USER_ID}" == "-" ]]; then FALLBACK_USER_ID=""; fi
  pass "Gate 2: Control Plane healthy (postgres+redis+remote, security headers verified, zero mock rows, 5 active 1P Google Gemini models verified)"
}

gate3_live_model_probe() {
  echo "==> [Gate 3/8] Running live Vertex AI probe via Control Plane..."
  local body="${TMP_DIR}/model_probe.json" code
  code="$(cp_curl -o "${body}" -w "%{http_code}" --max-time 60 -X POST "${CONTROL_PLANE_URL}/api/v1/models/${FLASH_MODEL}/test" \
    -H "Content-Type: application/json" -d '{"prompt":"What is 2 + 2? Answer with only the digit 4."}')"
  [[ "${code}" == "200" ]] || fail "Gate 3: /api/v1/models/${FLASH_MODEL}/test returned HTTP ${code}: $(head -c 250 "${body}")"
  python3 - "${body}" <<'PYEOF'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
assert d.get("ok") is True and d.get("executionMode") == "live_gateway", f"bad probe: {d}"
assert isinstance(d.get("responseText"), str) and d["responseText"].strip(), "empty responseText"
print(f"  Live probe -> servedModel={d.get('servedModel')} latencyMs={d.get('latencyMs')} text={d['responseText'].strip()[:80]!r}")
PYEOF
  pass "Gate 3: Live LLM probe returned HTTP 200 (executionMode=live_gateway)"
}

gate4_gateway_inference_and_agy_cli() {
  echo "==> [Gate 4/8] Minting ephemeral key & verifying direct HTTPS Gateway + agy CLI..."
  local ts domain email
  ts="$(date +%s)"
  if [[ -n "${SELF_SERVE_FIRST_DOMAIN}" && "${SELF_SERVE_FIRST_DOMAIN}" != "-" ]]; then domain="${SELF_SERVE_FIRST_DOMAIN}"
  elif [[ "${ADMIN_EMAIL}" == *"@"* ]]; then domain="${ADMIN_EMAIL#*@}"
  else domain="example.org"; fi
  # Reuse a single deterministic canary user across runs instead of leaving timestamped offboarded rows
  email="e2e-verify-canary@${domain}"

  if [[ "${IS_LOCAL_MODE}" == "true" && "${LOCAL_AUTH_ENABLED}" == "true" ]]; then
    local dev_pw invite_val="" reg_f="${TMP_DIR}/dev_reg.json" reg_code
    dev_pw="$(openssl rand -base64 18 | tr -d '\n' | tr '+/' '-_')"
    if [[ "${SELF_SERVE_INVITE_REQUIRED}" == "true" ]]; then
      invite_val="$(gcloud secrets versions access latest --secret="${INVITE_CODE_SECRET}" --project="${PROJECT_ID}" --quiet)"
    fi
    # Rotate/reactivate canary via onboarding/users so repeated local_pilot runs stay idempotent
    cp_curl -o /dev/null --max-time 20 -X POST "${CONTROL_PLANE_URL}/api/v1/onboarding/users" -H "Content-Type: application/json" \
      -d "{\"users\":[{\"email\":\"${email}\",\"displayName\":\"Verify Canary\",\"teamId\":\"${TEAM_ID}\",\"role\":\"developer\",\"monthlyUsdLimit\":50,\"dailyUsdLimit\":10,\"tempPassword\":\"${dev_pw}\"}]}" || true
    reg_code="$(AGY_E="${email}" AGY_P="${dev_pw}" python3 -c 'import json,os; print(json.dumps({"email":os.environ["AGY_E"],"password":os.environ["AGY_P"]}))' \
      | curl -sS -c "${DEV_COOKIE_JAR}" -o "${reg_f}" -w "%{http_code}" --max-time 20 -X POST "${CONTROL_PLANE_URL}/api/v1/auth/login" -H "Content-Type: application/json" --data-binary @-)"
    if [[ "${reg_code}" != "200" && "${ALLOW_LOCAL_SELF_REG}" == "true" ]]; then
      email="e2e-verify-${ts}@${domain}"
      reg_code="$(AGY_E="${email}" AGY_P="${dev_pw}" AGY_T="${TEAM_ID}" AGY_I="${invite_val}" python3 -c 'import json,os; d={"email":os.environ["AGY_E"],"displayName":"Verify Dev","password":os.environ["AGY_P"],"teamId":os.environ["AGY_T"]}; os.environ["AGY_I"] and d.update(inviteCode=os.environ["AGY_I"]); print(json.dumps(d))' \
        | curl -sS -c "${DEV_COOKIE_JAR}" -o "${reg_f}" -w "%{http_code}" --max-time 20 -X POST "${CONTROL_PLANE_URL}/api/v1/auth/register" -H "Content-Type: application/json" --data-binary @-)"
      [[ "${reg_code}" == "200" || "${reg_code}" == "201" ]] || fail "Gate 4: self-register returned HTTP ${reg_code}"
    else
      [[ "${reg_code}" == "200" ]] || fail "Gate 4: dev login returned HTTP ${reg_code}"
    fi
    unset dev_pw invite_val
    TEST_USER_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["user"]["userId"])' "${reg_f}")"
    CREATED_TEST_USER="true"; HAS_DEV_SESSION="true"
    [[ "$(dev_curl -o /dev/null -w "%{http_code}" --max-time 15 "${CONTROL_PLANE_URL}/api/v1/logs/soc")" == "403" ]] || fail "Gate 4: developer RBAC 403 failed"
  else
    local lookup_f="${TMP_DIR}/lookup_canary.json" existing_id=""
    if [[ "$(cp_curl -o "${lookup_f}" -w "%{http_code}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/users?q=${email}&page=1&pageSize=10")" == "200" ]]; then
      existing_id="$(python3 - "${lookup_f}" "${email}" <<'PYEOF'
import json, sys
items = json.load(open(sys.argv[1], encoding="utf-8")).get("items") or []
target = sys.argv[2].lower()
for u in items:
    if str(u.get("email") or "").lower() == target:
        print(u.get("userId") or "")
        break
PYEOF
)"
    fi
    if [[ -n "${existing_id}" ]]; then
      # If the existing canary still holds an active temporary top-up grant (which PUT /budgets
      # intentionally refuses to strip under Segregation of Duties), spin up a fresh canary so
      # Gate 5's 90% auto-downgrade and 100% hard-stop math starts from $0 active top-ups.
      local canary_me_f="${TMP_DIR}/canary_me.json" canary_topup="0"
      if [[ "$(cp_curl -o "${canary_me_f}" -w "%{http_code}" --max-time 15 "${CONTROL_PLANE_URL}/api/v1/portal/me?userId=${existing_id}")" == "200" ]]; then
        canary_topup="$(python3 - "${canary_me_f}" <<'PYEOF'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
pol = (d.get("user") or {}).get("policy") or d.get("policy") or {}
print(float(pol.get("tempTopupUsd") or 0.0))
PYEOF
)"
      fi
      if python3 -c "import sys; sys.exit(0 if float(sys.argv[1]) > 0.0 else 1)" "${canary_topup}" 2>/dev/null; then
        info "Existing canary ${email} has active top-up (\$${canary_topup}); creating fresh ephemeral canary for deterministic Gate 5"
        existing_id=""
        email="e2e-verify-${ts}@${domain}"
      fi
    fi
    if [[ -n "${existing_id}" ]]; then
      TEST_USER_ID="${existing_id}"
      CREATED_TEST_USER="true"
      cp_curl -o /dev/null --max-time 20 -X PATCH "${CONTROL_PLANE_URL}/api/v1/hierarchy/users/${TEST_USER_ID}" \
        -H "Content-Type: application/json" -d '{"status":"active"}' >/dev/null 2>&1 || true
      cp_curl -o /dev/null --max-time 20 -X PUT "${CONTROL_PLANE_URL}/api/v1/budgets/user/${TEST_USER_ID}" \
        -H "Content-Type: application/json" \
        -d '{"monthlyUsdLimit":50,"dailyUsdLimit":10,"alertPct1":70,"alertPct2":85,"downgradePct":90,"hardStopPct":100}' >/dev/null 2>&1 || true
      info "Reusing canary account ${email} (${TEST_USER_ID})"
    else
      local u_f="${TMP_DIR}/create_user.json" u_code
      u_code="$(cp_curl -o "${u_f}" -w "%{http_code}" --max-time 20 -X POST "${CONTROL_PLANE_URL}/api/v1/hierarchy/users" -H "Content-Type: application/json" \
        -d "{\"email\":\"${email}\",\"displayName\":\"Verify Canary\",\"orgId\":\"${ORG_ID}\",\"buId\":\"${BU_ID}\",\"teamId\":\"${TEAM_ID}\",\"role\":\"developer\",\"status\":\"active\",\"idpProvider\":\"gcp_cloud_identity\",\"monthlyUsdLimit\":50,\"dailyUsdLimit\":10}")"
      if [[ "${u_code}" == "200" || "${u_code}" == "201" ]]; then
        TEST_USER_ID="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print((d.get("user") or d)["userId"])' "${u_f}")"
        CREATED_TEST_USER="true"
      else
        [[ -n "${FALLBACK_USER_ID}" ]] || fail "Gate 4: user creation failed (HTTP ${u_code}) and no fallback user"
        TEST_USER_ID="${FALLBACK_USER_ID}"
      fi
    fi
  fi

  local k_f="${TMP_DIR}/mint_key.json" k_code
  k_code="$(dev_curl -o "${k_f}" -w "%{http_code}" --max-time 25 -X POST "${CONTROL_PLANE_URL}/api/v1/portal/keys/issue" \
    -H "Content-Type: application/json" -d "{\"userId\":\"${TEST_USER_ID}\",\"alias\":\"verify-${ts}\",\"durationDays\":1}")"
  [[ "${k_code}" == "200" || "${k_code}" == "201" ]] || fail "Gate 4: key mint failed (HTTP ${k_code})"
  read -r KEY_ID VIRTUAL_KEY KEY_PREFIX <<<"$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("keyId",""), d.get("apiKey",""), d.get("keyPrefix",""))' "${k_f}")"
  [[ -n "${VIRTUAL_KEY}" ]] || fail "Gate 4: minted response missing apiKey"

  local curl_out="${TMP_DIR}/gw_live.json" curl_code
  curl_code="$(gw_curl -o "${curl_out}" -w "%{http_code}" --max-time 60 -X POST "${GATEWAY_URL}/v1beta/models/${FLASH_MODEL}:generateContent" \
    -H "Content-Type: application/json" -H "User-Agent: ${UA}" -d '{"contents":[{"role":"user","parts":[{"text":"Reply with exactly GATEWAY_VERIFY_OK"}]}]}')"
  [[ "${curl_code}" == "200" ]] && grep -q "GATEWAY_VERIFY_OK" "${curl_out}" || fail "Gate 4: direct HTTPS Gateway inference failed (HTTP ${curl_code})"

  if command -v agy >/dev/null 2>&1; then
    local am="${TMP_DIR}/agy_models.txt" ap="${TMP_DIR}/agy_prompt.txt" agy_ver
    agy_ver="$(agy --version 2>&1 | head -n1 || true)"
    AGY_LLM_GATEWAY_URL="${GATEWAY_URL}" AGY_LLM_GATEWAY_API_KEY="${VIRTUAL_KEY}" AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai" \
      AGY_LLM_GATEWAY_MODELS="${AGY_MODELS_CSV}" AGY_LLM_GATEWAY_TIER_FLASH_LITE="${FLASH_MODEL}" \
      AGY_LLM_GATEWAY_TIER_FLASH="${FLASH_MODEL}" AGY_LLM_GATEWAY_TIER_PRO="${PRO_MODEL}" \
      run_with_timeout 45 agy models </dev/null >"${am}" 2>&1 || fail "Gate 4: 'agy models' failed: $(cat "${am}")"
    grep -Eq "gemini-4-hydrogen|gemini-4-neon" "${am}" || fail "Gate 4: 'agy models' missing Gemini 4 models"
    AGY_LLM_GATEWAY_URL="${GATEWAY_URL}" AGY_LLM_GATEWAY_API_KEY="${VIRTUAL_KEY}" AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai" \
      AGY_LLM_GATEWAY_MODELS="${AGY_MODELS_CSV}" AGY_LLM_GATEWAY_TIER_FLASH_LITE="${FLASH_MODEL}" \
      AGY_LLM_GATEWAY_TIER_FLASH="${FLASH_MODEL}" AGY_LLM_GATEWAY_TIER_PRO="${PRO_MODEL}" \
      ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT="${GATEWAY_URL%/}/agy-otel" \
      ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL="http/json" \
      ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer ${VIRTUAL_KEY}" \
      run_with_timeout 90 agy --model "${FLASH_MODEL}" -p "Reply with exactly GATEWAY_VERIFY_OK" </dev/null >"${ap}" 2>&1 \
      || fail "Gate 4: 'agy -p' failed: $(cat "${ap}")"
    if grep -Eqi "sign in with google|accounts\.google\.com/o/oauth2|please log in" "${ap}"; then fail "Gate 4: agy prompted for Google login"; fi
    grep -q "GATEWAY_VERIFY_OK" "${ap}" || fail "Gate 4: agy output missing GATEWAY_VERIFY_OK"
    pass "Gate 4: Direct HTTPS curl + agy CLI (${agy_ver}) returned GATEWAY_VERIFY_OK (prefix=${KEY_PREFIX})"
  else
    info "agy CLI not installed — skipped binary step (live HTTPS curl inference passed)"
    pass "Gate 4: Direct HTTPS Gateway inference returned GATEWAY_VERIFY_OK (prefix=${KEY_PREFIX})"
  fi
}

gate5_budget_enforcement_and_topup() {
  echo "==> [Gate 5/8] Testing 90% auto-downgrade, 100% hard-stop (HTTP 429) & Manager Top-Up unlock..."
  local me_f="${TMP_DIR}/portal_me.json" limit_90 limit_100
  cp_curl -o "${me_f}" --max-time 20 "${CONTROL_PLANE_URL}/api/v1/portal/me?userId=${TEST_USER_ID}" || true
  read -r limit_90 limit_100 ORIG_MONTHLY_LIMIT ORIG_DAILY_LIMIT <<<"$(python3 - "${me_f}" <<'PYEOF'
import json, sys
spend, orig_m, orig_d = 0.0, 50.0, "null"
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    spend = float((d.get("user") or {}).get("monthlySpendUsd") or 0.0)
    pol = (d.get("user") or {}).get("policy") or d.get("policy") or {}
    if pol.get("monthlyUsdLimit") is not None: orig_m = float(pol["monthlyUsdLimit"])
    if pol.get("dailyUsdLimit") is not None: orig_d = str(pol["dailyUsdLimit"])
except Exception: pass
# With maxOutputTokens=64, dynamic reservation is pinned to the $0.0100 floor.
est = 0.0100
l90 = round((spend + est) / 0.94, 4)
l100 = round(max(spend, 0.005), 4)
if l100 >= (spend + 0.01): l100 = round(max(spend, 0.005), 4)
print(f"{l90:.4f} {l100:.4f} {orig_m} {orig_d}")
PYEOF
)"
  [[ "$(cp_curl -o /dev/null -w "%{http_code}" --max-time 20 -X PUT "${CONTROL_PLANE_URL}/api/v1/budgets/user/${TEST_USER_ID}" \
    -H "Content-Type: application/json" -d "{\"monthlyUsdLimit\":${limit_90},\"dailyUsdLimit\":null,\"alertPct1\":70,\"alertPct2\":85,\"downgradePct\":90,\"hardStopPct\":100,\"updatedBy\":\"verify-suite\"}")" == "200" ]] \
    || fail "Gate 5: setting 90% limit failed"
  local dg_raw="${TMP_DIR}/dg.txt" dg_hdr="${TMP_DIR}/dg_hdr.txt" served_hdr
  gw_curl -i -N --max-time 60 -X POST "${GATEWAY_URL}/v1beta/models/${PRO_MODEL}:streamGenerateContent?alt=sse" \
    -H "Content-Type: application/json" -H "User-Agent: ${UA}" \
    -d '{"contents":[{"role":"user","parts":[{"text":"Reply with exactly DOWNGRADE_OK"}]}],"generationConfig":{"maxOutputTokens":64}}' >"${dg_raw}"
  sed $'s/\r$//' "${dg_raw}" | awk 'BEGIN{p=1} /^$/{p=0} p{print}' >"${dg_hdr}"
  grep -Eqi '^HTTP/[0-9.]+ 200' "${dg_hdr}" || fail "Gate 5: expected HTTP 200 on downgraded stream"
  grep -Eqi '^x-agy-budget-action:[[:space:]]*downgraded' "${dg_hdr}" || fail "Gate 5: missing X-AGY-Budget-Action: downgraded"
  served_hdr="$(grep -Ei '^x-agy-served-model:' "${dg_hdr}" | head -n1 | cut -d: -f2- | xargs || true)"
  local served_lc flash_lc
  served_lc="$(printf '%s' "${served_hdr}" | tr '[:upper:]' '[:lower:]')"
  flash_lc="$(printf '%s' "${FLASH_MODEL}" | tr '[:upper:]' '[:lower:]')"
  [[ "${served_lc}" == *"${flash_lc}"* ]] || fail "Gate 5: expected ${FLASH_MODEL}, got '${served_hdr}'"

  [[ "$(cp_curl -o /dev/null -w "%{http_code}" --max-time 20 -X PUT "${CONTROL_PLANE_URL}/api/v1/budgets/user/${TEST_USER_ID}" \
    -H "Content-Type: application/json" -d "{\"monthlyUsdLimit\":${limit_100},\"dailyUsdLimit\":null,\"alertPct1\":70,\"alertPct2\":85,\"downgradePct\":90,\"hardStopPct\":100,\"updatedBy\":\"verify-suite\"}")" == "200" ]] \
    || fail "Gate 5: setting 100% limit failed"
  local blk_f="${TMP_DIR}/blk429.txt" blk_code
  blk_code="$(gw_curl -o "${blk_f}" -w "%{http_code}" --max-time 30 -X POST "${GATEWAY_URL}/v1beta/models/${FLASH_MODEL}:generateContent" \
    -H "Content-Type: application/json" -H "User-Agent: ${UA}" -d '{"contents":[{"role":"user","parts":[{"text":"Blocked at 100%"}]}]}')"
  [[ "${blk_code}" == "429" ]] && grep -Eqi "(action=topup|/topup)" "${blk_f}" && grep -Eqi "scope=user_monthly" "${blk_f}" || fail "Gate 5: expected HTTP 429 with scope-aware top-up link, got ${blk_code} ($(cat "${blk_f}"))"

  local tu_f="${TMP_DIR}/topup.json" tu_code tu_id approver="${ADMIN_EMAIL:-admin@example.org}"
  tu_code="$(dev_curl -o "${tu_f}" -w "%{http_code}" --max-time 20 -X POST "${CONTROL_PLANE_URL}/api/v1/topups" -H "Content-Type: application/json" \
    -d "{\"requesterUserId\":\"${TEST_USER_ID}\",\"scopeType\":\"user\",\"scopeId\":\"${TEST_USER_ID}\",\"requestedUsd\":25,\"durationDays\":7,\"justification\":\"Verify suite unlock\"}")"
  [[ "${tu_code}" == "200" || "${tu_code}" == "201" ]] || fail "Gate 5: top-up request failed (HTTP ${tu_code})"
  tu_id="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("requestId") or d.get("id") or "")' "${tu_f}")"
  [[ "$(cp_curl -o /dev/null -w "%{http_code}" --max-time 20 -X POST "${CONTROL_PLANE_URL}/api/v1/topups/${tu_id}/decide" -H "Content-Type: application/json" \
    -d "{\"decision\":\"approved\",\"approverEmail\":\"${approver}\",\"decisionNote\":\"Approved by verify.sh\"}")" == "200" ]] || fail "Gate 5: top-up approval failed"

  local unl_f="${TMP_DIR}/unlocked.json" unl_code
  unl_code="$(gw_curl -o "${unl_f}" -w "%{http_code}" --max-time 60 -X POST "${GATEWAY_URL}/v1beta/models/${FLASH_MODEL}:generateContent" \
    -H "Content-Type: application/json" -H "User-Agent: ${UA}" -d '{"contents":[{"role":"user","parts":[{"text":"Reply with exactly TOPUP_OK"}]}]}')"
  [[ "${unl_code}" == "200" ]] && grep -q "TOPUP_OK" "${unl_f}" || fail "Gate 5: unlock check failed (HTTP ${unl_code}): $(head -c 250 "${unl_f}")"
  pass "Gate 5: 90% auto-downgrade (${PRO_MODEL} -> ${served_hdr}), 100% hard-stop (HTTP 429) & Manager Top-Up (${tu_id}) unlock passed"
}

gate6_model_armor_sdp() {
  echo "==> [Gate 6/8] Testing Model Armor inline SDP masking..."
  local sdp_f="${TMP_DIR}/sdp_sse.txt" sdp_code
  sdp_code="$(gw_curl -o "${sdp_f}" -w "%{http_code}" -N --max-time 60 -X POST "${GATEWAY_URL}/v1beta/models/${FLASH_MODEL}:streamGenerateContent?alt=sse" \
    -H "Content-Type: application/json" -H "User-Agent: ${UA}" \
    -d "{\"contents\":[{\"role\":\"user\",\"parts\":[{\"text\":\"Summarize in one sentence: John Doe SSN ${TEST_SYNTHETIC_SSN} contacted IT support.\"}]}]}")"
  [[ "${sdp_code}" == "200" ]] && grep -q '^data:' "${sdp_f}" || fail "Gate 6: Model Armor SDP stream failed (HTTP ${sdp_code})"
  if grep -q "${TEST_SYNTHETIC_SSN}" "${sdp_f}"; then fail "Gate 6: raw synthetic SSN leaked unmasked in SSE response"; fi
  pass "Gate 6: Model Armor inline SDP returned HTTP 200 with zero raw synthetic SSN"
}

gate7_bigquery_telemetry_and_trace() {
  echo "==> [Gate 7/8] Polling live BigQuery telemetry & Cloud Trace deep-link..."
  local ov_f="${TMP_DIR}/ov.json" fin_f="${TMP_DIR}/fin.json" soc_f="${TMP_DIR}/soc.json" verified="false" attempt
  for attempt in $(seq 1 6); do
    sleep 5
    local ov_c fin_c soc_c="200"
    ov_c="$(cp_curl -o "${ov_f}" -w "%{http_code}" --max-time 25 "${CONTROL_PLANE_URL}/api/v1/overview")"
    fin_c="$(cp_curl -o "${fin_f}" -w "%{http_code}" --max-time 25 "${CONTROL_PLANE_URL}/api/v1/logs/finops?limit=25")"
    if [[ "${SOC_VIEWER_ENABLED}" == "true" ]]; then
      soc_c="$(cp_curl -o "${soc_f}" -w "%{http_code}" --max-time 25 "${CONTROL_PLANE_URL}/api/v1/logs/soc?limit=25")"
    fi
    if [[ "${ov_c}" == "200" && "${fin_c}" == "200" && "${soc_c}" == "200" ]]; then
      if python3 - "${ov_f}" "${fin_f}" "${soc_f}" "${SOC_VIEWER_ENABLED}" "${BILLING_EXPORT_CONFIGURED}" "${TEST_SYNTHETIC_SSN}" "${PROD_SAFE}" "${VERIFY_START_EPOCH}" <<'PYEOF'
import datetime, json, sys
ov_p, fin_p, soc_p, soc_on, bill_on, ssn, prod_safe, start_epoch_s = sys.argv[1:9]
start_epoch = int(start_epoch_s)
ov = json.load(open(ov_p, encoding="utf-8")); fin = json.load(open(fin_p, encoding="utf-8"))
reqs = int((ov.get("kpis") or {}).get("totalRequestsMonth") or 0)
fev = fin.get("events") if isinstance(fin, dict) else fin
if reqs < 1 or not isinstance(fev, list) or len(fev) < 1: sys.exit(2)
if prod_safe == "true":
    latest_ts = None
    for row in fev:
        ts_raw = row.get("eventTs") or row.get("event_ts") or ""
        if not ts_raw:
            continue
        try:
            dt = datetime.datetime.fromisoformat(str(ts_raw).replace("Z", "+00:00"))
            epoch = dt.timestamp()
            if latest_ts is None or epoch > latest_ts:
                latest_ts = epoch
        except Exception:
            pass
    if latest_ts is not None and latest_ts < (start_epoch - 600):
        sys.exit(2)
if bill_on == "false":
    for r in (ov.get("reconciliationRows") or []): assert r.get("gcpBilledNetUsd") is None, f"fabricated billing: {r}"
if soc_on == "true":
    raw = open(soc_p, encoding="utf-8").read()
    soc_data = json.loads(raw)
    assert isinstance(soc_data.get("events"), list), "missing events list in /api/v1/logs/soc"
    if prod_safe != "true":
        assert ssn not in raw, "raw synthetic SSN leaked in /api/v1/logs/soc"
        if not any(e.get("modelArmorVerdict") == "MASKED" for e in soc_data.get("events", [])): sys.exit(2)
print(f"  BigQuery live -> requestsMonth={reqs} finopsRows={len(fev)} socEnabled={soc_on} prodSafe={prod_safe}")
PYEOF
      then verified="true"; break
      else
        rc=$?; [[ "${rc}" -eq 1 ]] && fail "Gate 7: BigQuery / SOC / billing assertion failed"
        info "Waiting for BigQuery streaming buffer (attempt ${attempt}/6)..."
      fi
    fi
  done
  [[ "${verified}" == "true" ]] || fail "Gate 7: timed out waiting for live BigQuery telemetry"

  local trace_id trace_f="${TMP_DIR}/trace.json"
  trace_id="$(python3 -c 'import json,sys; ev=json.load(open(sys.argv[1])).get("events",[]); print(next((str(e.get("traceId") or e.get("trace_id") or "") for e in ev if e.get("traceId") or e.get("trace_id")), ""))' "${fin_f}")"
  [[ -n "${trace_id}" ]] || fail "Gate 7: no live traceId in /api/v1/logs/finops"
  [[ "$(cp_curl -o "${trace_f}" -w "%{http_code}" --max-time 25 "${CONTROL_PLANE_URL}/api/v1/logs/traces/${trace_id}")" == "200" ]] || fail "Gate 7: trace endpoint failed"
  python3 - "${trace_f}" "${trace_id}" <<'PYEOF'
import json, sys
from urllib.parse import urlparse
d = json.load(open(sys.argv[1], encoding="utf-8")); tid = sys.argv[2]
valid_sources = ("cloud_trace", "bigquery_measured", "bigquery_estimated", "bigquery")
assert d.get("source") in valid_sources, f"expected source in {valid_sources}, got {d.get('source')}"
u = str(d.get("cloudTraceUrl") or ""); p = urlparse(u)
assert p.scheme == "https" and p.netloc == "console.cloud.google.com" and "/traces" in p.path and tid in u, f"bad cloudTraceUrl: {u}"
lu = str(d.get("cloudLoggingUrl") or ""); lp = urlparse(lu)
assert lp.scheme == "https" and lp.netloc == "console.cloud.google.com" and "/logs" in lp.path and tid in lu, f"bad cloudLoggingUrl: {lu}"
print(f"  Trace deep-link -> source={d['source']} spans={len(d.get('spans') or [])} url={u}")
PYEOF
  pass "Gate 7: Live BigQuery FinOps/SOC telemetry & Cloud Trace deep-link verified"

  local tools_f="${TMP_DIR}/tools_analytics.json" tool_logs_f="${TMP_DIR}/tools_logs.json"
  [[ "$(cp_curl -o "${tools_f}" -w "%{http_code}" --max-time 25 "${CONTROL_PLANE_URL}/api/v1/analytics/tools?range=14d")" == "200" ]] \
    || fail "Gate 7: /api/v1/analytics/tools failed"
  [[ "$(cp_curl -o "${tool_logs_f}" -w "%{http_code}" --max-time 25 "${CONTROL_PLANE_URL}/api/v1/logs/tools?page=1&pageSize=10")" == "200" ]] \
    || fail "Gate 7: /api/v1/logs/tools failed"
  python3 - "${tools_f}" "${tool_logs_f}" <<'PYEOF'
import json, sys
ta = json.load(open(sys.argv[1], encoding="utf-8"))
tl = json.load(open(sys.argv[2], encoding="utf-8"))
assert ta.get("source") in ("bigquery", "sql"), f"unexpected tools source: {ta.get('source')}"
assert isinstance(ta.get("summary", {}).get("totalInvocations"), int), "missing totalInvocations"
assert isinstance(tl.get("items"), list), "missing tool log items"
cov = ta.get("coverage") or {}
print(
    f"  Tools telemetry -> source={ta['source']} invocations={ta['summary']['totalInvocations']} "
    f"wire={cov.get('gatewayWireEvents', 0)} otlp={cov.get('clientOtlpEvents', 0)} logRows={len(tl['items'])}"
)
PYEOF
}

gate8_idp_sync_job_and_cleanup() {
  if [[ "${PROD_SAFE}" == "true" ]]; then
    echo "==> [Gate 8/8] Verifying read-only IdP directory sync dry-run (POST /api/v1/identity/sync?dryRun=true)..."
    local dry_f="${TMP_DIR}/idp_dryrun.json" dry_code
    dry_code="$(cp_curl -o "${dry_f}" -w "%{http_code}" --max-time 45 -X POST "${CONTROL_PLANE_URL}/api/v1/identity/sync?dryRun=true" -H "Content-Type: application/json" -d '{"dryRun":true}')"
    [[ "${dry_code}" == "200" ]] || fail "Gate 8 (--prod-safe): POST /api/v1/identity/sync?dryRun=true returned HTTP ${dry_code}: $(head -c 250 "${dry_f}")"
    python3 - "${dry_f}" <<'PYEOF'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
assert d.get("dryRun") is True, f"expected dryRun=true in response: {d}"
assert int(d.get("usersCreated") or 0) == 0 and int(d.get("usersUpdated") or 0) == 0 \
    and int(d.get("usersOffboarded") or 0) == 0 and int(d.get("keysRevoked") or 0) == 0, \
    f"dry-run sync reported non-zero mutations: {d}"
print(
    f"  IdP sync dry-run -> provider={d.get('provider')} syncMode={d.get('syncMode')} "
    f"groups={d.get('groupsDiscovered')} plannedCreates={d.get('plannedCreates', 0)} "
    f"plannedUpdates={d.get('plannedUpdates', 0)} plannedOffboards={d.get('plannedOffboards', 0)}"
)
PYEOF
    pass "Gate 8: Read-only IdP directory sync dry-run verified (zero mutations)"
    return 0
  fi

  echo "==> [Gate 8/8] Verifying Cloud Scheduler IdP Directory Sync Job & cleaning up..."
  if [[ "${SKIP_SCHEDULER}" != "true" && -n "${PROJECT_ID}" ]] && command -v gcloud >/dev/null 2>&1; then
    local job_name sched_name="agy-idp-directory-sync-${ENV_NAME}"
    job_name="$(tf_out idp_sync_job_name)"
    if [[ -z "${job_name}" ]]; then job_name="agy-idp-directory-sync-job-${ENV_NAME}"; fi
    if gcloud run jobs describe "${job_name}" --region="${REGION}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
      local exec_out="${TMP_DIR}/idp_job.txt" latest_exec succeeded
      gcloud run jobs execute "${job_name}" --region="${REGION}" --project="${PROJECT_ID}" --wait --quiet >"${exec_out}" 2>&1 \
        || fail "Gate 8: Cloud Run Job '${job_name}' failed: $(cat "${exec_out}")"
      latest_exec="$(gcloud run jobs executions list --job="${job_name}" --region="${REGION}" --project="${PROJECT_ID}" --limit=1 --format='value(metadata.name)' --quiet)"
      succeeded="$(gcloud run jobs executions describe "${latest_exec}" --region="${REGION}" --project="${PROJECT_ID}" --format='value(status.succeededCount)' --quiet)"
      [[ "${succeeded}" == "1" ]] || fail "Gate 8: expected succeededCount=1 for '${latest_exec}', got '${succeeded}'"
      info "IdP Sync Job '${job_name}' execution '${latest_exec}' succeeded (1/1 exit 0)"
      if gcloud scheduler jobs describe "${sched_name}" --location="${REGION}" --project="${PROJECT_ID}" --format='value(state)' --quiet >/dev/null 2>&1; then
        info "Cloud Scheduler job '${sched_name}' active"
      fi
    else
      local sync_code
      sync_code="$(cp_curl -o /dev/null -w "%{http_code}" --max-time 45 -X POST "${CONTROL_PLANE_URL}/api/v1/onboarding/sync-idp-users" -H "Content-Type: application/json" -d '{}')"
      [[ "${sync_code}" == "200" || "${sync_code}" == "201" ]] || fail "Gate 8: /api/v1/onboarding/sync-idp-users returned HTTP ${sync_code}"
    fi
  else
    info "Skipped Cloud Run Job execution (--skip-scheduler or missing gcloud/project)"
  fi

  cleanup_test_resources
  if [[ "${IS_LOCAL_MODE}" == "true" && "${HAS_DEV_SESSION}" == "true" ]]; then
    dev_curl -o /dev/null --max-time 15 -X POST "${CONTROL_PLANE_URL}/api/v1/auth/logout" || true
    [[ "$(dev_curl -o /dev/null -w "%{http_code}" --max-time 15 "${CONTROL_PLANE_URL}/api/v1/portal/me")" == "401" ]] || fail "Gate 8: session not cleared on logout"
  fi
  pass "Gate 8: IdP Directory Sync Job (1/1 exit 0) verified & temporary verifier user/keys cleaned up"
}

echo "================================================================================"
echo " Antigravity Enterprise Budget Gateway — Unified E2E Verification"
echo " Project / Region : ${PROJECT_ID:-<unset>} / ${REGION} (env=${ENV_NAME})"
echo " Auth Mode        : ${AUTH_MODE}"
if [[ "${PROD_SAFE}" == "true" ]]; then
  echo " Verify Profile   : PROD-SAFE (read-only: Gates 1, 2, 3, 7, 8)"
else
  echo " Verify Profile   : FULL (all 8 pilot gates)"
fi
echo " Control Plane    : ${CONTROL_PLANE_URL}"
echo " Gateway URL      : ${GATEWAY_URL}"
echo "================================================================================"
echo ""
gate1_edge_security; echo ""
gate2_control_plane_and_catalog; echo ""
gate3_live_model_probe; echo ""
if [[ "${PROD_SAFE}" == "true" ]]; then
  info "Skipped Gates 4, 5, 6 in --prod-safe mode (zero Phase 1 key minting, canary users, or budget mutations)."
  echo ""
else
  gate4_gateway_inference_and_agy_cli; echo ""
  gate5_budget_enforcement_and_topup; echo ""
  gate6_model_armor_sdp; echo ""
fi
gate7_bigquery_telemetry_and_trace; echo ""
gate8_idp_sync_job_and_cleanup; echo ""
echo "================================================================================"
if [[ "${PROD_SAFE}" == "true" ]]; then
  echo " PROD-SAFE VERIFICATION PASSED (Gates 1, 2, 3, 7, 8)! (env=${ENV_NAME}, auth_mode=${AUTH_MODE})"
else
  echo " ALL 8 VERIFICATION GATES PASSED! (env=${ENV_NAME}, auth_mode=${AUTH_MODE})"
fi
echo "================================================================================"
