#!/usr/bin/env bash
# ==============================================================================
# Antigravity Enterprise Budget Gateway — Jamf Pro macOS .pkg Builder
# ==============================================================================
# Builds a Jamf Pro-ready macOS component `.pkg` installer for managed Mac fleets:
#   - `broker` mode (default, Zero-Key-Exposure ES256 + RFC 9449 DPoP):
#       * Installs `/usr/local/bin/agy-connect` (universal arm64+amd64 or single-arch,
#         SHA-256 verified against `<gateway>/agy-broker/setup/checksums.txt`)
#       * Installs `/Library/LaunchAgents/com.antigravity.connect.plist` (0644)
#       * Installs `/Library/Application Support/Antigravity/admin_settings.json` (0644)
#         pinning Antigravity to `http://127.0.0.1:<port>` with consumer login disabled
#       * Runs a postinstall script that enforces root:wheel permissions and bootstraps
#         the LaunchAgent for the active console user
#   - `mtls` mode (Corporate ADCS / Jamf SCEP X.509 client certificate):
#       * Installs `/Library/Application Support/Antigravity/admin_settings.json` (0644)
#         with `clientCertPath`, `clientKeyPath`, optional `caCertPath`, and zero static keys
#
# Portability: macOS Bash 3.2 compatible (avoids Bash 4+ expansion & in-place sed).
#
# Usage:
#   bash client/mdm/jamf/build_macos_pkg.sh \
#     --gateway-url "https://agy-gateway.company.com" \
#     --mode broker \
#     --version "1.1.0" \
#     [--sign "Developer ID Installer: Example Corp (TEAMID1234)"]
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PLIST_TEMPLATE="${SCRIPT_DIR}/com.antigravity.connect.plist"

GATEWAY_URL=""
MODE="broker"
PKG_VERSION="1.1.0"
PKG_IDENTIFIER="com.antigravity.enterprise.gateway"
TARGET_ARCH="universal"
LOCAL_BINARY=""
BROKER_PORT="8787"
CA_CERT_PATH=""
MTLS_CERT_PATH="/Library/Application Support/Antigravity/certs/client.pem"
MTLS_KEY_PATH="/Library/Application Support/Antigravity/certs/client.key"
SIGN_IDENTITY=""
OUT_PKG=""
STAGE_ONLY="false"

usage() {
  cat <<'EOF'
Usage: bash client/mdm/jamf/build_macos_pkg.sh --gateway-url <URL> [OPTIONS]

Required:
  --gateway-url <URL>          HTTPS URL of the Antigravity Enterprise Gateway
                               (e.g. https://agy-gateway.company.com)

Options:
  --mode <broker|mtls>         MDM authentication profile (default: broker).
  --version <SEMVER>           macOS package version (default: 1.1.0).
  --identifier <BUNDLE_ID>     macOS pkg identifier (default: com.antigravity.enterprise.gateway).
  --arch <universal|arm64|amd64>
                               Target macOS binary architecture in `broker` mode (default: universal).
  --binary <PATH>              Optional pre-built `agy-connect` binary to bundle instead of
                               downloading from `<gateway-url>/agy-broker/setup/binary/darwin/<arch>`.
  --port <PORT>                Local loopback proxy port in `broker` mode (default: 8787).
  --ca-cert <PATH>             Optional corporate Root CA PEM file to embed and install at
                               `/Library/Application Support/Antigravity/certs/corp-ca.pem`.
  --client-cert-path <PATH>    On-device client cert path for `mtls` admin_settings.json
                               (default: /Library/Application Support/Antigravity/certs/client.pem).
  --client-key-path <PATH>     On-device client key path for `mtls` admin_settings.json
                               (default: /Library/Application Support/Antigravity/certs/client.key).
  --sign <IDENTITY>            Optional Apple Developer ID Installer certificate common name
                               passed to `pkgbuild --sign` for Jamf / Gatekeeper notarization.
  --out <PATH>                 Output `.pkg` path (or staging directory when `--stage-only` is set).
  --stage-only                 Build the payload root + scripts directory without invoking `pkgbuild`
                               (useful on Linux CI or for inspecting staged files).
  -h, --help                   Show this help message.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --gateway-url)
      GATEWAY_URL="${2:?Missing value for --gateway-url}"
      shift 2
      ;;
    --mode)
      MODE="${2:?Missing value for --mode}"
      shift 2
      ;;
    --version)
      PKG_VERSION="${2:?Missing value for --version}"
      shift 2
      ;;
    --identifier)
      PKG_IDENTIFIER="${2:?Missing value for --identifier}"
      shift 2
      ;;
    --arch)
      TARGET_ARCH="${2:?Missing value for --arch}"
      shift 2
      ;;
    --binary)
      LOCAL_BINARY="${2:?Missing value for --binary}"
      shift 2
      ;;
    --port)
      BROKER_PORT="${2:?Missing value for --port}"
      shift 2
      ;;
    --ca-cert)
      CA_CERT_PATH="${2:?Missing value for --ca-cert}"
      shift 2
      ;;
    --client-cert-path)
      MTLS_CERT_PATH="${2:?Missing value for --client-cert-path}"
      shift 2
      ;;
    --client-key-path)
      MTLS_KEY_PATH="${2:?Missing value for --client-key-path}"
      shift 2
      ;;
    --sign)
      SIGN_IDENTITY="${2:?Missing value for --sign}"
      shift 2
      ;;
    --out)
      OUT_PKG="${2:?Missing value for --out}"
      shift 2
      ;;
    --stage-only)
      STAGE_ONLY="true"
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

