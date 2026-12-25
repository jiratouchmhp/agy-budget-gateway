<#
.SYNOPSIS
    Antigravity Enterprise Budget Gateway — Windows PowerShell Laptop Onboarding Script.

.DESCRIPTION
    Configures a Windows developer workstation to route Antigravity App, `agy` CLI,
    VS Code, and Visual Studio directly to the Cloud Run LiteLLM Enterprise Gateway
    over HTTPS (100% Vertex AI Pay-As-You-Go — no Gemini Enterprise seat license and
    no Antigravity Google Cloud / WIF sign-in required):
      - Automatic pre-install backup: Snapshots `%USERPROFILE%\.gemini\config\config.json`
        into `%USERPROFILE%\.config\antigravity\backups\original-config.json` (owner-only ACL,
        never overwritten on repeated runs; aligned with `agy-connect` & VSIX) before making any changes.
      - `broker` mode (Zero-Key-Exposure ES256 + RFC 9449 DPoP, zero Admin elevation):
        Downloads and SHA-256 verifies `agy-connect.exe` from `<GatewayUrl>/agy-broker/setup/`,
        installs into `%LOCALAPPDATA%\Antigravity\bin\agy-connect.exe`, runs
        `agy-connect.exe login` (supports `-Code` for seamless Partner Portal / ThaID
        bootstrap enrollment), and starts the `AntigravityConnect` user logon task.
      - `env` mode (default, zero Admin elevation, Testing / POC): Safely merges
        `gateway` + `models` into `%USERPROFILE%\.gemini\config\config.json` (locked
        to current user + SYSTEM) AND persists User-scoped AGY_LLM_GATEWAY_* env vars.
      - `mdm` mode: Writes `%ProgramData%\Antigravity\admin_settings.json` (omitting
        caCertPath for public Cloud Run HTTPS endpoints unless -CaCertPath is supplied)
        and enforces strict NTFS ACLs (`SYSTEM:(F)`, `Administrators:(F)`, `Users:(R)`).
      - `mtls` mode: Installs corporate workstation X.509 client cert/key and locks
        `%ProgramData%\Antigravity\admin_settings.json` (zero static API key, zero login).
      - `-Reset`: Cleanly stops and removes the `AntigravityConnect` Scheduled Task (if
        present), revokes local `agy-connect` credentials, clears User AGY_LLM_GATEWAY_*
        env vars, and restores the exact pre-install backup from
        `%USERPROFILE%\.config\antigravity\backups\original-config.json`.

.PARAMETER GatewayUrl
    HTTPS URL of the Antigravity Enterprise Gateway (required unless -Reset is specified).

.PARAMETER ApiKey
    Personal LiteLLM virtual API key minted from the Developer Portal (required in `env` mode).

.PARAMETER Mode
    Configuration mode: `env` (default), `broker`, `mdm`, or `mtls`.

.PARAMETER Code
    Optional 5-minute Partner Portal / ThaID bootstrap code for 1-step `-Mode broker` enrollment.

.PARAMETER BrokerUrl
    Optional Broker API base URL override for `-Mode broker` (defaults to `<GatewayUrl>/agy-broker`).

.PARAMETER ControlPlaneUrl
    Optional Control Plane base URL passed to `agy-connect login`.

.PARAMETER Port
    Local loopback proxy port for `-Mode broker` (default: 8787).

.PARAMETER NoBrowser
    Do not open the OS browser automatically during `-Mode broker` login.

.PARAMETER NoService
    Do not install or start the `AntigravityConnect` Scheduled Task in `-Mode broker`.

.PARAMETER CaCertPath
    Optional custom CA certificate path to include in `mdm` / `mtls` admin_settings.json.

.PARAMETER SkipTest
    Skip `agy models` and live inference verification after configuration.

.PARAMETER Reset
    Stop `AntigravityConnect` scheduled task, clear User gateway env vars, and restore
    `%USERPROFILE%\.config\antigravity\backups\original-config.json` cleanly.

