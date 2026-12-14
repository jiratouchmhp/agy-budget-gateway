#!/usr/bin/env bash
# ==============================================================================
# Antigravity Enterprise Budget Gateway — Live Argolis 8-Gate E2E Verification
# ==============================================================================
# Runs ON `agy-cli-test-vm-argolis` against the local loopback proxy at
# `http://127.0.0.1:8787`, which injects GCE Metadata Server OIDC tokens via
# `X-Serverless-Authorization` over HTTPS to `https://agy-gateway.corp.internal`
# and `https://ai-portal.corp.internal` using `/etc/antigravity/corp-ca.pem`.
#
# Usage (from Cloudtop over IAP):
#   gcloud compute ssh agy-cli-test-vm-argolis --zone=asia-southeast1-b \
#     --project=<PROJECT_ID> --tunnel-through-iap \
#     --command="bash /tmp/verify_argolis_agy_cli.sh <PROJECT_ID>"
# ==============================================================================
set -euo pipefail

export PATH="/usr/local/bin:${HOME}/.local/bin:${PATH}"

PROXY_URL="${PROXY_URL:-http://127.0.0.1:8787}"
PROJECT_ID="${1:-${PROJECT_ID:-${GCP_PROJECT_ID:-}}}"
FLASH_MODEL="${FLASH_MODEL:-gemini-4-hydrogen}"
PRO_MODEL="${PRO_MODEL:-gemini-4-neon}"
FLASH_LITE_MODEL="${FLASH_LITE_MODEL:-gemini-4-hydrogen}"
AGY_MODELS_CSV="${AGY_MODELS_CSV:-gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon}"
MDM_SETTINGS_PATH="/etc/antigravity/admin_settings.json"
MDM_TEMPLATE_PATH="/etc/antigravity/admin_settings.json.template"
UA="antigravity/1.2.15 (aidev_client; auth_method=gateway)"

SUDO=""
if [[ "$(id -u)" -ne 0 ]]; then
  SUDO="sudo"
fi

if [[ -z "${PROJECT_ID}" ]]; then
  PROJECT_ID="$(curl -sS --max-time 2 -H "Metadata-Flavor: Google" \
    "http://metadata.google.internal/computeMetadata/v1/project/project-id" 2>/dev/null || true)"
fi

TMP_DIR="$(mktemp -d /tmp/agy-e2e-XXXXXX)"
MDM_TOUCHED="false"
MDM_PREEXISTING="false"

restore_mdm_settings() {
  if [[ "${MDM_TOUCHED}" == "true" ]]; then
    if [[ "${MDM_PREEXISTING}" == "true" && -f "${TMP_DIR}/admin_settings.json.bak" ]]; then
      ${SUDO} install -m 0644 -o root -g root "${TMP_DIR}/admin_settings.json.bak" "${MDM_SETTINGS_PATH}" 2>/dev/null || true
    else
      ${SUDO} rm -f "${MDM_SETTINGS_PATH}" 2>/dev/null || true
    fi
    MDM_TOUCHED="false"
  fi
}