GATEWAY_URL="${GATEWAY_URL%/}"
if [[ -z "${GATEWAY_URL}" || ! "${GATEWAY_URL}" =~ ^https?:// ]]; then
  echo "ERROR: --gateway-url is required and must start with https:// or http://." >&2
  usage >&2
  exit 1
fi

if [[ "${MODE}" != "broker" && "${MODE}" != "mtls" ]]; then
  echo "ERROR: --mode must be 'broker' or 'mtls' (got '${MODE}')." >&2
  exit 1
fi

if [[ "${TARGET_ARCH}" != "universal" && "${TARGET_ARCH}" != "arm64" && "${TARGET_ARCH}" != "amd64" ]]; then
  echo "ERROR: --arch must be 'universal', 'arm64', or 'amd64' (got '${TARGET_ARCH}')." >&2
  exit 1
fi

case "${BROKER_PORT}" in
  ''|*[!0-9]*)
    echo "ERROR: --port must be a numeric TCP port (got '${BROKER_PORT}')." >&2
    exit 1
    ;;
esac
if [[ "${BROKER_PORT}" -lt 1 || "${BROKER_PORT}" -gt 65535 ]]; then
  echo "ERROR: --port must be between 1 and 65535 (got '${BROKER_PORT}')." >&2
  exit 1
fi

if [[ -n "${CA_CERT_PATH}" && ! -f "${CA_CERT_PATH}" ]]; then
  echo "ERROR: --ca-cert file not found: ${CA_CERT_PATH}" >&2
  exit 1
fi

if [[ -n "${LOCAL_BINARY}" && ! -f "${LOCAL_BINARY}" ]]; then
  echo "ERROR: --binary file not found: ${LOCAL_BINARY}" >&2
  exit 1
fi

if [[ "${STAGE_ONLY}" != "true" ]] && ! command -v pkgbuild >/dev/null 2>&1; then
  echo "ERROR: 'pkgbuild' was not found. Run this script on macOS to produce a .pkg, or pass --stage-only to build the staged payload tree." >&2
  exit 1
fi

if [[ -z "${OUT_PKG}" ]]; then
  if [[ "${STAGE_ONLY}" == "true" ]]; then
    OUT_PKG="${PWD}/dist/macos-pkg-stage-${MODE}-${PKG_VERSION}"
  else
    OUT_PKG="${PWD}/dist/AntigravityEnterpriseGateway-${MODE}-${PKG_VERSION}.pkg"
  fi
fi

sh_quote() {
  local s="$1"
  printf "'%s'" "${s//\'/\'\\\'\'}"
}

sha256_file() {
  local target="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${target}" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${target}" | awk '{print $1}'
  else
    openssl dgst -sha256 "${target}" | awk '{print $NF}'
  fi
}

WORK_DIR="$(mktemp -d /tmp/agy-jamf-pkg-XXXXXX)"
cleanup() {
  rm -rf "${WORK_DIR}"
}
trap cleanup EXIT

PKG_ROOT="${WORK_DIR}/root"
PKG_SCRIPTS="${WORK_DIR}/scripts"
MDM_SUBDIR="${PKG_ROOT}/Library/Application Support/Antigravity"

mkdir -p "${PKG_ROOT}" "${PKG_SCRIPTS}" "${MDM_SUBDIR}"

INSTALLED_CA_PATH=""
if [[ -n "${CA_CERT_PATH}" ]]; then
  mkdir -p "${MDM_SUBDIR}/certs"
  cp "${CA_CERT_PATH}" "${MDM_SUBDIR}/certs/corp-ca.pem"
  chmod 0644 "${MDM_SUBDIR}/certs/corp-ca.pem"
  INSTALLED_CA_PATH="/Library/Application Support/Antigravity/certs/corp-ca.pem"
fi

download_darwin_binary() {
  local arch="$1"
  local checksums_file="$2"
  local dest="$3"
  local url="${GATEWAY_URL}/agy-broker/setup/binary/darwin/${arch}"

  echo "==> Downloading agy-connect (darwin/${arch}) from ${url}..."
  if [[ -n "${CA_CERT_PATH}" ]]; then
    curl -fsSL --max-time 120 --cacert "${CA_CERT_PATH}" "${url}" -o "${dest}"
  else
    curl -fsSL --max-time 120 "${url}" -o "${dest}"
  fi

  local expected_sha=""
  expected_sha="$(awk -v arch="${arch}" '
    {
      hash = tolower($1)
      file = $2
      sub(/^\*/, "", file)
      if (hash ~ /^[0-9a-f]{64}$/ && (file == "agy-connect-darwin-" arch || file == "agy-connect_darwin_" arch || file == "darwin/" arch || file == "binary/darwin/" arch || file ~ ("agy-connect[-_]darwin[-_]" arch "$"))) {
        print hash
        exit
      }
    }
  ' "${checksums_file}")"

  if [[ -z "${expected_sha}" ]]; then
    echo "ERROR: No SHA-256 checksum for darwin/${arch} found in checksums.txt." >&2
    exit 1
  fi

  local actual_sha=""
  actual_sha="$(sha256_file "${dest}" | tr '[:upper:]' '[:lower:]')"
  if [[ "${actual_sha}" != "${expected_sha}" ]]; then
    echo "ERROR: SHA-256 mismatch for darwin/${arch} (expected ${expected_sha}, got ${actual_sha})." >&2
    exit 1
  fi
  chmod 0755 "${dest}"
  echo "[OK] Verified darwin/${arch} SHA-256 (${actual_sha})"
}

if [[ "${MODE}" == "broker" ]]; then
  mkdir -p "${PKG_ROOT}/usr/local/bin" "${PKG_ROOT}/Library/LaunchAgents"
  STAGED_BIN="${PKG_ROOT}/usr/local/bin/agy-connect"

  if [[ -n "${LOCAL_BINARY}" ]]; then
    cp "${LOCAL_BINARY}" "${STAGED_BIN}"
    chmod 0755 "${STAGED_BIN}"
    echo "[OK] Staged local agy-connect binary from ${LOCAL_BINARY}"
  else
    command -v curl >/dev/null 2>&1 || { echo "ERROR: curl is required to download agy-connect." >&2; exit 1; }
    CHECKSUMS_FILE="${WORK_DIR}/checksums.txt"
    echo "==> Downloading ${GATEWAY_URL}/agy-broker/setup/checksums.txt..."
    if [[ -n "${CA_CERT_PATH}" ]]; then
      curl -fsSL --max-time 30 --cacert "${CA_CERT_PATH}" "${GATEWAY_URL}/agy-broker/setup/checksums.txt" -o "${CHECKSUMS_FILE}"
    else
      curl -fsSL --max-time 30 "${GATEWAY_URL}/agy-broker/setup/checksums.txt" -o "${CHECKSUMS_FILE}"
    fi

    if [[ "${TARGET_ARCH}" == "universal" ]]; then
      if ! command -v lipo >/dev/null 2>&1; then
        echo "ERROR: 'lipo' (Xcode Command Line Tools) is required to build a universal binary. Pass --arch arm64, --arch amd64, or --binary <path>." >&2
        exit 1
      fi
      download_darwin_binary "arm64" "${CHECKSUMS_FILE}" "${WORK_DIR}/agy-connect-arm64"
      download_darwin_binary "amd64" "${CHECKSUMS_FILE}" "${WORK_DIR}/agy-connect-amd64"
      lipo -create -output "${STAGED_BIN}" "${WORK_DIR}/agy-connect-arm64" "${WORK_DIR}/agy-connect-amd64"
      chmod 0755 "${STAGED_BIN}"
      echo "[OK] Built universal macOS binary (arm64 + x86_64) via lipo"
    else
      download_darwin_binary "${TARGET_ARCH}" "${CHECKSUMS_FILE}" "${STAGED_BIN}"
    fi
  fi

  # Render LaunchAgent plist portably via awk
  if [[ ! -f "${PLIST_TEMPLATE}" ]]; then
    echo "ERROR: LaunchAgent plist template not found at ${PLIST_TEMPLATE}" >&2
    exit 1
  fi
  STAGED_PLIST="${PKG_ROOT}/Library/LaunchAgents/com.antigravity.connect.plist"
  awk -v port="${BROKER_PORT}" '{
    gsub(/<string>8787<\/string>/, "<string>" port "</string>");
    gsub(/http:\/\/127\.0\.0\.1:8787\/agy-otel/, "http://127.0.0.1:" port "/agy-otel");
    print
  }' "${PLIST_TEMPLATE}" >"${STAGED_PLIST}"
  chmod 0644 "${STAGED_PLIST}"

  # Write broker-mode admin_settings.json (omits gateway.customHeaders so each user's
  # owner-only X-AGY-Local-Secret in ~/.gemini/config/config.json is never overridden).
  python3 - "${MDM_SUBDIR}/admin_settings.json" "${BROKER_PORT}" "${INSTALLED_CA_PATH}" <<'PYEOF'
