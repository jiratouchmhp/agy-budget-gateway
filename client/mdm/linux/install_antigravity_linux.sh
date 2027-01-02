#!/usr/bin/env bash
# ==============================================================================
# AI Enterprise Gateway - Linux Fleet MDM Installer
# ==============================================================================
# Root-level installer for Debian/Ubuntu/RHEL/Fedora/Arch developer workstations:
#   - `broker` mode (default, Zero-Key-Exposure ES256 + RFC 9449 DPoP):
#       * Installs `/usr/local/bin/agy-connect` (0755, root:root) via local `--binary`
#         or SHA-256 verified download from `<gateway>/agy-broker/setup/binary/linux/<arch>`
#       * Installs `/etc/antigravity/admin_settings.json` (0644, root:root) locking
#         Antigravity to `http://127.0.0.1:<port>` with consumer login disabled
#       * Installs `/etc/systemd/user/agy-connect.service` (0644, root:root) and enables
#         it globally for all desktop users via `systemctl --global enable`
#   - `mtls` mode (Corporate PKI / Smallstep / HashiCorp Vault X.509 client cert):
#       * Installs `/etc/antigravity/certs/client.pem` (0644), `client.key` (0600/0640),
#         optional `corp-ca.pem`, and `/etc/antigravity/admin_settings.json` (0644)
#   - `--uninstall`: Cleanly disables the global systemd user unit and removes managed files.
#
# Portability: macOS/Linux Bash 3.2 compatible (avoids Bash 4+ expansion & in-place sed).
#
# Usage:
#   sudo bash client/mdm/linux/install_antigravity_linux.sh \
#     --mode broker \
#     --gateway-url "https://agy-gateway.company.com"
#
#   sudo bash client/mdm/linux/install_antigravity_linux.sh --uninstall
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
UNIT_TEMPLATE="${SCRIPT_DIR}/agy-connect.service"

GATEWAY_URL=""
MODE="broker"
BROKER_PORT="8787"
LOCAL_BINARY=""
CA_CERT_PATH=""
CLIENT_CERT_PATH=""
CLIENT_KEY_PATH=""
KEY_OWNER=""
KEY_GROUP="root"
KEY_MODE="0600"
ALLOW_INSECURE_LOCALHOST="false"
UNINSTALL="false"

usage() {
  cat <<'EOF'
Usage: sudo bash client/mdm/linux/install_antigravity_linux.sh --gateway-url <URL> [OPTIONS]
       sudo bash client/mdm/linux/install_antigravity_linux.sh --uninstall

Required (unless --uninstall is specified):
  --gateway-url <URL>       HTTPS URL of the AI Enterprise Gateway
                            (e.g. https://agy-gateway.company.com)

Options:
  --mode <broker|mtls>      Fleet auth profile (default: broker).
  --port <PORT>             Local loopback proxy port in `broker` mode (default: 8787).
  --binary <PATH>           Optional pre-built `agy-connect` Linux binary to install instead of
                            downloading from `<gateway-url>/agy-broker/setup/binary/linux/<arch>`.
  --ca-cert <PATH>          Optional corporate Root CA PEM file to install at
                            `/etc/antigravity/certs/corp-ca.pem` and embed in admin_settings.json.
  --cert <PATH>             Workstation client certificate PEM file (required in `mtls` mode).
  --key <PATH>              Workstation client private key PEM file (required in `mtls` mode).
  --key-owner <USER>        Owner username for `/etc/antigravity/certs/client.key` in `mtls` mode
                            (defaults to SUDO_USER if set; required when running unattended as root).
  --key-group <GROUP>       Group for `/etc/antigravity/certs/client.key` in `mtls` mode (default: root).
  --key-mode <OCTAL>        File mode for `/etc/antigravity/certs/client.key` (default: 0600; use 0640 with --key-group).
  --allow-insecure-localhost
                            Permit http:// only for localhost/127.0.0.1/[::1] during local tests.
  --uninstall               Disable global systemd user service and remove managed files cleanly.
  -h, --help                Show this help message.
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
    --port)
      BROKER_PORT="${2:?Missing value for --port}"
      shift 2
      ;;
    --binary)
      LOCAL_BINARY="${2:?Missing value for --binary}"
      shift 2
      ;;
    --ca-cert)
      CA_CERT_PATH="${2:?Missing value for --ca-cert}"
      shift 2
      ;;
    --cert)
      CLIENT_CERT_PATH="${2:?Missing value for --cert}"
      shift 2
      ;;
    --key)
      CLIENT_KEY_PATH="${2:?Missing value for --key}"
      shift 2
      ;;
    --key-owner)
      KEY_OWNER="${2:?Missing value for --key-owner}"
      shift 2
      ;;
    --key-group)
      KEY_GROUP="${2:?Missing value for --key-group}"
      shift 2
      ;;
    --key-mode)
      KEY_MODE="${2:?Missing value for --key-mode}"
      shift 2
      ;;
    --allow-insecure-localhost)
      ALLOW_INSECURE_LOCALHOST="true"
      shift
      ;;
    --uninstall)
      UNINSTALL="true"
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

