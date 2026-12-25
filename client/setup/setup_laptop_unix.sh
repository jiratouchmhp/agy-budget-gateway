#!/usr/bin/env bash
# ==============================================================================
# Antigravity Enterprise Budget Gateway — macOS & Linux Laptop Onboarding Script
# ==============================================================================
# Configures a developer laptop (macOS or Linux) to route Antigravity App,
# `agy` CLI, VS Code, and Visual Studio directly to the Cloud Run LiteLLM
# Enterprise Gateway (100% Vertex AI Pay-As-You-Go — no Gemini Enterprise seat
# license and no Antigravity Google Cloud / WIF sign-in required):
#   - Automatic pre-install backup: Snapshots `~/.gemini/config/config.json` to
#     `~/.config/antigravity/backups/original-config.json` (chmod 600, never
#     overwritten on re-runs) before making any changes.
#   - `broker` mode (Zero-Key-Exposure ES256 + RFC 9449 DPoP): Downloads and
#     SHA-256 verifies `agy-connect` from `<gateway>/agy-broker/setup/`, installs
#     to `~/.local/bin/agy-connect` (zero sudo), and runs `agy-connect login`
#     (supports seamless `--code <BOOTSTRAP_CODE>` for Partner Portal / ThaID).
#   - `env` mode (default, zero sudo, Testing / POC): Safely merges `gateway` +
#     `models` into `~/.gemini/config/config.json` (chmod 600) AND writes
#     `~/.config/antigravity/gateway.env` (chmod 600).
#   - `mdm` mode: Installs root-owned `0644` `admin_settings.json` using
#     `sudo install -m 0644` (never `cp`, never embeds personal keys) to:
#       - macOS: `/Library/Application Support/Antigravity/admin_settings.json`
#       - Linux: `/etc/antigravity/admin_settings.json`
#   - `mtls` mode: Installs workstation X.509 client cert/key + root-owned
#     `admin_settings.json` (zero static API keys, zero login).
#   - `--reset`: Cleanly stops `agy-connect` (if present), removes shell profile
#     source lines, deletes `gateway.env`, and restores the exact pre-install
#     backup `~/.config/antigravity/backups/original-config.json`.
#
# Usage:
#   # Zero-Key-Exposure Broker (recommended, zero sudo):
#   bash client/setup/setup_laptop_unix.sh \
#     --mode broker \
#     --gateway-url "https://agy-gateway.company.com" \
#     [--code "<PARTNER_BOOTSTRAP_CODE>"]
#
#   # Testing / POC personal key:
#   bash client/setup/setup_laptop_unix.sh \
#     --gateway-url "https://agy-gateway.company.com" \
#     --api-key "sk-..."
#
#   # Clean 1-command revert:
#   bash client/setup/setup_laptop_unix.sh --reset
# ==============================================================================
set -euo pipefail

GATEWAY_URL=""
BROKER_URL=""
CONTROL_PLANE_URL=""
BOOTSTRAP_CODE=""
BROKER_PORT="8787"
API_KEY=""
MODE="env"
PROFILE_PATH=""
CA_CERT_PATH=""
CLIENT_CERT_PATH=""
CLIENT_KEY_PATH=""
SKIP_TEST="false"
NO_OTEL="false"
NO_BROWSER="false"
NO_SERVICE="false"
RESET_CONFIG="false"

MODELS_CSV="gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon"
TIER_FLASH_LITE="gemini-4-hydrogen"
TIER_FLASH="gemini-4-hydrogen"
TIER_PRO="gemini-4-neon"

usage() {
  cat <<'EOF'
Usage: bash client/setup/setup_laptop_unix.sh --gateway-url <URL> [OPTIONS]
       bash client/setup/setup_laptop_unix.sh --reset [--profile <path>]

Required (unless --reset is specified):
  --gateway-url <URL>          HTTPS URL of the Antigravity Enterprise Gateway
                               (e.g. https://agy-gateway.company.com)

Options:
  --mode <env|broker|mdm|mtls> Setup mode (default: env).
                               - broker: Zero-Key-Exposure ES256 + DPoP mode (zero sudo). Downloads &
                                         SHA-256 verifies `agy-connect`, runs `agy-connect login`, and
                                         starts the local loopback DPoP proxy (127.0.0.1:8787).
                               - mtls  : Production enterprise workstation setup using corporate X.509
                                         client cert/key + root-owned 0644 admin_settings.json.
                               - env   : Testing / POC Only. Merges gateway+models into
                                         ~/.gemini/config/config.json (0600) & ~/.config/antigravity/gateway.env.
                               - mdm   : Installs root-owned 0644 admin_settings.json via `sudo install`.
  --code <CODE>                Optional 5-minute Partner Portal / ThaID bootstrap code for 1-step
                               `--mode broker` enrollment (passed to `agy-connect login --code`).
  --broker-url <URL>           Optional Broker API base URL override for `--mode broker`
                               (defaults to `<gateway-url>/agy-broker`).
  --control-plane-url <URL>    Optional Control Plane base URL passed to `agy-connect login`.
  --port <PORT>                Local loopback proxy port for `--mode broker` (default: 8787).
  --no-browser                 Do not open the OS browser automatically during `--mode broker` login.
  --no-service                 Do not install/start background LaunchAgent/systemd service in broker mode.
  --api-key <KEY>              Personal LiteLLM virtual API key minted from Developer Portal
                               (Testing / POC Only — required in `env` mode; omitted in `broker`/`mtls`).
  --cert <path>                Workstation client certificate PEM file (required in `mtls` mode).
  --key <path>                 Workstation client private key PEM file (required in `mtls` mode).
  --profile <path>             Optional shell rc file to update/clean idempotently (e.g. ~/.zshrc or ~/.bashrc).
  --ca-cert <path>             Optional custom CA certificate PEM path to embed in `mdm`/`mtls` admin_settings.json
                               (omit for public trusted HTTPS endpoints).
  --skip-test                  Skip `agy models` and live prompt connectivity verification.
  --no-otel                    Skip configuring Antigravity native OTLP/HTTP client tool telemetry env vars.
  --reset                      Stop `agy-connect` (if present), remove shell profile source lines,
                               delete ~/.config/antigravity/gateway.env, and restore the pre-install
                               backup from ~/.config/antigravity/backups/original-config.json.
  -h, --help                   Show this help message.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --gateway-url)
      GATEWAY_URL="${2:?Missing value for --gateway-url}"
      shift 2
      ;;
    --broker-url)
      BROKER_URL="${2:?Missing value for --broker-url}"
      shift 2
      ;;
    --control-plane-url|--control-plane)
      CONTROL_PLANE_URL="${2:?Missing value for $1}"
      shift 2
      ;;
    --code)
      BOOTSTRAP_CODE="${2:?Missing value for --code}"
      shift 2
      ;;
    --port)
      BROKER_PORT="${2:?Missing value for --port}"
      shift 2
      ;;
    --api-key)
      API_KEY="${2:?Missing value for --api-key}"
      shift 2
      ;;
    --mode)
      MODE="${2:?Missing value for --mode}"
      shift 2
      ;;
    --profile)
      PROFILE_PATH="${2:?Missing value for --profile}"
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
    --skip-test)
      SKIP_TEST="true"
      shift
      ;;
    --no-otel)
      NO_OTEL="true"
      shift
      ;;
    --no-browser)
      NO_BROWSER="true"
      shift
      ;;
    --no-service)
      NO_SERVICE="true"
      shift
      ;;
    --reset)
      RESET_CONFIG="true"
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

# Expand leading ~ in --profile if provided unexpanded
if [[ "${PROFILE_PATH}" == "~/"* ]]; then
  PROFILE_PATH="${HOME}/${PROFILE_PATH#~/}"
