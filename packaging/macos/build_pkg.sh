#!/usr/bin/env bash
# macOS Universal .pkg Builder for AgyConnect.app + /usr/local/bin/agy-connect
# Bash 3.2 portable. Supports optional Apple Developer ID signing, notarization, and stapling.
#
# Usage:
#   ./packaging/macos/build_pkg.sh \
#     --arm64 ./dist/agy-connect-darwin-arm64 \
#     --amd64 ./dist/agy-connect-darwin-amd64 \
#     --version 1.1.0 \
#     --out ./dist/agy-connect-macos-universal.pkg
#
# Optional signing & notarization environment variables:
#   APPLE_DEV_ID_APP         e.g. "Developer ID Application: Organization (TEAMID)"
#   APPLE_DEV_ID_INSTALLER   e.g. "Developer ID Installer: Organization (TEAMID)"
#   APPLE_NOTARY_KEY_PATH    Path to App Store Connect API .p8 key file
#   APPLE_NOTARY_KEY_ID      App Store Connect API Key ID
#   APPLE_NOTARY_ISSUER_ID   App Store Connect API Issuer UUID
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ARM64_BIN=""
AMD64_BIN=""
SINGLE_BIN=""
VERSION="1.1.0"
OUT_PKG=""

usage() {
  cat <<EOF
Usage: $0 [--arm64 <path> --amd64 <path> | --binary <path>] --version <semver> --out <output.pkg>
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --arm64)
      ARM64_BIN="${2:-}"
      shift 2
      ;;
    --amd64)
      AMD64_BIN="${2:-}"
      shift 2
      ;;
    --binary)
      SINGLE_BIN="${2:-}"
      shift 2
      ;;
    --version)
      VERSION="${2:-}"
      shift 2
      ;;
    --out)
      OUT_PKG="${2:-}"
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

if [ -z "${OUT_PKG}" ]; then
  echo "ERROR: --out is required" >&2
  exit 1
fi

if [ -z "${SINGLE_BIN}" ] && { [ -z "${ARM64_BIN}" ] || [ -z "${AMD64_BIN}" ]; }; then
  echo "ERROR: Provide either --binary <path> OR both --arm64 <path> and --amd64 <path>" >&2
  exit 1
fi

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "${WORK_DIR}"' EXIT

PAYLOAD_ROOT="${WORK_DIR}/root"
SCRIPTS_DIR="${WORK_DIR}/scripts"
APP_DIR="${PAYLOAD_ROOT}/Applications/AgyConnect.app"
MACOS_DIR="${APP_DIR}/Contents/MacOS"
APP_SUPPORT_DIR="${PAYLOAD_ROOT}/Library/Application Support/Antigravity"
LAUNCHER_SCRIPT="${WORK_DIR}/agy-connect-url-handler.applescript"
COMPONENT_PKG="${WORK_DIR}/agy-connect-component.pkg"
DIST_XML="${WORK_DIR}/distribution.xml"

mkdir -p "${PAYLOAD_ROOT}/Applications" "${PAYLOAD_ROOT}/usr/local/bin" "${APP_SUPPORT_DIR}" "${SCRIPTS_DIR}"

# Compile a native universal AppleScript launcher applet as CFBundleExecutable so
# macOS LaunchServices GURL/open-location Apple Events invoke `agy-connect enroll-uri`.
cat > "${LAUNCHER_SCRIPT}" <<'APPLESCRIPT'
on open location this_URL
  try
    do shell script "/usr/local/bin/agy-connect enroll-uri " & quoted form of this_URL
  on error errMsg
    if errMsg does not contain "Error:" then
      display dialog "Antigravity Connect could not complete enrollment:" & return & return & errMsg with title "Antigravity Connect" buttons {"OK"} default button "OK" with icon stop
    end if
  end try
end open location

on run
  try
    set statusOut to do shell script "/usr/local/bin/agy-connect status"
    display dialog statusOut with title "Antigravity Connect Status" buttons {"OK"} default button "OK" with icon note
  on error errMsg
    display dialog "Antigravity Connect is installed at /usr/local/bin/agy-connect." & return & return & errMsg with title "Antigravity Connect" buttons {"OK"} default button "OK"
  end try
end run
APPLESCRIPT

echo "==> Compiling native Apple Event URL handler applet via osacompile..."
osacompile -o "${APP_DIR}" "${LAUNCHER_SCRIPT}"
chmod 0755 "${MACOS_DIR}/applet"

if [ -n "${SINGLE_BIN}" ]; then
  cp "${SINGLE_BIN}" "${MACOS_DIR}/agy-connect"
