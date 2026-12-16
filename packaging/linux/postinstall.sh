#!/bin/sh
# Post-install maintainer script for agy-connect (.deb / .rpm)
# POSIX / Bash 3.2 safe.
set -e

if command -v update-desktop-database >/dev/null 2>&1; then
  if [ -d /usr/share/applications ]; then
    update-desktop-database -q /usr/share/applications 2>/dev/null || true
  fi
fi

exit 0