import json, sys

out_path, port, ca_path = sys.argv[1:4]
cfg = {
    "gateway": {
        "enabled": True,
        "url": f"http://127.0.0.1:{port}",
        "wireProtocol": "genai",
        "apiKey": "local-broker-managed",
        "routeWebFetch": False,
    },
    "models": {
        "defaultModelId": "gemini-4-hydrogen",
        "list": [
            {"modelId": "gemini-4-hydrogen", "displayName": "Gemini 4 Hydrogen (Workhorse)", "provider": "google", "supportsThinking": True},
            {"modelId": "gemini-4-neon", "displayName": "Gemini 4 Neon (Balanced Pro)", "provider": "google", "supportsThinking": True},
            {"modelId": "gemini-4-carbon", "displayName": "Gemini 4 Carbon (Frontier Reasoning)", "provider": "google", "supportsThinking": True},
            {"modelId": "gemini-4-argon", "displayName": "Gemini 4 Argon (Frontier Reasoning)", "provider": "google", "supportsThinking": True},
        ],
        "tiers": {
            "flashLite": ["gemini-4-hydrogen"],
            "flash": ["gemini-4-hydrogen"],
            "pro": ["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon"],
        },
    },
    "authControls": {
        "disableConsumerLogin": True,
    },
}
if ca_path:
    cfg = {"caCertPath": ca_path, **cfg}
