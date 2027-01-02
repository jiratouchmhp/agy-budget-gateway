#!/usr/bin/env bash
# ==============================================================================
# Real macOS End-to-End Distribution & Jamf MDM Test Suite (Stock Bash 3.2!)
# ==============================================================================
# Designed to run on `macos-latest` under stock `/bin/bash` (Bash 3.2):
#   1. Cross-compiles `darwin/arm64` + `darwin/amd64` Go binaries and starts the
#      real local Control Plane + Gateway Relay Shim via `start_local_cp.mjs`.
#   2. Builds the universal `.pkg` via `packaging/macos/build_pkg.sh`, verifies
#      `plutil -lint`, `pkgutil --expand-full`, runs real `sudo installer -pkg`,
#      asserts `lipo -info` has BOTH `arm64` and `x86_64`, runs `enroll-uri`,
#      `status`, `doctor`, and uninstalls cleanly via `uninstall-agy-connect.sh`
#      verifying exact pre-install `config.json` SHA-256 restore.
#   3. Builds & installs Jamf MDM `.pkg` (`broker` and `mtls`) via
#      `client/mdm/jamf/build_macos_pkg.sh`, verifies `root:wheel 0644`
#      `admin_settings.json` (no `customHeaders` in broker), proves MDM
#      coexistence (`agy-connect login` does NOT create user LaunchAgent), and
#      cleans up.
#   4. Fetches & executes all 3 server-generated `/api/v1/ops/mdm-bundle/macos`
#      scripts (`broker`, `mtls`, `direct_paygo`) + detect scripts.
#   5. Runs `setup_laptop_unix.sh` (`env`, `broker`, `--reset`) and hosted
#      `/api/v1/setup/install.sh` + `/uninstall.sh` (fallback restore after
#      binary deletion) under stock `/bin/bash` (Bash 3.2).
#   6. Verifies `ruby -c packaging/homebrew/agy-connect.rb`.
#
# Portability: Strictly macOS Bash 3.2 safe (no Bash 4+ features or GNU in-place sed).
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

VERSION="1.1.0"
WORK_DIR="$(mktemp -d /tmp/agy-macos-e2e-XXXXXX)"
DIST_DIR="${WORK_DIR}/dist"
STATE_FILE="${WORK_DIR}/cp-state.json"
CP_LOG="${WORK_DIR}/local-cp.log"
STUB_BIN="${WORK_DIR}/stub-bin"
mkdir -p "${DIST_DIR}" "${STUB_BIN}"

CP_PID=""
SERVE_PID=""
ORIG_REAL_HOME="${HOME}"
SAVED_REAL_CONFIG=""
TEST_KEYCHAIN="${WORK_DIR}/agy-e2e.keychain-db"
ORIG_DEFAULT_KEYCHAIN=""
KEYCHAIN_CREATED="false"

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

  # Best-effort cleanup of system-level macOS test installations
  sudo launchctl bootout "gui/$(id -u)" /Library/LaunchAgents/com.antigravity.connect.plist >/dev/null 2>&1 || true
  sudo rm -f /Library/LaunchAgents/com.antigravity.connect.plist >/dev/null 2>&1 || true
  sudo rm -rf "/Applications/AgyConnect.app" /usr/local/bin/agy-connect "/Library/Application Support/Antigravity" >/dev/null 2>&1 || true

  if [ -n "${SAVED_REAL_CONFIG}" ] && [ -f "${SAVED_REAL_CONFIG}" ]; then
    mkdir -p "${ORIG_REAL_HOME}/.gemini/config"
    cp "${SAVED_REAL_CONFIG}" "${ORIG_REAL_HOME}/.gemini/config/config.json"
    chmod 0600 "${ORIG_REAL_HOME}/.gemini/config/config.json"
  fi

  if [ "${KEYCHAIN_CREATED}" = "true" ]; then
    if [ -n "${ORIG_DEFAULT_KEYCHAIN}" ]; then
      security default-keychain -d user -s "${ORIG_DEFAULT_KEYCHAIN}" >/dev/null 2>&1 || true
      security list-keychains -d user -s "${ORIG_DEFAULT_KEYCHAIN}" >/dev/null 2>&1 || true
    fi
    security delete-keychain "${TEST_KEYCHAIN}" >/dev/null 2>&1 || true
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
  shasum -a 256 "$1" | awk '{ print $1 }'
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
echo "==> macOS Distribution E2E Suite (Bash ${BASH_VERSION}, arch=$(uname -m))"
echo "======================================================================"

