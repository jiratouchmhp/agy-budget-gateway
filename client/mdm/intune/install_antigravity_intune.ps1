<#
.SYNOPSIS
    AI Enterprise Gateway - Microsoft Intune Win32 App Installer.

.DESCRIPTION
    Turnkey, idempotent PowerShell installer designed to run under the Windows SYSTEM
    account via Microsoft Intune Win32 App deployment:
      - `broker` mode (default, Zero-Key-Exposure ES256 + RFC 9449 DPoP):
          1. Installs `agy-connect.exe` to `%ProgramFiles%\Antigravity\agy-connect.exe`
             (from local `-BinaryPath` bundled in `.intunewin` OR SHA-256 verified
             download from `<GatewayUrl>/agy-broker/setup/binary/windows/<arch>`).
          2. Writes `%ProgramData%\Antigravity\admin_settings.json` with strict NTFS ACLs
             (`*S-1-5-18:(F)`, `*S-1-5-32-544:(F)`, `*S-1-5-32-545:(R)`) pinning `gateway.url` to
             `http://127.0.0.1:<Port>` and disabling consumer login.
          3. Registers the `AntigravityConnect` Scheduled Task running interactively at
             user logon (`agy-connect.exe serve --port <Port>`) so each user's Windows
             CurrentUser DPAPI credential store is used securely.
      - `mtls` mode (Corporate ADCS / Intune SCEP X.509 workstation certificate):
          1. Optionally runs `export_windows_scep_cert.ps1` (or installs supplied paths).
          2. Writes `%ProgramData%\Antigravity\admin_settings.json` with `clientCertPath`,
             `clientKeyPath`, optional `caCertPath`, and zero static API keys.
      - `-Uninstall`: Cleanly removes the `AntigravityConnect` Scheduled Task, stops any
        running `agy-connect` process, and removes managed files.