elif [[ "${PROFILE_PATH}" == "~" ]]; then
  PROFILE_PATH="${HOME}"
fi

USER_GEMINI_DIR="${HOME}/.gemini/config"
USER_GEMINI_CONFIG="${USER_GEMINI_DIR}/config.json"
CONFIG_DIR="${HOME}/.config/antigravity"
ENV_FILE="${CONFIG_DIR}/gateway.env"
ENVD_DIR="${HOME}/.config/environment.d"
ENVD_FILE="${ENVD_DIR}/60-antigravity-gateway.conf"
FISH_CONF_FILE="${HOME}/.config/fish/conf.d/antigravity-gateway.fish"
BACKUP_DIR="${CONFIG_DIR}/backups"
BACKUP_CONFIG_FILE="${BACKUP_DIR}/original-config.json"
BACKUP_ENV_FILE="${BACKUP_DIR}/original-gateway.env"
BACKUP_META_FILE="${BACKUP_DIR}/metadata.json"
BACKUP_ABSENT_FILE="${BACKUP_DIR}/original-config.absent"
OS_NAME="$(uname -s)"

# Compute lowercase SHA-256 hex digest portably on macOS and Linux
sha256_file() {
  local target="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${target}" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${target}" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "${target}" | awk '{print $NF}'
  else
    echo "ERROR: sha256sum, shasum, or openssl is required for SHA-256 verification." >&2
    return 1
  fi
}

# Remove Antigravity shell profile source lines & agy-connect marker blocks portably via awk
remove_from_profile() {
  local profile="$1"
  if [[ ! -f "${profile}" ]]; then
    return 0
  fi
  if ! grep -Eq '(\.config/antigravity/gateway\.env|# Antigravity Enterprise Budget Gateway|# >>> agy-connect initialize >>>|# <<< agy-connect initialize <<<)' "${profile}" 2>/dev/null; then
    return 0
  fi

  local tmp_prof="${profile}.agy-clean.$$"
  awk '
    BEGIN { in_block = 0 }
    /^# >>> agy-connect initialize >>>$/ { in_block = 1; next }
    /^# <<< agy-connect initialize <<<$/ { in_block = 0; next }
    in_block == 1 { next }
    /^# Antigravity Enterprise Budget Gateway$/ { next }
    index($0, ".config/antigravity/gateway.env") > 0 { next }
    { print }
  ' "${profile}" >"${tmp_prof}"

  # Preserve file permissions cleanly when replacing
  if [[ -L "${profile}" ]]; then
    cat "${tmp_prof}" >"${profile}"
    rm -f "${tmp_prof}"
  else
    mv "${tmp_prof}" "${profile}"
  fi
  echo "[OK] Removed Antigravity gateway.env source line from ${profile}"
}

# Snapshot original ~/.gemini/config/config.json idempotently BEFORE first modification.
# Never overwrites an existing baseline backup on repeated installs.
backup_original_user_config() {
  mkdir -p -m 0700 "${CONFIG_DIR}" "${BACKUP_DIR}"
  chmod 0700 "${CONFIG_DIR}" "${BACKUP_DIR}"

  if [[ -f "${BACKUP_META_FILE}" || -f "${BACKUP_CONFIG_FILE}" || -f "${BACKUP_ABSENT_FILE}" ]]; then
    echo "[OK] Existing pre-install backup preserved in ${BACKUP_DIR}"
    return 0
  fi

  local existed_before="false"
  local orig_sha=""
  local env_existed="false"

  if [[ -f "${USER_GEMINI_CONFIG}" ]]; then
    existed_before="true"
    (
      umask 077
      cp "${USER_GEMINI_CONFIG}" "${BACKUP_CONFIG_FILE}"
    )
    chmod 0600 "${BACKUP_CONFIG_FILE}"
    orig_sha="$(sha256_file "${BACKUP_CONFIG_FILE}" 2>/dev/null || true)"
    echo "[OK] Backed up original Antigravity config to ${BACKUP_CONFIG_FILE} (chmod 600)"
  else
    (
      umask 077
      : >"${BACKUP_ABSENT_FILE}"
    )
    chmod 0600 "${BACKUP_ABSENT_FILE}"
    echo "[OK] Recorded pre-install baseline (no existing ${USER_GEMINI_CONFIG}) in ${BACKUP_DIR}"
  fi

  if [[ -f "${ENV_FILE}" ]]; then
    env_existed="true"
    (
      umask 077
      cp "${ENV_FILE}" "${BACKUP_ENV_FILE}"
    )
    chmod 0600 "${BACKUP_ENV_FILE}"
  fi

  local backed_up_at
  backed_up_at="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  (
    umask 077
    if [[ -n "${orig_sha}" ]]; then
      cat <<EOF >"${BACKUP_META_FILE}"
{
  "version": 1,
  "backedUpAt": "${backed_up_at}",
  "existedBefore": ${existed_before},
  "originalConfigSha256": "${orig_sha}",
  "gatewayEnvExisted": ${env_existed}
}
EOF
    else
      cat <<EOF >"${BACKUP_META_FILE}"
{
  "version": 1,
  "backedUpAt": "${backed_up_at}",
  "existedBefore": ${existed_before},
  "gatewayEnvExisted": ${env_existed}
}
EOF
    fi
  )
  chmod 0600 "${BACKUP_META_FILE}"
}

# Stop agy-connect user daemon/service cleanly if installed
stop_agy_connect_if_present() {
  local agy_connect_bin=""
  if command -v agy-connect >/dev/null 2>&1; then
    agy_connect_bin="$(command -v agy-connect)"
  elif [[ -x "${HOME}/.local/bin/agy-connect" ]]; then
    agy_connect_bin="${HOME}/.local/bin/agy-connect"
  elif [[ -x "/usr/local/bin/agy-connect" ]]; then
    agy_connect_bin="/usr/local/bin/agy-connect"
  fi

  if [[ -n "${agy_connect_bin}" ]]; then
    echo "==> Stopping agy-connect and clearing device broker session..."
    "${agy_connect_bin}" logout >/dev/null 2>&1 || true
  fi

  if [[ "${OS_NAME}" == "Darwin" ]]; then
    local user_plist="${HOME}/Library/LaunchAgents/com.antigravity.connect.plist"
    local uid_num
    uid_num="$(id -u)"
    if [[ -f "${user_plist}" ]]; then
      launchctl bootout "gui/${uid_num}" "${user_plist}" >/dev/null 2>&1 || \
        launchctl unload -w "${user_plist}" >/dev/null 2>&1 || true
      rm -f "${user_plist}"
      echo "[OK] Stopped and removed user LaunchAgent ${user_plist}"
    else
      launchctl bootout "gui/${uid_num}/com.antigravity.connect" >/dev/null 2>&1 || true
    fi
  elif [[ "${OS_NAME}" == "Linux" ]]; then
    local user_unit="${HOME}/.config/systemd/user/agy-connect.service"
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user disable --now agy-connect.service >/dev/null 2>&1 || true
    fi
    if [[ -f "${user_unit}" ]]; then
      rm -f "${user_unit}"
      if command -v systemctl >/dev/null 2>&1; then
        systemctl --user daemon-reload >/dev/null 2>&1 || true
      fi
      echo "[OK] Stopped and removed systemd user service ${user_unit}"
    fi
  fi

  # Terminate any manually started user-owned `agy-connect serve` process
  if command -v pkill >/dev/null 2>&1; then
    pkill -u "$(id -u)" -f "agy-connect serve" >/dev/null 2>&1 || true
  fi

  if [[ -f "${CONFIG_DIR}/credentials.enc" ]]; then
    rm -f "${CONFIG_DIR}/credentials.enc"
    echo "[OK] Removed ${CONFIG_DIR}/credentials.enc"
  fi
}

