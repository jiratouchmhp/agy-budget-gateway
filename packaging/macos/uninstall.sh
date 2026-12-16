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

if [ -n "${AGY_BIN}" ]; then
  echo "==> Running agy-connect revert --yes..."
  if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER}" != "root" ]; then
    sudo -u "${SUDO_USER}" "${AGY_BIN}" revert --yes || true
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
