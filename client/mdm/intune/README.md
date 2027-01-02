# Microsoft Intune Deployment Kit (Windows 10/11)

Package and deploy AI Enterprise Gateway across Entra-joined Windows workstations using an Intune Win32 App.

## Files in this kit

| File | Purpose |
| :--- | :--- |
| `install_antigravity_intune.ps1` | Runs as `SYSTEM`. Installs `agy-connect.exe` and a logon Scheduled Task (`broker` mode), or configures mTLS cert paths (`mtls` mode). Writes `%ProgramData%\Antigravity\admin_settings.json` with language-neutral SID ACLs (`*S-1-5-18:F`, `*S-1-5-32-544:F`, `*S-1-5-32-545:R`) and supports `-Uninstall`. |
| `detect_antigravity_intune.ps1` | Intune Win32 custom detection script. Checks `admin_settings.json`, `agy-connect.exe` + the `AntigravityConnect` task in `broker` mode, or a valid non-expired client cert in `mtls` mode. |
| `export_windows_scep_cert.ps1` | Pure-.NET helper (no OpenSSL needed) that exports the newest valid Windows SCEP/ADCS Client Authentication certificate and PKCS#8 private key to `%ProgramData%\Antigravity\certs\` for `mtls` mode. |

## 1. Package the Win32 app (`.intunewin`)

Put `install_antigravity_intune.ps1` (plus optional `export_windows_scep_cert.ps1` and a pre-downloaded `agy-connect.exe` for air-gapped networks) into one source folder, then run Microsoft's [Win32 Content Prep Tool](https://github.com/microsoft/Microsoft-Win32-Content-Prep-Tool):

```powershell
IntuneWinAppUtil.exe `
  -c .\client\mdm\intune `
  -s install_antigravity_intune.ps1 `
  -o .\dist\intune
```

## 2. Configure the Win32 App in Intune

Open **Microsoft Intune admin center** > **Apps** > **Windows** > **Add** > **Windows app (Win32)** and upload `install_antigravity_intune.intunewin`.

### Option A: Broker mode (no static keys — recommended for Entra ID SSO without SCEP)

- **Install command:**
  ```text
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install_antigravity_intune.ps1 -Mode broker -GatewayUrl "https://agy-gateway.company.com" -Version "2.0.0"
  ```
  If you bundled `agy-connect.exe` inside `.intunewin`, append `-BinaryPath ".\agy-connect.exe"`.
- **Uninstall command:**
  ```text
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install_antigravity_intune.ps1 -Uninstall
  ```
- **Install behavior:** `System`
- **Device restart behavior:** `No specific action`
- **Detection rules:** Choose `Use a custom detection script` and upload `detect_antigravity_intune.ps1` (`Run script as 32-bit process`: **No**; `Enforce script signature check`: per org policy).

After installation, each developer signs in once without admin rights:

```powershell
agy-connect.exe login --gateway-url "https://agy-gateway.company.com"
```

Credentials are encrypted with CurrentUser DPAPI (`%LOCALAPPDATA%\Antigravity\agy-connect\credentials.dpapi`). The `AntigravityConnect` logon task keeps the local proxy running on `http://127.0.0.1:8787`.

### Option B: Corporate mTLS mode (Intune SCEP Certificate Profile)

1. Create an Intune **SCEP Certificate** Configuration Profile targeting your engineering user group:
   - **Certificate type:** `User`
   - **Subject alternative name (Email address):** `{{EmailAddress}}`
   - **Extended key usage:** `Client Authentication (1.3.6.1.5.5.7.3.2)`
   - **Key storage provider (KSP):** `Enroll to Software KSP` with **Key exportable** enabled so `export_windows_scep_cert.ps1` can write PEM files for Antigravity.
2. Deploy the Win32 App with:
   ```text
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install_antigravity_intune.ps1 -Mode mtls -GatewayUrl "https://agy-gateway.company.com" -Version "2.0.0"
   ```
3. Set up a daily Intune **Proactive Remediation** running in the **logged-on user** context. Call `export_windows_scep_cert.ps1 -StoreLocation CurrentUser -SanEmailDomain "company.com"` so issued and renewed SCEP certs stay mirrored at `%ProgramData%\Antigravity\certs\client.pem` and `client.key`.

## 3. Logs & troubleshooting

- Installer log: `%ProgramData%\Antigravity\logs\intune-install.log`
- Managed settings: `%ProgramData%\Antigravity\admin_settings.json`
- Install state marker: `%ProgramData%\Antigravity\install-state.json`
- Verify broker health on a workstation: `agy-connect.exe status`
- Restore a user's original config: `agy-connect.exe revert --yes`

See [Admin & Developer Onboarding](../../../docs/onboarding.md) for fleet prerequisites and identity setup.
