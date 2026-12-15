#!/usr/bin/env bash
# ==============================================================================
# Antigravity Enterprise Budget Gateway — macOS & Linux Laptop Onboarding Script
# ==============================================================================
# Configures a developer laptop (macOS or Linux) to route Antigravity App,
# `agy` CLI, VS Code, and Visual Studio directly to the Cloud Run LiteLLM
# Enterprise Gateway (100% Vertex AI Pay-As-You-Go — no Gemini Enterprise seat
# license and no Antigravity Google Cloud / WIF sign-in required):
#   - `env` mode (default, zero sudo): Safely merges `gateway` + `models` into
#     Antigravity's unified user config `~/.gemini/config/config.json` (chmod 600,
#     read by Antigravity App, CLI, VS Code, and Visual Studio) AND writes
#     `~/.config/antigravity/gateway.env` (chmod 600) for shell profiles.
#   - `mdm` mode: Installs root-owned `0644` `admin_settings.json` using
#     `sudo install -m 0644` (never `cp`, never embeds personal keys) to:
#       - macOS: `/Library/Application Support/Antigravity/admin_settings.json`
#       - Linux: `/etc/antigravity/admin_settings.json`
#     When `--api-key` is supplied in `mdm` mode, stores the personal key only in
#     owner-only `~/.gemini/config/config.json` and `~/.config/antigravity/gateway.env`
#     so MDM locks the gateway URL/models while GUI Apps + CLI authenticate cleanly.
#   - `--reset`: Removes gateway settings from `~/.gemini/config/config.json` and
#     deletes `~/.config/antigravity/gateway.env`.
#
# Usage:
#   bash client/setup/setup_laptop_unix.sh \
#     --gateway-url "https://agy-litellm-gateway-pilot-<PROJECT_NUMBER>.asia-southeast1.run.app" \
#     --api-key "sk-..."
# ==============================================================================
set -euo pipefail

GATEWAY_URL=""
API_KEY=""
MODE="env"
PROFILE_PATH=""
CA_CERT_PATH=""
CLIENT_CERT_PATH=""
CLIENT_KEY_PATH=""
SKIP_TEST="false"
NO_OTEL="false"
RESET_CONFIG="false"

MODELS_CSV="gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon"
TIER_FLASH_LITE="gemini-4-hydrogen"
TIER_FLASH="gemini-4-hydrogen"
TIER_PRO="gemini-4-neon"

