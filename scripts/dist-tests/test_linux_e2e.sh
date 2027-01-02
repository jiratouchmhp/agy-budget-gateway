#!/usr/bin/env bash
# ==============================================================================
# Real Linux End-to-End Distribution & MDM Test Suite
# ==============================================================================
# Supports:
#   --mode root (default on ubuntu-latest CI with sudo): runs ALL user-space
#     tests PLUS real `dpkg -i`/`dpkg -r` config restore, real
#     `install_antigravity_linux.sh` (broker + MDM coexistence + mtls + uninstall),
#     real `ansible-playbook` (broker x2 idempotency + mtls), and real root
#     execution of all 3 server-generated `/api/v1/ops/mdm-bundle/linux` scripts.
#   --mode user (for Cloudtop / non-root developer machines): runs every
#     user-space test cleanly without sudo or host modifications.
#
# Portability: Bash 3.2 safe (no Bash 4+ parameter case ops or GNU in-place sed).
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

MODE="root"
VERSION="1.1.0"

usage() {
  cat <<'EOF'
Usage: bash scripts/dist-tests/test_linux_e2e.sh [--mode root|user] [--version <SEMVER>]
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode)
      MODE="${2:?Missing value for --mode}"
      shift 2
      ;;
    --version)
      VERSION="${2:?Missing value for --version}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [ "${MODE}" != "root" ] && [ "${MODE}" != "user" ]; then
  echo "ERROR: --mode must be 'root' or 'user' (got '${MODE}')" >&2
  exit 1
fi

run_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  else
    sudo "$@"
  fi
}

if [ "${MODE}" = "root" ] && [ "$(id -u)" -ne 0 ]; then
  if ! sudo -n true >/dev/null 2>&1; then
    echo "ERROR: --mode root requires root or passwordless sudo (pass --mode user for non-root tests)." >&2
    exit 1
  fi
fi

UNAME_M="$(uname -m)"
case "${UNAME_M}" in
  x86_64|amd64)  ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *)
    echo "ERROR: Unsupported Linux architecture: ${UNAME_M}" >&2
    exit 1
    ;;
esac

WORK_DIR="$(mktemp -d /tmp/agy-linux-e2e-XXXXXX)"
DIST_DIR="${WORK_DIR}/dist"
STATE_FILE="${WORK_DIR}/cp-state.json"
CP_LOG="${WORK_DIR}/local-cp.log"
STUB_BIN="${WORK_DIR}/stub-bin"
mkdir -p "${DIST_DIR}" "${STUB_BIN}"

CP_PID=""
SERVE_PID=""
ORIG_REAL_HOME="${HOME}"
SAVED_REAL_CONFIG=""

cleanup() {
  local rc=$?
  if [ -n "${SERVE_PID}" ]; then
    kill "${SERVE_PID}" >/dev/null 2>&1 || true
    wait "${SERVE_PID}" >/dev/null 2>&1 || true
  fi
  if [ -n "${CP_PID}" ]; then
    kill -TERM "${CP_PID}" >/dev/null 2>&1 || true
    wait "${CP_PID}" >/dev/null 2>&1 || true
  fi
  if [ "${MODE}" = "root" ]; then
    # Best-effort cleanup of root artifacts if a test failed mid-run
    run_root bash client/mdm/linux/install_antigravity_linux.sh --uninstall >/dev/null 2>&1 || true
    run_root rm -rf /etc/antigravity/certs /etc/antigravity/admin_settings.json >/dev/null 2>&1 || true
    if dpkg -s agy-connect >/dev/null 2>&1; then
      run_root dpkg -r agy-connect >/dev/null 2>&1 || true
    fi
    if [ -n "${SAVED_REAL_CONFIG}" ] && [ -f "${SAVED_REAL_CONFIG}" ]; then
      mkdir -p "${ORIG_REAL_HOME}/.gemini/config"
      cp "${SAVED_REAL_CONFIG}" "${ORIG_REAL_HOME}/.gemini/config/config.json"
      chmod 0600 "${ORIG_REAL_HOME}/.gemini/config/config.json"
    fi
  fi
  if [ "${rc}" -ne 0 ] && [ -f "${CP_LOG}" ]; then
    echo "--- Local CP Log (tail) ---" >&2
    tail -n 60 "${CP_LOG}" >&2 || true
  fi
  rm -rf "${WORK_DIR}"
  exit "${rc}"
}
trap cleanup EXIT

sha256_file() {
  local target="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${target}" | awk '{ print $1 }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${target}" | awk '{ print $1 }'
  else
    openssl dgst -sha256 "${target}" | awk '{ print $NF }'
  fi
}

pick_free_port() {
  python3 - <<'PYEOF'
import socket
s = socket.socket()
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()
PYEOF
}

state_field() {
  python3 - "${STATE_FILE}" "$1" <<'PYEOF'
import json, sys
print(json.load(open(sys.argv[1], "r", encoding="utf-8"))[sys.argv[2]])
PYEOF
}

wait_for_health() {
  local url="$1"
  local i=0
  while [ "${i}" -lt 60 ]; do
    if curl -fsSL --max-time 2 "${url}" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.25
    i=$((i + 1))
  done
  return 1
}

