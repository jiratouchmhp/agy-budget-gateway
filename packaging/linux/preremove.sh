#!/bin/sh
# Pre-remove maintainer script for agy-connect (.deb / .rpm)
# POSIX / Bash 3.2 safe. Cleanly stops any active user loopback proxy on removal.
set -e

ACTION="${1:-}"
case "${ACTION}" in
  upgrade|failed-upgrade|deconfigure|1)
    # Package upgrade in progress; keep user service state intact.
    exit 0
    ;;
esac

# Stop active user systemd service for the invoking user if present.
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

# Best-effort stop for any standalone agy-connect serve daemon before binary removal.
if command -v pkill >/dev/null 2>&1; then
  pkill -TERM -f '/usr/bin/agy-connect serve' >/dev/null 2>&1 || true
fi

exit 0