# Save any pre-existing user config
if [ -f "${ORIG_REAL_HOME}/.gemini/config/config.json" ]; then
  SAVED_REAL_CONFIG="${WORK_DIR}/saved-real-config.json"
  cp "${ORIG_REAL_HOME}/.gemini/config/config.json" "${SAVED_REAL_CONFIG}"
fi

# Create & unlock an ephemeral Keychain so headless CI exercises real macOS Keychain cleanly
ORIG_DEFAULT_KEYCHAIN="$(security default-keychain -d user 2>/dev/null | sed 's/^[[:space:]]*"//; s/"[[:space:]]*$//' || true)"
KC_PASS="$(openssl rand -hex 20)"
security create-keychain -p "${KC_PASS}" "${TEST_KEYCHAIN}"
security set-keychain-settings -lut 21600 "${TEST_KEYCHAIN}"
security unlock-keychain -p "${KC_PASS}" "${TEST_KEYCHAIN}"
if [ -n "${ORIG_DEFAULT_KEYCHAIN}" ]; then
  security list-keychains -d user -s "${TEST_KEYCHAIN}" "${ORIG_DEFAULT_KEYCHAIN}"
else
  security list-keychains -d user -s "${TEST_KEYCHAIN}"
fi
security default-keychain -d user -s "${TEST_KEYCHAIN}"
KEYCHAIN_CREATED="true"
echo "[OK] Prepared unlocked ephemeral macOS Keychain for headless CI"

# ------------------------------------------------------------------------------
# 1. Build Control Plane (if needed), cross-compile darwin binaries & start CP
# ------------------------------------------------------------------------------
if [ ! -f "${REPO_ROOT}/apps/api/dist/server.js" ]; then
  echo "==> Building @agy/shared and @agy/api..."
  pnpm --filter @agy/shared build
  pnpm --filter @agy/api build
fi

echo "==> Cross-compiling darwin/arm64 and darwin/amd64 Go binaries..."
(
  cd "${REPO_ROOT}/client/agy-connect"
  CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build \
    -trimpath -ldflags "-s -w -X main.Version=${VERSION}" \
    -o "${DIST_DIR}/agy-connect-darwin-arm64" .
  CGO_ENABLED=0 GOOS=darwin GOARCH=amd64 go build \
    -trimpath -ldflags "-s -w -X main.Version=${VERSION}" \
    -o "${DIST_DIR}/agy-connect-darwin-amd64" .
)
chmod 0755 "${DIST_DIR}/agy-connect-darwin-arm64" "${DIST_DIR}/agy-connect-darwin-amd64"

(
  cd "${DIST_DIR}"
  shasum -a 256 agy-connect-darwin-arm64 agy-connect-darwin-amd64 > SHA256SUMS
  cat SHA256SUMS
)

echo "==> Starting local Control Plane + Gateway Relay Shim..."
node "${SCRIPT_DIR}/start_local_cp.mjs" \
  --downloads-dir "${DIST_DIR}" \
  --sqlite-path "${WORK_DIR}/cp.db" \
  --state-file "${STATE_FILE}" > "${CP_LOG}" 2>&1 &
CP_PID=$!

WAIT_I=0
while [ ! -f "${STATE_FILE}" ] && [ "${WAIT_I}" -lt 80 ]; do
  if ! kill -0 "${CP_PID}" >/dev/null 2>&1; then
    echo "ERROR: Local CP exited prematurely!" >&2
    cat "${CP_LOG}" >&2
    exit 1
  fi
  sleep 0.25
  WAIT_I=$((WAIT_I + 1))
done
test -f "${STATE_FILE}"

CP_URL="$(state_field controlPlaneUrl)"
GATEWAY_URL="$(state_field gatewayUrl)"
BROKER_URL="$(state_field brokerUrl)"
SETUP_BASE_URL="$(state_field setupBaseUrl)"
ADMIN_COOKIE="$(state_field adminCookie)"
RELAY_SECRET="$(state_field relaySecret)"
echo "[OK] Local CP=${CP_URL} Gateway=${GATEWAY_URL}"

# ------------------------------------------------------------------------------
# 2. Universal .pkg build, plutil, expand-full, sudo installer, lipo, enroll-uri, uninstall
# ------------------------------------------------------------------------------
echo ""
echo "==> [macOS 1/6] Building & testing universal AgyConnect.app .pkg..."
plutil -lint "${REPO_ROOT}/packaging/macos/Info.plist"

