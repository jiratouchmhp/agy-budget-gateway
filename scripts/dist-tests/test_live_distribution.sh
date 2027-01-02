#!/usr/bin/env bash
# ==============================================================================
# Live Distribution Smoke & Integrity Verifier
# ==============================================================================
# Verifies a live deployed Gateway (and optional Control Plane):
#   1. Fetches `/agy-broker/setup/manifest` and `/agy-broker/setup/checksums.txt`.
#   2. Downloads every `available: true` artifact hosted on the gateway (or
#      HEAD-checks external release URLs following redirects), verifying SHA-256
#      against live `checksums.txt` and manifest metadata.
#   3. Runs `dpkg-deb -I` on any live `.deb` artifact and validates VSIX zip
#      integrity on any live `.vsix` artifact.
#   4. Confirms `/agy-broker/setup/install.sh` returns HTTP 403 when
#      `channels.pipeToShell` is `false`.
#   5. When `--control-plane-url` is provided, fetches all 9 server-generated
#      `/api/v1/ops/mdm-bundle/{macos,windows,linux}?mode={broker,mtls,direct_paygo}`
#      bundles and validates JSON, broker-mode absence of `customHeaders`,
#      `ProgramFiles` path + `*S-1-5-32-545:(RX)` on Windows, and gateway relay URLs.
#
# Portability: Bash 3.2 safe (no Bash 4+ parameter case ops or GNU in-place sed).
#
# Usage:
#   bash scripts/dist-tests/test_live_distribution.sh \
#     --gateway-url "https://agy-gateway.example.com" \
#     [--control-plane-url "https://ai-portal.example.com"] \
#     [--auth-header "Cookie: agy_session=..."]
# ==============================================================================
set -euo pipefail

GATEWAY_URL=""
CONTROL_PLANE_URL=""
AUTH_HEADER=""

usage() {
  cat <<'EOF'
Usage: bash scripts/dist-tests/test_live_distribution.sh --gateway-url <URL> [OPTIONS]

Required:
  --gateway-url <URL>        Live Gateway base URL (e.g. https://agy-gateway.example.com)

Optional:
  --control-plane-url <URL>  Live Control Plane base URL for checking all 9 MDM bundles
  --auth-header <HEADER>     Optional HTTP header for Control Plane auth
                             (e.g. "Cookie: agy_session=..." or "Authorization: Bearer ...")
  -h, --help                 Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --gateway-url)
      GATEWAY_URL="${2:?Missing value for --gateway-url}"
      shift 2
      ;;
    --control-plane-url)
      CONTROL_PLANE_URL="${2:?Missing value for --control-plane-url}"
      shift 2
      ;;
    --auth-header)
      AUTH_HEADER="${2:?Missing value for --auth-header}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

GATEWAY_URL="${GATEWAY_URL%/}"
CONTROL_PLANE_URL="${CONTROL_PLANE_URL%/}"

if [ -z "${GATEWAY_URL}" ]; then
  echo "ERROR: --gateway-url is required." >&2
  usage >&2
  exit 1
fi

command -v curl >/dev/null 2>&1 || { echo "ERROR: curl is required." >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "ERROR: python3 is required." >&2; exit 1; }

WORK_DIR="$(mktemp -d /tmp/agy-live-dist-XXXXXX)"
cleanup() {
  rm -rf "${WORK_DIR}"
}
trap cleanup EXIT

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

MANIFEST_FILE="${WORK_DIR}/manifest.json"
CHECKSUMS_FILE="${WORK_DIR}/checksums.txt"

echo "==> 1. Fetching live manifest: ${GATEWAY_URL}/agy-broker/setup/manifest"
curl -fsSL --max-time 30 "${GATEWAY_URL}/agy-broker/setup/manifest" -o "${MANIFEST_FILE}"

echo "==> 2. Fetching live checksums: ${GATEWAY_URL}/agy-broker/setup/checksums.txt"
HAS_CHECKSUMS="true"
if ! curl -fsSL --max-time 30 "${GATEWAY_URL}/agy-broker/setup/checksums.txt" -o "${CHECKSUMS_FILE}"; then
  echo "[WARN] checksums.txt returned non-200; checking if any artifacts are available in manifest..." >&2
  HAS_CHECKSUMS="false"
  : > "${CHECKSUMS_FILE}"