.EXAMPLE
    powershell.exe -ExecutionPolicy Bypass -File .\install_antigravity_intune.ps1 `
      -Mode broker -GatewayUrl "https://agy-gateway.company.com" -Version "2.0.0"

.EXAMPLE
    powershell.exe -ExecutionPolicy Bypass -File .\install_antigravity_intune.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $false)]
    [ValidateSet("broker", "mtls")]
    [string]$Mode = "broker",

    [Parameter(Mandatory = $false)]
    [string]$GatewayUrl = "",

    [Parameter(Mandatory = $false)]
    [string]$Version = "2.0.0",

    [Parameter(Mandatory = $false)]
    [ValidateRange(1, 65535)]
    [int]$Port = 8787,

    [Parameter(Mandatory = $false)]
    [string]$BinaryPath = "",

    [Parameter(Mandatory = $false)]
    [string]$CaCertPath = "",

    [Parameter(Mandatory = $false)]
    [string]$ClientCertPath = "",

    [Parameter(Mandatory = $false)]
    [string]$ClientKeyPath = "",

    [Parameter(Mandatory = $false)]
    [switch]$ExportScepCert,

    [Parameter(Mandatory = $false)]
    [string]$CertIssuerMatch = "",

    [Parameter(Mandatory = $false)]
    [string]$SanEmailDomain = "",

    [Parameter(Mandatory = $false)]
    [string]$KeyReadPrincipal = "",

    [Parameter(Mandatory = $false)]
    [switch]$AllowInsecureLocalhost,

    [Parameter(Mandatory = $false)]
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$ProgramDataDir = Join-Path $env:ProgramData "Antigravity"
$CertDir        = Join-Path $ProgramDataDir "certs"
$LogDir         = Join-Path $ProgramDataDir "logs"
$LogFile        = Join-Path $LogDir "intune-install.log"
$SettingsPath   = Join-Path $ProgramDataDir "admin_settings.json"
$StatePath      = Join-Path $ProgramDataDir "install-state.json"
$InstallBinDir  = Join-Path $env:ProgramFiles "Antigravity"
$InstalledExe   = Join-Path $InstallBinDir "agy-connect.exe"
$TaskName       = "AntigravityConnect"

if (-not (Test-Path -LiteralPath $LogDir)) {
    New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
}

function Write-Log {
    param([string]$Level, [string]$Message)
    $stamp = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
    $line = "[$stamp] [$Level] $Message"
    Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
    if ($Level -eq "ERROR") {
        Write-Error $Message
    }
    else {
        Write-Host $line
    }
}

function Assert-NotReparsePoint {
    param([string]$PathToCheck)
    if (Test-Path -LiteralPath $PathToCheck) {
        $item = Get-Item -LiteralPath $PathToCheck -Force -ErrorAction Stop
        if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Refusing to write through reparse point or symlink: $PathToCheck"
        }
    }
}

function Stop-AgyConnectAndWait {
    $procs = Get-Process -Name "agy-connect" -ErrorAction SilentlyContinue
    if ($procs) {
        $procs | Stop-Process -Force -ErrorAction SilentlyContinue
        foreach ($p in $procs) {
            try { [void]$p.WaitForExit(10000) } catch {}
        }
    }
}

function Set-ManagedReadAcl {
    param([string]$TargetPath)
    & icacls $TargetPath /inheritance:r /grant:r "*S-1-5-18:(F)" "*S-1-5-32-544:(F)" "*S-1-5-32-545:(R)" | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "icacls failed (exit $LASTEXITCODE) setting ACL on $TargetPath"
    }
}

function Set-ManagedExecAcl {
    param([string]$TargetPath)
    & icacls $TargetPath /inheritance:r /grant:r "*S-1-5-18:(F)" "*S-1-5-32-544:(F)" "*S-1-5-32-545:(RX)" | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "icacls failed (exit $LASTEXITCODE) setting execute ACL on $TargetPath"
    }
}

function Get-WindowsArch {
    $arch = $env:PROCESSOR_ARCHITECTURE
    if ($env:PROCESSOR_ARCHITEW6432) { $arch = $env:PROCESSOR_ARCHITEW6432 }
    switch ($arch.ToUpperInvariant()) {
        "AMD64" { return "amd64" }
        "ARM64" { return "arm64" }
        default { throw "Unsupported Windows architecture '$arch' (supported: amd64, arm64)." }
    }
}

function Install-VerifiedBinary {
    param(
        [string]$BaseGatewayUrl,
        [string]$LocalBin,
        [string]$DestExe
    )
    if (-not (Test-Path -LiteralPath (Split-Path -Path $DestExe -Parent))) {
        New-Item -ItemType Directory -Path (Split-Path -Path $DestExe -Parent) -Force | Out-Null
    }

    # Stop any running agy-connect process and wait for exit before swapping executable
    Stop-AgyConnectAndWait

    if (-not [string]::IsNullOrWhiteSpace($LocalBin)) {
        if (-not (Test-Path -LiteralPath $LocalBin)) {
            throw "Local -BinaryPath not found: $LocalBin"
        }
        Assert-NotReparsePoint -PathToCheck $DestExe
        Copy-Item -LiteralPath $LocalBin -Destination $DestExe -Force
        Set-ManagedExecAcl -TargetPath $DestExe
        Write-Log "INFO" "Installed bundled agy-connect.exe from $LocalBin to $DestExe"
        return
    }

    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $arch = Get-WindowsArch
    $setupBase = "$BaseGatewayUrl/agy-broker/setup"
    $checksumsUrl = "$setupBase/checksums.txt"
    $binaryUrl = "$setupBase/binary/windows/$arch"

    $tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-intune-" + [Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
    try {
        $checksumsFile = Join-Path $tmpDir "checksums.txt"
        $binaryTmp = Join-Path $tmpDir "agy-connect.exe"

        Write-Log "INFO" "Downloading checksums from $checksumsUrl"
        Invoke-WebRequest -Uri $checksumsUrl -OutFile $checksumsFile -UseBasicParsing -TimeoutSec 30

        Write-Log "INFO" "Downloading agy-connect (windows/$arch) from $binaryUrl"
        Invoke-WebRequest -Uri $binaryUrl -OutFile $binaryTmp -UseBasicParsing -TimeoutSec 120

        $expectedSha = ""
        foreach ($line in (Get-Content -LiteralPath $checksumsFile -Encoding UTF8)) {
            $trimmed = $line.Trim()
            if ([string]::IsNullOrWhiteSpace($trimmed)) { continue }
            $parts = $trimmed -split "\s+"
            if ($parts.Count -lt 2) { continue }
            $h = $parts[0].ToLowerInvariant()
            $f = $parts[1].TrimStart("*")
            if ($h -match "^[0-9a-f]{64}$" -and (
                $f -eq "agy-connect-windows-$arch.exe" -or
                $f -eq "agy-connect_windows_${arch}.exe" -or
                $f -eq "agy-connect-windows-$arch" -or
                $f -eq "windows/$arch" -or
                $f -eq "binary/windows/$arch" -or
                $f -match "agy-connect[-_]windows[-_]$arch(\.exe)?$"
            )) {
                $expectedSha = $h
                break
            }
        }
        if ([string]::IsNullOrWhiteSpace($expectedSha)) {
            throw "No SHA-256 entry for windows/$arch found in $checksumsUrl"
        }

        $actualSha = (Get-FileHash -LiteralPath $binaryTmp -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualSha -ne $expectedSha) {
            throw "SHA-256 checksum mismatch for windows/$arch (expected $expectedSha, got $actualSha)"
        }
        Write-Log "INFO" "Verified agy-connect.exe SHA-256 ($actualSha)"

        Copy-Item -LiteralPath $binaryTmp -Destination $DestExe -Force
        Set-ManagedExecAcl -TargetPath $DestExe
        Write-Log "INFO" "Installed verified agy-connect.exe to $DestExe"
    }
    finally {
        Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Register-InteractiveLogonTask {
    param(
        [string]$ExePath,
        [int]$ListenPort
    )
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($null -ne $existing) {
        try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch {}
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    }

    $action    = New-ScheduledTaskAction -Execute $ExePath -Argument "serve --port $ListenPort"
    $trigger   = New-ScheduledTaskTrigger -AtLogOn
    $principal = New-ScheduledTaskPrincipal -GroupId "S-1-5-32-545" -RunLevel Limited
    $settings  = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -MultipleInstances IgnoreNew `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -RestartCount 3 `
        -RestartInterval (New-TimeSpan -Minutes 1)

    Register-ScheduledTask `
        -TaskName $TaskName `
        -Description "Antigravity Connect Zero-Key-Exposure Local DPoP Proxy" `
        -Action $action `
        -Trigger $trigger `
        -Principal $principal `
        -Settings $settings `
        -Force | Out-Null

    Write-Log "INFO" "Registered interactive logon Scheduled Task '$TaskName' ($ExePath serve --port $ListenPort)"
}

