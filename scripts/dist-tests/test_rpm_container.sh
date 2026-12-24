#!/usr/bin/env bash
# ==============================================================================
# Real RPM Container E2E Verification (Rocky Linux 9 / RHEL-compatible)
# ==============================================================================
# Verifies real `rpm -Kv`, `rpm -qpi`, `rpm -qpl`, `rpm -ivh`, binary execution,
# `preremove.sh` config backup restoration, and `rpm -e agy-connect` for both
# the zero-dep Node-built `.rpm` and the nFPM-built `.rpm`.
#
# Portability: Bash 3.2 safe (no Bash 4+ parameter case ops or GNU in-place sed).
#
# Usage:
#   bash scripts/dist-tests/test_rpm_container.sh \
#     --rpm-node /rpms/node/agy-connect-linux-amd64.rpm \
#     --rpm-nfpm /rpms/nfpm/agy-connect-linux-amd64.rpm
# ==============================================================================
set -euo pipefail

RPM_NODE=""
RPM_NFPM=""

usage() {
  cat <<'EOF'
Usage: bash scripts/dist-tests/test_rpm_container.sh [--rpm-node <path>] [--rpm-nfpm <path>]
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --rpm-node)
      RPM_NODE="${2:?Missing value for --rpm-node}"
      shift 2
      ;;
    --rpm-nfpm)
      RPM_NFPM="${2:?Missing value for --rpm-nfpm}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [ -z "${RPM_NODE}" ] && [ -z "${RPM_NFPM}" ]; then
  echo "ERROR: Provide at least one of --rpm-node or --rpm-nfpm" >&2
  usage >&2
  exit 1
fi

sha256_file() {
  local target="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${target}" | awk '{ print $1 }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${target}" | awk '{ print $1 }'
  else
    openssl dgst -sha256 "${target}" | awk '{ print $NF }'
  fi
}