echo "======================================================================"
echo "==> Linux Distribution E2E Suite (mode=${MODE}, arch=${ARCH})"
echo "======================================================================"

# ------------------------------------------------------------------------------
# 1. Build Control Plane (if needed), Go client binary, .deb/.rpm, .vsix & SHA256SUMS
# ------------------------------------------------------------------------------
if [ ! -f "${REPO_ROOT}/apps/api/dist/server.js" ]; then
  echo "==> Building @agy/shared and @agy/api..."
  pnpm --filter @agy/shared build
  pnpm --filter @agy/api build
fi

echo "==> Building agy-connect Go binary (linux/${ARCH}, version=${VERSION})..."
(
  cd "${REPO_ROOT}/client/agy-connect"
  CGO_ENABLED=0 GOOS=linux GOARCH="${ARCH}" go build \
    -trimpath \
    -ldflags "-s -w -X main.Version=${VERSION}" \
    -o "${DIST_DIR}/agy-connect-linux-${ARCH}" .
)
AGY_BIN="${DIST_DIR}/agy-connect-linux-${ARCH}"
chmod 0755 "${AGY_BIN}"
"${AGY_BIN}" version

echo "==> Building .deb and .rpm via packaging/linux/build_linux_pkgs.mjs..."
node "${REPO_ROOT}/packaging/linux/build_linux_pkgs.mjs" \
  --binary "${AGY_BIN}" \
  --arch "${ARCH}" \
  --version "${VERSION}" \
  --out-dir "${DIST_DIR}"

DEB_FILE="${DIST_DIR}/agy-connect-linux-${ARCH}.deb"
RPM_FILE="${DIST_DIR}/agy-connect-linux-${ARCH}.rpm"

echo "==> Running IDE extension unit tests & building .vsix..."
node --test "${REPO_ROOT}/client/agy-connect-vscode/test/extension.test.mjs" "${REPO_ROOT}/client/agy-connect-vscode/test/copilot.test.mjs" "${REPO_ROOT}/client/agy-connect-vscode/test/copilotCli.test.mjs"
VSIX_FILE="${DIST_DIR}/agy-connect.vsix"
node "${REPO_ROOT}/client/agy-connect-vscode/scripts/build_vsix.mjs" --out "${VSIX_FILE}"

(
  cd "${DIST_DIR}"
  sha256sum "agy-connect-linux-${ARCH}" "agy-connect-linux-${ARCH}.deb" "agy-connect-linux-${ARCH}.rpm" "agy-connect.vsix" > SHA256SUMS
  cat SHA256SUMS
)

# ------------------------------------------------------------------------------
# 2. Verify .deb metadata/unpack & .vsix zip + uninstallHook.js
# ------------------------------------------------------------------------------
echo ""
echo "==> [User-Space 1/6] Verifying .deb package structure & dpkg-deb unpack..."
dpkg-deb -I "${DEB_FILE}"
DEB_CONTENTS="$(dpkg-deb -c "${DEB_FILE}")"
printf '%s\n' "${DEB_CONTENTS}"
printf '%s\n' "${DEB_CONTENTS}" | grep -Fq './usr/bin/agy-connect'
printf '%s\n' "${DEB_CONTENTS}" | grep -Fq './usr/share/applications/agy-connect-url-handler.desktop'

DEB_UNPACK="${WORK_DIR}/deb-unpack"
DEB_CTRL="${WORK_DIR}/deb-ctrl"
mkdir -p "${DEB_UNPACK}" "${DEB_CTRL}"
dpkg-deb -x "${DEB_FILE}" "${DEB_UNPACK}"
dpkg-deb -e "${DEB_FILE}" "${DEB_CTRL}"
"${DEB_UNPACK}/usr/bin/agy-connect" version | grep -Fq "${VERSION}"
grep -Fq 'MimeType=x-scheme-handler/agy-connect;' "${DEB_UNPACK}/usr/share/applications/agy-connect-url-handler.desktop"
sh -n "${DEB_CTRL}/postinst"
sh -n "${DEB_CTRL}/prerm"
echo "[PASS] .deb dpkg-deb metadata, unpack, desktop handler & maintainer scripts verified"

echo ""
echo "==> [User-Space 2/6] Verifying .vsix zip archive & uninstallHook.js clean restore..."
python3 - "${VSIX_FILE}" <<'PYEOF'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "r") as zf:
    assert zf.testzip() is None, "Corrupt VSIX zip"
    names = set(zf.namelist())
    required = {
        "[Content_Types].xml",
        "extension.vsixmanifest",
        "extension/package.json",
        "extension/src/extension.js",
        "extension/src/configBackup.js",
        "extension/src/uninstallHook.js",
    }
    missing = required - names
    assert not missing, f"Missing VSIX entries: {sorted(missing)}"
print(f"[PASS] Verified VSIX zip integrity ({len(names)} entries)")
PYEOF

VSIX_HOME="${WORK_DIR}/vsix-home"
mkdir -p "${VSIX_HOME}/.gemini/config"
cat > "${VSIX_HOME}/.gemini/config/config.json" <<'EOF'
{
  "theme": "light",
  "userPreference": "preserve-vsix-uninstall"
}
EOF
VSIX_ORIG_SHA="$(sha256_file "${VSIX_HOME}/.gemini/config/config.json")"