with open(out_path, "w", encoding="utf-8") as fh:
    json.dump(cfg, fh, indent=2)
    fh.write("\n")
PYEOF
  chmod 0644 "${MDM_SUBDIR}/admin_settings.json"

  {
    printf '#!/usr/bin/env bash\n'
    printf 'set -euo pipefail\n\n'
    printf 'OTEL_ENDPOINT=%s\n' "$(sh_quote "http://127.0.0.1:${BROKER_PORT}/agy-otel")"
    cat <<'POSTEOF'

BIN_PATH="/usr/local/bin/agy-connect"
PLIST_PATH="/Library/LaunchAgents/com.antigravity.connect.plist"
MDM_DIR="/Library/Application Support/Antigravity"
MDM_SETTINGS="${MDM_DIR}/admin_settings.json"

chown root:wheel "${BIN_PATH}" "${PLIST_PATH}" "${MDM_DIR}" "${MDM_SETTINGS}"
chmod 0755 "${BIN_PATH}" "${MDM_DIR}"
chmod 0644 "${PLIST_PATH}" "${MDM_SETTINGS}"

if [[ -d "${MDM_DIR}/certs" ]]; then
  chown -R root:wheel "${MDM_DIR}/certs"
  chmod 0755 "${MDM_DIR}/certs"
  if [[ -f "${MDM_DIR}/certs/corp-ca.pem" ]]; then
    chmod 0644 "${MDM_DIR}/certs/corp-ca.pem"
  fi
fi

# Configure system-wide OTLP/HTTP tool telemetry via local DPoP broker (metadata only)
mkdir -p /etc/profile.d
OTEL_TMP="$(mktemp)"
OTEL_ENDPOINT_SQ="${OTEL_ENDPOINT//\'/\'\\\'\'}"
{
  printf '# Antigravity Native Client OTLP/HTTP Telemetry (metadata only — zero prompts/code/args)\n'
  printf "export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT='%s'\n" "${OTEL_ENDPOINT_SQ}"
  printf "export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'\n"
} >"${OTEL_TMP}"
install -o root -g wheel -m 0644 "${OTEL_TMP}" /etc/profile.d/antigravity-otel.sh
rm -f "${OTEL_TMP}"

# Bootstrap LaunchAgent & propagate OTLP env vars into the active GUI console user session (if any)
CONSOLE_USER="$(stat -f%Su /dev/console 2>/dev/null || true)"
if [[ -n "${CONSOLE_USER}" && "${CONSOLE_USER}" != "root" && "${CONSOLE_USER}" != "loginwindow" ]]; then
  CONSOLE_UID="$(id -u "${CONSOLE_USER}" 2>/dev/null || true)"
  if [[ -n "${CONSOLE_UID}" ]]; then
    launchctl asuser "${CONSOLE_UID}" launchctl setenv ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT "${OTEL_ENDPOINT}" >/dev/null 2>&1 || true
    launchctl asuser "${CONSOLE_UID}" launchctl setenv ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL "http/protobuf" >/dev/null 2>&1 || true
    launchctl bootout "gui/${CONSOLE_UID}" "${PLIST_PATH}" >/dev/null 2>&1 || true
    launchctl bootstrap "gui/${CONSOLE_UID}" "${PLIST_PATH}" >/dev/null 2>&1 || true
  fi
fi

exit 0
POSTEOF
  } >"${PKG_SCRIPTS}/postinstall"
  chmod 0755 "${PKG_SCRIPTS}/postinstall"