.EXAMPLE
    .\client\setup\setup_laptop_windows.ps1 `
      -Mode broker `
      -GatewayUrl "https://agy-gateway.company.com" `
      -Code "<BOOTSTRAP_CODE>"

.EXAMPLE
    .\client\setup\setup_laptop_windows.ps1 `
      -GatewayUrl "https://agy-gateway.company.com" `
      -ApiKey "sk-..."

.EXAMPLE
    .\client\setup\setup_laptop_windows.ps1 -Reset
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $false)]
    [string]$GatewayUrl = "",

    [Parameter(Mandatory = $false)]
    [string]$BrokerUrl = "",

    [Parameter(Mandatory = $false)]
    [string]$ControlPlaneUrl = "",

    [Parameter(Mandatory = $false)]
    [string]$Code = "",

    [Parameter(Mandatory = $false)]
    [ValidateRange(1, 65535)]
    [int]$Port = 8787,

    [Parameter(Mandatory = $false)]
    [string]$ApiKey = "",

    [Parameter(Mandatory = $false)]
    [ValidateSet("env", "broker", "mdm", "mtls")]
    [string]$Mode = "env",

    [Parameter(Mandatory = $false)]
    [string]$ClientCertPath = "",

    [Parameter(Mandatory = $false)]
    [string]$ClientKeyPath = "",

    [Parameter(Mandatory = $false)]
    [string]$CaCertPath = "",

    [Parameter(Mandatory = $false)]
    [switch]$SkipTest,

    [Parameter(Mandatory = $false)]
    [switch]$NoOtel,

    [Parameter(Mandatory = $false)]
    [switch]$NoBrowser,

    [Parameter(Mandatory = $false)]
    [switch]$NoService,

    [Parameter(Mandatory = $false)]
    [switch]$Reset
)

$ErrorActionPreference = "Stop"

$UserConfigDir      = Join-Path (Join-Path $env:USERPROFILE ".gemini") "config"
$UserConfigPath     = Join-Path $UserConfigDir "config.json"
$LocalAppBase       = if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE "AppData\Local" }
$LocalAgyDir        = Join-Path $LocalAppBase "Antigravity"
$LocalBinDir        = Join-Path $LocalAgyDir "bin"
$UserAgyConfigDir   = Join-Path (Join-Path $env:USERPROFILE ".config") "antigravity"
$BackupDir          = Join-Path $UserAgyConfigDir "backups"
$BackupConfigPath   = Join-Path $BackupDir "original-config.json"
$BackupMetaPath     = Join-Path $BackupDir "metadata.json"
$BackupAbsentPath   = Join-Path $BackupDir "original-config.absent"
$LegacyBackupDir    = Join-Path $LocalAgyDir "backups"
$AltAgyBackupConfig = Join-Path $LegacyBackupDir "original-config.json"
$AltAgyBackupMeta   = Join-Path $LegacyBackupDir "metadata.json"
$AltAgyBackupAbsent = Join-Path $LegacyBackupDir "original-config.absent"
$UserGatewayEnvFile = Join-Path $UserAgyConfigDir "gateway.env"
$DpapiCredFile      = Join-Path (Join-Path $LocalAgyDir "agy-connect") "credentials.dpapi"

$AllGatewayEnvNames = @(
    "AGY_LLM_GATEWAY_URL",
    "AGY_LLM_GATEWAY_API_KEY",
    "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
    "AGY_LLM_GATEWAY_HEADERS",
    "AGY_LLM_GATEWAY_MODELS",
    "AGY_LLM_GATEWAY_TIER_FLASH_LITE",
    "AGY_LLM_GATEWAY_TIER_FLASH",
    "AGY_LLM_GATEWAY_TIER_PRO",
    "ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT",
    "ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL",
    "ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS"
)

function Convert-ToOrderedHashtable {
    param($InputObject)
    $ht = [ordered]@{}
    if ($null -eq $InputObject) { return $ht }
    if ($InputObject -is [System.Collections.IDictionary]) {
        foreach ($k in $InputObject.Keys) { $ht[$k] = $InputObject[$k] }
        return $ht
    }
    foreach ($prop in $InputObject.PSObject.Properties) {
        $ht[$prop.Name] = $prop.Value
    }
    return $ht
}

function Set-OwnerOnlyUserAcl {
    param([string]$FilePath)
    $currentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls $FilePath /inheritance:r /grant:r "SYSTEM:(F)" "${currentUser}:(F)" | Out-Null
}

function Backup-OriginalUserConfig {
    if (-not (Test-Path -LiteralPath $BackupDir)) {
        New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null
    }
    if ((Test-Path -LiteralPath $BackupConfigPath) -or (Test-Path -LiteralPath $BackupMetaPath) -or (Test-Path -LiteralPath $BackupAbsentPath)) {
        Write-Host "[OK] Existing pre-install backup preserved in $BackupDir" -ForegroundColor Green
        return
    }

    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $meta = [ordered]@{
        version       = 1
        backedUpAt    = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
        existedBefore = $false
    }

    if (Test-Path -LiteralPath $UserConfigPath) {
        Copy-Item -LiteralPath $UserConfigPath -Destination $BackupConfigPath -Force
        Set-OwnerOnlyUserAcl -FilePath $BackupConfigPath
        $hash = (Get-FileHash -LiteralPath $BackupConfigPath -Algorithm SHA256).Hash.ToLowerInvariant()
        $meta["existedBefore"] = $true
        $meta["originalConfigSha256"] = $hash
        Write-Host "[OK] Backed up original Antigravity config to $BackupConfigPath (owner-only ACL)" -ForegroundColor Green
    }
    else {
        [System.IO.File]::WriteAllText($BackupAbsentPath, "", $utf8NoBom)
        Set-OwnerOnlyUserAcl -FilePath $BackupAbsentPath
        Write-Host "[OK] Recorded pre-install baseline (no existing $UserConfigPath) in $BackupDir" -ForegroundColor Green
    }

    [System.IO.File]::WriteAllText($BackupMetaPath, (($meta | ConvertTo-Json -Depth 5) + "`n"), $utf8NoBom)
    Set-OwnerOnlyUserAcl -FilePath $BackupMetaPath
}