fi

# Extract available artifacts and policy flags into TSV via python3
ARTIFACTS_TSV="${WORK_DIR}/artifacts.tsv"
PIPE_TO_SHELL="$(python3 - "${MANIFEST_FILE}" "${ARTIFACTS_TSV}" "${GATEWAY_URL}" <<'PYEOF'
import json
import sys
from urllib.parse import urlparse

manifest_path, out_tsv, gw_url = sys.argv[1:4]
with open(manifest_path, "r", encoding="utf-8") as fh:
    manifest = json.load(fh)

assert isinstance(manifest.get("artifacts"), list), "manifest.artifacts must be a list"
channels = manifest.get("channels") or {}
gw_host = (urlparse(gw_url).netloc or "").lower()

rows = []
for art in manifest["artifacts"]:
    if not art.get("available"):
        continue
    art_id = str(art.get("id") or "")
    kind = str(art.get("kind") or "")
    filename = str(art.get("filename") or "")
    url = str(art.get("downloadUrl") or "")
    sha = str(art.get("sha256") or "").lower()
    url_host = (urlparse(url).netloc or "").lower()
    is_external = "true" if (url_host and gw_host and url_host != gw_host) else "false"
    rows.append("|".join([art_id, kind, filename, url, sha, is_external]))

with open(out_tsv, "w", encoding="utf-8") as fh:
    for r in rows:
        fh.write(r + "\n")

print("true" if channels.get("pipeToShell") else "false")
PYEOF
)"

echo "[PASS] Parsed manifest (pipeToShell=${PIPE_TO_SHELL})"

# 3. Verify every available: true artifact
AVAILABLE_COUNT=0
while IFS='|' read -r ART_ID ART_KIND ART_FILE ART_URL ART_SHA IS_EXTERNAL; do
  [ -n "${ART_ID}" ] || continue
  AVAILABLE_COUNT=$((AVAILABLE_COUNT + 1))

  EXPECTED_SUM=""
  if [ "${HAS_CHECKSUMS}" = "true" ]; then
    EXPECTED_SUM="$(awk -v f="${ART_FILE}" '
      {
        h = tolower($1)
        name = $2
        sub(/^\*/, "", name)
        if (h ~ /^[0-9a-f]{64}$/ && name == f) {
          print h
          exit
        }
      }
    ' "${CHECKSUMS_FILE}")"
  fi

  if [ "${IS_EXTERNAL}" = "true" ]; then
    echo "==> HEAD-checking external artifact [${ART_ID}]: ${ART_URL}"
    HEAD_CODE="$(curl -sSL -o /dev/null -w '%{http_code}' --max-time 30 -I "${ART_URL}" || true)"
    if [ "${HEAD_CODE}" = "405" ] || [ "${HEAD_CODE}" = "403" ]; then
      # Some object stores reject HEAD; fall back to 1-byte ranged GET following redirects
      HEAD_CODE="$(curl -sSL -r 0-0 -o /dev/null -w '%{http_code}' --max-time 30 "${ART_URL}" || true)"
    fi
    if [ "${HEAD_CODE}" != "200" ] && [ "${HEAD_CODE}" != "206" ]; then
      echo "ERROR: External artifact ${ART_ID} (${ART_URL}) returned HTTP ${HEAD_CODE}" >&2
      exit 1
    fi
    echo "[PASS] External artifact reachable (HTTP ${HEAD_CODE}): ${ART_ID}"
    continue
  fi

  OUT_PATH="${WORK_DIR}/dl-${ART_FILE}"
  echo "==> Downloading & verifying [${ART_ID}] (${ART_FILE}) from ${ART_URL}..."
  curl -fsSL --max-time 120 "${ART_URL}" -o "${OUT_PATH}"

  ACTUAL_SHA="$(sha256_file "${OUT_PATH}" | tr '[:upper:]' '[:lower:]')"
  if [ -n "${ART_SHA}" ] && [ "${ACTUAL_SHA}" != "${ART_SHA}" ]; then
    echo "ERROR: Manifest SHA-256 mismatch for ${ART_FILE} (expected ${ART_SHA}, got ${ACTUAL_SHA})" >&2
    exit 1
  fi
  if [ -n "${EXPECTED_SUM}" ] && [ "${ACTUAL_SHA}" != "${EXPECTED_SUM}" ]; then
    echo "ERROR: checksums.txt SHA-256 mismatch for ${ART_FILE} (expected ${EXPECTED_SUM}, got ${ACTUAL_SHA})" >&2
    exit 1
  fi
  if [ "${HAS_CHECKSUMS}" = "true" ] && [ -z "${EXPECTED_SUM}" ]; then
    echo "ERROR: Artifact ${ART_FILE} is available=true in manifest but missing from checksums.txt" >&2
    exit 1
  fi
  echo "[PASS] Verified SHA-256 for ${ART_FILE} (${ACTUAL_SHA})"

  case "${ART_FILE}" in
    *.deb)
      if command -v dpkg-deb >/dev/null 2>&1; then
        dpkg-deb -I "${OUT_PATH}" >/dev/null
        DEB_LIST="$(dpkg-deb -c "${OUT_PATH}")"
        printf '%s\n' "${DEB_LIST}" | grep -Fq './usr/bin/agy-connect' || {
          echo "ERROR: Live .deb ${ART_FILE} missing ./usr/bin/agy-connect" >&2
          exit 1
        }
        echo "[PASS] Verified live .deb package integrity via dpkg-deb -I/-c: ${ART_FILE}"
      else
        echo "[INFO] dpkg-deb not installed locally; skipping dpkg-deb -I for ${ART_FILE}"
      fi
      ;;
    *.vsix)
      python3 - "${OUT_PATH}" <<'PYEOF'
