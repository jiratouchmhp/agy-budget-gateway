#!/usr/bin/env bash
# Antigravity Connect clean uninstaller for macOS
# Bash 3.2 portable. Reverts user Antigravity config, clears Keychain, removes LaunchAgent & app bundle.
set -euo pipefail

APP_PATH="/Applications/AgyConnect.app"
BIN_PATH="${APP_PATH}/Contents/MacOS/agy-connect"
CLI_LINK="/usr/local/bin/agy-connect"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

AGY_BIN=""
if [ -x "${CLI_LINK}" ]; then
  AGY_BIN="${CLI_LINK}"
elif [ -x "${BIN_PATH}" ]; then
  AGY_BIN="${BIN_PATH}"
elif command -v agy-connect >/dev/null 2>&1; then
  AGY_BIN="$(command -v agy-connect)"
fi

has_enrolled_config() {
  user_home="$1"
  [ -n "${user_home}" ] && [ -d "${user_home}" ] && [ ! -L "${user_home}" ] || return 1
  if [ -f "${user_home}/.config/antigravity/gateway.env" ] ||
     [ -f "${user_home}/.config/antigravity/credentials.enc" ] ||
     [ -f "${user_home}/.config/antigravity/backups/metadata.json" ] ||
     [ -f "${user_home}/.config/antigravity/backups/original-config.json" ]; then
    return 0
  fi
  if [ -f "${user_home}/.gemini/config/config.json" ] &&
     grep -Eq 'local-broker-managed|X-AGY-Local-Secret' "${user_home}/.gemini/config/config.json" 2>/dev/null; then
    return 0
  fi
  return 1
}

run_revert_as_user() {
  local target_user="$1"
  local user_home="${2:-}"
  local target_uid=""
  target_uid="$(id -u "${target_user}" 2>/dev/null || true)"
  if [ -n "${user_home}" ]; then
    if [ -n "${target_uid}" ] && command -v launchctl >/dev/null 2>&1; then
      launchctl asuser "${target_uid}" sudo -Hu "${target_user}" env HOME="${user_home}" "${AGY_BIN}" revert --yes && return 0 || true
    fi
    sudo -Hu "${target_user}" env HOME="${user_home}" "${AGY_BIN}" revert --yes || true
  else
    if [ -n "${target_uid}" ] && command -v launchctl >/dev/null 2>&1; then
      launchctl asuser "${target_uid}" sudo -Hu "${target_user}" "${AGY_BIN}" revert --yes && return 0 || true
    fi
    sudo -Hu "${target_user}" "${AGY_BIN}" revert --yes || true
  fi
}

if [ -n "${AGY_BIN}" ]; then
  echo "==> Running agy-connect revert --yes..."
  if [ "$(id -u)" -eq 0 ]; then
    REVERTED_SUDO_USER=""
    if [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER}" != "root" ]; then
      run_revert_as_user "${SUDO_USER}"
      REVERTED_SUDO_USER="${SUDO_USER}"
    fi
    # Safely revert all other enrolled real user homes under /Users/*
    for user_home in /Users/*; do
      [ -d "${user_home}" ] && [ ! -L "${user_home}" ] || continue
      base_name="$(basename "${user_home}")"
      case "${base_name}" in
        Shared|Guest|.localized)
          continue
          ;;
      esac
      if has_enrolled_config "${user_home}"; then
        target_user="$(stat -f '%Su' "${user_home}" 2>/dev/null || printf '%s' "${base_name}")"
        if [ -n "${target_user}" ] && [ "${target_user}" != "root" ] && [ "${target_user}" != "${REVERTED_SUDO_USER}" ] && id "${target_user}" >/dev/null 2>&1; then
          echo "==> Reverting Antigravity config for user ${target_user} (${user_home})..."
          run_revert_as_user "${target_user}" "${user_home}"
        fi
      fi
    done
    if [ -z "${REVERTED_SUDO_USER}" ] && [ -n "${HOME:-}" ] && has_enrolled_config "${HOME}"; then
      "${AGY_BIN}" revert --yes || true
    fi
  else
    "${AGY_BIN}" revert --yes || true
  fi
fi

if [ -x "${LSREGISTER}" ] && [ -d "${APP_PATH}" ]; then
  "${LSREGISTER}" -u "${APP_PATH}" >/dev/null 2>&1 || true
fi

if [ -L "${CLI_LINK}" ] || [ -f "${CLI_LINK}" ]; then
  rm -f "${CLI_LINK}"
  echo "[OK] Removed ${CLI_LINK}"
fi

if [ -d "${APP_PATH}" ]; then
  rm -rf "${APP_PATH}"
  echo "[OK] Removed ${APP_PATH}"
fi

if command -v pkgutil >/dev/null 2>&1; then
  pkgutil --forget com.antigravity.connect.pkg >/dev/null 2>&1 || true
fi

UNINSTALL_SCRIPT="/Library/Application Support/Antigravity/uninstall-agy-connect.sh"
if [ -f "${UNINSTALL_SCRIPT}" ]; then
  rm -f "${UNINSTALL_SCRIPT}" || true
  rmdir "/Library/Application Support/Antigravity" 2>/dev/null || true
fi

echo "[OK] Antigravity Connect uninstalled cleanly."