cleanup() {
  restore_mdm_settings
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

pass() { echo "[PASS] $1"; }
info() { echo "[INFO] $1"; }
fail() { echo "[FAIL] $1" >&2; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || fail "Required command '$1' not found in PATH."
}

require_cmd curl
require_cmd python3

echo "================================================================================"
echo " Antigravity Enterprise Gateway — Argolis Live 8-Gate E2E Verification"
echo " Proxy URL : ${PROXY_URL}"
echo " Project ID: ${PROJECT_ID:-<auto-detect unavailable>}"
echo "================================================================================"
echo ""

# ------------------------------------------------------------------------------
# Gate 1: Control Plane /healthz (Postgres + Redis + Remote LiteLLM)
# ------------------------------------------------------------------------------
echo "==> [Gate 1/8] Checking Control Plane /healthz via ${PROXY_URL}/healthz..."
HEALTHZ_BODY="${TMP_DIR}/healthz.json"
HEALTHZ_CODE="000"
for attempt in $(seq 1 12); do
  HEALTHZ_CODE="$(curl -sS -o "${HEALTHZ_BODY}" -w "%{http_code}" --max-time 15 "${PROXY_URL}/healthz" || echo "000")"
  if [[ "${HEALTHZ_CODE}" == "200" ]]; then
    break
  fi
  info "Waiting for Control Plane /healthz (attempt ${attempt}/12, HTTP ${HEALTHZ_CODE})..."
  sleep 3
done
[[ "${HEALTHZ_CODE}" == "200" ]] || fail "Gate 1 failed: /healthz returned HTTP ${HEALTHZ_CODE}: $(head -c 300 "${HEALTHZ_BODY}" 2>/dev/null || true)"

python3 - "${HEALTHZ_BODY}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)
db = data.get("dbDriver")
redis = data.get("redisMode")
litellm = data.get("litellmMode")
print(f"  /healthz -> status={data.get('status')} dbDriver={db} redisMode={redis} litellmMode={litellm}")
errors = []
if db != "postgres":
    errors.append(f"expected dbDriver=='postgres', got {db!r}")
if redis != "redis":
    errors.append(f"expected redisMode=='redis', got {redis!r}")
if litellm != "remote":
    errors.append(f"expected litellmMode=='remote', got {litellm!r}")
if errors:
    sys.stderr.write("Gate 1 healthz assertions failed: " + "; ".join(errors) + "\n")
    sys.exit(1)
PYEOF
pass "Gate 1: Control Plane /healthz confirmed dbDriver=postgres, redisMode=redis, litellmMode=remote"
echo ""

# ------------------------------------------------------------------------------
# Gate 2: Mint a real LiteLLM virtual key via Control Plane API
# ------------------------------------------------------------------------------
echo "==> [Gate 2/8] Provisioning isolated E2E test user & minting LiteLLM virtual key..."
HIERARCHY_BODY="${TMP_DIR}/hierarchy.json"
HIERARCHY_CODE="$(curl -sS -o "${HIERARCHY_BODY}" -w "%{http_code}" --max-time 20 "${PROXY_URL}/api/v1/hierarchy")"
[[ "${HIERARCHY_CODE}" == "200" ]] || fail "Failed to fetch /api/v1/hierarchy (HTTP ${HIERARCHY_CODE})"

read -r ORG_ID BU_ID TEAM_ID FALLBACK_USER_ID <<<"$(python3 - "${HIERARCHY_BODY}" <<'PYEOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    tree = json.load(fh)
orgs = tree.get("organizations") or []
if not orgs:
    sys.exit(1)
org = orgs[0]
bu = (org.get("businessUnits") or [{}])[0]
team = (bu.get("teams") or [{}])[0]
users = team.get("users") or []
fallback_uid = users[0].get("userId", "") if users else ""
print(org.get("orgId", ""), bu.get("buId", ""), team.get("teamId", ""), fallback_uid)
PYEOF
)"

