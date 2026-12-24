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

resolve_home_owner() {
  user_home="$1"
  owner=""
  if command -v stat >/dev/null 2>&1; then
    owner="$(stat -c '%U' "${user_home}" 2>/dev/null || true)"
  fi
  if [ -z "${owner}" ] && [ -r /etc/passwd ]; then
    owner="$(awk -F: -v h="${user_home}" '$6 == h { print $1; exit }' /etc/passwd 2>/dev/null || true)"
  fi
  printf '%s' "${owner}"
}

revert_user_account() {
  target_user="$1"
  target_home="$2"
  [ -n "${target_user}" ] && [ -n "${target_home}" ] || return 0
  has_enrolled_config "${target_home}" || return 0
  target_uid="$(id -u "${target_user}" 2>/dev/null || true)"
  runtime_exports=""
  if [ -n "${target_uid}" ] && [ -d "/run/user/${target_uid}" ]; then
    runtime_exports="XDG_RUNTIME_DIR=/run/user/${target_uid}"
    if [ -S "/run/user/${target_uid}/bus" ]; then
      runtime_exports="${runtime_exports} DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${target_uid}/bus"
    fi
  fi
  if [ -n "${AGY_BIN}" ]; then
    su -s /bin/sh "${target_user}" -c \
      "HOME=\"${target_home}\" ${runtime_exports} \"${AGY_BIN}\" revert --yes" \
      >/dev/null 2>&1 || true
  fi
  if command -v systemctl >/dev/null 2>&1 && [ -n "${target_uid}" ] && [ -d "/run/user/${target_uid}" ]; then
    su -s /bin/sh "${target_user}" -c \
      "XDG_RUNTIME_DIR=/run/user/${target_uid} systemctl --user disable --now agy-connect.service" \
      >/dev/null 2>&1 || true
  fi
}

AGY_BIN=""
if [ -x /usr/bin/agy-connect ]; then
  AGY_BIN="/usr/bin/agy-connect"
elif command -v agy-connect >/dev/null 2>&1; then
  AGY_BIN="$(command -v agy-connect)"
fi

# 1. Cleanly revert Antigravity config, Keychain credentials, device enrollment,
#    and user systemd service before removing the binary.
if [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER}" != "root" ]; then
  TARGET_HOME="$(resolve_user_home "${SUDO_USER}")"
  revert_user_account "${SUDO_USER}" "${TARGET_HOME}"
elif [ "$(id -u)" -eq 0 ]; then
  # Unattended root package removal (e.g. apt/dnf/Ansible/MDM without SUDO_USER):
  # safely revert real user homes under /home/* that contain enrolled Antigravity configs.
  for user_home in /home/*; do
    [ -d "${user_home}" ] && [ ! -L "${user_home}" ] || continue
    if has_enrolled_config "${user_home}"; then
      target_user="$(resolve_home_owner "${user_home}")"
      if [ -n "${target_user}" ] && [ "${target_user}" != "root" ] && [ "${target_user}" != "UNKNOWN" ] && id "${target_user}" >/dev/null 2>&1; then
        revert_user_account "${target_user}" "${user_home}"
      fi
    fi
  done
  CURRENT_HOME="${HOME:-/root}"
  if [ -n "${AGY_BIN}" ] && has_enrolled_config "${CURRENT_HOME}"; then
    HOME="${CURRENT_HOME}" "${AGY_BIN}" revert --yes >/dev/null 2>&1 || true
  fi
else
  CURRENT_HOME="${HOME:-}"
  if [ -z "${CURRENT_HOME}" ]; then
    CURRENT_USER="$(id -un 2>/dev/null || true)"
    if [ -n "${CURRENT_USER}" ]; then
      CURRENT_HOME="$(resolve_user_home "${CURRENT_USER}")"
    fi
  fi
  if [ -n "${AGY_BIN}" ] && has_enrolled_config "${CURRENT_HOME}"; then
    HOME="${CURRENT_HOME}" "${AGY_BIN}" revert --yes >/dev/null 2>&1 || true
  fi
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user disable --now agy-connect.service >/dev/null 2>&1 || true
  fi
fi

# 2. Best-effort stop for any standalone agy-connect serve daemon before binary removal.
if command -v pkill >/dev/null 2>&1; then
  pkill -TERM -f 'agy-connect[[:space:]]+serve' >/dev/null 2>&1 || true
fi

exit 0