else
  # mTLS mode: root-owned 0644 admin_settings.json pointing to SCEP/PKI workstation cert
  mkdir -p "${MDM_SUBDIR}/certs"
  python3 - "${MDM_SUBDIR}/admin_settings.json" "${GATEWAY_URL}" "${MTLS_CERT_PATH}" "${MTLS_KEY_PATH}" "${INSTALLED_CA_PATH}" <<'PYEOF'
import json, sys

out_path, gw_url, cert_path, key_path, ca_path = sys.argv[1:6]
cfg = {
    "gateway": {
        "enabled": True,
        "url": gw_url,
        "wireProtocol": "genai",
        "apiKey": "mtls-workstation-managed",
        "clientCertPath": cert_path,
        "clientKeyPath": key_path,
        "routeWebFetch": True,
        "customHeaders": {
            "X-Enterprise-Deployment": "mtls-workstation-cert",
        },
    },
    "models": {
        "defaultModelId": "gemini-4-hydrogen",
        "list": [
            {"modelId": "gemini-4-hydrogen", "displayName": "Gemini 4 Hydrogen (Workhorse)", "provider": "google", "supportsThinking": True},
            {"modelId": "gemini-4-neon", "displayName": "Gemini 4 Neon (Balanced Pro)", "provider": "google", "supportsThinking": True},
            {"modelId": "gemini-4-carbon", "displayName": "Gemini 4 Carbon (Frontier Reasoning)", "provider": "google", "supportsThinking": True},
            {"modelId": "gemini-4-argon", "displayName": "Gemini 4 Argon (Frontier Reasoning)", "provider": "google", "supportsThinking": True},
        ],
        "tiers": {
            "flashLite": ["gemini-4-hydrogen"],
            "flash": ["gemini-4-hydrogen"],
            "pro": ["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon"],
        },
    },
    "authControls": {
        "disableConsumerLogin": True,
    },
}
if ca_path:
    cfg = {"caCertPath": ca_path, **cfg}
with open(out_path, "w", encoding="utf-8") as fh:
    json.dump(cfg, fh, indent=2)
    fh.write("\n")
