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

run_as_user_env() {
  rau_user="$1"
  rau_home="$2"
  rau_xdg="$3"
  rau_dbus="$4"
  shift 4
  if command -v runuser >/dev/null 2>&1; then
    if [ -n "${rau_xdg}" ] && [ -n "${rau_dbus}" ]; then
      runuser -u "${rau_user}" -- env "HOME=${rau_home}" "XDG_RUNTIME_DIR=${rau_xdg}" "DBUS_SESSION_BUS_ADDRESS=${rau_dbus}" "$@" >/dev/null 2>&1 || true
    elif [ -n "${rau_xdg}" ]; then
      runuser -u "${rau_user}" -- env "HOME=${rau_home}" "XDG_RUNTIME_DIR=${rau_xdg}" "$@" >/dev/null 2>&1 || true
    else
      runuser -u "${rau_user}" -- env "HOME=${rau_home}" "$@" >/dev/null 2>&1 || true
    fi
  else
    su -s /bin/sh -c '
      h="$1"; x="$2"; d="$3"; shift 3
      export HOME="$h"
      [ -n "$x" ] && export XDG_RUNTIME_DIR="$x"
      [ -n "$d" ] && export DBUS_SESSION_BUS_ADDRESS="$d"
      exec "$@"
    ' "${rau_user}" -- _ "${rau_home}" "${rau_xdg}" "${rau_dbus}" "$@" >/dev/null 2>&1 || true
  fi
}

revert_user_account() {
  target_user="$1"
  target_home="$2"
  [ -n "${target_user}" ] && [ -n "${target_home}" ] || return 0
  has_enrolled_config "${target_home}" || return 0
  target_uid="$(id -u "${target_user}" 2>/dev/null || true)"
  xdg_dir=""
  dbus_addr=""
  if [ -n "${target_uid}" ] && [ -d "/run/user/${target_uid}" ]; then
    xdg_dir="/run/user/${target_uid}"
    if [ -S "/run/user/${target_uid}/bus" ]; then
      dbus_addr="unix:path=/run/user/${target_uid}/bus"
    fi
  fi
  if [ -n "${AGY_BIN}" ]; then
    run_as_user_env "${target_user}" "${target_home}" "${xdg_dir}" "${dbus_addr}" "${AGY_BIN}" revert --yes
  fi
  if command -v systemctl >/dev/null 2>&1 && [ -n "${xdg_dir}" ]; then
    run_as_user_env "${target_user}" "${target_home}" "${xdg_dir}" "${dbus_addr}" systemctl --user disable --now agy-connect.service
  fi
}

AGY_BIN=""
if [ -x /usr/bin/agy-connect ]; then
  AGY_BIN="/usr/bin/agy-connect"
elif command -v agy-connect >/dev/null 2>&1; then
  AGY_BIN="$(command -v agy-connect)"
fi

# 1. Cleanly revert Antigravity config, Keychain credentials, device enrollment,
#    and user systemd service for all enrolled users before removing the binary.
if [ "$(id -u)" -eq 0 ]; then
  REVERTED_USERS=":"
  if [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER}" != "root" ]; then
    TARGET_HOME="$(resolve_user_home "${SUDO_USER}")"
    revert_user_account "${SUDO_USER}" "${TARGET_HOME}"
    REVERTED_USERS="${REVERTED_USERS}${SUDO_USER}:"
  fi
  # Also revert any other enrolled real user homes under /home/* (multi-user or unattended MDM removal).
  for user_home in /home/*; do
    [ -d "${user_home}" ] && [ ! -L "${user_home}" ] || continue
    if has_enrolled_config "${user_home}"; then
      target_user="$(resolve_home_owner "${user_home}")"
      if [ -n "${target_user}" ] && [ "${target_user}" != "root" ] && [ "${target_user}" != "UNKNOWN" ] && id "${target_user}" >/dev/null 2>&1; then
        case "${REVERTED_USERS}" in
          *":${target_user}:"*) continue ;;
        esac
        revert_user_account "${target_user}" "${user_home}"
        REVERTED_USERS="${REVERTED_USERS}${target_user}:"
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