import sys, zipfile
p = sys.argv[1]
with zipfile.ZipFile(p, "r") as zf:
    corrupt = zf.testzip()
    assert corrupt is None, f"Corrupt VSIX ZIP entry: {corrupt}"
    names = set(zf.namelist())
    required = {
        "[Content_Types].xml",
        "extension.vsixmanifest",
        "extension/package.json",
        "extension/src/extension.js",
        "extension/src/uninstallHook.js",
    }
    missing = required - names
    assert not missing, f"Live VSIX missing required entries: {sorted(missing)}"
print(f"[PASS] Verified live VSIX archive integrity ({len(names)} entries): {p}")
PYEOF
      ;;
  esac
done < "${ARTIFACTS_TSV}"

if [ "${AVAILABLE_COUNT}" -eq 0 ]; then
  echo "ERROR: Live manifest reported 0 available artifacts!" >&2
  exit 1
fi
echo "[PASS] Verified ${AVAILABLE_COUNT} available live artifacts."

# 4. Verify pipe-to-shell policy enforcement
echo "==> 4. Verifying /agy-broker/setup/install.sh policy (pipeToShell=${PIPE_TO_SHELL})..."
INSTALL_SH_CODE="$(curl -sSL -o "${WORK_DIR}/install.sh" -w '%{http_code}' --max-time 30 "${GATEWAY_URL}/agy-broker/setup/install.sh" || true)"
if [ "${PIPE_TO_SHELL}" = "false" ]; then
  if [ "${INSTALL_SH_CODE}" != "403" ]; then
    echo "ERROR: Expected HTTP 403 for /install.sh when pipeToShell=false (got HTTP ${INSTALL_SH_CODE})" >&2
    exit 1
  fi
  echo "[PASS] Confirmed /agy-broker/setup/install.sh returns HTTP 403 when pipeToShell=false"
else
  if [ "${INSTALL_SH_CODE}" != "200" ]; then
    echo "ERROR: Expected HTTP 200 for /install.sh when pipeToShell=true (got HTTP ${INSTALL_SH_CODE})" >&2
    exit 1
  fi
  bash -n "${WORK_DIR}/install.sh"
  echo "[PASS] /agy-broker/setup/install.sh returned HTTP 200 and passed bash -n"
fi