UNIVERSAL_PKG="${WORK_DIR}/agy-connect-macos-universal.pkg"
/bin/bash "${REPO_ROOT}/packaging/macos/build_pkg.sh" \
  --arm64 "${DIST_DIR}/agy-connect-darwin-arm64" \
  --amd64 "${DIST_DIR}/agy-connect-darwin-amd64" \
  --version "${VERSION}" \
  --out "${UNIVERSAL_PKG}"

EXPAND_DIR="${WORK_DIR}/pkg-expanded"
pkgutil --expand-full "${UNIVERSAL_PKG}" "${EXPAND_DIR}"
EXPANDED_PLIST="$(find "${EXPAND_DIR}" -name Info.plist -path '*/AgyConnect.app/Contents/Info.plist' | head -n 1)"
test -n "${EXPANDED_PLIST}"
plutil -lint "${EXPANDED_PLIST}"

sudo installer -pkg "${UNIVERSAL_PKG}" -target /

test -d "/Applications/AgyConnect.app"
test -x "/Applications/AgyConnect.app/Contents/MacOS/agy-connect"
test -x "/usr/local/bin/agy-connect"

LIPO_OUT="$(lipo -info /Applications/AgyConnect.app/Contents/MacOS/agy-connect)"
echo "[OK] lipo -info: ${LIPO_OUT}"
printf '%s\n' "${LIPO_OUT}" | grep -Fq 'arm64'
printf '%s\n' "${LIPO_OUT}" | grep -Fq 'x86_64'

/usr/local/bin/agy-connect version | grep -Fq "${VERSION}"

# Seed user config -> real enroll-uri -> serve -> status & doctor -> uninstall-agy-connect.sh
rm -rf "${ORIG_REAL_HOME}/.config/antigravity"
mkdir -p "${ORIG_REAL_HOME}/.gemini/config"
cat > "${ORIG_REAL_HOME}/.gemini/config/config.json" <<'EOF'
{
  "theme": "dark",
  "userPreference": "preserve-macos-pkg-uninstall"
}
EOF
chmod 0600 "${ORIG_REAL_HOME}/.gemini/config/config.json"
PKG_ORIG_SHA="$(sha256_file "${ORIG_REAL_HOME}/.gemini/config/config.json")"

PKG_PROXY_PORT="$(pick_free_port)"
DEEP_LINK="$(node "${SCRIPT_DIR}/start_local_cp.mjs" --mint-code --state-file "${STATE_FILE}" --relay --field desktopApp)"
/usr/local/bin/agy-connect enroll-uri --yes --allow-insecure-localhost --no-service --port "${PKG_PROXY_PORT}" "${DEEP_LINK}"

/usr/local/bin/agy-connect serve --port "${PKG_PROXY_PORT}" > "${WORK_DIR}/macos-serve.log" 2>&1 &
SERVE_PID=$!
wait_for_health "http://127.0.0.1:${PKG_PROXY_PORT}/_agy_connect/health"

STATUS_JSON="$(/usr/local/bin/agy-connect status --port "${PKG_PROXY_PORT}" --json)"
python3 - "${STATUS_JSON}" <<'PYEOF'
import json, sys
d = json.loads(sys.argv[1])
assert d["enrolled"] is True and d["serviceHealthy"] is True, f"macOS status failed: {d}"
PYEOF

DOCTOR_JSON="$(/usr/local/bin/agy-connect doctor --port "${PKG_PROXY_PORT}" --json)"
python3 - "${DOCTOR_JSON}" <<'PYEOF'
import json, sys
d = json.loads(sys.argv[1])
assert d["ok"] is True and d["summary"]["fail"] == 0, f"macOS doctor failed: {d}"
PYEOF

kill "${SERVE_PID}" >/dev/null 2>&1 || true
wait "${SERVE_PID}" >/dev/null 2>&1 || true
SERVE_PID=""

sudo /bin/bash "/Library/Application Support/Antigravity/uninstall-agy-connect.sh"

test ! -e "/Applications/AgyConnect.app"
test ! -e "/usr/local/bin/agy-connect"
PKG_RESTORED_SHA="$(sha256_file "${ORIG_REAL_HOME}/.gemini/config/config.json")"
if [ "${PKG_RESTORED_SHA}" != "${PKG_ORIG_SHA}" ]; then
  echo "ERROR: uninstall-agy-connect.sh did not restore exact config.json SHA-256!" >&2
  exit 1
fi
echo "[PASS] Universal .pkg install -> enroll-uri -> status/doctor -> uninstall exact restore verified"

