# Microsoft Intune Deployment Kit (Windows 10/11)

Deploy Antigravity Enterprise Budget Gateway across Entra-joined Windows workstations using an Intune Win32 App.

## Files in this kit

- `install_antigravity_intune.ps1`: Runs under `SYSTEM`. Installs `agy-connect.exe` + logon Scheduled Task (`broker` mode) or mTLS certificate paths (`mtls` mode), writes `%ProgramData%\Antigravity\admin_settings.json` with strict NTFS ACLs (`SYSTEM:F`, `Administrators:F`, `Users:R`), and supports `-Uninstall`.
- `detect_antigravity_intune.ps1`: Intune Win32 App custom detection rule (validates `admin_settings.json`, `agy-connect.exe` + `AntigravityConnect` task in broker mode, or valid non-expired client cert in mTLS mode).
- `export_windows_scep_cert.ps1`: Pure-.NET (no OpenSSL) helper that exports the newest valid Windows SCEP/ADCS Client Authentication certificate and PKCS#8 private key to `%ProgramData%\Antigravity\certs\` for `mtls` mode.

## 1. Package the Win32 app (`.intunewin`)

Place `install_antigravity_intune.ps1` (and optionally `export_windows_scep_cert.ps1` + a pre-downloaded `agy-connect.exe` for air-gapped networks) in a source folder, then run Microsoft's [Win32 Content Prep Tool](https://github.com/microsoft/Microsoft-Win32-Content-Prep-Tool):

```powershell
IntuneWinAppUtil.exe `
  -c .\client\mdm\intune `
  -s install_antigravity_intune.ps1 `
  -o .\dist\intune
```

## 2. Configure the Win32 App in Intune

Open **Microsoft Intune admin center** > **Apps** > **Windows** > **Add** > **Windows app (Win32)** and upload `install_antigravity_intune.intunewin`:

### Option A: Zero-Key-Exposure Broker mode (recommended for Entra ID SSO without SCEP)

- **Install command:**
  ```text
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install_antigravity_intune.ps1 -Mode broker -GatewayUrl "https://agy-gateway.company.com" -Version "1.1.0"
  ```
  (If you bundled `agy-connect.exe` inside the `.intunewin` package, append `-BinaryPath ".\agy-connect.exe"`.)
- **Uninstall command:**
  ```text
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install_antigravity_intune.ps1 -Uninstall
  ```
- **Install behavior:** `System`
- **Device restart behavior:** `No specific action`
- **Detection rules:** `Use a custom detection script` -> upload `detect_antigravity_intune.ps1` (`Run script as 32-bit process`: **No**, `Enforce script signature check`: per org policy).

After installation, developers sign in once (no admin elevation required):

```powershell
agy-connect.exe login --gateway-url "https://agy-gateway.company.com"
```

Credentials are stored encrypted with CurrentUser DPAPI (`%LOCALAPPDATA%\Antigravity\agy-connect\credentials.dpapi`) and the `AntigravityConnect` logon task keeps the local DPoP proxy running on `http://127.0.0.1:8787`.

### Option B: Corporate mTLS mode (Intune SCEP Certificate Profile)

1. Configure an Intune **SCEP Certificate** Configuration Profile targeting your engineering user group:
   - **Certificate type:** `User`
   - **Subject alternative name (Email address):** `{{EmailAddress}}`
   - **Extended key usage:** `Client Authentication (1.3.6.1.5.5.7.3.2)`
   - **Key storage provider (KSP):** `Enroll to Software KSP` with **Key exportable** enabled (required so `export_windows_scep_cert.ps1` can write PEM files for Antigravity).
2. Deploy the Win32 App with:
   ```text
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install_antigravity_intune.ps1 -Mode mtls -GatewayUrl "https://agy-gateway.company.com" -Version "1.1.0"
   ```
3. Configure an Intune **Proactive Remediation** (running in the **logged-on user** context daily) that runs `export_windows_scep_cert.ps1 -StoreLocation CurrentUser -SanEmailDomain "company.com"` so newly issued and renewed SCEP certificates are automatically mirrored to `%ProgramData%\Antigravity\certs\client.pem` and `client.key`.

## 3. Logs & troubleshooting

- Installer log: `%ProgramData%\Antigravity\logs\intune-install.log`
- Managed settings: `%ProgramData%\Antigravity\admin_settings.json`
- Install state marker: `%ProgramData%\Antigravity\install-state.json`
- Verify broker health on a workstation: `agy-connect.exe status`
- Clean user-side revert: `agy-connect.exe revert --yes`
