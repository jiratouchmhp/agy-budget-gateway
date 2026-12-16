# Jamf Pro Deployment Kit (macOS)

Package and roll out Antigravity Enterprise Budget Gateway settings across managed macOS fleets with Jamf Pro.

## Choose an authentication profile

| Profile | Flag | What gets installed | Best fit |
| :--- | :--- | :--- | :--- |
| **Zero-Key-Exposure Broker** (default) | `--mode broker` | `/usr/local/bin/agy-connect` (universal binary), `/Library/LaunchAgents/com.antigravity.connect.plist`, `/Library/Application Support/Antigravity/admin_settings.json` | Modern macOS fleets using Entra ID, Okta, or Google Workspace SSO without SCEP PKI |
| **Corporate mTLS** | `--mode mtls` | `/Library/Application Support/Antigravity/admin_settings.json` pointing to device SCEP/PKI PEM cert & key | Organizations already issuing X.509 client certs with email SAN (`rfc822Name`) via Jamf SCEP / ADCS |

In both modes, `admin_settings.json` is installed `root:wheel` (`0644`), disables personal consumer Google login (`authControls.disableConsumerLogin: true`), and never contains static API keys.

## 1. Build the `.pkg` installer on macOS

Run `build_macos_pkg.sh` on a Mac with Xcode Command Line Tools (`pkgbuild` and `lipo`):

```bash
# Broker mode (downloads & SHA-256 verifies darwin/arm64 + darwin/amd64 from the gateway relay):
bash client/mdm/jamf/build_macos_pkg.sh \
  --gateway-url "https://agy-gateway.company.com" \
  --mode broker \
  --version "1.0.0" \
  --sign "Developer ID Installer: Example Corp (TEAMID1234)"

# Or bundle a pre-built local binary (for air-gapped build hosts):
bash client/mdm/jamf/build_macos_pkg.sh \
  --gateway-url "https://agy-gateway.company.com" \
  --mode broker \
  --binary ./dist/agy-connect-darwin-universal \
  --version "1.0.0" \
  --sign "Developer ID Installer: Example Corp (TEAMID1234)"

# Corporate mTLS mode:
bash client/mdm/jamf/build_macos_pkg.sh \
  --gateway-url "https://agy-gateway.company.com" \
  --mode mtls \
  --ca-cert ./certs/corp-root-ca.pem \
  --version "1.0.0" \
  --sign "Developer ID Installer: Example Corp (TEAMID1234)"
```

To inspect the staged directory tree on Linux CI without running `pkgbuild`, add `--stage-only`.

## 2. Notarize for Gatekeeper (recommended)

```bash
xcrun notarytool submit \
  dist/AntigravityEnterpriseGateway-broker-1.0.0.pkg \
  --keychain-profile "AC_NOTARY_PROFILE" \
  --wait

xcrun stapler staple dist/AntigravityEnterpriseGateway-broker-1.0.0.pkg
```

## 3. Upload and scope in Jamf Pro

1. Open **Settings** > **Computer Management** > **Packages** and upload the signed `.pkg`.
2. Create a new **Policy** under **Computers** > **Policies**:
   - **General**: Trigger on `Recurring Check-in` (or `Enrollment Complete`), Execution Frequency `Once per computer`.
   - **Packages**: Attach `AntigravityEnterpriseGateway-broker-1.0.0.pkg` (`Install`).
   - **Scope**: Target your pilot Smart Computer Group first, then expand to engineering groups.
3. Optional **Self Service** enrollment action (Broker mode): expose a one-click Self Service script running as the logged-in console user:
   ```bash
   CONSOLE_USER="$(stat -f%Su /dev/console)"
   sudo -u "${CONSOLE_USER}" /usr/local/bin/agy-connect login --gateway-url "https://agy-gateway.company.com"
   ```
   The user approves the device once in their corporate SSO browser; `agy-connect` stores the P-256 device key and rotating refresh token in the user's macOS Keychain (`com.antigravity.connect`) and starts serving on `http://127.0.0.1:8787`.

## 4. Verify fleet compliance (Jamf Extension Attribute)

Add a shell **Extension Attribute** (Data Type: `String`) to track rollout status in Jamf inventory:

```bash
#!/bin/sh
SETTINGS="/Library/Application Support/Antigravity/admin_settings.json"
if [ ! -f "$SETTINGS" ]; then
  echo "<result>Not Installed</result>"
  exit 0
fi
if [ -x /usr/local/bin/agy-connect ]; then
  VER="$(/usr/local/bin/agy-connect version 2>/dev/null | head -n1)"
  echo "<result>Broker: ${VER}</result>"
else
  echo "<result>mTLS/MDM Configured</result>"
fi
```

## 5. Clean rollback / uninstall

Run as root via Jamf Remote / policy script:

```bash
CONSOLE_USER="$(stat -f%Su /dev/console 2>/dev/null || true)"
if [ -n "${CONSOLE_USER}" ] && [ "${CONSOLE_USER}" != "root" ]; then
  CONSOLE_UID="$(id -u "${CONSOLE_USER}")"
  launchctl bootout "gui/${CONSOLE_UID}" /Library/LaunchAgents/com.antigravity.connect.plist 2>/dev/null || true
fi
rm -f /Library/LaunchAgents/com.antigravity.connect.plist
rm -f /usr/local/bin/agy-connect
rm -f "/Library/Application Support/Antigravity/admin_settings.json"
```

Individual developers can restore their personal `~/.gemini/config/config.json` backup anytime with `agy-connect revert --yes`.