# 5. Optional Control Plane MDM bundle audit (all 9 OS x mode bundles)
if [ -n "${CONTROL_PLANE_URL}" ]; then
  echo ""
  echo "==> 5. Auditing all 9 Control Plane MDM bundles on ${CONTROL_PLANE_URL}..."
  for TARGET_OS in macos windows linux; do
    for TARGET_MODE in broker mtls direct_paygo; do
      QUERY="mode=${TARGET_MODE}"
      if [ "${TARGET_MODE}" = "direct_paygo" ]; then
        QUERY="${QUERY}&gcpProjectId=example-live-check&gcpLocation=global"
      fi
      BUNDLE_URL="${CONTROL_PLANE_URL}/api/v1/ops/mdm-bundle/${TARGET_OS}?${QUERY}"
      BUNDLE_FILE="${WORK_DIR}/mdm-${TARGET_OS}-${TARGET_MODE}.json"

      if [ -n "${AUTH_HEADER}" ]; then
        curl -fsSL --max-time 30 -H "${AUTH_HEADER}" "${BUNDLE_URL}" -o "${BUNDLE_FILE}"
      else
        curl -fsSL --max-time 30 "${BUNDLE_URL}" -o "${BUNDLE_FILE}"
      fi

      INSTALL_OUT="${WORK_DIR}/mdm-${TARGET_OS}-${TARGET_MODE}-install"
      python3 - "${BUNDLE_FILE}" "${TARGET_OS}" "${TARGET_MODE}" "${INSTALL_OUT}" <<'PYEOF'
import json
import sys

bundle_path, target_os, target_mode, install_out = sys.argv[1:5]
with open(bundle_path, "r", encoding="utf-8") as fh:
    bundle = json.load(fh)

assert bundle.get("os") == target_os, f"os mismatch: {bundle.get('os')} != {target_os}"
assert bundle.get("mode") == target_mode, f"mode mismatch: {bundle.get('mode')} != {target_mode}"

admin_raw = bundle.get("adminSettingsJson")
assert isinstance(admin_raw, str) and admin_raw.strip(), "missing adminSettingsJson"
admin_cfg = json.loads(admin_raw)
assert isinstance(admin_cfg, dict), "adminSettingsJson must be a JSON object"

install_script = bundle.get("installScriptContent")
assert isinstance(install_script, str) and install_script.strip(), "missing installScriptContent"
with open(install_out, "w", encoding="utf-8") as fh:
    fh.write(install_script)

gw = admin_cfg.get("gateway") or {}
if target_mode == "broker":
    assert "customHeaders" not in gw, (
        f"{target_os}/broker admin_settings.json must omit gateway.customHeaders"
    )
    assert gw.get("enabled") is True, f"{target_os}/broker gateway.enabled must be true"
    assert "/agy-broker/setup/" in install_script, (
        f"{target_os}/broker install script must use gateway relay /agy-broker/setup/ URLs"
    )
    if target_os == "windows":
        assert "ProgramFiles" in install_script, (
            "windows/broker install script must install agy-connect.exe under ProgramFiles"
        )
        assert "*S-1-5-32-545:(RX)" in install_script, (
            "windows/broker install script must grant *S-1-5-32-545:(RX) on agy-connect.exe"
        )
elif target_mode == "mtls":
    assert gw.get("enabled") is True, f"{target_os}/mtls gateway.enabled must be true"
    assert gw.get("clientCertPath") and gw.get("clientKeyPath"), (
        f"{target_os}/mtls must define clientCertPath and clientKeyPath"
    )
elif target_mode == "direct_paygo":
    auth_ctrl = admin_cfg.get("authControls") or {}
    assert auth_ctrl.get("licenseType") == "paygo", f"{target_os}/direct_paygo missing licenseType=paygo"
    assert auth_ctrl.get("disableConsumerLogin") is True, (
        f"{target_os}/direct_paygo must disable consumer login"
    )
PYEOF

      if [ "${TARGET_OS}" = "linux" ] || [ "${TARGET_OS}" = "macos" ]; then
        bash -n "${INSTALL_OUT}"
      fi
      echo "[PASS] Verified MDM bundle: ${TARGET_OS}/${TARGET_MODE}"
    done
  done
fi

echo ""
echo "[ALL PASS] Live distribution verification succeeded."