function Add-MachinePathEntry {
    param([string]$DirPath)
    $current = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $parts = if ([string]::IsNullOrWhiteSpace($current)) { @() } else { $current.Split(";") | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } }
    foreach ($p in $parts) {
        if ($p.Trim().TrimEnd("\").Equals($DirPath.Trim().TrimEnd("\"), [System.StringComparison]::OrdinalIgnoreCase)) {
            return
        }
    }
    $updated = if ([string]::IsNullOrWhiteSpace($current)) { $DirPath } else { "$current;$DirPath" }
    [Environment]::SetEnvironmentVariable("Path", $updated, "Machine")
}

function Write-Utf8NoBom {
    param([string]$Path, [string]$Content)
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $enc)
}

try {
    if ($Uninstall) {
        Write-Log "INFO" "Starting Antigravity Enterprise Gateway Intune uninstall..."
        $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        if ($null -ne $task) {
            try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch {}
            Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
            Write-Log "INFO" "Removed Scheduled Task '$TaskName'."
        }
        Stop-AgyConnectAndWait
        foreach ($f in @($InstalledExe, $SettingsPath, $StatePath)) {
            if (Test-Path -LiteralPath $f) {
                Remove-Item -LiteralPath $f -Force
                Write-Log "INFO" "Removed $f"
            }
        }
        foreach ($envName in @("ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT", "ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL")) {
            [Environment]::SetEnvironmentVariable($envName, $null, "Machine")
        }
        Write-Log "INFO" "Cleared Machine OTLP telemetry environment variables."
        Write-Log "INFO" "Uninstall complete."
        exit 0
    }

    $GatewayUrl = $GatewayUrl.Trim().TrimEnd("/")
    $isLoopbackHttp = $GatewayUrl -match "^http://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?(/|$)"
    if ([string]::IsNullOrWhiteSpace($GatewayUrl) -or (
        $GatewayUrl -notmatch "^https://" -and -not ($AllowInsecureLocalhost -and $isLoopbackHttp)
    )) {
        throw "-GatewayUrl is required and must start with https:// (got '$GatewayUrl'). Use -AllowInsecureLocalhost only for local loopback testing."
    }

    Write-Log "INFO" "Starting AI Enterprise Gateway Intune install (mode=$Mode, version=$Version, gateway=$GatewayUrl)"
    Assert-NotReparsePoint -PathToCheck $ProgramDataDir
    New-Item -ItemType Directory -Path $ProgramDataDir -Force | Out-Null

    $installedCa = ""
    if (-not [string]::IsNullOrWhiteSpace($CaCertPath)) {
        if (-not (Test-Path -LiteralPath $CaCertPath)) {
            throw "-CaCertPath file not found: $CaCertPath"
        }
        New-Item -ItemType Directory -Path $CertDir -Force | Out-Null
        $installedCa = Join-Path $CertDir "corp-ca.pem"
        Copy-Item -LiteralPath $CaCertPath -Destination $installedCa -Force
        Set-ManagedReadAcl -TargetPath $installedCa
        Write-Log "INFO" "Installed corporate CA cert to $installedCa"
    }

    $modelsObj = [ordered]@{
        defaultModelId = "gemini-4-hydrogen"
        list           = @(
            [ordered]@{ modelId = "gemini-4-hydrogen"; displayName = "Gemini 4 Hydrogen (Workhorse)"; provider = "google"; supportsThinking = $true },
            [ordered]@{ modelId = "gemini-4-neon"; displayName = "Gemini 4 Neon (Balanced Pro)"; provider = "google"; supportsThinking = $true },
            [ordered]@{ modelId = "gemini-4-carbon"; displayName = "Gemini 4 Carbon (Frontier Reasoning)"; provider = "google"; supportsThinking = $true },
            [ordered]@{ modelId = "gemini-4-argon"; displayName = "Gemini 4 Argon (Frontier Reasoning)"; provider = "google"; supportsThinking = $true }
        )
        tiers          = [ordered]@{
            flashLite = @("gemini-4-hydrogen")
            flash     = @("gemini-4-hydrogen")
            pro       = @("gemini-4-neon", "gemini-4-carbon", "gemini-4-argon")
        }
    }

    $settingsObj = [ordered]@{}
    if (-not [string]::IsNullOrWhiteSpace($installedCa)) {
        $settingsObj["caCertPath"] = $installedCa
    }

    if ($Mode -eq "broker") {
        Install-VerifiedBinary -BaseGatewayUrl $GatewayUrl -LocalBin $BinaryPath -DestExe $InstalledExe
        Add-MachinePathEntry -DirPath $InstallBinDir
        Register-InteractiveLogonTask -ExePath $InstalledExe -ListenPort $Port

        $otelEndpoint = "http://127.0.0.1:$Port/agy-otel"
        [Environment]::SetEnvironmentVariable("ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT", $otelEndpoint, "Machine")
        [Environment]::SetEnvironmentVariable("ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf", "Machine")
        Write-Log "INFO" "Configured Machine OTLP telemetry endpoint ($otelEndpoint, protocol=http/protobuf)"

        # Omit gateway.customHeaders here so each user's owner-only X-AGY-Local-Secret
        # written by `agy-connect login` in %USERPROFILE%\.gemini\config\config.json is respected.
        $settingsObj["gateway"] = [ordered]@{
            enabled       = $true
            url           = "http://127.0.0.1:$Port"
            wireProtocol  = "genai"
            apiKey        = "local-broker-managed"
            routeWebFetch = $false
        }
    }
    else {
        New-Item -ItemType Directory -Path $CertDir -Force | Out-Null
        $effectiveCertPath = if (-not [string]::IsNullOrWhiteSpace($ClientCertPath)) { $ClientCertPath } else { Join-Path $CertDir "client.pem" }
        $effectiveKeyPath  = if (-not [string]::IsNullOrWhiteSpace($ClientKeyPath))  { $ClientKeyPath }  else { Join-Path $CertDir "client.key" }

        if ($ExportScepCert) {
            $exportScript = Join-Path $PSScriptRoot "export_windows_scep_cert.ps1"
            if (-not (Test-Path -LiteralPath $exportScript)) {
                throw "Requested -ExportScepCert but $exportScript was not found."
            }
            $exportArgs = @{
                OutputDir = $CertDir
            }
            $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
            if ($currentSid -eq "S-1-5-18") {
                $exportArgs["StoreLocation"] = "LocalMachine"
                if (-not [string]::IsNullOrWhiteSpace($KeyReadPrincipal)) {
                    $exportArgs["KeyReadPrincipal"] = $KeyReadPrincipal
                } else {
                    Write-Log "WARN" "Running as SYSTEM without -KeyReadPrincipal; client.key will be restricted to SYSTEM and Administrators only (never BUILTIN\Users). Pass -KeyReadPrincipal '*<user-sid>' or run export_windows_scep_cert.ps1 in user context."
                }
            } elseif (-not [string]::IsNullOrWhiteSpace($KeyReadPrincipal)) {
                $exportArgs["KeyReadPrincipal"] = $KeyReadPrincipal
            } else {
                $exportArgs["KeyReadPrincipal"] = "*$currentSid"
            }
            if (-not [string]::IsNullOrWhiteSpace($CertIssuerMatch)) { $exportArgs["IssuerMatch"] = $CertIssuerMatch }
            if (-not [string]::IsNullOrWhiteSpace($SanEmailDomain))  { $exportArgs["SanEmailDomain"] = $SanEmailDomain }
            Write-Log "INFO" "Running SCEP certificate export helper ($exportScript)..."
            & $exportScript @exportArgs
        }

        $otelEndpoint = "$GatewayUrl/agy-otel"
        [Environment]::SetEnvironmentVariable("ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT", $otelEndpoint, "Machine")
        [Environment]::SetEnvironmentVariable("ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf", "Machine")
        Write-Log "INFO" "Configured Machine OTLP telemetry endpoint ($otelEndpoint, protocol=http/protobuf)"

        $settingsObj["gateway"] = [ordered]@{
            enabled        = $true
            url            = $GatewayUrl
            wireProtocol   = "genai"
            apiKey         = "mtls-workstation-managed"
            clientCertPath = $effectiveCertPath
            clientKeyPath  = $effectiveKeyPath
            routeWebFetch  = $true
            customHeaders  = [ordered]@{
                "X-Enterprise-Deployment" = "mtls-workstation-cert"
            }
        }
    }

    $settingsObj["models"] = $modelsObj
    $settingsObj["authControls"] = [ordered]@{
        disableConsumerLogin = $true
    }

    Assert-NotReparsePoint -PathToCheck $SettingsPath
    Write-Utf8NoBom -Path $SettingsPath -Content (($settingsObj | ConvertTo-Json -Depth 10) + "`n")
    Set-ManagedReadAcl -TargetPath $SettingsPath
    Write-Log "INFO" "Installed and locked $SettingsPath"

    $stateObj = [ordered]@{
        version     = $Version
        mode        = $Mode
        gatewayUrl  = $GatewayUrl
        port        = $Port
        installedAt = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
    }
    Assert-NotReparsePoint -PathToCheck $StatePath
    Write-Utf8NoBom -Path $StatePath -Content (($stateObj | ConvertTo-Json -Depth 5) + "`n")
    Set-ManagedReadAcl -TargetPath $StatePath

    Write-Log "INFO" "AI Enterprise Gateway Intune installation succeeded."
    exit 0
}
catch {
    Write-Log "ERROR" $_.Exception.Message
    exit 1
}