if [[ "$(id -u)" -ne 0 ]]; then
  echo "ERROR: This Linux MDM installer must run as root (use sudo)." >&2
  exit 1
fi

MDM_DIR="/etc/antigravity"
CERT_DIR="${MDM_DIR}/certs"
MDM_SETTINGS="${MDM_DIR}/admin_settings.json"
INSTALLED_BIN="/usr/local/bin/agy-connect"
SYSTEMD_USER_DIR="/etc/systemd/user"
SYSTEMD_UNIT_PATH="${SYSTEMD_USER_DIR}/agy-connect.service"
SYSTEMD_WANTS_LINK="${SYSTEMD_USER_DIR}/default.target.wants/agy-connect.service"
DESKTOP_HANDLER_PATH="/usr/share/applications/agy-connect-url-handler.desktop"
PROFILE_OTEL_PATH="/etc/profile.d/antigravity-otel.sh"
ENVD_OTEL_PATH="/etc/environment.d/60-antigravity-otel.conf"

if [[ "${UNINSTALL}" == "true" ]]; then
  echo "==> Uninstalling AI Enterprise Gateway Linux MDM configuration..."
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --global disable agy-connect.service >/dev/null 2>&1 || true
  fi
  rm -f "${SYSTEMD_WANTS_LINK}" "${SYSTEMD_UNIT_PATH}" "${INSTALLED_BIN}" "${MDM_SETTINGS}" "${DESKTOP_HANDLER_PATH}" "${PROFILE_OTEL_PATH}" "${ENVD_OTEL_PATH}"
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database /usr/share/applications >/dev/null 2>&1 || true
  fi
  echo "[OK] Removed ${SYSTEMD_UNIT_PATH}, ${DESKTOP_HANDLER_PATH}, ${PROFILE_OTEL_PATH}, ${ENVD_OTEL_PATH}, ${INSTALLED_BIN}, and ${MDM_SETTINGS}."
  echo "     Note: individual users can restore their personal ~/.gemini/config/config.json backup via agy-connect revert --yes."
  exit 0
fi

GATEWAY_URL="${GATEWAY_URL%/}"
IS_LOOPBACK_HTTP="false"
if printf '%s' "${GATEWAY_URL}" | grep -Eq '^http://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?(/|$)'; then
  IS_LOOPBACK_HTTP="true"
fi
if [[ -z "${GATEWAY_URL}" ]] || { ! printf '%s' "${GATEWAY_URL}" | grep -Eq '^https://' && [[ "${ALLOW_INSECURE_LOCALHOST}" != "true" || "${IS_LOOPBACK_HTTP}" != "true" ]]; }; then
  echo "ERROR: --gateway-url is required and must start with https:// (use --allow-insecure-localhost only for local loopback testing)." >&2
  usage >&2
  exit 1
fi

if [[ "${MODE}" != "broker" && "${MODE}" != "mtls" ]]; then
  echo "ERROR: --mode must be 'broker' or 'mtls' (got '${MODE}')." >&2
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

if [[ "${MODE}" == "mtls" ]]; then
  if [[ -z "${CLIENT_CERT_PATH}" || -z "${CLIENT_KEY_PATH}" ]]; then
    echo "ERROR: --cert and --key are required in 'mtls' mode." >&2
    exit 1
  fi
  if [[ ! -f "${CLIENT_CERT_PATH}" ]]; then
    echo "ERROR: Client certificate file not found: ${CLIENT_CERT_PATH}" >&2
    exit 1
  fi
  if [[ ! -f "${CLIENT_KEY_PATH}" ]]; then
    echo "ERROR: Client private key file not found: ${CLIENT_KEY_PATH}" >&2
    exit 1
  fi
fi