# Strip only gateway/models keys from ~/.gemini/config/config.json while preserving user settings
strip_gateway_keys_from_config() {
  local remove_if_empty="$1"
  if [[ ! -f "${USER_GEMINI_CONFIG}" ]]; then
    return 0
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 - "${USER_GEMINI_CONFIG}" "${remove_if_empty}" <<'PYEOF'
import json, os, sys
p = sys.argv[1]
remove_if_empty = sys.argv[2] == "true"
try:
    with open(p, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        data = {}
except Exception:
    data = {}
changed = False
for k in ("gateway", "models"):
    if k in data:
        del data[k]
        changed = True
if remove_if_empty and len(data) == 0:
    os.remove(p)
    print(f"[OK] Removed {p} (did not exist prior to gateway setup).")
elif changed:
    tmp = f"{p}.tmp.{os.getpid()}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=2)
        fh.write("\n")
    os.replace(tmp, p)
    os.chmod(p, 0o600)
    print(f"[OK] Removed gateway/models keys from {p} (other user settings preserved).")
else:
    print(f"[OK] No gateway/models keys present in {p}.")
PYEOF
  else
    echo "[WARN] python3 not found; manually remove 'gateway' and 'models' from ${USER_GEMINI_CONFIG}." >&2
  fi
}

if [[ "${RESET_CONFIG}" == "true" ]]; then
  echo "==> Reverting Antigravity Enterprise Gateway user configuration..."

  # 1. Stop agy-connect daemon / service & revoke broker session if present
  stop_agy_connect_if_present

  # 2. Remove gateway.env & Linux systemd user environment.d config
  if [[ -f "${ENV_FILE}" ]]; then
    rm -f "${ENV_FILE}"
    echo "[OK] Deleted ${ENV_FILE}"
  fi
  if [[ -f "${ENVD_FILE}" ]]; then
    rm -f "${ENVD_FILE}"
    echo "[OK] Deleted ${ENVD_FILE}"
  fi
  if [[ -f "${FISH_CONF_FILE}" ]]; then
    rm -f "${FISH_CONF_FILE}"
    echo "[OK] Deleted ${FISH_CONF_FILE}"
  fi

  # 3. Clean shell profiles (both explicit --profile and standard rc files) portably via awk
  for rc_candidate in "${PROFILE_PATH}" "${HOME}/.zshrc" "${HOME}/.bashrc" "${HOME}/.bash_profile" "${HOME}/.profile"; do
    if [[ -n "${rc_candidate}" ]]; then
      remove_from_profile "${rc_candidate}"
    fi
  done

  # 4. Restore pre-install backup cleanly if present; otherwise strip gateway/models
  if [[ -f "${BACKUP_CONFIG_FILE}" ]]; then
    mkdir -p -m 0700 "${USER_GEMINI_DIR}"
    chmod 0700 "${USER_GEMINI_DIR}"
    (
      umask 077
      cp "${BACKUP_CONFIG_FILE}" "${USER_GEMINI_CONFIG}.restore.$$"
    )
    chmod 0600 "${USER_GEMINI_CONFIG}.restore.$$"
    mv "${USER_GEMINI_CONFIG}.restore.$$" "${USER_GEMINI_CONFIG}"
    chmod 0600 "${USER_GEMINI_CONFIG}"
    echo "[OK] Restored exact pre-install backup from ${BACKUP_CONFIG_FILE} to ${USER_GEMINI_CONFIG} (chmod 600)."
    rm -f "${BACKUP_CONFIG_FILE}" "${BACKUP_ENV_FILE}" "${BACKUP_META_FILE}" "${BACKUP_ABSENT_FILE}"
  elif [[ -f "${BACKUP_ABSENT_FILE}" ]]; then
    strip_gateway_keys_from_config "true"
    rm -f "${BACKUP_ENV_FILE}" "${BACKUP_META_FILE}" "${BACKUP_ABSENT_FILE}"
  elif [[ -f "${BACKUP_META_FILE}" ]] && grep -q '"existedBefore"[[:space:]]*:[[:space:]]*false' "${BACKUP_META_FILE}" 2>/dev/null; then
    strip_gateway_keys_from_config "true"
    rm -f "${BACKUP_ENV_FILE}" "${BACKUP_META_FILE}" "${BACKUP_ABSENT_FILE}"
  else
    strip_gateway_keys_from_config "false"
  fi

  echo "Reset complete. Restart Antigravity App / CLI (and open a new terminal) to sign in normally."
  exit 0
fi

# Trim trailing slashes on URLs
GATEWAY_URL="${GATEWAY_URL%/}"
BROKER_URL="${BROKER_URL%/}"
CONTROL_PLANE_URL="${CONTROL_PLANE_URL%/}"

if [[ -z "${GATEWAY_URL}" ]]; then
  echo "ERROR: --gateway-url is required." >&2
  usage >&2
  exit 1
fi

if [[ ! "${GATEWAY_URL}" =~ ^https?:// ]]; then
  echo "ERROR: --gateway-url must start with https:// or http:// (got '${GATEWAY_URL}')." >&2
  exit 1
fi

if [[ "${MODE}" != "env" && "${MODE}" != "broker" && "${MODE}" != "mdm" && "${MODE}" != "mtls" ]]; then
  echo "ERROR: --mode must be 'env', 'broker', 'mdm', or 'mtls' (got '${MODE}')." >&2
  exit 1
fi

if [[ "${MODE}" == "env" && -z "${API_KEY}" ]]; then
  echo "ERROR: --api-key is required in 'env' mode." >&2
  usage >&2
  exit 1
fi

if [[ "${MODE}" == "broker" ]]; then
  case "${BROKER_PORT}" in
    ''|*[!0-9]*)
      echo "ERROR: --port must be a valid integer between 1 and 65535 (got '${BROKER_PORT}')." >&2
      exit 1
      ;;
  esac
  if [[ "${BROKER_PORT}" -lt 1 || "${BROKER_PORT}" -gt 65535 ]]; then
    echo "ERROR: --port must be between 1 and 65535 (got '${BROKER_PORT}')." >&2
    exit 1
  fi
fi

if [[ "${MODE}" == "mtls" ]]; then
  if [[ -z "${CLIENT_CERT_PATH}" || -z "${CLIENT_KEY_PATH}" ]]; then
    echo "ERROR: --cert <client.pem> and --key <client.key> are required in 'mtls' mode." >&2
    usage >&2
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
  if [[ -n "${CA_CERT_PATH}" && ! -f "${CA_CERT_PATH}" ]]; then
    echo "ERROR: CA certificate file not found: ${CA_CERT_PATH}" >&2
    exit 1
  fi
fi

# Escape a string safely for POSIX single-quoted shell literals
sh_quote() {
  local s="$1"
  printf "'%s'" "${s//\'/\'\\\'\'}"
}

# Escape a string safely for systemd environment.d(5) double-quoted values
envd_quote() {
  local v="$1"
  v="${v//\\/\\\\}"
  v="${v//\"/\\\"}"
  v="${v//\$/\\\$}"
  printf '"%s"' "${v}"
}

# Portable timeout wrapper (works on Linux and stock macOS without GNU coreutils)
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

TMP_DIR="$(mktemp -d /tmp/agy-laptop-setup-XXXXXX)"
cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

# ------------------------------------------------------------------------------
# Step 1: Ensure `agy` CLI is installed and on PATH
# ------------------------------------------------------------------------------
export PATH="${HOME}/.local/bin:${HOME}/.antigravity/bin:/usr/local/bin:${PATH}"

if ! command -v agy >/dev/null 2>&1; then
  echo "==> Installing Antigravity CLI (agy)..."
  command -v curl >/dev/null 2>&1 || { echo "ERROR: curl is required to install agy CLI." >&2; exit 1; }
  curl -fsSL https://antigravity.google/cli/install.sh | bash
  export PATH="${HOME}/.local/bin:${HOME}/.antigravity/bin:/usr/local/bin:${PATH}"
fi

if ! command -v agy >/dev/null 2>&1; then
  echo "ERROR: agy CLI was not found on PATH after installation. Check ~/.local/bin or ~/.antigravity/bin." >&2
  exit 1
fi
AGY_VERSION="$(agy --version 2>&1 | head -n1 || echo "unknown")"
echo "[OK] Detected agy CLI: ${AGY_VERSION}"

# ------------------------------------------------------------------------------
# Helper: Append guarded `source` line to user shell profile idempotently
# ------------------------------------------------------------------------------
append_to_profile() {
  local profile="$1"
  local source_line='[ -f "$HOME/.config/antigravity/gateway.env" ] && source "$HOME/.config/antigravity/gateway.env"'
  mkdir -p "$(dirname "${profile}")"
  touch "${profile}"
  if grep -Fq ".config/antigravity/gateway.env" "${profile}" 2>/dev/null; then
    echo "[OK] Shell profile already sources ~/.config/antigravity/gateway.env (${profile})"
  else
    {
      echo ""
      echo "# Antigravity Enterprise Budget Gateway"
      echo "${source_line}"
    } >>"${profile}"
    echo "[OK] Appended gateway.env source line to ${profile}"
  fi
}

# Helper: Safely merge gateway (+ optional models) into ~/.gemini/config/config.json (chmod 600)
# Shared natively by Antigravity Desktop App, agy CLI, VS Code, and Visual Studio (zero sudo).
write_unified_user_config() {
  local gw_url="$1"
  local api_key="$2"
  local key_only="$3"
  mkdir -p -m 0700 "${USER_GEMINI_DIR}"
  chmod 0700 "${USER_GEMINI_DIR}"

  if command -v python3 >/dev/null 2>&1; then
    AGY_UC_URL="${gw_url}" AGY_UC_KEY="${api_key}" AGY_UC_KEY_ONLY="${key_only}" \
      python3 - "${USER_GEMINI_CONFIG}" <<'PYEOF'
import json, os, sys

cfg_path = sys.argv[1]
gw_url = os.environ["AGY_UC_URL"]
api_key = os.environ["AGY_UC_KEY"]
key_only = os.environ["AGY_UC_KEY_ONLY"] == "true"

existing = {}
if os.path.isfile(cfg_path):
    try:
        with open(cfg_path, "r", encoding="utf-8") as fh:
            parsed = json.load(fh)
        if isinstance(parsed, dict):
            existing = parsed
    except Exception:
        existing = {}

if key_only:
    gw = existing.get("gateway") if isinstance(existing.get("gateway"), dict) else {}
    gw["apiKey"] = api_key
    existing["gateway"] = gw
else:
    existing["gateway"] = {
        "enabled": True,
        "url": gw_url,
        "apiKey": api_key,
        "wireProtocol": "genai",
        "routeWebFetch": False,
    }
    existing["models"] = {
        "defaultModelId": "gemini-4-hydrogen",
        "list": [
            {
                "modelId": "gemini-4-hydrogen",
                "displayName": "Gemini 4 Hydrogen (Workhorse)",
                "provider": "google",
                "supportsThinking": True,
            },
            {
                "modelId": "gemini-4-neon",
                "displayName": "Gemini 4 Neon (Balanced Pro)",
                "provider": "google",
                "supportsThinking": True,
            },
            {
                "modelId": "gemini-4-carbon",
                "displayName": "Gemini 4 Carbon (Frontier Reasoning)",
                "provider": "google",
                "supportsThinking": True,
            },
            {
                "modelId": "gemini-4-argon",
                "displayName": "Gemini 4 Argon (Frontier Reasoning)",
                "provider": "google",
                "supportsThinking": True,
            },
        ],
        "tiers": {
            "flashLite": ["gemini-4-hydrogen"],
            "flash": ["gemini-4-hydrogen"],
            "pro": ["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon"],
        },
    }

tmp_path = f"{cfg_path}.tmp.{os.getpid()}"
fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w", encoding="utf-8") as fh:
    json.dump(existing, fh, indent=2)
    fh.write("\n")
os.replace(tmp_path, cfg_path)
os.chmod(cfg_path, 0o600)
PYEOF
    echo "[OK] Updated unified Antigravity user config ${USER_GEMINI_CONFIG} (chmod 600; covers App, CLI, VS Code & Visual Studio)."
  else
    echo "[WARN] python3 not found; skipped merging ${USER_GEMINI_CONFIG} (shell env config still written)." >&2
  fi
}

# Helper: Download & SHA-256 verify `agy-connect` from Gateway IAP relay (`/agy-broker/setup/...`)
download_and_verify_agy_connect() {
  local setup_base="$1"
  local dest_bin="$2"
  local bin_os=""
  local bin_arch=""

  case "${OS_NAME}" in
    Darwin) bin_os="darwin" ;;
    Linux)  bin_os="linux" ;;
    *)
      echo "ERROR: Unsupported OS '${OS_NAME}' for agy-connect Unix installer." >&2
      exit 1
      ;;
  esac

  case "$(uname -m)" in
    x86_64|amd64)  bin_arch="amd64" ;;
    arm64|aarch64) bin_arch="arm64" ;;
    *)
      echo "ERROR: Unsupported CPU architecture '$(uname -m)' for agy-connect." >&2
      exit 1
      ;;
  esac

  command -v curl >/dev/null 2>&1 || { echo "ERROR: curl is required to download agy-connect." >&2; exit 1; }

  local checksums_url="${setup_base}/checksums.txt"
  local binary_url="${setup_base}/binary/${bin_os}/${bin_arch}"
  local checksums_file="${TMP_DIR}/checksums.txt"
  local binary_tmp="${TMP_DIR}/agy-connect-${bin_os}-${bin_arch}"

  local curl_extra=()
  if [[ -n "${CA_CERT_PATH}" && -f "${CA_CERT_PATH}" ]]; then
    curl_extra=(--cacert "${CA_CERT_PATH}")
  fi

  echo "==> Downloading agy-connect checksums (${checksums_url})..."
  curl -fsSL --max-time 30 ${curl_extra[@]+"${curl_extra[@]}"} "${checksums_url}" -o "${checksums_file}"

  echo "==> Downloading agy-connect (${bin_os}/${bin_arch}) from ${binary_url}..."
  curl -fsSL --max-time 120 ${curl_extra[@]+"${curl_extra[@]}"} "${binary_url}" -o "${binary_tmp}"

  local expected_sha=""
  expected_sha="$(awk -v os="${bin_os}" -v arch="${bin_arch}" '
    {
      hash = tolower($1)
      file = $2
      sub(/^\*/, "", file)
      if (hash ~ /^[0-9a-f]{64}$/ && (file == "agy-connect-" os "-" arch || file == "agy-connect_" os "_" arch || file == os "/" arch || file == "binary/" os "/" arch || file ~ ("agy-connect[-_]" os "[-_]" arch "$"))) {
        print hash
        exit
      }
    }
  ' "${checksums_file}")"

  if [[ -z "${expected_sha}" ]]; then
    echo "ERROR: No SHA-256 checksum entry for '${bin_os}/${bin_arch}' found in ${checksums_url}." >&2
    exit 1
  fi

  local actual_sha=""
  actual_sha="$(sha256_file "${binary_tmp}" | tr '[:upper:]' '[:lower:]')"
  if [[ "${actual_sha}" != "${expected_sha}" ]]; then
    echo "ERROR: SHA-256 checksum mismatch for agy-connect (${bin_os}/${bin_arch})!" >&2
    echo "  Expected: ${expected_sha}" >&2
    echo "  Actual  : ${actual_sha}" >&2
    exit 1
  fi
  echo "[OK] Verified agy-connect SHA-256 (${actual_sha})"

  mkdir -p "$(dirname "${dest_bin}")"
  cp "${binary_tmp}" "${dest_bin}.tmp.$$"
  chmod 0755 "${dest_bin}.tmp.$$"
  mv "${dest_bin}.tmp.$$" "${dest_bin}"
  echo "[OK] Installed agy-connect to ${dest_bin} (mode 0755)"
}