# ------------------------------------------------------------------------------
# 3. Jamf MDM .pkg (broker + MDM coexistence, and mtls)
# ------------------------------------------------------------------------------
echo ""
echo "==> [macOS 2/6] Building & installing Jamf MDM .pkg (broker + MDM coexistence + mtls)..."
plutil -lint "${REPO_ROOT}/client/mdm/jamf/com.antigravity.connect.plist"

JAMF_BROKER_PKG="${WORK_DIR}/jamf-broker.pkg"
/bin/bash "${REPO_ROOT}/client/mdm/jamf/build_macos_pkg.sh" \
  --gateway-url "${GATEWAY_URL}" \
  --mode broker \
  --version "${VERSION}" \
  --out "${JAMF_BROKER_PKG}"

sudo installer -pkg "${JAMF_BROKER_PKG}" -target /

MDM_SETTINGS="/Library/Application Support/Antigravity/admin_settings.json"
test -f "${MDM_SETTINGS}"
test "$(stat -f '%Su:%Sg' "${MDM_SETTINGS}")" = "root:wheel"
test "$(stat -f '%Lp' "${MDM_SETTINGS}")" = "644"
plutil -lint /Library/LaunchAgents/com.antigravity.connect.plist
python3 - "${MDM_SETTINGS}" <<'PYEOF'
import json, sys
cfg = json.load(open(sys.argv[1], "r", encoding="utf-8"))
assert cfg["gateway"]["enabled"] is True
assert "customHeaders" not in cfg["gateway"], f"Jamf broker admin_settings.json must omit customHeaders: {cfg}"
PYEOF

# MDM coexistence check: running agy-connect login as non-root runner user MUST NOT create ~/Library/LaunchAgents/com.antigravity.connect.plist
rm -f "${ORIG_REAL_HOME}/Library/LaunchAgents/com.antigravity.connect.plist"
rm -rf "${ORIG_REAL_HOME}/.config/antigravity"
JAMF_CODE="$(node "${SCRIPT_DIR}/start_local_cp.mjs" --mint-code --state-file "${STATE_FILE}" --relay --field bootstrapCode)"
/usr/local/bin/agy-connect login \
  --broker-url "${BROKER_URL}" \
  --gateway-url "${GATEWAY_URL}" \
  --code "${JAMF_CODE}" \
  --no-browser

if [ -e "${ORIG_REAL_HOME}/Library/LaunchAgents/com.antigravity.connect.plist" ]; then
  echo "ERROR: agy-connect login created duplicate ~/Library/LaunchAgents/com.antigravity.connect.plist despite MDM /Library/LaunchAgents/ plist!" >&2
  exit 1
fi
echo "[PASS] Confirmed macOS MDM coexistence: ~/Library/LaunchAgents/com.antigravity.connect.plist was NOT created"

/usr/local/bin/agy-connect revert --yes
sudo launchctl bootout "gui/$(id -u)" /Library/LaunchAgents/com.antigravity.connect.plist >/dev/null 2>&1 || true
sudo rm -f /Library/LaunchAgents/com.antigravity.connect.plist /usr/local/bin/agy-connect "${MDM_SETTINGS}"

# Jamf mTLS mode
JAMF_MTLS_PKG="${WORK_DIR}/jamf-mtls.pkg"
/bin/bash "${REPO_ROOT}/client/mdm/jamf/build_macos_pkg.sh" \
  --gateway-url "${GATEWAY_URL}" \
  --mode mtls \
  --version "${VERSION}" \
  --out "${JAMF_MTLS_PKG}"

sudo installer -pkg "${JAMF_MTLS_PKG}" -target /
test -f "${MDM_SETTINGS}"
test "$(stat -f '%Su:%Sg' "${MDM_SETTINGS}")" = "root:wheel"
test "$(stat -f '%Lp' "${MDM_SETTINGS}")" = "644"
python3 - "${MDM_SETTINGS}" <<'PYEOF'
import json, sys
cfg = json.load(open(sys.argv[1], "r", encoding="utf-8"))
assert cfg["gateway"]["clientCertPath"] and cfg["gateway"]["clientKeyPath"]
PYEOF
sudo rm -rf "/Library/Application Support/Antigravity"
echo "[PASS] Jamf MDM .pkg (broker + mtls) verified & cleaned up"