sh_quote() {
  local s="$1"
  printf "'%s'" "${s//\'/\'\\\'\'}"
}

write_system_otel_env() {
  local endpoint="$1"
  local profile_tmp="${TMP_DIR}/antigravity-otel.sh"
  local envd_tmp="${TMP_DIR}/60-antigravity-otel.conf"

  cat <<EOF >"${profile_tmp}"
# Antigravity Native Client OTLP/HTTP Telemetry (metadata only — zero prompts/code/args)
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=$(sh_quote "${endpoint}")
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'
EOF
  install -d -m 0755 -o root -g root /etc/profile.d
  install -m 0644 -o root -g root "${profile_tmp}" "${PROFILE_OTEL_PATH}"

  cat <<EOF >"${envd_tmp}"
# Antigravity Native Client OTLP/HTTP Telemetry (systemd user & GUI sessions)
ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=${endpoint}
ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
EOF
  install -d -m 0755 -o root -g root /etc/environment.d
  install -m 0644 -o root -g root "${envd_tmp}" "${ENVD_OTEL_PATH}"
  echo "[OK] Configured system-wide OTLP telemetry (${PROFILE_OTEL_PATH}, ${ENVD_OTEL_PATH} -> ${endpoint})"
}

sha256_file() {
  local target="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${target}" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${target}" | awk '{print $1}'
  else
    openssl dgst -sha256 "${target}" | awk '{print $NF}'
  fi
}

TMP_DIR="$(mktemp -d /tmp/agy-linux-mdm-XXXXXX)"
cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

install -d -m 0755 -o root -g root "${MDM_DIR}"

INSTALLED_CA=""
if [[ -n "${CA_CERT_PATH}" ]]; then
  install -d -m 0755 -o root -g root "${CERT_DIR}"
  INSTALLED_CA="${CERT_DIR}/corp-ca.pem"
  install -m 0644 -o root -g root "${CA_CERT_PATH}" "${INSTALLED_CA}"
  echo "[OK] Installed corporate CA cert to ${INSTALLED_CA}"
fi

STAGED_SETTINGS="${TMP_DIR}/admin_settings.json"

if [[ "${MODE}" == "broker" ]]; then
  if [[ -n "${LOCAL_BINARY}" ]]; then
    if [[ ! -f "${LOCAL_BINARY}" ]]; then
      echo "ERROR: --binary file not found: ${LOCAL_BINARY}" >&2
      exit 1
    fi
    install -m 0755 -o root -g root "${LOCAL_BINARY}" "${INSTALLED_BIN}"
    echo "[OK] Installed local agy-connect binary to ${INSTALLED_BIN}"
  else
    command -v curl >/dev/null 2>&1 || { echo "ERROR: curl is required to download agy-connect." >&2; exit 1; }
    BIN_ARCH=""
    case "$(uname -m)" in
      x86_64|amd64)  BIN_ARCH="amd64" ;;
      arm64|aarch64) BIN_ARCH="arm64" ;;
      *)
        echo "ERROR: Unsupported Linux architecture '$(uname -m)' (supported: x86_64/amd64, aarch64/arm64)." >&2
        exit 1
        ;;
    esac

    CHECKSUMS_URL="${GATEWAY_URL}/agy-broker/setup/checksums.txt"
    BINARY_URL="${GATEWAY_URL}/agy-broker/setup/binary/linux/${BIN_ARCH}"
    CHECKSUMS_FILE="${TMP_DIR}/checksums.txt"
    BIN_TMP="${TMP_DIR}/agy-connect-linux-${BIN_ARCH}"

    CURL_OPTS=(-fsSL)
    if printf '%s' "${GATEWAY_URL}" | grep -Eq '^https://'; then
      CURL_OPTS+=(--proto '=https' --tlsv1.2)
    fi
    if [[ -n "${INSTALLED_CA}" ]]; then
      CURL_OPTS+=(--cacert "${INSTALLED_CA}")
    fi

    echo "==> Downloading checksums from ${CHECKSUMS_URL}..."
    curl "${CURL_OPTS[@]}" --max-time 30 "${CHECKSUMS_URL}" -o "${CHECKSUMS_FILE}"

    echo "==> Downloading agy-connect (linux/${BIN_ARCH}) from ${BINARY_URL}..."
    curl "${CURL_OPTS[@]}" --max-time 120 "${BINARY_URL}" -o "${BIN_TMP}"

    EXPECTED_SHA="$(awk -v arch="${BIN_ARCH}" '
      {
        hash = tolower($1)
        file = $2
        sub(/^\*/, "", file)
        if (hash ~ /^[0-9a-f]{64}$/ && (file == "agy-connect-linux-" arch || file == "agy-connect_linux_" arch || file == "linux/" arch || file == "binary/linux/" arch || file ~ ("agy-connect[-_]linux[-_]" arch "$"))) {
          print hash
          exit
        }
      }
    ' "${CHECKSUMS_FILE}")"

    if [[ -z "${EXPECTED_SHA}" ]]; then
      echo "ERROR: No SHA-256 entry for linux/${BIN_ARCH} found in ${CHECKSUMS_URL}." >&2
      exit 1
    fi

    ACTUAL_SHA="$(sha256_file "${BIN_TMP}" | tr '[:upper:]' '[:lower:]')"
    if [[ "${ACTUAL_SHA}" != "${EXPECTED_SHA}" ]]; then
      echo "ERROR: SHA-256 mismatch for linux/${BIN_ARCH} (expected ${EXPECTED_SHA}, got ${ACTUAL_SHA})." >&2
      exit 1
    fi
    echo "[OK] Verified linux/${BIN_ARCH} SHA-256 (${ACTUAL_SHA})"
    install -m 0755 -o root -g root "${BIN_TMP}" "${INSTALLED_BIN}"
    echo "[OK] Installed verified agy-connect to ${INSTALLED_BIN}"
  fi

  # Render and install systemd user unit globally via awk
  STAGED_UNIT="${TMP_DIR}/agy-connect.service"
  if [[ -f "${UNIT_TEMPLATE}" ]]; then
    awk -v port="${BROKER_PORT}" '{
      gsub(/--port 8787/, "--port " port);
      gsub(/http:\/\/127\.0\.0\.1:8787\/agy-otel/, "http://127.0.0.1:" port "/agy-otel");
      print
    }' "${UNIT_TEMPLATE}" >"${STAGED_UNIT}"
  else
    cat <<EOF >"${STAGED_UNIT}"