function Stop-AntigravityConnectIfPresent {
    $candidates = @(
        (Join-Path $LocalBinDir "agy-connect.exe"),
        (Join-Path (Join-Path $env:ProgramFiles "Antigravity") "agy-connect.exe")
    )
    $cmdFound = Get-Command "agy-connect.exe" -ErrorAction SilentlyContinue
    if ($cmdFound) {
        $candidates = @($cmdFound.Source) + $candidates
    }
    foreach ($bin in ($candidates | Select-Object -Unique)) {
        if (-not [string]::IsNullOrWhiteSpace($bin) -and (Test-Path -LiteralPath $bin)) {
            Write-Host "==> Revoking local agy-connect broker session..." -ForegroundColor Cyan
            try {
                & $bin logout 2>$null | Out-Null
            }
            catch {
                # Non-fatal if device was never enrolled
            }
            break
        }
    }

    # Stop & remove AntigravityConnect Scheduled Task if present
    $taskRemoved = $false
    if (Get-Command "Get-ScheduledTask" -ErrorAction SilentlyContinue) {
        $task = Get-ScheduledTask -TaskName "AntigravityConnect" -ErrorAction SilentlyContinue
        if ($null -ne $task) {
            try { Stop-ScheduledTask -TaskName "AntigravityConnect" -ErrorAction SilentlyContinue } catch {}
            try {
                Unregister-ScheduledTask -TaskName "AntigravityConnect" -Confirm:$false -ErrorAction Stop
                $taskRemoved = $true
            }
            catch {
                # Fall back to schtasks below
            }
        }
    }
    if (-not $taskRemoved) {
        & schtasks.exe /End /TN "AntigravityConnect" 2>$null | Out-Null
        $delOut = & schtasks.exe /Delete /TN "AntigravityConnect" /F 2>&1
        if ($LASTEXITCODE -eq 0) {
            $taskRemoved = $true
        }
    }
    if ($taskRemoved) {
        Write-Host "[OK] Stopped and removed Scheduled Task 'AntigravityConnect'." -ForegroundColor Green
    }

    # Stop any running agy-connect processes
    $procs = Get-Process -Name "agy-connect" -ErrorAction SilentlyContinue
    if ($procs) {
        $procs | Stop-Process -Force -ErrorAction SilentlyContinue
        Write-Host "[OK] Stopped running agy-connect background process." -ForegroundColor Green
    }

    if (Test-Path -LiteralPath $DpapiCredFile) {
        Remove-Item -LiteralPath $DpapiCredFile -Force -ErrorAction SilentlyContinue
    }
}

function Strip-GatewayKeysFromConfig {
    param([bool]$RemoveIfEmpty = $false)
    if (-not (Test-Path -LiteralPath $UserConfigPath)) { return }
    try {
        $raw = Get-Content -LiteralPath $UserConfigPath -Raw -Encoding UTF8
        $obj = if ([string]::IsNullOrWhiteSpace($raw)) { [ordered]@{} } else { Convert-ToOrderedHashtable ($raw | ConvertFrom-Json) }
        $changed = $false
        foreach ($k in @("gateway", "models")) {
            if ($obj.Contains($k)) {
                $obj.Remove($k)
                $changed = $true
            }
        }
        if ($RemoveIfEmpty -and $obj.Count -eq 0) {
            Remove-Item -LiteralPath $UserConfigPath -Force
            Write-Host "[OK] Removed $UserConfigPath (did not exist prior to gateway setup)." -ForegroundColor Green
        }
        elseif ($changed) {
            $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
            [System.IO.File]::WriteAllText($UserConfigPath, (($obj | ConvertTo-Json -Depth 10) + "`n"), $utf8NoBom)
            Set-OwnerOnlyUserAcl -FilePath $UserConfigPath
            Write-Host "[OK] Removed gateway/models keys from $UserConfigPath (other user settings preserved)." -ForegroundColor Green
        }
        else {
            Write-Host "[OK] No gateway/models keys present in $UserConfigPath." -ForegroundColor Green
        }
    }
    catch {
        Write-Warning "Could not parse $UserConfigPath; remove 'gateway' and 'models' keys manually if present."
    }
}