# ------------------------------------------------------------------------------
# 4. Server-generated /api/v1/ops/mdm-bundle/macos (broker, mtls, direct_paygo)
# ------------------------------------------------------------------------------
echo ""
echo "==> [macOS 3/6] Executing all 3 server-generated macOS MDM bundles..."
for BMODE in broker mtls direct_paygo; do
  QUERY="mode=${BMODE}"
  if [ "${BMODE}" = "direct_paygo" ]; then
    QUERY="${QUERY}&gcpProjectId=e2e-example-project-01&gcpLocation=global"
  fi
  BUNDLE_JSON="${WORK_DIR}/bundle-macos-${BMODE}.json"
  curl -fsSL \
    -H "Cookie: ${ADMIN_COOKIE}" \
    -H "X-AGY-Broker-Relay: 1" \
    -H "X-AGY-Relay-Secret: ${RELAY_SECRET}" \
    "${CP_URL}/api/v1/ops/mdm-bundle/macos?${QUERY}" \
    -o "${BUNDLE_JSON}"

  INSTALL_SH="${WORK_DIR}/macos-mdm-install-${BMODE}.sh"
  DETECT_OR_PLIST="${WORK_DIR}/macos-mdm-detect-${BMODE}"
  python3 - "${BUNDLE_JSON}" "${BMODE}" "${INSTALL_SH}" "${DETECT_OR_PLIST}" <<'PYEOF'
import json, sys
b = json.load(open(sys.argv[1], "r", encoding="utf-8"))
mode = sys.argv[2]
cfg = json.loads(b["adminSettingsJson"])
if mode == "broker":
    assert "customHeaders" not in cfg.get("gateway", {})
elif mode == "mtls":
    assert cfg["gateway"]["clientCertPath"] and cfg["gateway"]["clientKeyPath"]
elif mode == "direct_paygo":
    assert cfg["authControls"]["licenseType"] == "paygo"
open(sys.argv[3], "w", encoding="utf-8").write(b["installScriptContent"])
open(sys.argv[4], "w", encoding="utf-8").write(b["detectOrServiceContent"])
PYEOF

  /bin/bash -n "${INSTALL_SH}"
  sudo /bin/bash "${INSTALL_SH}"

  test -f "${MDM_SETTINGS}"
  test "$(stat -f '%Su:%Sg' "${MDM_SETTINGS}")" = "root:wheel"
  test "$(stat -f '%Lp' "${MDM_SETTINGS}")" = "644"

  if [ "${BMODE}" = "broker" ]; then
    plutil -lint /Library/LaunchAgents/com.antigravity.connect.plist
    /usr/local/bin/agy-connect version | grep -Fq "${VERSION}"
  else
    DETECT_OUT="$(/bin/bash "${DETECT_OR_PLIST}")"
    printf '%s\n' "${DETECT_OUT}" | grep -Fq "<result>Installed:${BMODE}</result>"
  fi

  sudo launchctl bootout "gui/$(id -u)" /Library/LaunchAgents/com.antigravity.connect.plist >/dev/null 2>&1 || true
  sudo rm -f /Library/LaunchAgents/com.antigravity.connect.plist /usr/local/bin/agy-connect
  sudo rm -rf "/Library/Application Support/Antigravity"
  echo "[PASS] Executed & verified server-generated macOS MDM bundle (${BMODE})"
done

# ------------------------------------------------------------------------------
# 5. setup_laptop_unix.sh (env, broker, --reset) under stock /bin/bash (Bash 3.2)
# ------------------------------------------------------------------------------
echo ""
echo "==> [macOS 4/6] Testing setup_laptop_unix.sh under stock /bin/bash (Bash 3.2)..."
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
  "theme": "macos-light",
  "userPreference": "preserve-macos-setup-laptop"
}
EOF
SETUP_ORIG_SHA="$(sha256_file "${SETUP_HOME}/.gemini/config/config.json")"

HOME="${SETUP_HOME}" PATH="${STUB_PATH_PREFIX}${PATH}" \
  /bin/bash "${REPO_ROOT}/client/setup/setup_laptop_unix.sh" \
  --mode env \
  --gateway-url "${GATEWAY_URL}" \
  --api-key "sk-e2e-macos-key" \
  --profile "${SETUP_HOME}/.zshrc" \
  --skip-test

test -f "${SETUP_HOME}/.config/antigravity/gateway.env"
grep -Fq '.config/antigravity/gateway.env' "${SETUP_HOME}/.zshrc"

HOME="${SETUP_HOME}" PATH="${STUB_PATH_PREFIX}${PATH}" \
  /bin/bash "${REPO_ROOT}/client/setup/setup_laptop_unix.sh" \
  --reset --profile "${SETUP_HOME}/.zshrc"