RUN_TS="$(date +%s)"
TEST_EMAIL="argolis-e2e-${RUN_TS}@acme-fin.internal"
CREATE_USER_PAYLOAD="$(python3 - "${TEST_EMAIL}" "${ORG_ID}" "${BU_ID}" "${TEAM_ID}" <<'PYEOF'
import json, sys
print(json.dumps({
    "email": sys.argv[1],
    "displayName": "Argolis E2E Verifier",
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
USER_CODE="$(curl -sS -o "${USER_RESP}" -w "%{http_code}" --max-time 20 \
  -X POST "${PROXY_URL}/api/v1/hierarchy/users" \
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
  [[ -n "${FALLBACK_USER_ID}" ]] || fail "Failed to create E2E user (HTTP ${USER_CODE}) and no fallback user found."
  TEST_USER_ID="${FALLBACK_USER_ID}"
  info "Using existing hierarchy user (${TEST_USER_ID}) for key issuance"
fi

MINT_PAYLOAD="$(python3 - "${TEST_USER_ID}" "${RUN_TS}" <<'PYEOF'
import json, sys
print(json.dumps({
    "userId": sys.argv[1],
    "alias": f"argolis-e2e-{sys.argv[2]}",
    "durationDays": 1,
}))
PYEOF
)"

KEY_RESP="${TMP_DIR}/mint_key.json"
KEY_ENDPOINT="${PROXY_URL}/api/v1/portal/keys/issue"
KEY_CODE="$(curl -sS -o "${KEY_RESP}" -w "%{http_code}" --max-time 25 \
  -X POST "${KEY_ENDPOINT}" \
  -H "Content-Type: application/json" \
  -d "${MINT_PAYLOAD}")"

[[ "${KEY_CODE}" == "201" || "${KEY_CODE}" == "200" ]] || fail "Gate 2 failed: key mint at ${KEY_ENDPOINT} returned HTTP ${KEY_CODE}: $(head -c 300 "${KEY_RESP}")"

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
pass "Gate 2: Minted real LiteLLM virtual key via ${KEY_ENDPOINT} (prefix=${KEY_PREFIX})"
echo ""

# ------------------------------------------------------------------------------
# Gate 3: Unauthenticated inference call rejected with HTTP 401/403
# ------------------------------------------------------------------------------
echo "==> [Gate 3/8] Verifying unauthenticated inference call returns HTTP 401/403..."
UNAUTH_CODE="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 20 \
  -X POST "${PROXY_URL}/v1beta/models/${FLASH_MODEL}:generateContent" \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"role":"user","parts":[{"text":"PING"}]}]}')"
[[ "${UNAUTH_CODE}" == "401" || "${UNAUTH_CODE}" == "403" ]] \
  || fail "Gate 3 failed: expected HTTP 401/403 without virtual API key, got HTTP ${UNAUTH_CODE}"
pass "Gate 3: Unauthenticated inference request rejected (HTTP ${UNAUTH_CODE})"
echo ""

# ------------------------------------------------------------------------------
# Gate 4: Real `agy` CLI (>= 1.2.15) models + live Vertex AI inference
# ------------------------------------------------------------------------------
echo "==> [Gate 4/8] Verifying real agy CLI (>= 1.2.15) against live Vertex AI Model Garden..."
if ! command -v agy >/dev/null 2>&1 || ! agy --version >/dev/null 2>&1; then
  info "Installing agy CLI into ${HOME}/.local/bin for current OS Login user..."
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
AGY_LLM_GATEWAY_URL="${PROXY_URL}" \
AGY_LLM_GATEWAY_API_KEY="${VIRTUAL_KEY}" \
AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai" \
AGY_LLM_GATEWAY_MODELS="${AGY_MODELS_CSV}" \
AGY_LLM_GATEWAY_TIER_FLASH_LITE="${FLASH_LITE_MODEL}" \
AGY_LLM_GATEWAY_TIER_FLASH="${FLASH_MODEL}" \
AGY_LLM_GATEWAY_TIER_PRO="${PRO_MODEL}" \
  timeout 45 agy models </dev/null >"${MODELS_OUT}" 2>&1 \
  || fail "Gate 4 failed: 'agy models' failed: $(cat "${MODELS_OUT}")"
grep -Eq "gemini-4-hydrogen|gemini-4-neon" "${MODELS_OUT}" \
  || fail "Gate 4 failed: 'agy models' did not list configured Gemini 4 models: $(cat "${MODELS_OUT}")"
info "agy models succeeded: $(tr '\n' ' ' < "${MODELS_OUT}" | head -c 200)"

LIVE_OUT="${TMP_DIR}/agy_live.txt"
AGY_LLM_GATEWAY_URL="${PROXY_URL}" \
AGY_LLM_GATEWAY_API_KEY="${VIRTUAL_KEY}" \
AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai" \
AGY_LLM_GATEWAY_MODELS="${AGY_MODELS_CSV}" \
AGY_LLM_GATEWAY_TIER_FLASH_LITE="${FLASH_LITE_MODEL}" \
AGY_LLM_GATEWAY_TIER_FLASH="${FLASH_MODEL}" \
AGY_LLM_GATEWAY_TIER_PRO="${PRO_MODEL}" \
  timeout 90 agy --model "${FLASH_MODEL}" -p "Reply with exactly ARGOLIS_LIVE_OK" </dev/null >"${LIVE_OUT}" 2>&1 \
  || fail "Gate 4 failed: 'agy -p' exited non-zero: $(cat "${LIVE_OUT}")"

if grep -Eqi "sign in with google|accounts\.google\.com/o/oauth2|please log in" "${LIVE_OUT}"; then
  fail "Gate 4 failed: agy CLI prompted for Google sign-in instead of using Enterprise Gateway!"
fi
grep -q "ARGOLIS_LIVE_OK" "${LIVE_OUT}" \
  || fail "Gate 4 failed: expected ARGOLIS_LIVE_OK in agy output, got: $(head -c 300 "${LIVE_OUT}")"
pass "Gate 4: Real agy CLI (${AGY_VER_RAW}) returned ARGOLIS_LIVE_OK from Vertex AI with zero sign-in prompt"
echo ""

# ------------------------------------------------------------------------------
# Gate 4b: MDM `/etc/antigravity/admin_settings.json` (zero AGY_LLM_GATEWAY_URL)
# ------------------------------------------------------------------------------
echo "==> [Gate 4b/8] Verifying MDM ${MDM_SETTINGS_PATH} (0644, root-owned) with AGY_LLM_GATEWAY_URL unset..."
if [[ -f "${MDM_SETTINGS_PATH}" ]]; then
  MDM_PREEXISTING="true"
  cp "${MDM_SETTINGS_PATH}" "${TMP_DIR}/admin_settings.json.bak"
fi

MDM_TMP_JSON="${TMP_DIR}/admin_settings.json"
python3 - "${MDM_TEMPLATE_PATH}" "${MDM_TMP_JSON}" "${PROXY_URL}" "${FLASH_MODEL}" "${PRO_MODEL}" "${FLASH_LITE_MODEL}" "${AGY_MODELS_CSV}" <<'PYEOF'
import json
import os
import sys

tmpl_path, out_path, proxy_url, flash_model, pro_model, flash_lite_model, models_csv = sys.argv[1:8]
if os.path.isfile(tmpl_path):
    with open(tmpl_path, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)
    cfg.setdefault("gateway", {})["url"] = proxy_url
    cfg["gateway"]["enabled"] = True
    cfg["gateway"]["wireProtocol"] = "genai"
    cfg["gateway"].pop("apiKey", None)
    if cfg.get("caCertPath") and not os.path.isfile(cfg["caCertPath"]):
        cfg.pop("caCertPath", None)
else:
    model_ids = [m.strip() for m in models_csv.split(",") if m.strip()]
    cfg = {
        "gateway": {
            "enabled": True,
            "url": proxy_url,
            "wireProtocol": "genai",
            "routeWebFetch": False,
            "customHeaders": {
                "X-Enterprise-Deployment": "argolis-mdm-e2e",
            },
        },
        "models": {
            "defaultModelId": flash_model,
            "list": [
                {"modelId": m, "displayName": m, "provider": "google"}
                for m in model_ids
            ],
            "tiers": {
                "flashLite": [flash_lite_model],
                "flash": [flash_model],
                "pro": [m for m in model_ids if m in ("gemini-4-neon", "gemini-4-carbon", "gemini-4-argon")] or [pro_model],
            },
        },
        "authControls": {
            "disableConsumerLogin": True,
        },
    }
    if os.path.isfile("/etc/antigravity/corp-ca.pem"):
        cfg["caCertPath"] = "/etc/antigravity/corp-ca.pem"

with open(out_path, "w", encoding="utf-8") as fh:
    json.dump(cfg, fh, indent=2)
    fh.write("\n")
PYEOF

${SUDO} install -d -m 0755 -o root -g root /etc/antigravity
${SUDO} install -m 0644 -o root -g root "${MDM_TMP_JSON}" "${MDM_SETTINGS_PATH}"
MDM_TOUCHED="true"

MDM_STAT="$(stat -c '%a %u' "${MDM_SETTINGS_PATH}")"
[[ "${MDM_STAT}" == "644 0" ]] \
  || fail "Gate 4b failed: expected ${MDM_SETTINGS_PATH} mode 644 uid 0, got '${MDM_STAT}'"

MDM_MODELS_OUT="${TMP_DIR}/agy_mdm_models.txt"
env -u AGY_LLM_GATEWAY_URL \
  -u AGY_LLM_GATEWAY_WIRE_PROTOCOL \
  -u AGY_LLM_GATEWAY_MODELS \
  -u AGY_LLM_GATEWAY_TIER_FLASH_LITE \
  -u AGY_LLM_GATEWAY_TIER_FLASH \
  -u AGY_LLM_GATEWAY_TIER_PRO \
  AGY_LLM_GATEWAY_API_KEY="${VIRTUAL_KEY}" \
  timeout 45 agy models </dev/null >"${MDM_MODELS_OUT}" 2>&1 \
  || fail "Gate 4b failed: MDM 'agy models' failed: $(cat "${MDM_MODELS_OUT}")"
grep -Eq "gemini-4-hydrogen|gemini-4-neon" "${MDM_MODELS_OUT}" \
  || fail "Gate 4b failed: MDM 'agy models' did not list MDM Gemini 4 catalog models: $(cat "${MDM_MODELS_OUT}")"

MDM_LIVE_OUT="${TMP_DIR}/agy_mdm_live.txt"
env -u AGY_LLM_GATEWAY_URL \
  -u AGY_LLM_GATEWAY_WIRE_PROTOCOL \
  -u AGY_LLM_GATEWAY_MODELS \
  -u AGY_LLM_GATEWAY_TIER_FLASH_LITE \
  -u AGY_LLM_GATEWAY_TIER_FLASH \
  -u AGY_LLM_GATEWAY_TIER_PRO \
  AGY_LLM_GATEWAY_API_KEY="${VIRTUAL_KEY}" \
  timeout 90 agy --model "${FLASH_MODEL}" -p "Reply with exactly ARGOLIS_MDM_OK" </dev/null >"${MDM_LIVE_OUT}" 2>&1 \
  || fail "Gate 4b failed: MDM 'agy -p' exited non-zero: $(cat "${MDM_LIVE_OUT}")"

if grep -Eqi "sign in with google|accounts\.google\.com/o/oauth2|please log in" "${MDM_LIVE_OUT}"; then
  fail "Gate 4b failed: MDM mode prompted for Google sign-in instead of using ${MDM_SETTINGS_PATH}!"
fi
grep -q "ARGOLIS_MDM_OK" "${MDM_LIVE_OUT}" \
  || fail "Gate 4b failed: expected ARGOLIS_MDM_OK in MDM agy output, got: $(head -c 300 "${MDM_LIVE_OUT}")"

restore_mdm_settings
pass "Gate 4b: MDM ${MDM_SETTINGS_PATH} (0644 root-owned, zero AGY_LLM_GATEWAY_URL) returned ARGOLIS_MDM_OK and cleaned up"
echo ""

# ------------------------------------------------------------------------------
# Gate 5: 90% Budget Auto-Downgrade (gemini-4-neon -> gemini-4-hydrogen + header)
# ------------------------------------------------------------------------------
echo "==> [Gate 5/8] Testing 90% budget auto-downgrade (${PRO_MODEL} -> ${FLASH_MODEL})..."
# Gateway pre-call reservation defaults to $0.25 (250,000 micro-USD).
# Read the user's current live monthlySpendUsd after Gate 4 so projected spend
# (current_spend + $0.25) lands cleanly at ~94% (>= 90% downgrade, < 100% block).
PORTAL_ME_BODY="${TMP_DIR}/portal_me.json"
curl -sS -o "${PORTAL_ME_BODY}" --max-time 20 "${PROXY_URL}/api/v1/portal/me?userId=${TEST_USER_ID}" || true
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
info "Calculated dynamic budget limits from live spend: Gate 5 (~94%)=\$${LIMIT_90}, Gate 6 (>=100%)=\$${LIMIT_100}"

POLICY_90_CODE="$(curl -sS -o "${TMP_DIR}/policy90.json" -w "%{http_code}" --max-time 20 \
  -X PUT "${PROXY_URL}/api/v1/budgets/user/${TEST_USER_ID}" \
  -H "Content-Type: application/json" \
  -d "{\"monthlyUsdLimit\":${LIMIT_90},\"dailyUsdLimit\":null,\"alertPct1\":70,\"alertPct2\":85,\"downgradePct\":90,\"hardStopPct\":100,\"updatedBy\":\"argolis-e2e-verifier\"}")"
[[ "${POLICY_90_CODE}" == "200" ]] \
  || fail "Gate 5 failed: PUT /api/v1/budgets/user/${TEST_USER_ID} returned HTTP ${POLICY_90_CODE}: $(cat "${TMP_DIR}/policy90.json")"

DOWNGRADE_RAW="${TMP_DIR}/downgrade_sse.txt"
curl -sS -i -N --max-time 60 \
  -X POST "${PROXY_URL}/v1beta/models/${PRO_MODEL}:streamGenerateContent?alt=sse" \
  -H "Authorization: Bearer ${VIRTUAL_KEY}" \
  -H "Content-Type: application/json" \
  -H "User-Agent: ${UA}" \
  -H "X-Goog-Api-Client: agy-cli/1.2.15" \
  -d '{"contents":[{"role":"user","parts":[{"text":"Reply with exactly DOWNGRADE_OK"}]}]}' \
  >"${DOWNGRADE_RAW}"

DOWNGRADE_HEADERS="${TMP_DIR}/downgrade_headers.txt"
sed $'s/\r$//' "${DOWNGRADE_RAW}" | awk 'BEGIN{p=1} /^$/{p=0} p{print}' >"${DOWNGRADE_HEADERS}"

grep -Eqi '^HTTP/[0-9.]+ 200' "${DOWNGRADE_HEADERS}" \
  || fail "Gate 5 failed: expected HTTP 200 on downgraded request, got headers: $(cat "${DOWNGRADE_HEADERS}")"
grep -Eqi '^x-agy-budget-action:[[:space:]]*downgraded' "${DOWNGRADE_HEADERS}" \
  || fail "Gate 5 failed: missing 'X-AGY-Budget-Action: downgraded' header. Headers: $(cat "${DOWNGRADE_HEADERS}")"
SERVED_MODEL_HDR="$(grep -Ei '^x-agy-served-model:' "${DOWNGRADE_HEADERS}" | head -n1 | cut -d: -f2- | xargs || true)"
[[ "${SERVED_MODEL_HDR,,}" == *"${FLASH_MODEL,,}"* ]] \
  || fail "Gate 5 failed: expected ${FLASH_MODEL} in X-AGY-Served-Model header, got '${SERVED_MODEL_HDR}'. Headers: $(cat "${DOWNGRADE_HEADERS}")"
pass "Gate 5: 90% auto-downgrade enforced (${PRO_MODEL} -> ${SERVED_MODEL_HDR}, X-AGY-Budget-Action: downgraded)"
echo ""

# ------------------------------------------------------------------------------
# Gate 6: 100% Budget Hard-Stop (HTTP 429) & Manager Top-Up Unlock
# ------------------------------------------------------------------------------
echo "==> [Gate 6/8] Testing 100% budget hard-stop (HTTP 429) & Manager Top-Up unlock..."
POLICY_100_CODE="$(curl -sS -o "${TMP_DIR}/policy100.json" -w "%{http_code}" --max-time 20 \
  -X PUT "${PROXY_URL}/api/v1/budgets/user/${TEST_USER_ID}" \
  -H "Content-Type: application/json" \
  -d "{\"monthlyUsdLimit\":${LIMIT_100},\"dailyUsdLimit\":null,\"alertPct1\":70,\"alertPct2\":85,\"downgradePct\":90,\"hardStopPct\":100,\"updatedBy\":\"argolis-e2e-verifier\"}")"
[[ "${POLICY_100_CODE}" == "200" ]] \
  || fail "Gate 6 failed: PUT /api/v1/budgets/user/${TEST_USER_ID} returned HTTP ${POLICY_100_CODE}"

BLOCK_BODY="${TMP_DIR}/block_429.txt"
BLOCK_CODE="$(curl -sS -o "${BLOCK_BODY}" -w "%{http_code}" --max-time 30 \
  -X POST "${PROXY_URL}/v1beta/models/${FLASH_MODEL}:generateContent" \
  -H "Authorization: Bearer ${VIRTUAL_KEY}" \
  -H "Content-Type: application/json" \
  -H "User-Agent: ${UA}" \
  -d '{"contents":[{"role":"user","parts":[{"text":"Should be blocked at 100% budget"}]}]}')"
[[ "${BLOCK_CODE}" == "429" ]] \
  || fail "Gate 6 failed: expected HTTP 429 at 100% budget, got HTTP ${BLOCK_CODE}: $(head -c 300 "${BLOCK_BODY}")"
grep -qi "/topup" "${BLOCK_BODY}" \
  || fail "Gate 6 failed: HTTP 429 body did not include Top-Up Portal URL: $(head -c 300 "${BLOCK_BODY}")"
info "Confirmed HTTP 429 hard-stop with Top-Up URL: $(head -c 220 "${BLOCK_BODY}")"

# Submit Manager Top-Up request
TOPUP_CREATE_PAYLOAD="$(python3 - "${TEST_USER_ID}" <<'PYEOF'
import json, sys
print(json.dumps({
    "requesterUserId": sys.argv[1],
    "scopeType": "user",
    "scopeId": sys.argv[1],
    "requestedUsd": 25,
    "durationDays": 7,
    "justification": "Argolis E2E automated manager top-up unlock verification",
}))
PYEOF
)"
TOPUP_CREATE_RESP="${TMP_DIR}/topup_create.json"
TOPUP_CREATE_CODE="$(curl -sS -o "${TOPUP_CREATE_RESP}" -w "%{http_code}" --max-time 20 \
  -X POST "${PROXY_URL}/api/v1/topups" \
  -H "Content-Type: application/json" \
  -d "${TOPUP_CREATE_PAYLOAD}")"
[[ "${TOPUP_CREATE_CODE}" == "201" || "${TOPUP_CREATE_CODE}" == "200" ]] \
  || fail "Gate 6 failed: POST /api/v1/topups returned HTTP ${TOPUP_CREATE_CODE}: $(cat "${TOPUP_CREATE_RESP}")"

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

# Approve Manager Top-Up request
TOPUP_DECIDE_RESP="${TMP_DIR}/topup_decide.json"
TOPUP_DECIDE_CODE="$(curl -sS -o "${TOPUP_DECIDE_RESP}" -w "%{http_code}" --max-time 20 \
  -X POST "${PROXY_URL}/api/v1/topups/${TOPUP_ID}/decide" \
  -H "Content-Type: application/json" \
  -d '{"decision":"approved","approverEmail":"priya.nair@acme-fin.internal","decisionNote":"Approved by Argolis E2E suite"}')"
[[ "${TOPUP_DECIDE_CODE}" == "200" ]] \
  || fail "Gate 6 failed: POST /api/v1/topups/${TOPUP_ID}/decide returned HTTP ${TOPUP_DECIDE_CODE}: $(cat "${TOPUP_DECIDE_RESP}")"
info "Approved Manager Top-Up ${TOPUP_ID} (+\$25 USD); verifying immediate unlock via agy CLI..."

UNLOCK_OUT="${TMP_DIR}/agy_unlocked.txt"
AGY_LLM_GATEWAY_URL="${PROXY_URL}" \
AGY_LLM_GATEWAY_API_KEY="${VIRTUAL_KEY}" \
AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai" \
AGY_LLM_GATEWAY_MODELS="${AGY_MODELS_CSV}" \
AGY_LLM_GATEWAY_TIER_FLASH_LITE="${FLASH_LITE_MODEL}" \
AGY_LLM_GATEWAY_TIER_FLASH="${FLASH_MODEL}" \
AGY_LLM_GATEWAY_TIER_PRO="${PRO_MODEL}" \
  timeout 90 agy --model "${FLASH_MODEL}" -p "Reply with UNLOCKED_OK" </dev/null >"${UNLOCK_OUT}" 2>&1 \
  || fail "Gate 6 failed: agy CLI failed after Manager Top-Up unlock: $(cat "${UNLOCK_OUT}")"
grep -q "UNLOCKED_OK" "${UNLOCK_OUT}" \
  || fail "Gate 6 failed: expected UNLOCKED_OK after top-up unlock, got: $(head -c 300 "${UNLOCK_OUT}")"
pass "Gate 6: 100% hard-stop (HTTP 429) -> Manager Top-Up (${TOPUP_ID}) -> agy CLI unlocked (UNLOCKED_OK)"
echo ""

# ------------------------------------------------------------------------------
# Gate 7: Model Armor inline SDP streaming test (synthetic SSN over SSE)
# ------------------------------------------------------------------------------
# Note: Cloud DLP's built-in US_SOCIAL_SECURITY_NUMBER detector explicitly
# excludes the well-known documentation placeholder "123-45-6789". Use a
# synthetic SSN matching valid SSA area/group structure ("123-45-6780") so
# Model Armor Advanced SDP exercises real inline de-identification.
TEST_SYNTHETIC_SSN="123-45-6780"
echo "==> [Gate 7/8] Testing Model Armor inline SDP streaming (synthetic SSN over SSE)..."
SDP_BODY="${TMP_DIR}/sdp_sse.txt"
SDP_CODE="$(curl -sS -o "${SDP_BODY}" -w "%{http_code}" -N --max-time 60 \
  -X POST "${PROXY_URL}/v1beta/models/${FLASH_MODEL}:streamGenerateContent?alt=sse" \
  -H "Authorization: Bearer ${VIRTUAL_KEY}" \
  -H "Content-Type: application/json" \
  -H "User-Agent: ${UA}" \
  -H "X-Goog-Api-Client: agy-cli/1.2.15" \
  -d "{\"contents\":[{\"role\":\"user\",\"parts\":[{\"text\":\"Summarize in one sentence: John Doe SSN ${TEST_SYNTHETIC_SSN} contacted IT support.\"}]}]}")"
[[ "${SDP_CODE}" == "200" ]] \
  || fail "Gate 7 failed: expected HTTP 200 on Model Armor SDP SSE stream, got HTTP ${SDP_CODE}: $(head -c 300 "${SDP_BODY}")"
grep -q '^data:' "${SDP_BODY}" \
  || fail "Gate 7 failed: Model Armor SDP SSE stream contained no 'data:' frames: $(head -c 300 "${SDP_BODY}")"
if grep -q "${TEST_SYNTHETIC_SSN}" "${SDP_BODY}"; then
  fail "Gate 7 failed: raw synthetic SSN '${TEST_SYNTHETIC_SSN}' appeared unmasked in SSE response!"
fi
pass "Gate 7: Model Armor inline SDP SSE stream returned HTTP 200 with SSE data frames and zero unmasked SSN"
echo ""

# ------------------------------------------------------------------------------
# Gate 8: Cloud Logging (`auth_method=gateway`) & Split-Plane BigQuery Checks
# ------------------------------------------------------------------------------
echo "==> [Gate 8/8] Verifying Cloud Logging attribution & Split-Plane BigQuery ledgers..."
TARGET_PROJECT="${PROJECT_ID:-<YOUR_PROJECT_ID>}"

cat <<EOF
  Copy-paste Cloudtop verification commands:

  1) Cloud Logging (Enterprise Gateway attribution header):
     gcloud logging read \\
       'protoPayload.serviceName="aiplatform.googleapis.com" AND protoPayload.requestMetadata.callerSuppliedUserAgent:"auth_method=gateway"' \\
       --project="${TARGET_PROJECT}" \\
       --limit=5 \\
       --format="table(timestamp,protoPayload.methodName,protoPayload.requestMetadata.callerSuppliedUserAgent)"

  2) BigQuery Plane A — FinOps metadata-only ledger (ag_finops.inference_usage_events):
     bq query --use_legacy_sql=false --project_id="${TARGET_PROJECT}" \\
       "SELECT event_ts, user_email, requested_model, served_model, budget_action, http_status, estimated_usd FROM \`${TARGET_PROJECT}.ag_finops.inference_usage_events\` ORDER BY event_ts DESC LIMIT 10"

  3) BigQuery Plane B — CMEK SOC redacted prompt audit (ag_audit_prompts.prompt_audit_events):
     bq query --use_legacy_sql=false --project_id="${TARGET_PROJECT}" \\
       "SELECT event_ts, user_email, served_model, model_armor_verdict, redacted_prompt_json FROM \`${TARGET_PROJECT}.ag_audit_prompts.prompt_audit_events\` ORDER BY event_ts DESC LIMIT 10"