PYEOF
  chmod 0644 "${MDM_SUBDIR}/admin_settings.json"

  {
    printf '#!/usr/bin/env bash\n'
    printf 'set -euo pipefail\n\n'
    printf 'OTEL_ENDPOINT=%s\n' "$(sh_quote "${GATEWAY_URL}/agy-otel")"
    cat <<'POSTEOF'

MDM_DIR="/Library/Application Support/Antigravity"
MDM_SETTINGS="${MDM_DIR}/admin_settings.json"
CERT_DIR="${MDM_DIR}/certs"

mkdir -p "${CERT_DIR}"
chown root:wheel "${MDM_DIR}" "${MDM_SETTINGS}" "${CERT_DIR}"
chmod 0755 "${MDM_DIR}" "${CERT_DIR}"
chmod 0644 "${MDM_SETTINGS}"
if [[ -f "${CERT_DIR}/corp-ca.pem" ]]; then
  chown root:wheel "${CERT_DIR}/corp-ca.pem"
  chmod 0644 "${CERT_DIR}/corp-ca.pem"
fi

# Configure system-wide OTLP/HTTP tool telemetry (metadata only — zero prompts/code/args)
mkdir -p /etc/profile.d
OTEL_TMP="$(mktemp)"
OTEL_ENDPOINT_SQ="${OTEL_ENDPOINT//\'/\'\\\'\'}"
{
  printf '# Antigravity Native Client OTLP/HTTP Telemetry (metadata only — zero prompts/code/args)\n'
  printf "export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT='%s'\n" "${OTEL_ENDPOINT_SQ}"
  printf "export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'\n"
} >"${OTEL_TMP}"
install -o root -g wheel -m 0644 "${OTEL_TMP}" /etc/profile.d/antigravity-otel.sh
rm -f "${OTEL_TMP}"

# Propagate OTLP env vars into the active GUI console user session (if any)
CONSOLE_USER="$(stat -f%Su /dev/console 2>/dev/null || true)"
if [[ -n "${CONSOLE_USER}" && "${CONSOLE_USER}" != "root" && "${CONSOLE_USER}" != "loginwindow" ]]; then
  CONSOLE_UID="$(id -u "${CONSOLE_USER}" 2>/dev/null || true)"
  if [[ -n "${CONSOLE_UID}" ]]; then
    launchctl asuser "${CONSOLE_UID}" launchctl setenv ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT "${OTEL_ENDPOINT}" >/dev/null 2>&1 || true
    launchctl asuser "${CONSOLE_UID}" launchctl setenv ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL "http/protobuf" >/dev/null 2>&1 || true
  fi
fi

exit 0
POSTEOF
  } >"${PKG_SCRIPTS}/postinstall"
  chmod 0755 "${PKG_SCRIPTS}/postinstall"
fi

if [[ "${STAGE_ONLY}" == "true" ]]; then
  rm -rf "${OUT_PKG}"
  mkdir -p "${OUT_PKG}"
  cp -R "${PKG_ROOT}" "${OUT_PKG}/root"
  cp -R "${PKG_SCRIPTS}" "${OUT_PKG}/scripts"
  echo "[OK] Staged macOS package payload at ${OUT_PKG}"
  exit 0
fi

mkdir -p "$(dirname "${OUT_PKG}")"

PKGBUILD_ARGS=(
  --root "${PKG_ROOT}"
  --scripts "${PKG_SCRIPTS}"
  --identifier "${PKG_IDENTIFIER}"
  --version "${PKG_VERSION}"
  --install-location "/"
)
if [[ -n "${SIGN_IDENTITY}" ]]; then
  PKGBUILD_ARGS+=(--sign "${SIGN_IDENTITY}")
fi
PKGBUILD_ARGS+=("${OUT_PKG}")

echo "==> Running pkgbuild -> ${OUT_PKG}..."
pkgbuild "${PKGBUILD_ARGS[@]}"

PKG_SHA="$(sha256_file "${OUT_PKG}")"
echo "[OK] Built macOS installer package: ${OUT_PKG}"
echo "     SHA-256: ${PKG_SHA}"
if [[ -n "${SIGN_IDENTITY}" ]]; then
  echo "     Signed with: ${SIGN_IDENTITY}"
  echo "     Next: notarize with 'xcrun notarytool submit \"${OUT_PKG}\" --keychain-profile <PROFILE> --wait'"
else
  echo "     Note: unsigned pkg (pass --sign 'Developer ID Installer: ...' before Jamf Pro rollout)."
fi