node - "${REPO_ROOT}" "${VSIX_HOME}" <<'NODE_EOF'
const path = require('node:path');
const repoRoot = process.argv[2];
const homeDir = process.argv[3];
const { applyGatewayConfig } = require(path.join(repoRoot, 'client/agy-connect-vscode/src/configBackup.js'));
applyGatewayConfig({ homeDir, port: 8787, localSecret: 'vsix-e2e-local-secret' });
NODE_EOF
grep -Fq 'vsix-e2e-local-secret' "${VSIX_HOME}/.gemini/config/config.json"

HOME="${VSIX_HOME}" node "${REPO_ROOT}/client/agy-connect-vscode/src/uninstallHook.js"
VSIX_RESTORED_SHA="$(sha256_file "${VSIX_HOME}/.gemini/config/config.json")"
if [ "${VSIX_RESTORED_SHA}" != "${VSIX_ORIG_SHA}" ]; then
  echo "ERROR: VSIX uninstallHook.js failed to restore exact config.json SHA-256!" >&2
  exit 1
fi
echo "[PASS] VSIX uninstallHook.js restored exact pre-install config.json (${VSIX_RESTORED_SHA})"

# ------------------------------------------------------------------------------
# 3. Start real local Control Plane + Gateway Relay Shim
# ------------------------------------------------------------------------------
echo ""
echo "==> Starting local Control Plane + Gateway Relay Shim..."
node "${SCRIPT_DIR}/start_local_cp.mjs" \
  --downloads-dir "${DIST_DIR}" \
  --sqlite-path "${WORK_DIR}/cp.db" \
  --state-file "${STATE_FILE}" > "${CP_LOG}" 2>&1 &
CP_PID=$!

WAIT_I=0
while [ ! -f "${STATE_FILE}" ] && [ "${WAIT_I}" -lt 80 ]; do
  if ! kill -0 "${CP_PID}" >/dev/null 2>&1; then
    echo "ERROR: Local CP process exited prematurely!" >&2
    cat "${CP_LOG}" >&2
    exit 1
  fi
  sleep 0.25
  WAIT_I=$((WAIT_I + 1))
done
if [ ! -f "${STATE_FILE}" ]; then
  echo "ERROR: Timed out waiting for ${STATE_FILE}" >&2
  cat "${CP_LOG}" >&2
  exit 1
fi

CP_URL="$(state_field controlPlaneUrl)"
GATEWAY_URL="$(state_field gatewayUrl)"
BROKER_URL="$(state_field brokerUrl)"
SETUP_BASE_URL="$(state_field setupBaseUrl)"
ADMIN_COOKIE="$(state_field adminCookie)"
RELAY_SECRET="$(state_field relaySecret)"
echo "[OK] Local CP=${CP_URL} Gateway=${GATEWAY_URL}"

# ------------------------------------------------------------------------------
# 4. Real enroll-uri + loopback serve + DPoP inference + doctor + usage + revert
# ------------------------------------------------------------------------------
echo ""
echo "==> [User-Space 3/6] Real enroll-uri -> serve -> DPoP proxy -> doctor -> usage --once -> revert..."
USER_HOME="${WORK_DIR}/user-home"
mkdir -p "${USER_HOME}/.gemini/config"
cat > "${USER_HOME}/.gemini/config/config.json" <<'EOF'
{
  "theme": "dark",
  "userPreference": "keep-across-enroll-revert"
}
EOF
USER_ORIG_SHA="$(sha256_file "${USER_HOME}/.gemini/config/config.json")"

PROXY_PORT="$(pick_free_port)"
DEEP_LINK="$(node "${SCRIPT_DIR}/start_local_cp.mjs" --mint-code --state-file "${STATE_FILE}" --relay --field desktopApp)"

HOME="${USER_HOME}" "${AGY_BIN}" enroll-uri --yes --allow-insecure-localhost --no-service --port "${PROXY_PORT}" "${DEEP_LINK}"

grep -Fq "http://127.0.0.1:${PROXY_PORT}" "${USER_HOME}/.gemini/config/config.json"
grep -Fq 'X-AGY-Local-Secret' "${USER_HOME}/.gemini/config/config.json"
test -f "${USER_HOME}/.config/antigravity/backups/original-config.json"

LOCAL_SECRET="$(python3 - "${USER_HOME}/.gemini/config/config.json" <<'PYEOF'
import json, sys
cfg = json.load(open(sys.argv[1], "r", encoding="utf-8"))
print(cfg["gateway"]["customHeaders"]["X-AGY-Local-Secret"])
PYEOF
)"

HOME="${USER_HOME}" "${AGY_BIN}" serve --port "${PROXY_PORT}" > "${WORK_DIR}/serve.log" 2>&1 &
SERVE_PID=$!
wait_for_health "http://127.0.0.1:${PROXY_PORT}/_agy_connect/health" || {
  echo "ERROR: Local loopback proxy failed to start on port ${PROXY_PORT}" >&2
  cat "${WORK_DIR}/serve.log" >&2
  exit 1
}