function Add-DirectoryToUserPath {
    param([string]$DirPath)
    $currentPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $segments = if ([string]::IsNullOrWhiteSpace($currentPath)) { @() } else { $currentPath.Split(";") | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } }
    $alreadyPresent = $false
    foreach ($seg in $segments) {
        if ($seg.Trim().TrimEnd("\").Equals($DirPath.Trim().TrimEnd("\"), [System.StringComparison]::OrdinalIgnoreCase)) {
            $alreadyPresent = $true
            break
        }
    }
    if (-not $alreadyPresent) {
        $newPath = if ([string]::IsNullOrWhiteSpace($currentPath)) { $DirPath } else { "$currentPath;$DirPath" }
        [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
    }
    if (-not ($env:Path.Split(";") | Where-Object { $_.Trim().TrimEnd("\").Equals($DirPath.Trim().TrimEnd("\"), [System.StringComparison]::OrdinalIgnoreCase) })) {
        $env:Path = "$DirPath;$env:Path"
    }
}

function Get-WindowsBinaryArch {
    $arch = $env:PROCESSOR_ARCHITECTURE
    if ($env:PROCESSOR_ARCHITEW6432) {
        $arch = $env:PROCESSOR_ARCHITEW6432
    }
    switch ($arch.ToUpperInvariant()) {
        "AMD64" { return "amd64" }
        "ARM64" { return "arm64" }
        default { throw "Unsupported Windows architecture '$arch' for agy-connect (supported: amd64, arm64)." }
    }
}

function Install-VerifiedAgyConnect {
    param(
        [string]$SetupBaseUrl,
        [string]$DestPath
    )
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $binArch = Get-WindowsBinaryArch
    $checksumsUrl = "$SetupBaseUrl/checksums.txt"
    $binaryUrl    = "$SetupBaseUrl/binary/windows/$binArch"

    $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-connect-setup-" + [Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $tempDir -Force | Out-Null
    try {
        $checksumsFile = Join-Path $tempDir "checksums.txt"
        $binaryTmp     = Join-Path $tempDir "agy-connect.exe"

        Write-Host "==> Downloading agy-connect checksums ($checksumsUrl)..." -ForegroundColor Cyan
        Invoke-WebRequest -Uri $checksumsUrl -OutFile $checksumsFile -UseBasicParsing -TimeoutSec 30

        Write-Host "==> Downloading agy-connect (windows/$binArch) from $binaryUrl..." -ForegroundColor Cyan
        Invoke-WebRequest -Uri $binaryUrl -OutFile $binaryTmp -UseBasicParsing -TimeoutSec 120

        $expectedSha = ""
        foreach ($line in (Get-Content -LiteralPath $checksumsFile -Encoding UTF8)) {
            $trimmed = $line.Trim()
            if ([string]::IsNullOrWhiteSpace($trimmed)) { continue }
            $parts = $trimmed -split "\s+"
            if ($parts.Count -lt 2) { continue }
            $hashCandidate = $parts[0].ToLowerInvariant()
            $fileCandidate = $parts[1].TrimStart("*")
            if ($hashCandidate -match "^[0-9a-f]{64}$" -and (
                $fileCandidate -eq "agy-connect-windows-$binArch.exe" -or
                $fileCandidate -eq "agy-connect_windows_${binArch}.exe" -or
                $fileCandidate -eq "agy-connect-windows-$binArch" -or
                $fileCandidate -eq "windows/$binArch" -or
                $fileCandidate -eq "binary/windows/$binArch" -or
                $fileCandidate -match "agy-connect[-_]windows[-_]$binArch(\.exe)?$"
            )) {
                $expectedSha = $hashCandidate
                break
            }
        }

        if ([string]::IsNullOrWhiteSpace($expectedSha)) {
            throw "No SHA-256 checksum entry for 'windows/$binArch' found in $checksumsUrl."
        }

        $actualSha = (Get-FileHash -LiteralPath $binaryTmp -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualSha -ne $expectedSha) {
            throw "SHA-256 checksum mismatch for agy-connect (windows/$binArch)! Expected: $expectedSha, Actual: $actualSha"
        }
        Write-Host "[OK] Verified agy-connect.exe SHA-256 ($actualSha)" -ForegroundColor Green

        $destDir = Split-Path -Path $DestPath -Parent
        if (-not (Test-Path -LiteralPath $destDir)) {
            New-Item -ItemType Directory -Path $destDir -Force | Out-Null
        }
        # Stop any running process before replacing binary
        Get-Process -Name "agy-connect" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
        Copy-Item -LiteralPath $binaryTmp -Destination $DestPath -Force
        Write-Host "[OK] Installed agy-connect.exe to $DestPath" -ForegroundColor Green
    }
    finally {
        Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

if ($Reset) {
    Write-Host "==> Reverting Antigravity Enterprise Gateway user configuration..." -ForegroundColor Cyan

    # 1. Stop AntigravityConnect Scheduled Task & agy-connect daemon if present
    Stop-AntigravityConnectIfPresent

    # 2. Clear User-scoped gateway & OTLP environment variables
    foreach ($name in $AllGatewayEnvNames) {
        [Environment]::SetEnvironmentVariable($name, $null, "User")
        Remove-Item -Path ("Env:" + $name) -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $UserGatewayEnvFile) {
        Remove-Item -LiteralPath $UserGatewayEnvFile -Force -ErrorAction SilentlyContinue
    }

    # 3. Restore original backup cleanly from %USERPROFILE%\.config\antigravity\backups\original-config.json
    #    (with backward-compatible fallback to legacy %LOCALAPPDATA%\Antigravity\backups\original-config.json)
    $restoredFromBackup = $false
    foreach ($candidateBackup in @($BackupConfigPath, $AltAgyBackupConfig)) {
        if (Test-Path -LiteralPath $candidateBackup) {
            if (-not (Test-Path -LiteralPath $UserConfigDir)) {
                New-Item -ItemType Directory -Path $UserConfigDir -Force | Out-Null
            }
            Copy-Item -LiteralPath $candidateBackup -Destination $UserConfigPath -Force
            Set-OwnerOnlyUserAcl -FilePath $UserConfigPath
            Write-Host "[OK] Restored exact pre-install backup from $candidateBackup to $UserConfigPath (owner-only ACL)." -ForegroundColor Green
            Remove-Item -LiteralPath $candidateBackup -Force -ErrorAction SilentlyContinue
            $restoredFromBackup = $true
            break
        }
    }

    if (-not $restoredFromBackup) {
        $wasAbsent = (Test-Path -LiteralPath $BackupAbsentPath) -or (Test-Path -LiteralPath $AltAgyBackupAbsent)
        if (-not $wasAbsent -and (Test-Path -LiteralPath $BackupMetaPath)) {
            try {
                $m = Get-Content -LiteralPath $BackupMetaPath -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($null -ne $m -and $m.existedBefore -eq $false) { $wasAbsent = $true }
            }
            catch {}
        }
        if (-not $wasAbsent -and (Test-Path -LiteralPath $AltAgyBackupMeta)) {
            try {
                $m2 = Get-Content -LiteralPath $AltAgyBackupMeta -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($null -ne $m2 -and $m2.existedBefore -eq $false) { $wasAbsent = $true }
            }
            catch {}
        }
        Strip-GatewayKeysFromConfig -RemoveIfEmpty $wasAbsent
    }

    foreach ($stale in @($BackupMetaPath, $BackupAbsentPath, $AltAgyBackupMeta, $AltAgyBackupAbsent)) {
        if (Test-Path -LiteralPath $stale) {
            Remove-Item -LiteralPath $stale -Force -ErrorAction SilentlyContinue
        }
    }

    Write-Host "Reset complete. Restart Antigravity App / CLI to sign in normally." -ForegroundColor Green
    exit 0
}

# Normalize and validate Gateway URL
$GatewayUrl      = $GatewayUrl.Trim().TrimEnd("/")
$BrokerUrl       = $BrokerUrl.Trim().TrimEnd("/")
$ControlPlaneUrl = $ControlPlaneUrl.Trim().TrimEnd("/")
if ([string]::IsNullOrWhiteSpace($GatewayUrl) -or $GatewayUrl -notmatch "^https?://") {
    throw "-GatewayUrl is required and must start with https:// or http:// (got '$GatewayUrl')."
}

if ($Mode -eq "env" -and [string]::IsNullOrWhiteSpace($ApiKey)) {
    throw "-ApiKey is required when -Mode is 'env'."
}

$ModelsCsv     = "gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon"
$TierFlashLite = "gemini-4-hydrogen"
$TierFlash     = "gemini-4-hydrogen"
$TierPro       = "gemini-4-neon"

function Write-UnifiedUserConfig {
    param(
        [string]$Url,
        [string]$Key,
        [bool]$KeyOnly = $false
    )
    if (-not (Test-Path -LiteralPath $UserConfigDir)) {
        New-Item -ItemType Directory -Path $UserConfigDir -Force | Out-Null
    }
    $existing = [ordered]@{}
    if (Test-Path -LiteralPath $UserConfigPath) {
        try {
            $raw = Get-Content -LiteralPath $UserConfigPath -Raw -Encoding UTF8
            if (-not [string]::IsNullOrWhiteSpace($raw)) {
                $existing = Convert-ToOrderedHashtable ($raw | ConvertFrom-Json)
            }
        }
        catch {
            $existing = [ordered]@{}
        }
    }

    if ($KeyOnly) {
        $gw = if ($existing.Contains("gateway")) { Convert-ToOrderedHashtable $existing["gateway"] } else { [ordered]@{} }
        $gw["apiKey"] = $Key
        $existing["gateway"] = $gw
    }
    else {
        $existing["gateway"] = [ordered]@{
            enabled       = $true
            url           = $Url
            apiKey        = $Key
            wireProtocol  = "genai"
            routeWebFetch = $false
        }
        $existing["models"] = [ordered]@{
            defaultModelId = "gemini-4-hydrogen"
            list           = @(
                [ordered]@{ modelId = "gemini-4-hydrogen"; displayName = "Gemini 4 Hydrogen (Workhorse)"; provider = "google"; supportsThinking = $true },
                [ordered]@{ modelId = "gemini-4-neon"; displayName = "Gemini 4 Neon (Balanced Pro)"; provider = "google"; supportsThinking = $true },
                [ordered]@{ modelId = "gemini-4-carbon"; displayName = "Gemini 4 Carbon (Frontier Reasoning)"; provider = "google"; supportsThinking = $true },
                [ordered]@{ modelId = "gemini-4-argon"; displayName = "Gemini 4 Argon (Frontier Reasoning)"; provider = "google"; supportsThinking = $true }
            )
            tiers          = [ordered]@{
                flashLite = @($TierFlashLite)
                flash     = @($TierFlash)
                pro       = @($TierPro, "gemini-4-carbon", "gemini-4-argon")
            }
        }
    }

    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($UserConfigPath, (($existing | ConvertTo-Json -Depth 10) + "`n"), $utf8NoBom)
    Set-OwnerOnlyUserAcl -FilePath $UserConfigPath
    Write-Host "[OK] Updated unified Antigravity user config $UserConfigPath (owner-only ACL; covers App, CLI, VS Code & Visual Studio)." -ForegroundColor Green
}

function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if ($Mode -eq "broker") {
    # Back up pre-install config into %USERPROFILE%\.config\antigravity\backups\original-config.json FIRST
    Backup-OriginalUserConfig

    $effectiveBrokerUrl = if (-not [string]::IsNullOrWhiteSpace($BrokerUrl)) { $BrokerUrl } else { "$GatewayUrl/agy-broker" }
    $setupBaseUrl       = "$GatewayUrl/agy-broker/setup"
    $agyConnectExe      = Join-Path $LocalBinDir "agy-connect.exe"

    Install-VerifiedAgyConnect -SetupBaseUrl $setupBaseUrl -DestPath $agyConnectExe
    Add-DirectoryToUserPath -DirPath $LocalBinDir

    $loginArgs = @(
        "login",
        "--gateway-url", $GatewayUrl,
        "--broker-url", $effectiveBrokerUrl,
        "--port", "$Port"
    )
    if (-not [string]::IsNullOrWhiteSpace($ControlPlaneUrl)) {
        $loginArgs += @("--control-plane", $ControlPlaneUrl)
    }
    if (-not [string]::IsNullOrWhiteSpace($Code)) {
        $loginArgs += @("--code", $Code)
    }
    if ($NoBrowser) {
        $loginArgs += "--no-browser"
    }
    if ($NoService) {
        $loginArgs += "--no-service"
    }
    if ($NoOtel) {
        $loginArgs += "--no-otel"
    }

    Write-Host "==> Running agy-connect.exe login (Zero-Key-Exposure ES256 + RFC 9449 DPoP)..." -ForegroundColor Cyan
    & $agyConnectExe @loginArgs
    if ($LASTEXITCODE -ne 0) {
        throw "agy-connect.exe login failed with exit code $LASTEXITCODE."
    }

    # Reload User env vars into current process for immediate smoke testing
    foreach ($name in $AllGatewayEnvNames) {
        $val = [Environment]::GetEnvironmentVariable($name, "User")
        if (-not [string]::IsNullOrWhiteSpace($val)) {
            Set-Item -Path ("Env:" + $name) -Value $val
        }
    }

    Write-Host "`n[OK] Zero-Key-Exposure broker mode is active on http://127.0.0.1:$Port." -ForegroundColor Green
    Write-Host "     To restore your original pre-install configuration cleanly at any time, run:" -ForegroundColor Green
    Write-Host "       .\client\setup\setup_laptop_windows.ps1 -Reset"
}
elseif ($Mode -eq "mtls") {
    if (-not (Test-IsAdministrator)) {
        throw "mTLS mode requires an elevated Administrator PowerShell prompt to install certs and %ProgramData%\Antigravity\admin_settings.json."
    }
    if ([string]::IsNullOrWhiteSpace($ClientCertPath) -or [string]::IsNullOrWhiteSpace($ClientKeyPath)) {
        throw "mTLS mode requires -ClientCertPath <client.pem> and -ClientKeyPath <client.key>."
    }
    if (-not (Test-Path -LiteralPath $ClientCertPath)) {
        throw "Client certificate file not found: $ClientCertPath"
    }
    if (-not (Test-Path -LiteralPath $ClientKeyPath)) {
        throw "Client private key file not found: $ClientKeyPath"
    }

    Backup-OriginalUserConfig

    $mdmDir = Join-Path $env:ProgramData "Antigravity"
    $certDir = Join-Path $mdmDir "certs"
    $installedCert = Join-Path $certDir "client.pem"
    $installedKey = Join-Path $certDir "client.key"
    $installedCa = ""
    $settingsPath = Join-Path $mdmDir "admin_settings.json"

    New-Item -ItemType Directory -Path $certDir -Force | Out-Null
    Copy-Item -LiteralPath $ClientCertPath -Destination $installedCert -Force
    Copy-Item -LiteralPath $ClientKeyPath -Destination $installedKey -Force
    & icacls $installedCert /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)" "Users:(R)" | Out-Null
    $currentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls $installedKey /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)" "${currentUser}:(R)" | Out-Null

    if (-not [string]::IsNullOrWhiteSpace($CaCertPath)) {
        if (-not (Test-Path -LiteralPath $CaCertPath)) {
            throw "CA certificate file not found: $CaCertPath"
        }
        $installedCa = Join-Path $certDir "corp-ca.pem"
        Copy-Item -LiteralPath $CaCertPath -Destination $installedCa -Force
        & icacls $installedCa /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)" "Users:(R)" | Out-Null
    }

    $settingsObj = [ordered]@{}
    if (-not [string]::IsNullOrWhiteSpace($installedCa)) {
        $settingsObj["caCertPath"] = $installedCa
    }
    $settingsObj["gateway"] = [ordered]@{
        enabled        = $true
        url            = $GatewayUrl
        wireProtocol   = "genai"
        apiKey         = "mtls-workstation-managed"
        clientCertPath = $installedCert
        clientKeyPath  = $installedKey
        routeWebFetch  = $true
        customHeaders  = [ordered]@{
            "X-Enterprise-Deployment" = "mtls-workstation-cert"
        }
    }
    $settingsObj["models"] = [ordered]@{
        defaultModelId = "gemini-4-hydrogen"
        list           = @(
            [ordered]@{ modelId = "gemini-4-hydrogen"; displayName = "Gemini 4 Hydrogen (Workhorse)"; provider = "google"; supportsThinking = $true },
            [ordered]@{ modelId = "gemini-4-neon"; displayName = "Gemini 4 Neon (Balanced Pro)"; provider = "google"; supportsThinking = $true },
            [ordered]@{ modelId = "gemini-4-carbon"; displayName = "Gemini 4 Carbon (Frontier Reasoning)"; provider = "google"; supportsThinking = $true },
            [ordered]@{ modelId = "gemini-4-argon"; displayName = "Gemini 4 Argon (Frontier Reasoning)"; provider = "google"; supportsThinking = $true }
        )
        tiers          = [ordered]@{
            flashLite = @($TierFlashLite)
            flash     = @($TierFlash)
            pro       = @($TierPro, "gemini-4-carbon", "gemini-4-argon")
        }
    }
    $settingsObj["authControls"] = [ordered]@{
        disableConsumerLogin = $true
    }

    $jsonContent = ($settingsObj | ConvertTo-Json -Depth 10) + "`n"
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($settingsPath, $jsonContent, $utf8NoBom)
    & icacls $settingsPath /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)" "Users:(R)" | Out-Null

    # Remove legacy Phase 1 personal API key & OTLP auth header env vars so workstation authenticates via mTLS exclusively
    foreach ($staleVar in @("AGY_LLM_GATEWAY_API_KEY", "ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS")) {
        [Environment]::SetEnvironmentVariable($staleVar, $null, "User")
        Remove-Item -Path ("Env:" + $staleVar) -ErrorAction SilentlyContinue
    }
    if (-not $NoOtel) {
        $gwTrimmed = $GatewayUrl.TrimEnd('/')
        $otelEndpoint = "$gwTrimmed/agy-otel"
        [Environment]::SetEnvironmentVariable("ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT", $otelEndpoint, "User")
        [Environment]::SetEnvironmentVariable("ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf", "User")
        $env:ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT = $otelEndpoint
        $env:ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL = "http/protobuf"
        Write-Host "[OK] Persisted User-scoped OTLP telemetry env vars ($otelEndpoint, protocol=http/protobuf)." -ForegroundColor Green
    }
    else {
        foreach ($otelVar in @("ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT", "ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL")) {
            [Environment]::SetEnvironmentVariable($otelVar, $null, "User")
            Remove-Item -Path ("Env:" + $otelVar) -ErrorAction SilentlyContinue
        }
    }

    Write-Host "[OK] Installed mTLS workstation certificate ($installedCert), private key ($installedKey), and locked $settingsPath." -ForegroundColor Green
    Write-Host "     Launch Antigravity App, VS Code, or 'agy' directly — zero API key and zero login required."
}
elseif ($Mode -eq "env") {
    Backup-OriginalUserConfig

    Write-Host "==> Configuring unified Antigravity user config & User-scoped AGY_LLM_GATEWAY_* environment variables..." -ForegroundColor Cyan
    Write-UnifiedUserConfig -Url $GatewayUrl -Key $ApiKey -KeyOnly $false

    $envVars = [ordered]@{
        "AGY_LLM_GATEWAY_URL"             = $GatewayUrl
        "AGY_LLM_GATEWAY_API_KEY"         = $ApiKey
        "AGY_LLM_GATEWAY_WIRE_PROTOCOL"   = "genai"
        "AGY_LLM_GATEWAY_MODELS"          = $ModelsCsv
        "AGY_LLM_GATEWAY_TIER_FLASH_LITE" = $TierFlashLite
        "AGY_LLM_GATEWAY_TIER_FLASH"      = $TierFlash
        "AGY_LLM_GATEWAY_TIER_PRO"        = $TierPro
    }
    if (-not $NoOtel) {
        $gwTrimmed = $GatewayUrl.TrimEnd('/')
        $envVars["ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT"] = "$gwTrimmed/agy-otel"
        $envVars["ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL"] = "http/json"
        $envVars["ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS"]  = "Authorization=Bearer $ApiKey"
    }

    foreach ($entry in $envVars.GetEnumerator()) {
        [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value, "User")
        Set-Item -Path ("Env:" + $entry.Key) -Value $entry.Value
    }

    Write-Host "[OK] Persisted User-scoped AGY_LLM_GATEWAY_* environment variables (API key value redacted)." -ForegroundColor Green
    Write-Host "     Launch Antigravity App, VS Code, or 'agy' directly — do NOT click 'Continue with Google Cloud', 'WIF Config', or 'Select Billing Model'."
}
else {
    if (-not (Test-IsAdministrator)) {
        throw "MDM mode requires an elevated Administrator PowerShell prompt to write %ProgramData%\Antigravity\admin_settings.json and apply NTFS ACLs."
    }

    $mdmDir = Join-Path $env:ProgramData "Antigravity"
    $settingsPath = Join-Path $mdmDir "admin_settings.json"

    Write-Host "==> Writing MDM settings to $settingsPath ..." -ForegroundColor Cyan
    if (-not (Test-Path -LiteralPath $mdmDir)) {
        New-Item -ItemType Directory -Path $mdmDir -Force | Out-Null
    }

    $settingsObj = [ordered]@{}
    if (-not [string]::IsNullOrWhiteSpace($CaCertPath)) {
        $settingsObj["caCertPath"] = $CaCertPath
    }

    $settingsObj["gateway"] = [ordered]@{
        enabled       = $true
        url           = $GatewayUrl
        wireProtocol  = "genai"
        routeWebFetch = $false
        customHeaders = [ordered]@{
            "X-Enterprise-Deployment" = "multi-device-mdm"
        }
    }

    $settingsObj["models"] = [ordered]@{
        defaultModelId = "gemini-4-hydrogen"
        list           = @(
            [ordered]@{
                modelId          = "gemini-4-hydrogen"
                displayName      = "Gemini 4 Hydrogen (Workhorse)"
                provider         = "google"
                supportsThinking = $true
            },
            [ordered]@{
                modelId          = "gemini-4-neon"
                displayName      = "Gemini 4 Neon (Balanced Pro)"
                provider         = "google"
                supportsThinking = $true
            },
            [ordered]@{
                modelId          = "gemini-4-carbon"
                displayName      = "Gemini 4 Carbon (Frontier Reasoning)"
                provider         = "google"
                supportsThinking = $true
            },
            [ordered]@{
                modelId          = "gemini-4-argon"
                displayName      = "Gemini 4 Argon (Frontier Reasoning)"
                provider         = "google"
                supportsThinking = $true
            }
        )
        tiers          = [ordered]@{
            flashLite = @($TierFlashLite)
            flash     = @($TierFlash)
            pro       = @($TierPro, "gemini-4-carbon", "gemini-4-argon")
        }
    }

    $settingsObj["authControls"] = [ordered]@{
        disableConsumerLogin = $true
    }

    $jsonContent = ($settingsObj | ConvertTo-Json -Depth 10) + "`n"
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($settingsPath, $jsonContent, $utf8NoBom)

    Write-Host "==> Enforcing strict NTFS ACLs on $settingsPath (SYSTEM:F, Administrators:F, Users:R)..." -ForegroundColor Cyan
    & icacls $settingsPath /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)" "Users:(R)" | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "icacls failed with exit code $LASTEXITCODE while securing $settingsPath."
    }

    Write-Host "[OK] Installed and locked $settingsPath (personal API key is NEVER written to admin_settings.json)." -ForegroundColor Green

    if (-not [string]::IsNullOrWhiteSpace($ApiKey)) {
        Backup-OriginalUserConfig
        Write-UnifiedUserConfig -Url $GatewayUrl -Key $ApiKey -KeyOnly $true
        [Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_API_KEY", $ApiKey, "User")
        $env:AGY_LLM_GATEWAY_API_KEY = $ApiKey
        if (-not $NoOtel) {
            $gwTrimmed = $GatewayUrl.TrimEnd('/')
            $otelEndpoint = "$gwTrimmed/agy-otel"
            $otelHeaders  = "Authorization=Bearer $ApiKey"
            [Environment]::SetEnvironmentVariable("ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT", $otelEndpoint, "User")
            [Environment]::SetEnvironmentVariable("ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL", "http/json", "User")
            [Environment]::SetEnvironmentVariable("ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS", $otelHeaders, "User")
            $env:ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT = $otelEndpoint
            $env:ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL = "http/json"
            $env:ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS  = $otelHeaders
        }
        Write-Host "[OK] Persisted personal key separately in $UserConfigPath and User env var AGY_LLM_GATEWAY_API_KEY." -ForegroundColor Green
    }
    else {
        if (-not $NoOtel) {
            $gwTrimmed = $GatewayUrl.TrimEnd('/')
            $otelEndpoint = "$gwTrimmed/agy-otel"
            [Environment]::SetEnvironmentVariable("ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT", $otelEndpoint, "User")
            [Environment]::SetEnvironmentVariable("ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf", "User")
            $env:ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT = $otelEndpoint
            $env:ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL = "http/protobuf"
            Write-Host "[OK] Persisted User-scoped OTLP telemetry env vars ($otelEndpoint, protocol=http/protobuf)." -ForegroundColor Green
        }
        Write-Host "[INFO] No -ApiKey supplied. Save your personal key in $UserConfigPath or set User env var AGY_LLM_GATEWAY_API_KEY before running agy." -ForegroundColor Yellow
    }
}

if ($SkipTest) {
    Write-Host "`n[INFO] -SkipTest specified; skipping live agy CLI connectivity check." -ForegroundColor Yellow
    exit 0
}

if ($Mode -eq "broker") {
    if ($NoService) {
        Write-Host "`n[INFO] -NoService specified; start 'agy-connect.exe serve --port $Port' and verify with 'agy models'." -ForegroundColor Yellow
        exit 0
    }
    $healthUrl = "http://127.0.0.1:$Port/_agy_connect/health"
    try {
        $healthResp = Invoke-WebRequest -Uri $healthUrl -UseBasicParsing -TimeoutSec 5
        if ($healthResp.StatusCode -eq 200) {
            Write-Host "[PASS] Local agy-connect DPoP proxy is healthy ($healthUrl)." -ForegroundColor Green
        }
    }
    catch {
        Write-Warning "Local agy-connect proxy did not respond yet at $healthUrl; run 'agy-connect.exe status' to inspect."
        exit 0
    }
}

$agyCmd = Get-Command agy -ErrorAction SilentlyContinue
if (-not $agyCmd) {
    Write-Warning "The 'agy' CLI was not found on PATH."
    Write-Host "Install the Antigravity CLI for Windows, open a new PowerShell window, and verify with:"
    Write-Host '  agy models'
    Write-Host '  agy --model gemini-4-hydrogen -p "What is 2 + 2? Answer with only the digit 4."'
    exit 1
}

Write-Host "`n==> Running end-to-end connectivity test via agy CLI..." -ForegroundColor Cyan
$agyVersion = (& agy --version 2>&1 | Select-Object -First 1)
Write-Host "[OK] Detected agy CLI: $agyVersion" -ForegroundColor Green

$savedEnv = @{}
if ($Mode -eq "mtls") {
    foreach ($k in @(
        "AGY_LLM_GATEWAY_URL",
        "AGY_LLM_GATEWAY_API_KEY",
        "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
        "AGY_LLM_GATEWAY_HEADERS",
        "AGY_LLM_GATEWAY_MODELS",
        "AGY_LLM_GATEWAY_TIER_FLASH_LITE",
        "AGY_LLM_GATEWAY_TIER_FLASH",
        "AGY_LLM_GATEWAY_TIER_PRO"
    )) {
        $savedEnv[$k] = [Environment]::GetEnvironmentVariable($k, "Process")
        Remove-Item -Path ("Env:" + $k) -ErrorAction SilentlyContinue
    }
}
elseif ($Mode -eq "mdm") {
    $effectiveKey = if (-not [string]::IsNullOrWhiteSpace($ApiKey)) { $ApiKey } else { $env:AGY_LLM_GATEWAY_API_KEY }
    if ([string]::IsNullOrWhiteSpace($effectiveKey)) {
        Write-Host "[INFO] Skipping live prompt test in mdm mode because no -ApiKey or AGY_LLM_GATEWAY_API_KEY is set." -ForegroundColor Yellow
        exit 0
    }
    # Clear URL/model env overrides during test to prove MDM admin_settings.json is active
    foreach ($k in @(
        "AGY_LLM_GATEWAY_URL",
        "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
        "AGY_LLM_GATEWAY_MODELS",
        "AGY_LLM_GATEWAY_TIER_FLASH_LITE",
        "AGY_LLM_GATEWAY_TIER_FLASH",
        "AGY_LLM_GATEWAY_TIER_PRO"
    )) {
        $savedEnv[$k] = [Environment]::GetEnvironmentVariable($k, "Process")
        Remove-Item -Path ("Env:" + $k) -ErrorAction SilentlyContinue
    }
    $env:AGY_LLM_GATEWAY_API_KEY = $effectiveKey
}

try {
    $modelsOutput = (& agy models 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) {
        throw "'agy models' failed (exit $LASTEXITCODE):`n$modelsOutput"
    }
    Write-Host "[PASS] agy models succeeded." -ForegroundColor Green

    $promptOutput = (& agy --model gemini-4-hydrogen -p "What is 2 + 2? Answer with only the digit 4." 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) {
        throw "'agy --model gemini-4-hydrogen -p ...' failed (exit $LASTEXITCODE):`n$promptOutput"
    }

    if ($promptOutput -match "sign in with google|accounts\.google\.com/o/oauth2|please log in") {
        throw "agy CLI prompted for Google sign-in instead of using the Enterprise Gateway!`n$promptOutput"
    }

    if ($promptOutput -notmatch "(^|\D)4(\D|$)") {
        throw "Expected arithmetic answer '4' in agy CLI output, got:`n$promptOutput"
    }

    Write-Host "[PASS] End-to-end gateway inference confirmed (2 + 2 = 4)." -ForegroundColor Green
    Write-Host "`nSetup complete! Your Windows workstation is connected to $GatewayUrl (Governed Vertex AI Pay-As-You-Go)." -ForegroundColor Green
    Write-Host "Launch Antigravity App, VS Code, or 'agy' directly — no Google Cloud or WIF sign-in needed." -ForegroundColor Green
}
finally {
    foreach ($entry in $savedEnv.GetEnumerator()) {
        if ($null -ne $entry.Value) {
            Set-Item -Path ("Env:" + $entry.Key) -Value $entry.Value
        }
    }
}