# ------------------------------------------------------------------------------
# Step 2: Configure Selected Mode (`broker`, `env`, `mdm`, or `mtls`)
# ------------------------------------------------------------------------------
DEFAULT_RC="${HOME}/.bashrc"
if [[ "${OS_NAME}" == "Darwin" || "${SHELL:-}" == *"zsh" ]]; then
  DEFAULT_RC="${HOME}/.zshrc"
fi

if [[ "${MODE}" == "broker" ]]; then
  # Back up pre-install ~/.gemini/config/config.json BEFORE agy-connect modifies anything
  backup_original_user_config

  EFFECTIVE_BROKER_URL="${BROKER_URL:-${GATEWAY_URL}/agy-broker}"
  SETUP_BASE_URL="${GATEWAY_URL}/agy-broker/setup"
  AGY_CONNECT_BIN="${HOME}/.local/bin/agy-connect"

  download_and_verify_agy_connect "${SETUP_BASE_URL}" "${AGY_CONNECT_BIN}"
  export PATH="${HOME}/.local/bin:${PATH}"

  LOGIN_ARGS=(
    login
    --gateway-url "${GATEWAY_URL}"
    --broker-url "${EFFECTIVE_BROKER_URL}"
    --port "${BROKER_PORT}"
  )
  if [[ -n "${CONTROL_PLANE_URL}" ]]; then
    LOGIN_ARGS+=(--control-plane "${CONTROL_PLANE_URL}")
  fi
  if [[ -n "${BOOTSTRAP_CODE}" ]]; then
    LOGIN_ARGS+=(--code "${BOOTSTRAP_CODE}")
  fi
  if [[ "${NO_BROWSER}" == "true" ]]; then
    LOGIN_ARGS+=(--no-browser)
  fi
  if [[ "${NO_SERVICE}" == "true" ]]; then
    LOGIN_ARGS+=(--no-service)
  fi
  if [[ "${NO_OTEL}" == "true" ]]; then
    LOGIN_ARGS+=(--no-otel)
  fi

  echo "==> Running agy-connect login (Zero-Key-Exposure ES256 + RFC 9449 DPoP)..."
  "${AGY_CONNECT_BIN}" "${LOGIN_ARGS[@]}"

  if [[ -n "${PROFILE_PATH}" ]]; then
    append_to_profile "${PROFILE_PATH}"
  fi

  echo ""
  echo "Zero-Key-Exposure broker mode is active on http://127.0.0.1:${BROKER_PORT}."
  echo "To restore your original pre-install configuration cleanly at any time, run:"
  echo "  agy-connect revert --yes"
  echo "  # or: bash client/setup/setup_laptop_unix.sh --reset"