# Real end-to-end inference call through loopback proxy -> ES256+DPoP verification on Gateway Shim
INFER_OUT="$(curl -fsSL -X POST \
  -H "Content-Type: application/json" \
  -H "X-AGY-Local-Secret: ${LOCAL_SECRET}" \
  -d '{"contents":[{"parts":[{"text":"What is 2+2?"}]}]}' \
  "http://127.0.0.1:${PROXY_PORT}/v1beta/models/gemini-4-hydrogen:generateContent")"
printf '%s\n' "${INFER_OUT}" | grep -Fq '"finishReason":"STOP"'
echo "[PASS] Real DPoP-authenticated inference round-trip succeeded via loopback proxy"

STATUS_JSON="$(HOME="${USER_HOME}" "${AGY_BIN}" status --port "${PROXY_PORT}" --json)"
python3 - "${STATUS_JSON}" <<'PYEOF'
import json, sys
d = json.loads(sys.argv[1])
assert d["enrolled"] is True, f"expected enrolled=true: {d}"
assert d["serviceHealthy"] is True, f"expected serviceHealthy=true: {d}"
PYEOF
echo "[PASS] agy-connect status --json verified healthy & enrolled"

DOCTOR_JSON="$(HOME="${USER_HOME}" "${AGY_BIN}" doctor --port "${PROXY_PORT}" --json)"
python3 - "${DOCTOR_JSON}" <<'PYEOF'
import json, sys
d = json.loads(sys.argv[1])
assert d["ok"] is True and d["summary"]["fail"] == 0, f"doctor reported failures: {json.dumps(d, indent=2)}"
PYEOF
echo "[PASS] agy-connect doctor --json passed with 0 failures"

USAGE_OUT="$(HOME="${USER_HOME}" "${AGY_BIN}" usage --once --port "${PROXY_PORT}" --no-color)"
test -n "${USAGE_OUT}"
USAGE_JSON="$(HOME="${USER_HOME}" "${AGY_BIN}" usage --json --port "${PROXY_PORT}")"
python3 - "${USAGE_JSON}" <<'PYEOF'
import json, sys
d = json.loads(sys.argv[1])
assert d["ok"] is True, f"usage --json failed: {d}"
PYEOF
echo "[PASS] agy-connect usage --once and --json succeeded"

kill "${SERVE_PID}" >/dev/null 2>&1 || true
wait "${SERVE_PID}" >/dev/null 2>&1 || true
SERVE_PID=""

HOME="${USER_HOME}" "${AGY_BIN}" revert --yes
USER_RESTORED_SHA="$(sha256_file "${USER_HOME}/.gemini/config/config.json")"
if [ "${USER_RESTORED_SHA}" != "${USER_ORIG_SHA}" ]; then
  echo "ERROR: agy-connect revert --yes did not restore exact config.json SHA-256!" >&2
  exit 1
fi
echo "[PASS] agy-connect revert --yes restored exact pre-install config.json (${USER_RESTORED_SHA})"

# ------------------------------------------------------------------------------
# 5. setup_laptop_unix.sh (env, broker, --reset)
# ------------------------------------------------------------------------------
echo ""
echo "==> [User-Space 4/6] Testing setup_laptop_unix.sh (env, broker, --reset)..."
# Provide an offline `agy` stub only when `agy` is absent so setup_laptop_unix.sh does not hit network
STUB_PATH_PREFIX=""
if ! command -v agy >/dev/null 2>&1; then
  cat > "${STUB_BIN}/agy" <<'EOF'
#!/bin/sh
echo "agy 1.0.0-e2e-stub"
EOF
  chmod 0755 "${STUB_BIN}/agy"
  STUB_PATH_PREFIX="${STUB_BIN}:"
fi

SETUP_HOME="${WORK_DIR}/setup-home"
mkdir -p "${SETUP_HOME}/.gemini/config"
cat > "${SETUP_HOME}/.gemini/config/config.json" <<'EOF'
{
  "theme": "solarized",
  "userPreference": "preserve-setup-laptop"
}
EOF
SETUP_ORIG_SHA="$(sha256_file "${SETUP_HOME}/.gemini/config/config.json")"

# 5a. env mode + reset
HOME="${SETUP_HOME}" PATH="${STUB_PATH_PREFIX}${PATH}" \
  bash "${REPO_ROOT}/client/setup/setup_laptop_unix.sh" \
  --mode env \
  --gateway-url "${GATEWAY_URL}" \
  --api-key "sk-e2e-test-key-001" \
  --profile "${SETUP_HOME}/.bashrc" \
  --skip-test

test -f "${SETUP_HOME}/.config/antigravity/gateway.env"
grep -Fq 'AGY_LLM_GATEWAY_URL' "${SETUP_HOME}/.config/antigravity/gateway.env"
grep -Fq '.config/antigravity/gateway.env' "${SETUP_HOME}/.bashrc"

HOME="${SETUP_HOME}" PATH="${STUB_PATH_PREFIX}${PATH}" \
  bash "${REPO_ROOT}/client/setup/setup_laptop_unix.sh" \
  --reset --profile "${SETUP_HOME}/.bashrc"

SETUP_RESTORED_ENV_SHA="$(sha256_file "${SETUP_HOME}/.gemini/config/config.json")"
test "${SETUP_RESTORED_ENV_SHA}" = "${SETUP_ORIG_SHA}"
test ! -f "${SETUP_HOME}/.config/antigravity/gateway.env"
! grep -Fq '.config/antigravity/gateway.env' "${SETUP_HOME}/.bashrc"
echo "[PASS] setup_laptop_unix.sh --mode env + --reset verified"