test "$(sha256_file "${SETUP_HOME}/.gemini/config/config.json")" = "${SETUP_ORIG_SHA}"
test ! -f "${SETUP_HOME}/.config/antigravity/gateway.env"

BROKER_CODE="$(node "${SCRIPT_DIR}/start_local_cp.mjs" --mint-code --state-file "${STATE_FILE}" --relay --field bootstrapCode)"
SETUP_PROXY_PORT="$(pick_free_port)"
HOME="${SETUP_HOME}" PATH="${STUB_PATH_PREFIX}${PATH}" \
  /bin/bash "${REPO_ROOT}/client/setup/setup_laptop_unix.sh" \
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
HOME="${SETUP_HOME}" PATH="${STUB_PATH_PREFIX}${PATH}" \
  /bin/bash "${REPO_ROOT}/client/setup/setup_laptop_unix.sh" --reset
test "$(sha256_file "${SETUP_HOME}/.gemini/config/config.json")" = "${SETUP_ORIG_SHA}"
echo "[PASS] setup_laptop_unix.sh (env, broker, --reset) passed under Bash 3.2"

# ------------------------------------------------------------------------------
# 6. Hosted /api/v1/setup/install.sh + /uninstall.sh fallback restore (Bash 3.2)
# ------------------------------------------------------------------------------
echo ""
echo "==> [macOS 5/6] Testing hosted /setup/install.sh + post-delete /uninstall.sh fallback..."
node "${SCRIPT_DIR}/start_local_cp.mjs" --set-pipe-to-shell true --state-file "${STATE_FILE}" >/dev/null

HOSTED_HOME="${WORK_DIR}/hosted-home"
mkdir -p "${HOSTED_HOME}/.gemini/config"
cat > "${HOSTED_HOME}/.gemini/config/config.json" <<'EOF'
{
  "theme": "macos-dark",
  "userPreference": "preserve-macos-hosted-uninstall"
}
EOF
HOSTED_ORIG_SHA="$(sha256_file "${HOSTED_HOME}/.gemini/config/config.json")"

HOSTED_CODE="$(node "${SCRIPT_DIR}/start_local_cp.mjs" --mint-code --state-file "${STATE_FILE}" --relay --field bootstrapCode)"
curl -fsSL "${SETUP_BASE_URL}/install.sh?code=${HOSTED_CODE}" -o "${WORK_DIR}/hosted-install.sh"
/bin/bash -n "${WORK_DIR}/hosted-install.sh"
HOME="${HOSTED_HOME}" PATH="${STUB_PATH_PREFIX}${PATH}" /bin/bash "${WORK_DIR}/hosted-install.sh"

test -x "${HOSTED_HOME}/.local/bin/agy-connect"
grep -Fq 'local-broker-managed' "${HOSTED_HOME}/.gemini/config/config.json"

# Delete installed binary to test pure shell fallback restoration in uninstall.sh!
rm -f "${HOSTED_HOME}/.local/bin/agy-connect"
curl -fsSL "${SETUP_BASE_URL}/uninstall.sh" -o "${WORK_DIR}/hosted-uninstall.sh"
/bin/bash -n "${WORK_DIR}/hosted-uninstall.sh"
HOME="${HOSTED_HOME}" PATH="/usr/bin:/bin" /bin/bash "${WORK_DIR}/hosted-uninstall.sh"

HOSTED_RESTORED_SHA="$(sha256_file "${HOSTED_HOME}/.gemini/config/config.json")"
if [ "${HOSTED_RESTORED_SHA}" != "${HOSTED_ORIG_SHA}" ]; then
  echo "ERROR: Hosted uninstall.sh fallback did not restore exact config.json SHA-256!" >&2
  exit 1
fi
node "${SCRIPT_DIR}/start_local_cp.mjs" --set-pipe-to-shell false --state-file "${STATE_FILE}" >/dev/null
echo "[PASS] Hosted install.sh + post-delete uninstall.sh fallback verified under Bash 3.2"

# ------------------------------------------------------------------------------
# 7. Homebrew formula syntax check
# ------------------------------------------------------------------------------
echo ""
echo "==> [macOS 6/6] Validating Homebrew formula Ruby syntax..."
ruby -c "${REPO_ROOT}/packaging/homebrew/agy-connect.rb"
echo "[PASS] Homebrew formula syntax check passed"

echo ""
echo "[ALL PASS] macOS full E2E distribution suite succeeded!"