elif [[ "${MODE}" == "env" ]]; then
  backup_original_user_config

  echo "==> Writing unified Antigravity user config (${USER_GEMINI_CONFIG}) & shell env (${ENV_FILE})..."
  write_unified_user_config "${GATEWAY_URL}" "${API_KEY}" "false"

  mkdir -p -m 0700 "${CONFIG_DIR}"
  chmod 0700 "${CONFIG_DIR}"

  (
    umask 077
    cat <<EOF >"${ENV_FILE}"
# Antigravity Enterprise Budget Gateway — Developer Laptop Configuration
# Permissions: chmod 600 (owner read/write only — contains personal virtual API key)
export AGY_LLM_GATEWAY_URL=$(sh_quote "${GATEWAY_URL}")
export AGY_LLM_GATEWAY_API_KEY=$(sh_quote "${API_KEY}")
export AGY_LLM_GATEWAY_WIRE_PROTOCOL='genai'
export AGY_LLM_GATEWAY_MODELS=$(sh_quote "${MODELS_CSV}")
export AGY_LLM_GATEWAY_TIER_FLASH_LITE=$(sh_quote "${TIER_FLASH_LITE}")
export AGY_LLM_GATEWAY_TIER_FLASH=$(sh_quote "${TIER_FLASH}")
export AGY_LLM_GATEWAY_TIER_PRO=$(sh_quote "${TIER_PRO}")
EOF
    if [[ "${NO_OTEL}" != "true" ]]; then
      cat <<EOF >>"${ENV_FILE}"
# Antigravity Native Client OTLP/HTTP Telemetry (metadata only — zero prompts/code/args)
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=$(sh_quote "${GATEWAY_URL%/}/agy-otel")
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/json'
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS=$(sh_quote "Authorization=Bearer ${API_KEY}")
EOF
    fi
  )
  chmod 0600 "${ENV_FILE}"
  echo "[OK] Saved ${ENV_FILE} (mode 600; personal API key protected)."

  if [[ "${OS_NAME}" == "Linux" ]]; then
    mkdir -p -m 0700 "${ENVD_DIR}"
    (
      umask 077
      cat <<EOF >"${ENVD_FILE}"
# Antigravity Enterprise Budget Gateway — Linux systemd user & GUI session env
AGY_LLM_GATEWAY_URL=${GATEWAY_URL}
AGY_LLM_GATEWAY_API_KEY=$(envd_quote "${API_KEY}")
AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai
AGY_LLM_GATEWAY_MODELS=${MODELS_CSV}
AGY_LLM_GATEWAY_TIER_FLASH_LITE=${TIER_FLASH_LITE}
AGY_LLM_GATEWAY_TIER_FLASH=${TIER_FLASH}
AGY_LLM_GATEWAY_TIER_PRO=${TIER_PRO}
EOF
      if [[ "${NO_OTEL}" != "true" ]]; then
        cat <<EOF >>"${ENVD_FILE}"
ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=${GATEWAY_URL%/}/agy-otel
ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/json
ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS=$(envd_quote "Authorization=Bearer ${API_KEY}")
EOF
      fi
    )
    chmod 0600 "${ENVD_FILE}"
    echo "[OK] Saved ${ENVD_FILE} (mode 600; covers Linux desktop / systemd user sessions)."
  fi

  if [[ -n "${PROFILE_PATH}" ]]; then
    append_to_profile "${PROFILE_PATH}"
  fi

  echo ""
  echo "Next: Launch Antigravity App, VS Code, or 'agy' CLI directly."
  echo "      Do NOT click 'Continue with Google Cloud', 'WIF Config', or 'Select Billing Model' —"
  echo "      your governed Pay-As-You-Go gateway session is already active."
  echo ""
  echo "Optional shell activation for current terminal (CLI / JetBrains):"
  echo "  source ~/.config/antigravity/gateway.env"
  if [[ -z "${PROFILE_PATH}" ]]; then
    echo "To persist shell env vars across new terminals, re-run with --profile ${DEFAULT_RC} or add:"
    echo "  echo '[ -f \"\$HOME/.config/antigravity/gateway.env\" ] && source \"\$HOME/.config/antigravity/gateway.env\"' >> ${DEFAULT_RC}"
  fi