# 5b. broker mode + reset
BROKER_CODE="$(node "${SCRIPT_DIR}/start_local_cp.mjs" --mint-code --state-file "${STATE_FILE}" --relay --field bootstrapCode)"
SETUP_PROXY_PORT="$(pick_free_port)"
HOME="${SETUP_HOME}" PATH="${STUB_PATH_PREFIX}${PATH}" \
  bash "${REPO_ROOT}/client/setup/setup_laptop_unix.sh" \
  --mode broker \
  --gateway-url "${GATEWAY_URL}" \
  --broker-url "${BROKER_URL}" \
  --control-plane-url "${CP_URL}" \
  --code "${BROKER_CODE}" \
  --port "${SETUP_PROXY_PORT}" \
  --no-browser \
  --no-service \
  --skip-test

test -x "${SETUP_HOME}/.local/bin/agy-connect"
grep -Fq "http://127.0.0.1:${SETUP_PROXY_PORT}" "${SETUP_HOME}/.gemini/config/config.json"

HOME="${SETUP_HOME}" PATH="${STUB_PATH_PREFIX}${PATH}" \
  bash "${REPO_ROOT}/client/setup/setup_laptop_unix.sh" --reset

SETUP_RESTORED_BROKER_SHA="$(sha256_file "${SETUP_HOME}/.gemini/config/config.json")"
test "${SETUP_RESTORED_BROKER_SHA}" = "${SETUP_ORIG_SHA}"
echo "[PASS] setup_laptop_unix.sh --mode broker + --reset verified"

# ------------------------------------------------------------------------------
# 6. Hosted /api/v1/setup/install.sh + /uninstall.sh (including post-delete fallback restore)
# ------------------------------------------------------------------------------
echo ""
echo "==> [User-Space 5/6] Testing hosted /setup/install.sh + /uninstall.sh fallback restore..."
# Confirm default kill-switch returns HTTP 403
KILL_CODE="$(curl -sSL -o /dev/null -w '%{http_code}' "${SETUP_BASE_URL}/install.sh")"
if [ "${KILL_CODE}" != "403" ]; then
  echo "ERROR: Expected HTTP 403 when allowPipeToShellInstallers=false, got ${KILL_CODE}" >&2
  exit 1
fi

node "${SCRIPT_DIR}/start_local_cp.mjs" --set-pipe-to-shell true --state-file "${STATE_FILE}" >/dev/null

HOSTED_HOME="${WORK_DIR}/hosted-home"
mkdir -p "${HOSTED_HOME}/.gemini/config"
cat > "${HOSTED_HOME}/.gemini/config/config.json" <<'EOF'
{
  "theme": "nord",
  "userPreference": "preserve-hosted-uninstall"
}
EOF
HOSTED_ORIG_SHA="$(sha256_file "${HOSTED_HOME}/.gemini/config/config.json")"

HOSTED_CODE="$(node "${SCRIPT_DIR}/start_local_cp.mjs" --mint-code --state-file "${STATE_FILE}" --relay --field bootstrapCode)"
curl -fsSL "${SETUP_BASE_URL}/install.sh?code=${HOSTED_CODE}" -o "${WORK_DIR}/hosted-install.sh"
bash -n "${WORK_DIR}/hosted-install.sh"
HOME="${HOSTED_HOME}" PATH="${STUB_PATH_PREFIX}${PATH}" bash "${WORK_DIR}/hosted-install.sh"

test -x "${HOSTED_HOME}/.local/bin/agy-connect"
grep -Fq 'local-broker-managed' "${HOSTED_HOME}/.gemini/config/config.json"

# Delete the installed binary BEFORE running uninstall.sh to verify pure shell fallback restore!
rm -f "${HOSTED_HOME}/.local/bin/agy-connect"
curl -fsSL "${SETUP_BASE_URL}/uninstall.sh" -o "${WORK_DIR}/hosted-uninstall.sh"
bash -n "${WORK_DIR}/hosted-uninstall.sh"
HOME="${HOSTED_HOME}" PATH="/usr/bin:/bin" bash "${WORK_DIR}/hosted-uninstall.sh"

python3 - "${HOSTED_HOME}/.gemini/config/config.json" "${HOSTED_ORIG_SHA}" <<'PYEOF'
import hashlib, json, sys
p, orig_sha = sys.argv[1:3]
raw = open(p, "rb").read()
actual_sha = hashlib.sha256(raw).hexdigest()
cfg = json.loads(raw.decode("utf-8"))
assert "gateway" not in cfg, f"gateway key still present after uninstall.sh: {cfg}"
assert cfg.get("userPreference") == "preserve-hosted-uninstall", f"user setting lost: {cfg}"
assert actual_sha == orig_sha, f"fallback restore did not restore exact original-config.json ({actual_sha} != {orig_sha})"
PYEOF
echo "[PASS] Hosted install.sh + post-delete uninstall.sh fallback restore verified"

node "${SCRIPT_DIR}/start_local_cp.mjs" --set-pipe-to-shell false --state-file "${STATE_FILE}" >/dev/null
KILL_CODE_AFTER="$(curl -sSL -o /dev/null -w '%{http_code}' "${SETUP_BASE_URL}/install.sh")"
test "${KILL_CODE_AFTER}" = "403"

