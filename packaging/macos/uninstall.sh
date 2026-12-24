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

if [ -n "${AGY_BIN}" ]; then
  echo "==> Running agy-connect revert --yes..."
  if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER}" != "root" ]; then
    sudo -u "${SUDO_USER}" "${AGY_BIN}" revert --yes || true
  elif [ "$(id -u)" -eq 0 ]; then
    # Unattended root/MDM uninstall without SUDO_USER: safely revert real user homes under /Users/*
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
        if [ -n "${target_user}" ] && [ "${target_user}" != "root" ] && id "${target_user}" >/dev/null 2>&1; then
          echo "==> Reverting Antigravity config for user ${target_user} (${user_home})..."
          sudo -u "${target_user}" env HOME="${user_home}" "${AGY_BIN}" revert --yes || true
        fi
      fi
    done
    if [ -n "${HOME:-}" ] && has_enrolled_config "${HOME}"; then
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