[Unit]
Description=Antigravity Connect Zero-Key-Exposure Local DPoP Proxy
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Environment=ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:${BROKER_PORT}/agy-otel
Environment=ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
ExecStart=/usr/local/bin/agy-connect serve --port ${BROKER_PORT}
Restart=on-failure
RestartSec=15
UMask=0077
NoNewPrivileges=yes
MemoryMax=128M
TasksMax=64

[Install]
WantedBy=default.target
EOF
  fi

  install -d -m 0755 -o root -g root "${SYSTEMD_USER_DIR}"
  install -m 0644 -o root -g root "${STAGED_UNIT}" "${SYSTEMD_UNIT_PATH}"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --global enable agy-connect.service >/dev/null 2>&1 || {
      install -d -m 0755 -o root -g root "${SYSTEMD_USER_DIR}/default.target.wants"
      ln -sf "${SYSTEMD_UNIT_PATH}" "${SYSTEMD_WANTS_LINK}"
    }
  else
    install -d -m 0755 -o root -g root "${SYSTEMD_USER_DIR}/default.target.wants"
    ln -sf "${SYSTEMD_UNIT_PATH}" "${SYSTEMD_WANTS_LINK}"
  fi
  echo "[OK] Installed and enabled global systemd user unit ${SYSTEMD_UNIT_PATH}"

  # Register agy-connect:// URL handler desktop entry for 1-click browser deep-link enrollment.
  STAGED_DESKTOP="${TMP_DIR}/agy-connect-url-handler.desktop"
  cat <<EOF >"${STAGED_DESKTOP}"