# ------------------------------------------------------------------------------
# 7. Server-generated MDM bundles (JSON + syntax + broker customHeaders check)
# ------------------------------------------------------------------------------
echo ""
echo "==> [User-Space 6/6] Validating server-generated Linux MDM bundles (broker, mtls, direct_paygo)..."
for BMODE in broker mtls direct_paygo; do
  QUERY="mode=${BMODE}"
  if [ "${BMODE}" = "direct_paygo" ]; then
    QUERY="${QUERY}&gcpProjectId=e2e-example-project-01&gcpLocation=global"
  fi
  BUNDLE_JSON="${WORK_DIR}/bundle-linux-${BMODE}.json"
  curl -fsSL \
    -H "Cookie: ${ADMIN_COOKIE}" \
    -H "X-AGY-Broker-Relay: 1" \
    -H "X-AGY-Relay-Secret: ${RELAY_SECRET}" \
    "${CP_URL}/api/v1/ops/mdm-bundle/linux?${QUERY}" \
    -o "${BUNDLE_JSON}"

  python3 - "${BUNDLE_JSON}" "${BMODE}" "${WORK_DIR}/mdm-install-${BMODE}.sh" "${WORK_DIR}/mdm-verify-${BMODE}.sh" <<'PYEOF'
import json, sys
bundle_path, mode, install_out, verify_out = sys.argv[1:5]
b = json.load(open(bundle_path, "r", encoding="utf-8"))
cfg = json.loads(b["adminSettingsJson"])
if mode == "broker":
    assert "customHeaders" not in cfg.get("gateway", {}), "broker admin_settings.json must omit customHeaders"
elif mode == "mtls":
    assert cfg["gateway"]["clientCertPath"] and cfg["gateway"]["clientKeyPath"]
elif mode == "direct_paygo":
    assert cfg["authControls"]["licenseType"] == "paygo"
    assert cfg["authControls"]["disableConsumerLogin"] is True
open(install_out, "w", encoding="utf-8").write(b["installScriptContent"])
open(verify_out, "w", encoding="utf-8").write(b["detectOrServiceContent"])
PYEOF
  bash -n "${WORK_DIR}/mdm-install-${BMODE}.sh"
  if [ "${BMODE}" != "broker" ]; then
    bash -n "${WORK_DIR}/mdm-verify-${BMODE}.sh"
  fi
  echo "[PASS] Validated Linux MDM bundle JSON & syntax (${BMODE})"
done

# Also verify test_live_distribution.sh works end-to-end against our live local Gateway!
bash "${SCRIPT_DIR}/test_live_distribution.sh" --gateway-url "${GATEWAY_URL}"

if [ "${MODE}" = "user" ]; then
  echo ""
  echo "[ALL PASS] Linux user-space E2E suite succeeded!"
  exit 0
fi

# ==============================================================================
# ROOT-ONLY REAL OS TESTS (--mode root on ubuntu-latest CI)
# ==============================================================================
echo ""
echo "======================================================================"
echo "==> Running Linux Root-Mode Real OS Installer & MDM Tests"
echo "======================================================================"

if [ -f "${ORIG_REAL_HOME}/.gemini/config/config.json" ]; then
  SAVED_REAL_CONFIG="${WORK_DIR}/saved-real-config.json"
  cp "${ORIG_REAL_HOME}/.gemini/config/config.json" "${SAVED_REAL_CONFIG}"
fi

# ------------------------------------------------------------------------------
# Root 1: Real dpkg -i -> enroll-uri -> doctor -> dpkg -r exact config restore
# ------------------------------------------------------------------------------
echo ""
echo "==> [Root 1/5] Real sudo dpkg -i -> enroll-uri -> doctor -> sudo dpkg -r..."
rm -rf "${ORIG_REAL_HOME}/.config/antigravity"
mkdir -p "${ORIG_REAL_HOME}/.gemini/config"
cat > "${ORIG_REAL_HOME}/.gemini/config/config.json" <<'EOF'
{
  "theme": "monokai",
  "userPreference": "preserve-across-dpkg-remove"
}
EOF
chmod 0600 "${ORIG_REAL_HOME}/.gemini/config/config.json"
DEB_ORIG_SHA="$(sha256_file "${ORIG_REAL_HOME}/.gemini/config/config.json")"

run_root dpkg -i "${DEB_FILE}"
test -x /usr/bin/agy-connect
test -f /usr/share/applications/agy-connect-url-handler.desktop
/usr/bin/agy-connect version | grep -Fq "${VERSION}"

DEB_PROXY_PORT="$(pick_free_port)"
DEB_DEEP_LINK="$(node "${SCRIPT_DIR}/start_local_cp.mjs" --mint-code --state-file "${STATE_FILE}" --relay --field desktopApp)"
/usr/bin/agy-connect enroll-uri --yes --allow-insecure-localhost --no-service --port "${DEB_PROXY_PORT}" "${DEB_DEEP_LINK}"