elif [[ "${MODE}" == "mdm" ]]; then
  # MDM Mode: root-owned 0644 admin_settings.json (NEVER embed personal API keys!)
  case "${OS_NAME}" in
    Darwin)
      MDM_DIR="/Library/Application Support/Antigravity"
      MDM_PATH="${MDM_DIR}/admin_settings.json"
      MDM_GROUP="wheel"
      ;;
    Linux)
      MDM_DIR="/etc/antigravity"
      MDM_PATH="${MDM_DIR}/admin_settings.json"
      MDM_GROUP="root"
      ;;
    *)
      echo "ERROR: Unsupported OS '${OS_NAME}' for Unix MDM setup." >&2
      exit 1
      ;;
  esac

  if [[ -n "${CA_CERT_PATH}" && ! -f "${CA_CERT_PATH}" ]]; then
    echo "[WARN] Specified --ca-cert '${CA_CERT_PATH}' does not exist yet; writing path into admin_settings.json anyway." >&2
  fi

  MDM_STAGING="${TMP_DIR}/admin_settings.json"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "${MDM_STAGING}" "${GATEWAY_URL}" "${CA_CERT_PATH}" <<'PYEOF'
import json
import sys

out_path, gateway_url, ca_cert_path = sys.argv[1:4]
cfg = {
    "gateway": {
        "enabled": True,
        "url": gateway_url,
        "wireProtocol": "genai",
        "routeWebFetch": False,
        "customHeaders": {
            "X-Enterprise-Deployment": "multi-device-mdm",
        },
    },
    "models": {
        "defaultModelId": "gemini-4-hydrogen",
        "list": [
            {
                "modelId": "gemini-4-hydrogen",
                "displayName": "Gemini 4 Hydrogen (Workhorse)",
                "provider": "google",
                "supportsThinking": True,
            },
            {
                "modelId": "gemini-4-neon",
                "displayName": "Gemini 4 Neon (Balanced Pro)",
                "provider": "google",
                "supportsThinking": True,
            },
            {
                "modelId": "gemini-4-carbon",
                "displayName": "Gemini 4 Carbon (Frontier Reasoning)",
                "provider": "google",
                "supportsThinking": True,
            },
            {
                "modelId": "gemini-4-argon",
                "displayName": "Gemini 4 Argon (Frontier Reasoning)",
                "provider": "google",
                "supportsThinking": True,
            },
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

# Only include caCertPath when explicitly requested (omit for public HTTPS *.run.app URLs)
if ca_cert_path:
    cfg = {"caCertPath": ca_cert_path, **cfg}

with open(out_path, "w", encoding="utf-8") as fh:
    json.dump(cfg, fh, indent=2)
    fh.write("\n")
PYEOF
  else
    # Pure shell fallback when python3 is absent (json-escape backslashes and double quotes)
    json_escape() {
      local v="$1"
      v="${v//\\/\\\\}"
      v="${v//\"/\\\"}"
      printf '%s' "${v}"
    }
    GW_ESC="$(json_escape "${GATEWAY_URL}")"
    CA_LINE=""
    if [[ -n "${CA_CERT_PATH}" ]]; then
      CA_ESC="$(json_escape "${CA_CERT_PATH}")"
      CA_LINE="  \"caCertPath\": \"${CA_ESC}\","$'\n'
    fi
    cat <<EOF >"${MDM_STAGING}"
{
${CA_LINE}  "gateway": {
    "enabled": true,
    "url": "${GW_ESC}",
    "wireProtocol": "genai",
    "routeWebFetch": false,
    "customHeaders": {
      "X-Enterprise-Deployment": "multi-device-mdm"
    }
  },
  "models": {
    "defaultModelId": "gemini-4-hydrogen",
    "list": [
      {
        "modelId": "gemini-4-hydrogen",
        "displayName": "Gemini 4 Hydrogen (Workhorse)",
        "provider": "google",
        "supportsThinking": true
      },
      {
        "modelId": "gemini-4-neon",
        "displayName": "Gemini 4 Neon (Balanced Pro)",
        "provider": "google",
        "supportsThinking": true
      },
      {
        "modelId": "gemini-4-carbon",
        "displayName": "Gemini 4 Carbon (Frontier Reasoning)",
        "provider": "google",
        "supportsThinking": true
      },
      {
        "modelId": "gemini-4-argon",
        "displayName": "Gemini 4 Argon (Frontier Reasoning)",
        "provider": "google",
        "supportsThinking": true
      }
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

  echo "==> Installing root-owned 0644 MDM settings to '${MDM_PATH}' (via sudo install)..."
  sudo install -d -m 0755 -o root -g "${MDM_GROUP}" "${MDM_DIR}"
  sudo install -m 0644 -o root -g "${MDM_GROUP}" "${MDM_STAGING}" "${MDM_PATH}"
  echo "[OK] Installed ${MDM_PATH} (0644, root:${MDM_GROUP}, caCertPath=${CA_CERT_PATH:-<omitted for public TLS>})."

  if [[ -n "${API_KEY}" ]]; then
    backup_original_user_config
    write_unified_user_config "${GATEWAY_URL}" "${API_KEY}" "true"
    mkdir -p -m 0700 "${CONFIG_DIR}"
    chmod 0700 "${CONFIG_DIR}"
    (
      umask 077
      cat <<EOF >"${ENV_FILE}"
# Antigravity Enterprise Budget Gateway — Personal Virtual API Key (MDM Mode)
# Gateway URL & model catalog are governed by ${MDM_PATH}.
export AGY_LLM_GATEWAY_API_KEY=$(sh_quote "${API_KEY}")
EOF
      if [[ "${NO_OTEL}" != "true" ]]; then
        cat <<EOF >>"${ENV_FILE}"
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=$(sh_quote "${GATEWAY_URL%/}/agy-otel")
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/json'
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS=$(sh_quote "Authorization=Bearer ${API_KEY}")
EOF
      fi
    )
    chmod 0600 "${ENV_FILE}"
    echo "[OK] Saved personal API key separately in ${USER_GEMINI_CONFIG} & ${ENV_FILE} (chmod 600, never stored in world-readable admin_settings.json)."
    if [[ "${OS_NAME}" == "Linux" ]]; then
      mkdir -p -m 0700 "${ENVD_DIR}"
      (
        umask 077
        cat <<EOF >"${ENVD_FILE}"
# Antigravity Enterprise Budget Gateway — Personal Virtual API Key (MDM Mode)
AGY_LLM_GATEWAY_API_KEY=$(envd_quote "${API_KEY}")
EOF
        if [[ "${NO_OTEL}" != "true" ]]; then
          cat <<EOF >>"${ENVD_FILE}"
ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=${GATEWAY_URL%/}/agy-otel
ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/json
ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS=$(envd_quote "Authorization=Bearer ${API_KEY}")
EOF
        fi
      )
      chmod 0600 "${ENVD_FILE}"
      echo "[OK] Saved ${ENVD_FILE} (mode 600; covers Linux desktop / systemd user sessions)."
    fi
    if [[ -n "${PROFILE_PATH}" ]]; then
      append_to_profile "${PROFILE_PATH}"
    fi
    echo "Next: Launch Antigravity App, VS Code, or 'agy' CLI directly (do NOT click 'Continue with Google Cloud' or 'WIF Config')."
  else
    if [[ "${NO_OTEL}" != "true" ]]; then
      mkdir -p -m 0700 "${CONFIG_DIR}"
      chmod 0700 "${CONFIG_DIR}"
      (
        umask 077
        cat <<EOF >"${ENV_FILE}"
# Antigravity Enterprise Budget Gateway — Native Client OTLP/HTTP Telemetry (MDM Mode)
# Gateway URL & model catalog are governed by ${MDM_PATH}.
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=$(sh_quote "${GATEWAY_URL%/}/agy-otel")
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'
EOF
      )
      chmod 0600 "${ENV_FILE}"
      echo "[OK] Saved OTLP telemetry configuration in ${ENV_FILE} (chmod 600)."
      if [[ "${OS_NAME}" == "Linux" ]]; then
        mkdir -p -m 0700 "${ENVD_DIR}"
        (
          umask 077
          cat <<EOF >"${ENVD_FILE}"
# Antigravity Enterprise Budget Gateway — Native Client OTLP/HTTP Telemetry (MDM Mode)
ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=${GATEWAY_URL%/}/agy-otel
ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
EOF
        )
        chmod 0600 "${ENVD_FILE}"
        echo "[OK] Saved ${ENVD_FILE} (mode 600; covers Linux desktop / systemd user sessions)."
      fi
      if [[ -n "${PROFILE_PATH}" ]]; then
        append_to_profile "${PROFILE_PATH}"
      fi
    fi
    echo "[INFO] No --api-key provided; save your personal key in ~/.gemini/config/config.json or export AGY_LLM_GATEWAY_API_KEY='<YOUR_VIRTUAL_KEY>' before running agy."
  fi
elif [[ "${MODE}" == "mtls" ]]; then
  backup_original_user_config

  # Production Enterprise mTLS mode: install workstation cert/key + root-owned admin_settings.json
  if [[ "${OS_NAME}" == "Darwin" ]]; then
    MDM_DIR="/Library/Application Support/Antigravity"
    MDM_GROUP="wheel"
  else
    MDM_DIR="/etc/antigravity"
    MDM_GROUP="root"
  fi
  CERT_DIR="${MDM_DIR}/certs"
  INSTALLED_CERT="${CERT_DIR}/client.pem"
  INSTALLED_KEY="${CERT_DIR}/client.key"
  INSTALLED_CA=""
  MDM_PATH="${MDM_DIR}/admin_settings.json"
  MDM_STAGING="${TMP_DIR}/admin_settings_mtls.json"

  echo "==> Installing workstation mTLS certificate & private key into '${CERT_DIR}'..."
  sudo install -d -m 0755 -o root -g "${MDM_GROUP}" "${MDM_DIR}"
  sudo install -d -m 0755 -o root -g "${MDM_GROUP}" "${CERT_DIR}"
  sudo install -m 0644 -o root -g "${MDM_GROUP}" "${CLIENT_CERT_PATH}" "${INSTALLED_CERT}"
  # Lock private key to owner-only (0600) for current user
  TARGET_USER="${SUDO_USER:-$(id -un)}"
  sudo install -m 0600 -o "${TARGET_USER}" -g "${MDM_GROUP}" "${CLIENT_KEY_PATH}" "${INSTALLED_KEY}"
  if [[ -n "${CA_CERT_PATH}" ]]; then
    INSTALLED_CA="${CERT_DIR}/corp-ca.pem"
    sudo install -m 0644 -o root -g "${MDM_GROUP}" "${CA_CERT_PATH}" "${INSTALLED_CA}"
  fi

  python3 - "${GATEWAY_URL}" "${INSTALLED_CERT}" "${INSTALLED_KEY}" "${INSTALLED_CA}" "${MDM_STAGING}" <<'PYEOF'
import json, sys

gateway_url, cert_path, key_path, ca_path, out_path = sys.argv[1:6]
cfg = {
    "gateway": {
        "enabled": True,
        "url": gateway_url,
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

  sudo install -m 0644 -o root -g "${MDM_GROUP}" "${MDM_STAGING}" "${MDM_PATH}"
  echo "[OK] Installed mTLS admin_settings.json (${MDM_PATH}), clientCertPath (${INSTALLED_CERT}), clientKeyPath (${INSTALLED_KEY})."

  # Replace any legacy Phase 1 personal API key in gateway.env with mTLS OTLP telemetry config
  # (zero static API keys — workstation authenticates exclusively via mTLS client certificate).
  if [[ "${NO_OTEL}" != "true" ]]; then
    mkdir -p -m 0700 "${CONFIG_DIR}"
    chmod 0700 "${CONFIG_DIR}"
    (
      umask 077
      cat <<EOF >"${ENV_FILE}"
# Antigravity Enterprise Budget Gateway — mTLS Workstation Telemetry Configuration
# Gateway URL & client certificate are governed by ${MDM_PATH} (zero static API keys).
# Antigravity Native Client OTLP/HTTP Telemetry (metadata only — zero prompts/code/args)
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=$(sh_quote "${GATEWAY_URL%/}/agy-otel")
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'
EOF
    )
    chmod 0600 "${ENV_FILE}"
    echo "[OK] Wrote mTLS OTLP telemetry config to ${ENV_FILE} (chmod 600; zero static API keys)."

    if [[ "${OS_NAME}" == "Linux" ]]; then
      mkdir -p -m 0700 "${ENVD_DIR}"
      (
        umask 077
        cat <<EOF >"${ENVD_FILE}"
# Antigravity Enterprise Budget Gateway — Native Client OTLP/HTTP Telemetry (mTLS mode)
ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=${GATEWAY_URL%/}/agy-otel
ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
EOF
      )
      chmod 0600 "${ENVD_FILE}"
      echo "[OK] Saved ${ENVD_FILE} (mode 600; covers Linux desktop / systemd user sessions)."
    fi

    if [[ -n "${PROFILE_PATH}" ]]; then
      append_to_profile "${PROFILE_PATH}"
    fi
  else
    if [[ -f "${ENV_FILE}" ]]; then
      rm -f "${ENV_FILE}"
      echo "[OK] Removed legacy Phase 1 ${ENV_FILE} (--no-otel set; workstation authenticates via mTLS certificate)."
    fi
    if [[ -f "${ENVD_FILE}" ]]; then
      rm -f "${ENVD_FILE}"
      echo "[OK] Removed ${ENVD_FILE} (--no-otel set)."
    fi
  fi
  if [[ -f "${USER_GEMINI_CONFIG}" ]] && command -v python3 >/dev/null 2>&1; then
    python3 - "${USER_GEMINI_CONFIG}" <<'PYEOF'
import json, os, sys
p = sys.argv[1]
try:
    with open(p, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    if isinstance(data, dict) and isinstance(data.get("gateway"), dict) and "apiKey" in data["gateway"]:
        del data["gateway"]["apiKey"]
        with open(p, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2)
            fh.write("\n")
        os.chmod(p, 0o600)
        print(f"[OK] Removed legacy Phase 1 apiKey from {p}.")
except Exception:
    pass
PYEOF
  fi
fi

# ------------------------------------------------------------------------------
# Step 3: End-to-End Connectivity Smoke Test (unless --skip-test)
# ------------------------------------------------------------------------------
if [[ "${SKIP_TEST}" == "true" ]]; then
  echo ""
  echo "[INFO] --skip-test set; skipping live agy CLI connectivity check."
  exit 0
fi

echo ""
echo "==> Running end-to-end connectivity test via agy CLI..."

MODELS_OUT="${TMP_DIR}/agy_models.out"
PROMPT_OUT="${TMP_DIR}/agy_prompt.out"

if [[ "${MODE}" == "broker" ]]; then
  if [[ "${NO_SERVICE}" == "true" ]]; then
    echo "[INFO] --no-service set; start 'agy-connect serve --port ${BROKER_PORT}' in another terminal and verify with 'agy models'."
    exit 0
  fi

  HEALTH_URL="http://127.0.0.1:${BROKER_PORT}/_agy_connect/health"
  if curl -fsSL --max-time 5 "${HEALTH_URL}" >"${TMP_DIR}/broker_health.out" 2>&1; then
    echo "[PASS] Local agy-connect DPoP proxy is healthy (${HEALTH_URL})."
  else
    echo "[WARN] Local agy-connect proxy did not respond yet at ${HEALTH_URL}; run 'agy-connect status' to check." >&2
    exit 0
  fi

  # shellcheck disable=SC1090
  (
    source "${ENV_FILE}"
    run_with_timeout 45 agy models </dev/null
  ) >"${MODELS_OUT}" 2>&1 || {
    echo "ERROR: Broker 'agy models' failed:" >&2
    cat "${MODELS_OUT}" >&2
    exit 1
  }
  echo "[PASS] Broker agy models succeeded:"
  head -n 10 "${MODELS_OUT}" | sed 's/^/  /'

  # shellcheck disable=SC1090
  (
    source "${ENV_FILE}"
    run_with_timeout 90 agy --model gemini-4-hydrogen -p "What is 2 + 2? Answer with only the digit 4." </dev/null
  ) >"${PROMPT_OUT}" 2>&1 || {
    echo "ERROR: Broker 'agy --model gemini-4-hydrogen -p ...' failed:" >&2
    cat "${PROMPT_OUT}" >&2
    exit 1
  }
elif [[ "${MODE}" == "mtls" ]]; then
  echo "==> Verifying mTLS TLS handshake against ${GATEWAY_URL}/v1/models..."
  CURL_ARGS=(--silent --show-error --fail --max-time 20 --cert "${INSTALLED_CERT}" --key "${INSTALLED_KEY}")
  if [[ -n "${INSTALLED_CA}" ]]; then
    CURL_ARGS+=(--cacert "${INSTALLED_CA}")
  fi
  if curl "${CURL_ARGS[@]}" -H "Authorization: Bearer mtls-workstation-managed" "${GATEWAY_URL}/v1/models" >"${MODELS_OUT}" 2>&1; then
    echo "[PASS] mTLS handshake + model discovery succeeded."
  else
    echo "[WARN] Direct mTLS probe did not return HTTP 200 yet (check Load Balancer DNS/TrustConfig and that this certificate's email is active in Control Plane):" >&2
    head -c 400 "${MODELS_OUT}" >&2 || true
    echo "" >&2
  fi
  run_with_timeout 45 env \
    -u AGY_LLM_GATEWAY_URL \
    -u AGY_LLM_GATEWAY_API_KEY \
    -u AGY_LLM_GATEWAY_WIRE_PROTOCOL \
    -u AGY_LLM_GATEWAY_MODELS \
    agy models </dev/null >"${MODELS_OUT}" 2>&1 || {
      echo "ERROR: mTLS 'agy models' failed:" >&2
      cat "${MODELS_OUT}" >&2
      exit 1
    }
  echo "[PASS] mTLS agy models succeeded:"
  head -n 10 "${MODELS_OUT}" | sed 's/^/  /'
  echo ""
  echo "Setup complete! Your workstation authenticates via corporate mTLS certificate (zero API key, zero login)."
  exit 0
elif [[ "${MODE}" == "env" ]]; then
  # shellcheck disable=SC1090
  (
    source "${ENV_FILE}"
    run_with_timeout 45 agy models </dev/null
  ) >"${MODELS_OUT}" 2>&1 || {
    echo "ERROR: 'agy models' failed:" >&2
    cat "${MODELS_OUT}" >&2
    exit 1
  }
  echo "[PASS] agy models succeeded:"
  head -n 10 "${MODELS_OUT}" | sed 's/^/  /'

  # shellcheck disable=SC1090
  (
    source "${ENV_FILE}"
    run_with_timeout 90 agy --model gemini-4-hydrogen -p "What is 2 + 2? Answer with only the digit 4." </dev/null
  ) >"${PROMPT_OUT}" 2>&1 || {
    echo "ERROR: 'agy --model gemini-4-hydrogen -p ...' failed:" >&2
    cat "${PROMPT_OUT}" >&2
    exit 1
  }
else
  EFFECTIVE_KEY="${API_KEY:-${AGY_LLM_GATEWAY_API_KEY:-}}"
  if [[ -z "${EFFECTIVE_KEY}" ]]; then
    echo "[INFO] Skipping live prompt test in mdm mode because no --api-key or AGY_LLM_GATEWAY_API_KEY is set."
    echo "       Export AGY_LLM_GATEWAY_API_KEY='<YOUR_VIRTUAL_KEY>' and run:"
    echo '       agy models && agy --model gemini-4-hydrogen -p "What is 2 + 2? Answer with only the digit 4."'
    exit 0
  fi

  run_with_timeout 45 env \
    -u AGY_LLM_GATEWAY_URL \
    -u AGY_LLM_GATEWAY_WIRE_PROTOCOL \
    -u AGY_LLM_GATEWAY_MODELS \
    -u AGY_LLM_GATEWAY_TIER_FLASH_LITE \
    -u AGY_LLM_GATEWAY_TIER_FLASH \
    -u AGY_LLM_GATEWAY_TIER_PRO \
    AGY_LLM_GATEWAY_API_KEY="${EFFECTIVE_KEY}" \
    agy models </dev/null >"${MODELS_OUT}" 2>&1 || {
      echo "ERROR: MDM 'agy models' failed:" >&2
      cat "${MODELS_OUT}" >&2
      exit 1
    }
  echo "[PASS] MDM agy models succeeded:"
  head -n 10 "${MODELS_OUT}" | sed 's/^/  /'

  run_with_timeout 90 env \
    -u AGY_LLM_GATEWAY_URL \
    -u AGY_LLM_GATEWAY_WIRE_PROTOCOL \
    -u AGY_LLM_GATEWAY_MODELS \
    -u AGY_LLM_GATEWAY_TIER_FLASH_LITE \
    -u AGY_LLM_GATEWAY_TIER_FLASH \
    -u AGY_LLM_GATEWAY_TIER_PRO \
    AGY_LLM_GATEWAY_API_KEY="${EFFECTIVE_KEY}" \
    agy --model gemini-4-hydrogen -p "What is 2 + 2? Answer with only the digit 4." </dev/null >"${PROMPT_OUT}" 2>&1 || {
      echo "ERROR: MDM 'agy --model gemini-4-hydrogen -p ...' failed:" >&2
      cat "${PROMPT_OUT}" >&2
      exit 1
    }
fi

if grep -Eqi "sign in with google|accounts\.google\.com/o/oauth2|please log in" "${PROMPT_OUT}"; then
  echo "ERROR: agy CLI prompted for Google sign-in instead of routing through the Enterprise Gateway!" >&2
  cat "${PROMPT_OUT}" >&2
  exit 1
fi

if ! grep -Eq '(^|[^0-9])4([^0-9]|$)' "${PROMPT_OUT}"; then
  echo "ERROR: Expected arithmetic answer '4' in agy CLI output, got:" >&2
  head -c 500 "${PROMPT_OUT}" >&2
  echo "" >&2
  exit 1
fi

echo "[PASS] End-to-end gateway inference confirmed (2 + 2 = 4)."
echo ""
echo "Setup complete! Your laptop is connected to ${GATEWAY_URL} (Governed Vertex AI Pay-As-You-Go)."
echo "Launch Antigravity App, VS Code, or 'agy' directly — no Google Cloud or WIF sign-in needed."