else
  echo "==> Creating universal Mach-O binary via lipo..."
  lipo -create -output "${MACOS_DIR}/agy-connect" "${ARM64_BIN}" "${AMD64_BIN}"
fi
chmod 0755 "${MACOS_DIR}/agy-connect"

# Populate Info.plist with release version (escape sed replacement metacharacters).
SAFE_VER="$(printf '%s' "${VERSION}" | sed 's/[\/&]/\\&/g')"
sed "s/__VERSION__/${SAFE_VER}/g" "${SCRIPT_DIR}/Info.plist" > "${APP_DIR}/Contents/Info.plist"
chmod 0644 "${APP_DIR}/Contents/Info.plist"

ln -sf "/Applications/AgyConnect.app/Contents/MacOS/agy-connect" "${PAYLOAD_ROOT}/usr/local/bin/agy-connect"

# Bundle clean uninstaller in /Library/Application Support/Antigravity/
install -m 0755 "${SCRIPT_DIR}/uninstall.sh" "${APP_SUPPORT_DIR}/uninstall-agy-connect.sh"

install -m 0755 "${SCRIPT_DIR}/postinstall" "${SCRIPTS_DIR}/postinstall"

if [ -n "${APPLE_DEV_ID_APP:-}" ]; then
  echo "==> Signing AgyConnect.app with Hardened Runtime..."
  codesign --force --options runtime --timestamp \
    --sign "${APPLE_DEV_ID_APP}" \
    "${MACOS_DIR}/agy-connect"
  codesign --force --options runtime --timestamp \
    --sign "${APPLE_DEV_ID_APP}" \
    "${MACOS_DIR}/applet"
  codesign --force --options runtime --timestamp \
    --sign "${APPLE_DEV_ID_APP}" \
    "${APP_DIR}"
  codesign --verify --deep --strict --verbose=2 "${APP_DIR}"
fi

echo "==> Building component package via pkgbuild..."
pkgbuild \
  --root "${PAYLOAD_ROOT}" \
  --scripts "${SCRIPTS_DIR}" \
  --identifier "com.antigravity.connect.pkg" \
  --version "${VERSION}" \
  --install-location "/" \
  "${COMPONENT_PKG}"

cat > "${DIST_XML}" <<EOF
<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
  <title>Antigravity Connect ${VERSION}</title>
  <options customize="never" require-scripts="false" hostArchitectures="arm64,x86_64"/>
  <domains enable_localSystem="true"/>
  <choices-outline>
    <line choice="com.antigravity.connect.choice"/>
  </choices-outline>
  <choice id="com.antigravity.connect.choice" title="Antigravity Connect">
    <pkg-ref id="com.antigravity.connect.pkg"/>
  </choice>
  <pkg-ref id="com.antigravity.connect.pkg" version="${VERSION}" onConclusion="none">agy-connect-component.pkg</pkg-ref>
</installer-gui-script>
EOF

mkdir -p "$(dirname "${OUT_PKG}")"

echo "==> Wrapping product archive via productbuild..."
if [ -n "${APPLE_DEV_ID_INSTALLER:-}" ]; then
  productbuild \
    --distribution "${DIST_XML}" \
    --package-path "${WORK_DIR}" \
    --sign "${APPLE_DEV_ID_INSTALLER}" \
    --timestamp \
    "${OUT_PKG}"
else
  productbuild \
    --distribution "${DIST_XML}" \
    --package-path "${WORK_DIR}" \
    "${OUT_PKG}"
fi

if [ -n "${APPLE_NOTARY_KEY_PATH:-}" ]; then
  if [ -z "${APPLE_NOTARY_KEY_ID:-}" ] || [ -z "${APPLE_NOTARY_ISSUER_ID:-}" ]; then
    echo "ERROR: APPLE_NOTARY_KEY_ID and APPLE_NOTARY_ISSUER_ID must be set alongside APPLE_NOTARY_KEY_PATH" >&2
    exit 1
  fi
  echo "==> Submitting ${OUT_PKG} for Apple notarization..."
  xcrun notarytool submit "${OUT_PKG}" \
    --key "${APPLE_NOTARY_KEY_PATH}" \
    --key-id "${APPLE_NOTARY_KEY_ID}" \
    --issuer "${APPLE_NOTARY_ISSUER_ID}" \
    --wait
  echo "==> Stapling notarization ticket to ${OUT_PKG}..."
  xcrun stapler staple "${OUT_PKG}"
  xcrun stapler validate "${OUT_PKG}"
fi

echo "[OK] Built macOS installer package: ${OUT_PKG}"