/usr/bin/agy-connect serve --port "${DEB_PROXY_PORT}" > "${WORK_DIR}/deb-serve.log" 2>&1 &
SERVE_PID=$!
wait_for_health "http://127.0.0.1:${DEB_PROXY_PORT}/_agy_connect/health"
DEB_DOCTOR_JSON="$(/usr/bin/agy-connect doctor --port "${DEB_PROXY_PORT}" --json)"
python3 - "${DEB_DOCTOR_JSON}" <<'PYEOF'
import json, sys
d = json.loads(sys.argv[1])
assert d["ok"] is True and d["summary"]["fail"] == 0, f"dpkg doctor failed: {d}"
PYEOF
kill "${SERVE_PID}" >/dev/null 2>&1 || true
wait "${SERVE_PID}" >/dev/null 2>&1 || true
SERVE_PID=""

run_root dpkg -r agy-connect
test ! -e /usr/bin/agy-connect
DEB_RESTORED_SHA="$(sha256_file "${ORIG_REAL_HOME}/.gemini/config/config.json")"
if [ "${DEB_RESTORED_SHA}" != "${DEB_ORIG_SHA}" ]; then
  echo "ERROR: sudo dpkg -r agy-connect did not restore exact config.json SHA-256!" >&2
  echo "  Expected: ${DEB_ORIG_SHA}" >&2
  echo "  Actual:   ${DEB_RESTORED_SHA}" >&2
  exit 1
fi
echo "[PASS] Real dpkg -i -> enroll-uri -> doctor -> dpkg -r restored exact config.json (${DEB_RESTORED_SHA})"

# ------------------------------------------------------------------------------
# Root 2: Real install_antigravity_linux.sh --mode broker + MDM coexistence + --uninstall
# ------------------------------------------------------------------------------
echo ""
echo "==> [Root 2/5] Real install_antigravity_linux.sh --mode broker + MDM coexistence..."
run_root bash "${REPO_ROOT}/client/mdm/linux/install_antigravity_linux.sh" \
  --mode broker \
  --gateway-url "${GATEWAY_URL}"

test -f /etc/antigravity/admin_settings.json
test -x /usr/local/bin/agy-connect
test -f /etc/systemd/user/agy-connect.service
ADMIN_MODE="$(stat -c '%a' /etc/antigravity/admin_settings.json)"
ADMIN_OWNER="$(stat -c '%U:%G' /etc/antigravity/admin_settings.json)"
test "${ADMIN_MODE}" = "644"
test "${ADMIN_OWNER}" = "root:root"
python3 - /etc/antigravity/admin_settings.json <<'PYEOF'
import json, sys
cfg = json.load(open(sys.argv[1], "r", encoding="utf-8"))
assert cfg["gateway"]["enabled"] is True
assert "customHeaders" not in cfg["gateway"], f"broker admin_settings.json must omit customHeaders: {cfg}"
PYEOF

# Verify agy-connect login coexists with MDM (/etc/systemd/user/agy-connect.service)
# and does NOT create ~/.config/systemd/user/agy-connect.service!
rm -f "${ORIG_REAL_HOME}/.config/systemd/user/agy-connect.service"
rm -rf "${ORIG_REAL_HOME}/.config/antigravity"
MDM_CODE="$(node "${SCRIPT_DIR}/start_local_cp.mjs" --mint-code --state-file "${STATE_FILE}" --relay --field bootstrapCode)"
/usr/local/bin/agy-connect login \
  --broker-url "${BROKER_URL}" \
  --gateway-url "${GATEWAY_URL}" \
  --code "${MDM_CODE}" \
  --no-browser

if [ -e "${ORIG_REAL_HOME}/.config/systemd/user/agy-connect.service" ]; then
  echo "ERROR: agy-connect login created duplicate ~/.config/systemd/user/agy-connect.service despite MDM /etc/systemd/user/agy-connect.service!" >&2
  exit 1
fi
echo "[PASS] Confirmed MDM coexistence: ~/.config/systemd/user/agy-connect.service was NOT created"

/usr/local/bin/agy-connect revert --yes
run_root bash "${REPO_ROOT}/client/mdm/linux/install_antigravity_linux.sh" --uninstall
test ! -e /etc/antigravity/admin_settings.json
test ! -e /usr/local/bin/agy-connect
test ! -e /etc/systemd/user/agy-connect.service
echo "[PASS] install_antigravity_linux.sh --mode broker + --uninstall verified"

# ------------------------------------------------------------------------------
# Root 3: Real install_antigravity_linux.sh --mode mtls with fresh OpenSSL certs
# ------------------------------------------------------------------------------
echo ""
echo "==> [Root 3/5] Real install_antigravity_linux.sh --mode mtls + --uninstall..."
CERTS_DIR="${WORK_DIR}/certs"
mkdir -p "${CERTS_DIR}"
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "${CERTS_DIR}/ca.key" -out "${CERTS_DIR}/ca.pem" \
  -days 1 -subj "/CN=E2E Test Root CA" >/dev/null 2>&1
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "${CERTS_DIR}/client.key" -out "${CERTS_DIR}/client.pem" \
  -days 1 -subj "/CN=e2e-workstation/emailAddress=e2e@example.com" >/dev/null 2>&1

run_root bash "${REPO_ROOT}/client/mdm/linux/install_antigravity_linux.sh" \
  --mode mtls \
  --gateway-url "${GATEWAY_URL}" \
  --cert "${CERTS_DIR}/client.pem" \
  --key "${CERTS_DIR}/client.key" \
  --ca-cert "${CERTS_DIR}/ca.pem"

