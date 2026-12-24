#!/bin/sh
# Pre-remove maintainer script for agy-connect (.deb / .rpm)
# POSIX / Bash 3.2 safe. Cleanly reverts enrolled Antigravity config and stops
# any active user loopback proxy on package removal.
set -e

ACTION="${1:-}"
case "${ACTION}" in
  upgrade|failed-upgrade|deconfigure|1)
    # Package upgrade in progress; keep user service state intact.
    exit 0
    ;;
esac

resolve_user_home() {
  target_user="$1"
  home_dir=""
  if command -v getent >/dev/null 2>&1; then
    home_dir="$(getent passwd "${target_user}" 2>/dev/null | cut -d: -f6 || true)"
  fi
  if [ -z "${home_dir}" ] && [ -r /etc/passwd ]; then
    home_dir="$(awk -F: -v u="${target_user}" '$1 == u { print $6; exit }' /etc/passwd 2>/dev/null || true)"
  fi
  printf '%s' "${home_dir}"
}

has_enrolled_config() {
  user_home="$1"
  [ -n "${user_home}" ] && [ -d "${user_home}" ] || return 1
  if [ -f "${user_home}/.config/antigravity/gateway.env" ] ||
     [ -f "${user_home}/.config/antigravity/credentials.enc" ] ||
     [ -f "${user_home}/.config/antigravity/backups/metadata.json" ]; then
    return 0
  fi
  if [ -f "${user_home}/.gemini/config/config.json" ] &&
     grep -Eq 'local-broker-managed|X-AGY-Local-Secret' "${user_home}/.gemini/config/config.json" 2>/dev/null; then
    return 0
  fi
  return 1
}

AGY_BIN=""
if [ -x /usr/bin/agy-connect ]; then
  AGY_BIN="/usr/bin/agy-connect"
elif command -v agy-connect >/dev/null 2>&1; then
  AGY_BIN="$(command -v agy-connect)"
fi

# 1. Cleanly revert Antigravity config, Keychain credentials, and device enrollment
#    for the invoking user before stopping services and removing the binary.
if [ -n "${AGY_BIN}" ]; then
  if [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER}" != "root" ]; then
    TARGET_UID="$(id -u "${SUDO_USER}" 2>/dev/null || true)"
    TARGET_HOME="$(resolve_user_home "${SUDO_USER}")"
    if has_enrolled_config "${TARGET_HOME}"; then
      RUNTIME_EXPORTS=""
      if [ -n "${TARGET_UID}" ] && [ -d "/run/user/${TARGET_UID}" ]; then
        RUNTIME_EXPORTS="XDG_RUNTIME_DIR=/run/user/${TARGET_UID}"
        if [ -S "/run/user/${TARGET_UID}/bus" ]; then
          RUNTIME_EXPORTS="${RUNTIME_EXPORTS} DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${TARGET_UID}/bus"
        fi
      fi
      su -s /bin/sh "${SUDO_USER}" -c \
        "HOME=\"${TARGET_HOME}\" ${RUNTIME_EXPORTS} \"${AGY_BIN}\" revert --yes" \
        >/dev/null 2>&1 || true
    fi
  else
    CURRENT_HOME="${HOME:-}"
    if [ -z "${CURRENT_HOME}" ]; then
      CURRENT_USER="$(id -un 2>/dev/null || true)"
      if [ -n "${CURRENT_USER}" ]; then
        CURRENT_HOME="$(resolve_user_home "${CURRENT_USER}")"
      fi
    fi
    if has_enrolled_config "${CURRENT_HOME}"; then
      HOME="${CURRENT_HOME}" "${AGY_BIN}" revert --yes >/dev/null 2>&1 || true
    fi
  fi
fi

# 2. Stop active user systemd service for the invoking user if still present.
if command -v systemctl >/dev/null 2>&1; then
  if [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER}" != "root" ]; then
    TARGET_UID="$(id -u "${SUDO_USER}" 2>/dev/null || true)"
    if [ -n "${TARGET_UID}" ] && [ -d "/run/user/${TARGET_UID}" ]; then
      su -s /bin/sh "${SUDO_USER}" -c \
        "XDG_RUNTIME_DIR=/run/user/${TARGET_UID} systemctl --user disable --now agy-connect.service" \
        >/dev/null 2>&1 || true
    fi
  elif [ "$(id -u)" -ne 0 ]; then
    systemctl --user disable --now agy-connect.service >/dev/null 2>&1 || true
  fi
fi

# 3. Best-effort stop for any standalone agy-connect serve daemon before binary removal.
if command -v pkill >/dev/null 2>&1; then
  pkill -TERM -f 'agy-connect[[:space:]]+serve' >/dev/null 2>&1 || true
fi

exit 0
