#!/usr/bin/env bash
# ==============================================================================
# Antigravity Enterprise Budget Gateway — macOS & Linux Laptop Onboarding Script
# ==============================================================================
# Configures a developer laptop (macOS or Linux) to route `agy` CLI and
# Antigravity IDE clients directly to the Cloud Run LiteLLM Enterprise Gateway:
#   - `env` mode (default): Writes owner-only (`chmod 600`) config at
#     `~/.config/antigravity/gateway.env` and optionally adds a `source` line
#     to your shell profile (`~/.zshrc` / `~/.bashrc`).
#   - `mdm` mode: Installs root-owned `0644` `admin_settings.json` using
#     `sudo install -m 0644` (never `cp`) to:
#       - macOS: `/Library/Application Support/Antigravity/admin_settings.json`
#       - Linux: `/etc/antigravity/admin_settings.json`
#     Omits `caCertPath` for public HTTPS endpoints unless `--ca-cert` is passed.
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
SKIP_TEST="false"

MODELS_CSV="gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon"
TIER_FLASH_LITE="gemini-4-hydrogen"
TIER_FLASH="gemini-4-hydrogen"
TIER_PRO="gemini-4-neon"

usage() {
  cat <<'EOF'
Usage: bash client/setup/setup_laptop_unix.sh --gateway-url <URL> [OPTIONS]

Required:
  --gateway-url <URL>      HTTPS URL of the Antigravity Enterprise Gateway
                           (e.g. https://agy-litellm-gateway-pilot-<PROJECT_NUMBER>.asia-southeast1.run.app)

Options:
  --api-key <KEY>          Personal LiteLLM virtual API key minted from Developer Portal
                           (required in `env` mode; optional in `mdm` mode for per-user key file & test).
  --mode <env|mdm>         Setup mode (default: env).
                           - env : Writes ~/.config/antigravity/gateway.env (chmod 600).
                           - mdm : Installs root-owned 0644 admin_settings.json via `sudo install`.
  --profile <path>         Optional shell rc file to update idempotently (e.g. ~/.zshrc or ~/.bashrc).
  --ca-cert <path>         Optional custom CA certificate path to embed in `mdm` admin_settings.json
                           (omit for public Cloud Run *.run.app HTTPS endpoints).
  --skip-test              Skip `agy models` and live prompt connectivity verification.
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
    --skip-test)
      SKIP_TEST="true"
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

if [[ "${MODE}" != "env" && "${MODE}" != "mdm" ]]; then
  echo "ERROR: --mode must be 'env' or 'mdm' (got '${MODE}')." >&2
  exit 1
fi

if [[ "${MODE}" == "env" && -z "${API_KEY}" ]]; then
  echo "ERROR: --api-key is required in 'env' mode." >&2
  usage >&2
  exit 1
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
CONFIG_DIR="${HOME}/.config/antigravity"
ENV_FILE="${CONFIG_DIR}/gateway.env"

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

# ------------------------------------------------------------------------------
# Step 2: Configure Environment (`env`) or Managed Device (`mdm`) Mode
# ------------------------------------------------------------------------------
OS_NAME="$(uname -s)"
DEFAULT_RC="${HOME}/.bashrc"
if [[ "${OS_NAME}" == "Darwin" || "${SHELL:-}" == *"zsh" ]]; then
  DEFAULT_RC="${HOME}/.zshrc"
fi

if [[ "${MODE}" == "env" ]]; then
  echo "==> Writing owner-only gateway environment config (${ENV_FILE}, chmod 600)..."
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
  )
  chmod 0600 "${ENV_FILE}"
  echo "[OK] Saved ${ENV_FILE} (mode 600; personal API key protected)."

  if [[ -n "${PROFILE_PATH}" ]]; then
    append_to_profile "${PROFILE_PATH}"
  fi

  echo ""
  echo "Activate in your current terminal:"
  echo "  source ~/.config/antigravity/gateway.env"
  if [[ -z "${PROFILE_PATH}" ]]; then
    echo ""
    echo "To persist across new terminals, re-run with --profile ${DEFAULT_RC} or add:"
    echo "  echo '[ -f \"\$HOME/.config/antigravity/gateway.env\" ] && source \"\$HOME/.config/antigravity/gateway.env\"' >> ${DEFAULT_RC}"
  fi
else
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
    mkdir -p -m 0700 "${CONFIG_DIR}"
    chmod 0700 "${CONFIG_DIR}"
    (
      umask 077
      cat <<EOF >"${ENV_FILE}"
# Antigravity Enterprise Budget Gateway — Personal Virtual API Key (MDM Mode)
# Gateway URL & model catalog are governed by ${MDM_PATH}.
export AGY_LLM_GATEWAY_API_KEY=$(sh_quote "${API_KEY}")
EOF
    )
    chmod 0600 "${ENV_FILE}"
    echo "[OK] Saved personal API key separately in ${ENV_FILE} (chmod 600, never stored in world-readable admin_settings.json)."
    if [[ -n "${PROFILE_PATH}" ]]; then
      append_to_profile "${PROFILE_PATH}"
    fi
    echo "Activate key in your current terminal:"
    echo "  source ~/.config/antigravity/gateway.env"
  else
    echo "[INFO] No --api-key provided; export AGY_LLM_GATEWAY_API_KEY='<YOUR_VIRTUAL_KEY>' before running agy."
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

if [[ "${MODE}" == "env" ]]; then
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
echo "Setup complete! Your laptop is connected to ${GATEWAY_URL}."