KEY_MODE="$(stat -c '%a' /etc/antigravity/certs/client.key)"
test "${KEY_MODE}" = "600"
python3 - /etc/antigravity/admin_settings.json <<'PYEOF'
import json, sys
cfg = json.load(open(sys.argv[1], "r", encoding="utf-8"))
assert cfg["caCertPath"] == "/etc/antigravity/certs/corp-ca.pem"
assert cfg["gateway"]["clientCertPath"] == "/etc/antigravity/certs/client.pem"
assert cfg["gateway"]["clientKeyPath"] == "/etc/antigravity/certs/client.key"
PYEOF

run_root bash "${REPO_ROOT}/client/mdm/linux/install_antigravity_linux.sh" --uninstall
run_root rm -rf /etc/antigravity/certs
echo "[PASS] install_antigravity_linux.sh --mode mtls + 0600 key perms + --uninstall verified"

# ------------------------------------------------------------------------------
# Root 4: Real ansible-playbook (broker x2 idempotency + mtls)
# ------------------------------------------------------------------------------
echo ""
echo "==> [Root 4/5] Real ansible-playbook (broker x2 idempotency + mtls)..."
command -v ansible-playbook >/dev/null 2>&1 || {
  echo "ERROR: ansible-playbook is required in --mode root (install ansible-core)." >&2
  exit 1
}

ansible-playbook -i localhost, -c local \
  "${REPO_ROOT}/client/mdm/linux/ansible/antigravity_playbook.yml" \
  -e agy_mode=broker \
  -e "agy_gateway_url=${GATEWAY_URL}"

test -x /usr/local/bin/agy-connect
test -f /etc/systemd/user/agy-connect.service
test -f /etc/antigravity/admin_settings.json

# Second run MUST report changed=0 (idempotency!)
ANSIBLE_RUN2_OUT="${WORK_DIR}/ansible-run2.log"
ansible-playbook -i localhost, -c local \
  "${REPO_ROOT}/client/mdm/linux/ansible/antigravity_playbook.yml" \
  -e agy_mode=broker \
  -e "agy_gateway_url=${GATEWAY_URL}" | tee "${ANSIBLE_RUN2_OUT}"

grep -Eq 'changed=0[[:space:]]+unreachable=0[[:space:]]+failed=0' "${ANSIBLE_RUN2_OUT}" || {
  echo "ERROR: Second ansible-playbook run was NOT idempotent (expected changed=0)!" >&2
  exit 1
}
echo "[PASS] Ansible broker mode idempotency verified (changed=0 on second run)"

ansible-playbook -i localhost, -c local \
  "${REPO_ROOT}/client/mdm/linux/ansible/antigravity_playbook.yml" \
  -e agy_mode=mtls \
  -e "agy_gateway_url=${GATEWAY_URL}" \
  -e "agy_mtls_client_cert_src=${CERTS_DIR}/client.pem" \
  -e "agy_mtls_client_key_src=${CERTS_DIR}/client.key" \
  -e "agy_ca_cert_src=${CERTS_DIR}/ca.pem"

test "$(stat -c '%a' /etc/antigravity/certs/client.key)" = "600"
python3 - /etc/antigravity/admin_settings.json <<'PYEOF'
import json, sys
cfg = json.load(open(sys.argv[1], "r", encoding="utf-8"))
assert cfg["gateway"]["clientCertPath"] == "/etc/antigravity/certs/client.pem"
PYEOF

run_root bash "${REPO_ROOT}/client/mdm/linux/install_antigravity_linux.sh" --uninstall
run_root rm -rf /etc/antigravity/certs
echo "[PASS] Ansible mTLS mode verified & cleaned up"

# ------------------------------------------------------------------------------
# Root 5: Execute all 3 server-generated /api/v1/ops/mdm-bundle/linux scripts
# ------------------------------------------------------------------------------
echo ""
echo "==> [Root 5/5] Executing all 3 server-generated Linux MDM bundle scripts as root..."
for BMODE in broker mtls direct_paygo; do
  run_root bash "${WORK_DIR}/mdm-install-${BMODE}.sh"
  test -f /etc/antigravity/admin_settings.json
  test "$(stat -c '%a' /etc/antigravity/admin_settings.json)" = "644"
  test "$(stat -c '%U:%G' /etc/antigravity/admin_settings.json)" = "root:root"
  python3 -m json.tool /etc/antigravity/admin_settings.json >/dev/null
  if [ "${BMODE}" = "broker" ]; then
    test -x /usr/local/bin/agy-connect
    /usr/local/bin/agy-connect version | grep -Fq "${VERSION}"
    test -f /etc/systemd/user/agy-connect.service
  else
    bash "${WORK_DIR}/mdm-verify-${BMODE}.sh"
  fi
  run_root bash "${REPO_ROOT}/client/mdm/linux/install_antigravity_linux.sh" --uninstall
  run_root rm -rf /etc/antigravity/certs
  echo "[PASS] Executed & verified server-generated Linux MDM bundle (${BMODE})"
done

echo ""
echo "[ALL PASS] Linux full root + user-space E2E suite succeeded!"