verify_single_rpm() {
  local label="$1"
  local rpm_path="$2"

  echo ""
  echo "======================================================================"
  echo "==> Verifying RPM [${label}]: ${rpm_path}"
  echo "======================================================================"

  if [ ! -f "${rpm_path}" ]; then
    echo "ERROR: RPM file not found: ${rpm_path}" >&2
    exit 1
  fi

  # Ensure clean starting state
  if rpm -q agy-connect >/dev/null 2>&1; then
    rpm -e agy-connect >/dev/null 2>&1 || true
  fi
  rm -rf /root/.gemini /root/.config/antigravity

  # 1. Verify RPM header & payload digests via rpm -Kv
  echo "==> [${label}] Running rpm -Kv..."
  local kv_out=""
  local kv_rc=0
  kv_out="$(rpm -Kv "${rpm_path}" 2>&1)" || kv_rc=$?
  printf '%s\n' "${kv_out}"
  if printf '%s\n' "${kv_out}" | grep -Eq 'BAD|NOT OK|FAILED'; then
    echo "ERROR: [${label}] rpm -Kv reported corrupt digest or signature!" >&2
    exit 1
  fi
  if [ "${kv_rc}" -ne 0 ]; then
    # Only tolerate non-zero exit if package is GPG-signed with an unimported public key (NOKEY)
    if ! printf '%s\n' "${kv_out}" | grep -Fq 'NOKEY'; then
      echo "ERROR: [${label}] rpm -Kv failed unexpectedly (exit ${kv_rc})" >&2
      exit 1
    fi
  fi
  # Always strictly verify all digests with --nosignature
  rpm --nosignature -Kv "${rpm_path}"
  if ! printf '%s\n' "${kv_out}" | grep -Eq 'SHA256.*OK|digests OK'; then
    echo "ERROR: [${label}] rpm -Kv did not confirm SHA256/digests OK" >&2
    exit 1
  fi
  echo "[PASS] [${label}] rpm -Kv header & payload digests verified"

  # 2. Verify RPM metadata & payload file listing
  echo "==> [${label}] Running rpm -qpi & rpm -qpl..."
  local qpi_out=""
  local qpl_out=""
  qpi_out="$(rpm -qpi "${rpm_path}")"
  qpl_out="$(rpm -qpl "${rpm_path}")"
  printf '%s\n' "${qpi_out}"
  printf '%s\n' "${qpl_out}"

  printf '%s\n' "${qpi_out}" | grep -Eq '^Name[[:space:]]*:[[:space:]]*agy-connect$' || {
    echo "ERROR: [${label}] RPM metadata Name is not agy-connect" >&2
    exit 1
  }
  printf '%s\n' "${qpl_out}" | grep -Fxq '/usr/bin/agy-connect' || {
    echo "ERROR: [${label}] RPM file list missing /usr/bin/agy-connect" >&2
    exit 1
  }
  printf '%s\n' "${qpl_out}" | grep -Fxq '/usr/share/applications/agy-connect-url-handler.desktop' || {
    echo "ERROR: [${label}] RPM file list missing /usr/share/applications/agy-connect-url-handler.desktop" >&2
    exit 1
  }
  echo "[PASS] [${label}] rpm -qpi & rpm -qpl metadata and file paths verified"

  # 3. Real RPM install
  echo "==> [${label}] Installing via rpm -ivh..."
  rpm -ivh "${rpm_path}"
  test -x /usr/bin/agy-connect || {
    echo "ERROR: [${label}] /usr/bin/agy-connect missing or not executable after rpm -ivh" >&2
    exit 1
  }
  test -f /usr/share/applications/agy-connect-url-handler.desktop || {
    echo "ERROR: [${label}] desktop file missing after rpm -ivh" >&2
    exit 1
  }

  # 4. Execute installed binary
  local ver_out=""
  ver_out="$(/usr/bin/agy-connect version)"
  echo "[PASS] [${label}] Installed binary executed: ${ver_out}"
  printf '%s\n' "${ver_out}" | grep -Fq 'agy-connect' || {
    echo "ERROR: [${label}] Unexpected version output: ${ver_out}" >&2
    exit 1
  }

  # 5. Seed user config + pre-install backup to exercise preremove.sh during rpm -e
  mkdir -p /root/.gemini/config /root/.config/antigravity/backups
  cat > /root/.config/antigravity/backups/original-config.json <<'EOF'
{
  "theme": "dark",
  "userPreference": "preserve-across-rpm-uninstall"
}
EOF
  chmod 0600 /root/.config/antigravity/backups/original-config.json

  cat > /root/.gemini/config/config.json <<'EOF'
{
  "theme": "dark",
  "userPreference": "preserve-across-rpm-uninstall",
  "gateway": {
    "enabled": true,
    "url": "http://127.0.0.1:8787",
    "apiKey": "local-broker-managed",
    "customHeaders": {
      "X-AGY-Local-Secret": "rpm-e2e-test-secret"
    }
  }
}
EOF
  chmod 0600 /root/.gemini/config/config.json

  local orig_sha=""
  local written_sha=""
  orig_sha="$(sha256_file /root/.config/antigravity/backups/original-config.json)"
  written_sha="$(sha256_file /root/.gemini/config/config.json)"

  cat > /root/.config/antigravity/backups/metadata.json <<EOF
{
  "version": 1,
  "backedUpAt": "2026-01-01T00:00:00Z",
  "existedBefore": true,
  "originalConfigSha256": "${orig_sha}",
  "writtenConfigSha256": "${written_sha}",
  "gatewayEnvExisted": false
}
EOF
  chmod 0600 /root/.config/antigravity/backups/metadata.json

  # 6. Real RPM uninstall
  echo "==> [${label}] Uninstalling via rpm -e agy-connect..."
  HOME=/root rpm -e agy-connect

  # 7. Verify clean removal + exact pre-install config restoration via preremove.sh
  if [ -e /usr/bin/agy-connect ]; then
    echo "ERROR: [${label}] /usr/bin/agy-connect still exists after rpm -e agy-connect" >&2
    exit 1
  fi
  if [ -e /usr/share/applications/agy-connect-url-handler.desktop ]; then
    echo "ERROR: [${label}] desktop entry still exists after rpm -e agy-connect" >&2
    exit 1
  fi
  if rpm -q agy-connect >/dev/null 2>&1; then
    echo "ERROR: [${label}] agy-connect still registered in RPM DB after rpm -e" >&2
    exit 1
  fi

  if [ ! -f /root/.gemini/config/config.json ]; then
    echo "ERROR: [${label}] /root/.gemini/config/config.json missing after preremove.sh restore" >&2
    exit 1
  fi
  local restored_sha=""
  restored_sha="$(sha256_file /root/.gemini/config/config.json)"
  if [ "${restored_sha}" != "${orig_sha}" ]; then
    echo "ERROR: [${label}] Restored config.json SHA-256 mismatch!" >&2
    echo "  Expected: ${orig_sha}" >&2
    echo "  Actual:   ${restored_sha}" >&2
    cat /root/.gemini/config/config.json >&2
    exit 1
  fi
  echo "[PASS] [${label}] Clean rpm -e removal & exact pre-install config.json restoration verified (${restored_sha})"

  rm -rf /root/.gemini /root/.config/antigravity
}

if [ -n "${RPM_NODE}" ]; then
  verify_single_rpm "build_linux_pkgs.mjs" "${RPM_NODE}"
fi

if [ -n "${RPM_NFPM}" ]; then
  verify_single_rpm "nfpm" "${RPM_NFPM}"
fi

echo ""
echo "[ALL PASS] Real RPM container verification succeeded."