[Desktop Entry]
Version=1.0
Type=Application
Name=Antigravity Connect URL Handler
Comment=Enroll workstation via agy-connect:// deep link
Exec=${INSTALLED_BIN} enroll-uri %u
Terminal=false
NoDisplay=true
StartupNotify=false
Categories=Network;Utility;
MimeType=x-scheme-handler/agy-connect;
EOF
  install -d -m 0755 -o root -g root /usr/share/applications
  install -m 0644 -o root -g root "${STAGED_DESKTOP}" "${DESKTOP_HANDLER_PATH}"
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database /usr/share/applications >/dev/null 2>&1 || true
  fi
  echo "[OK] Registered agy-connect:// URL handler at ${DESKTOP_HANDLER_PATH}"

  # Broker-mode admin_settings.json (omits gateway.customHeaders so each user's
  # owner-only X-AGY-Local-Secret in ~/.gemini/config/config.json is never overridden).
  if command -v python3 >/dev/null 2>&1; then
    python3 - "${STAGED_SETTINGS}" "${BROKER_PORT}" "${INSTALLED_CA}" <<'PYEOF'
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
  else
    CA_LINE=""
    if [[ -n "${INSTALLED_CA}" ]]; then
      CA_LINE="  \"caCertPath\": \"${INSTALLED_CA}\","$'\n'
    fi
    cat <<EOF >"${STAGED_SETTINGS}"
{
${CA_LINE}  "gateway": {
    "enabled": true,
    "url": "http://127.0.0.1:${BROKER_PORT}",
    "wireProtocol": "genai",
    "apiKey": "local-broker-managed",
    "routeWebFetch": false
  },
  "models": {
    "defaultModelId": "gemini-4-hydrogen",
    "list": [
      {"modelId": "gemini-4-hydrogen", "displayName": "Gemini 4 Hydrogen (Workhorse)", "provider": "google", "supportsThinking": true},
      {"modelId": "gemini-4-neon", "displayName": "Gemini 4 Neon (Balanced Pro)", "provider": "google", "supportsThinking": true},
      {"modelId": "gemini-4-carbon", "displayName": "Gemini 4 Carbon (Frontier Reasoning)", "provider": "google", "supportsThinking": true},
      {"modelId": "gemini-4-argon", "displayName": "Gemini 4 Argon (Frontier Reasoning)", "provider": "google", "supportsThinking": true}
    ],
    "tiers": {
      "flashLite": ["gemini-4-hydrogen"],
      "flash": ["gemini-4-hydrogen"],
      "pro": ["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon"]
    }
  },
  "authControls": {
    "disableConsumerLogin": true
  }
}
EOF
  fi

  install -m 0644 -o root -g root "${STAGED_SETTINGS}" "${MDM_SETTINGS}"
  echo "[OK] Installed ${MDM_SETTINGS} (0644, root:root)"
  write_system_otel_env "http://127.0.0.1:${BROKER_PORT}/agy-otel"
  echo ""
  echo "Fleet setup complete (mode=broker). Each user completes 1-time SSO enrollment with:"
  echo "  agy-connect login --gateway-url \"${GATEWAY_URL}\""
else
  # mTLS mode
  install -d -m 0755 -o root -g root "${CERT_DIR}"
  INSTALLED_CERT="${CERT_DIR}/client.pem"
  INSTALLED_KEY="${CERT_DIR}/client.key"

  EFFECTIVE_KEY_OWNER="${KEY_OWNER}"
  if [[ -z "${EFFECTIVE_KEY_OWNER}" && -n "${SUDO_USER:-}" && "${SUDO_USER}" != "root" ]]; then
    EFFECTIVE_KEY_OWNER="${SUDO_USER}"
  fi
  if [[ -z "${EFFECTIVE_KEY_OWNER}" ]]; then
    echo "ERROR: --key-owner <USER> is required in 'mtls' mode when running unattended without SUDO_USER so client.key is not left owned by root (0600)." >&2
    exit 1
  fi

  command -v python3 >/dev/null 2>&1 || {
    echo "ERROR: python3 is required in 'mtls' mode to render admin_settings.json safely." >&2
    exit 1
  }

  install -m 0644 -o root -g root "${CLIENT_CERT_PATH}" "${INSTALLED_CERT}"
  install -m "${KEY_MODE}" -o "${EFFECTIVE_KEY_OWNER}" -g "${KEY_GROUP}" "${CLIENT_KEY_PATH}" "${INSTALLED_KEY}"
  echo "[OK] Installed mTLS cert (${INSTALLED_CERT}) and private key (${INSTALLED_KEY}, mode ${KEY_MODE}, owner ${EFFECTIVE_KEY_OWNER}:${KEY_GROUP})"

  python3 - "${STAGED_SETTINGS}" "${GATEWAY_URL}" "${INSTALLED_CERT}" "${INSTALLED_KEY}" "${INSTALLED_CA}" <<'PYEOF'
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

  install -m 0644 -o root -g root "${STAGED_SETTINGS}" "${MDM_SETTINGS}"
  echo "[OK] Installed mTLS ${MDM_SETTINGS} (0644, root:root)"
  write_system_otel_env "${GATEWAY_URL}/agy-otel"
fi