usage() {
  cat <<'EOF'
Usage: bash client/setup/setup_laptop_unix.sh --gateway-url <URL> [OPTIONS]
       bash client/setup/setup_laptop_unix.sh --reset

Required (unless --reset is specified):
  --gateway-url <URL>      HTTPS URL of the Antigravity Enterprise Gateway
                           (e.g. https://agy-litellm-gateway-pilot-<PROJECT_NUMBER>.asia-southeast1.run.app)

Options:
  --api-key <KEY>          Personal LiteLLM virtual API key minted from Developer Portal
                           (Testing / POC Only — required in `env` mode; omitted in `mtls` mode).
  --mode <env|mdm|mtls>    Setup mode (default: env).
                           - mtls: Production enterprise workstation setup (recommended). Installs
                                   device client cert/key (0600) + root-owned 0644 admin_settings.json
                                   with clientCertPath/clientKeyPath and zero personal API key.
                           - env : Testing / POC Only. Merges gateway+models into ~/.gemini/config/config.json
                                   (chmod 600) AND writes ~/.config/antigravity/gateway.env.
                           - mdm : Installs root-owned 0644 admin_settings.json via `sudo install`.
  --cert <path>            Workstation client certificate PEM file (required in `mtls` mode).
  --key <path>             Workstation client private key PEM file (required in `mtls` mode).
  --profile <path>         Optional shell rc file to update idempotently (e.g. ~/.zshrc or ~/.bashrc).
  --ca-cert <path>         Optional custom CA certificate PEM path to embed in `mdm`/`mtls` admin_settings.json
                           (omit for public trusted HTTPS endpoints).
  --skip-test              Skip `agy models` and live prompt connectivity verification.
  --no-otel                Skip configuring Antigravity native OTLP/HTTP client tool telemetry env vars.
  --reset                  Remove gateway/models entries from ~/.gemini/config/config.json and
                           delete ~/.config/antigravity/gateway.env.
  -h, --help               Show this help message.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --gateway-url)
      GATEWAY_URL="${2:?Missing value for --gateway-url}"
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

USER_GEMINI_DIR="${HOME}/.gemini/config"
USER_GEMINI_CONFIG="${USER_GEMINI_DIR}/config.json"
CONFIG_DIR="${HOME}/.config/antigravity"
ENV_FILE="${CONFIG_DIR}/gateway.env"

if [[ "${RESET_CONFIG}" == "true" ]]; then
  echo "==> Removing Antigravity Enterprise Gateway user configuration..."
  if [[ -f "${ENV_FILE}" ]]; then
    rm -f "${ENV_FILE}"
    echo "[OK] Deleted ${ENV_FILE}"
  fi
  if [[ -f "${USER_GEMINI_CONFIG}" ]]; then
    if command -v python3 >/dev/null 2>&1; then
      python3 - "${USER_GEMINI_CONFIG}" <<'PYEOF'
import json, os, sys
p = sys.argv[1]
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
if changed:
    with open(p, "w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=2)
        fh.write("\n")
    os.chmod(p, 0o600)
    print(f"[OK] Removed gateway/models keys from {p} (other user settings preserved).")
else:
    print(f"[OK] No gateway/models keys present in {p}.")
PYEOF
    else
      echo "[WARN] python3 not found; manually remove 'gateway' and 'models' from ${USER_GEMINI_CONFIG}." >&2
    fi
  fi
  echo "Reset complete. Restart Antigravity App / CLI to sign in normally."
  exit 0
fi

# Trim trailing slash on URL
GATEWAY_URL="${GATEWAY_URL%/}"

if [[ -z "${GATEWAY_URL}" ]]; then
  echo "ERROR: --gateway-url is required." >&2
  usage >&2
  exit 1
fi

if [[ ! "${GATEWAY_URL}" =~ ^https?:// ]]; then
  echo "ERROR: --gateway-url must start with https:// or http:// (got '${GATEWAY_URL}')." >&2
  exit 1
fi

if [[ "${MODE}" != "env" && "${MODE}" != "mdm" && "${MODE}" != "mtls" ]]; then
  echo "ERROR: --mode must be 'env', 'mdm', or 'mtls' (got '${MODE}')." >&2
  exit 1
fi

if [[ "${MODE}" == "env" && -z "${API_KEY}" ]]; then
  echo "ERROR: --api-key is required in 'env' mode." >&2
  usage >&2
  exit 1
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

# Expand leading ~ in --profile if provided unexpanded
if [[ "${PROFILE_PATH}" == "~/"* ]]; then
  PROFILE_PATH="${HOME}/${PROFILE_PATH#~/}"
elif [[ "${PROFILE_PATH}" == "~" ]]; then
  PROFILE_PATH="${HOME}"
fi

# Escape a string safely for POSIX single-quoted shell literals
sh_quote() {
  local s="$1"
  printf "'%s'" "${s//\'/\'\\\'\'}"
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

# ------------------------------------------------------------------------------
# Step 2: Configure Environment (`env`) or Managed Device (`mdm`) Mode
# ------------------------------------------------------------------------------
OS_NAME="$(uname -s)"
DEFAULT_RC="${HOME}/.bashrc"
if [[ "${OS_NAME}" == "Darwin" || "${SHELL:-}" == *"zsh" ]]; then
  DEFAULT_RC="${HOME}/.zshrc"
fi

if [[ "${MODE}" == "env" ]]; then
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
    if [[ -n "${PROFILE_PATH}" ]]; then
      append_to_profile "${PROFILE_PATH}"
    fi
    echo "Next: Launch Antigravity App, VS Code, or 'agy' CLI directly (do NOT click 'Continue with Google Cloud' or 'WIF Config')."
  else
    echo "[INFO] No --api-key provided; save your personal key in ~/.gemini/config/config.json or export AGY_LLM_GATEWAY_API_KEY='<YOUR_VIRTUAL_KEY>' before running agy."
  fi
elif [[ "${MODE}" == "mtls" ]]; then
  # Production Enterprise mTLS mode: install workstation cert/key + root-owned admin_settings.json
  OS_NAME="$(uname -s)"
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
  # Lock private key to owner/user-readable (0640 for current user's primary group or 0600 if root-only)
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

  # Cleanly remove any leftover Phase 1 personal API key so workstation uses mTLS exclusively
  if [[ -f "${ENV_FILE}" ]]; then
    rm -f "${ENV_FILE}"
    echo "[OK] Removed legacy Phase 1 ${ENV_FILE} (workstation now authenticates via mTLS certificate)."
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

if [[ "${MODE}" == "mtls" ]]; then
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
  env -u AGY_LLM_GATEWAY_URL \
    -u AGY_LLM_GATEWAY_API_KEY \
    -u AGY_LLM_GATEWAY_WIRE_PROTOCOL \
    -u AGY_LLM_GATEWAY_MODELS \
    run_with_timeout 45 agy models </dev/null >"${MODELS_OUT}" 2>&1 || {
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

  env -u AGY_LLM_GATEWAY_URL \
    -u AGY_LLM_GATEWAY_WIRE_PROTOCOL \
    -u AGY_LLM_GATEWAY_MODELS \
    -u AGY_LLM_GATEWAY_TIER_FLASH_LITE \
    -u AGY_LLM_GATEWAY_TIER_FLASH \
    -u AGY_LLM_GATEWAY_TIER_PRO \
    AGY_LLM_GATEWAY_API_KEY="${EFFECTIVE_KEY}" \
    run_with_timeout 45 agy models </dev/null >"${MODELS_OUT}" 2>&1 || {
      echo "ERROR: MDM 'agy models' failed:" >&2
      cat "${MODELS_OUT}" >&2
      exit 1
    }
  echo "[PASS] MDM agy models succeeded:"
  head -n 10 "${MODELS_OUT}" | sed 's/^/  /'

  env -u AGY_LLM_GATEWAY_URL \
    -u AGY_LLM_GATEWAY_WIRE_PROTOCOL \
    -u AGY_LLM_GATEWAY_MODELS \
    -u AGY_LLM_GATEWAY_TIER_FLASH_LITE \
    -u AGY_LLM_GATEWAY_TIER_FLASH \
    -u AGY_LLM_GATEWAY_TIER_PRO \
    AGY_LLM_GATEWAY_API_KEY="${EFFECTIVE_KEY}" \
    run_with_timeout 90 agy --model gemini-4-hydrogen -p "What is 2 + 2? Answer with only the digit 4." </dev/null >"${PROMPT_OUT}" 2>&1 || {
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