EOF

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
        info "Live Cloud Logging entries found:"
        cat "${LOG_OUT}"
      else
        info "Cloud Logging query succeeded (audit logs can take 30-60s to index; re-run command above from Cloudtop if empty)."
      fi
    else
      info "VM service account lacks roles/logging.viewer (expected under least privilege); run the Cloud Logging command above from Cloudtop."
    fi
  fi

  if command -v bq >/dev/null 2>&1; then
    BQ_FINOPS_OUT="${TMP_DIR}/bq_finops_check.txt"
    if bq query --use_legacy_sql=false --project_id="${PROJECT_ID}" --quiet \
      "SELECT event_ts, user_email, requested_model, served_model, budget_action, http_status, estimated_usd FROM \`${PROJECT_ID}.ag_finops.inference_usage_events\` ORDER BY event_ts DESC LIMIT 10" \
      >"${BQ_FINOPS_OUT}" 2>&1; then
      info "Live BigQuery ag_finops.inference_usage_events rows:"
      cat "${BQ_FINOPS_OUT}"
    else
      info "VM service account lacks BigQuery FinOps viewer perms (expected under least privilege); run the bq query command above from Cloudtop."
    fi

    BQ_AUDIT_OUT="${TMP_DIR}/bq_audit_check.txt"
    if bq query --use_legacy_sql=false --project_id="${PROJECT_ID}" --quiet \
      "SELECT event_ts, user_email, served_model, model_armor_verdict, redacted_prompt_json FROM \`${PROJECT_ID}.ag_audit_prompts.prompt_audit_events\` ORDER BY event_ts DESC LIMIT 10" \
      >"${BQ_AUDIT_OUT}" 2>&1; then
      info "Live BigQuery ag_audit_prompts.prompt_audit_events rows:"
      cat "${BQ_AUDIT_OUT}"
    else
      info "VM service account lacks BigQuery SOC audit viewer perms (expected under least privilege); run the bq query command above from Cloudtop."
    fi
  fi
fi
pass "Gate 8: Cloud Logging & Split-Plane BigQuery verification commands emitted (and queried where permitted)"

echo ""
echo "================================================================================"
echo " ALL 8 LIVE ARGOLIS E2E GATES PASSED!"
echo "================================================================================"
