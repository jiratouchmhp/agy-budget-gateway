<#
.SYNOPSIS
    Antigravity Enterprise Budget Gateway — Windows PowerShell Laptop Onboarding Script.

.DESCRIPTION
    Configures a Windows developer workstation to route Antigravity App, `agy` CLI,
    VS Code, and Visual Studio directly to the Cloud Run LiteLLM Enterprise Gateway
    over HTTPS (100% Vertex AI Pay-As-You-Go — no Gemini Enterprise seat license and
    no Antigravity Google Cloud / WIF sign-in required):
      - `env` mode (default, zero admin elevation): Safely merges `gateway` + `models`
        into `%USERPROFILE%\.gemini\config\config.json` (locked to current user + SYSTEM)
        AND persists User-scoped AGY_LLM_GATEWAY_* environment variables.
      - `mdm` mode: Writes `%ProgramData%\Antigravity\admin_settings.json` (omitting
        caCertPath for public Cloud Run HTTPS endpoints unless -CaCertPath is supplied)
        and enforces strict NTFS ACLs (`SYSTEM:(F)`, `Administrators:(F)`, `Users:(R)`).
      - `-Reset`: Removes gateway/models entries from `%USERPROFILE%\.gemini\config\config.json`
        and clears User-scoped AGY_LLM_GATEWAY_* environment variables.

.PARAMETER GatewayUrl
    HTTPS URL of the Antigravity Enterprise Gateway (required unless -Reset is specified).

.PARAMETER ApiKey
    Personal LiteLLM virtual API key minted from the Developer Portal (required in `env` mode).

.PARAMETER Mode
    Configuration mode: `env` (default) or `mdm`.

.PARAMETER CaCertPath
    Optional custom CA certificate path to include in `mdm` admin_settings.json. Omit for public HTTPS URLs.

.PARAMETER SkipTest
    Skip `agy models` and live inference verification after configuration.

.PARAMETER Reset
    Remove gateway settings from `%USERPROFILE%\.gemini\config\config.json` and clear User AGY_LLM_GATEWAY_* env vars.

.EXAMPLE
    .\client\setup\setup_laptop_windows.ps1 `
      -GatewayUrl "https://agy-litellm-gateway-pilot-<PROJECT_NUMBER>.asia-southeast1.run.app" `
      -ApiKey "sk-..."

.EXAMPLE
    .\client\setup\setup_laptop_windows.ps1 -Reset
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $false)]
    [string]$GatewayUrl = "",

    [Parameter(Mandatory = $false)]
    [string]$ApiKey = "",

    [Parameter(Mandatory = $false)]
    [ValidateSet("env", "mdm", "mtls")]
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
    [switch]$Reset
)

$ErrorActionPreference = "Stop"

$UserConfigDir  = Join-Path (Join-Path $env:USERPROFILE ".gemini") "config"
$UserConfigPath = Join-Path $UserConfigDir "config.json"

$AllGatewayEnvNames = @(
    "AGY_LLM_GATEWAY_URL",
    "AGY_LLM_GATEWAY_API_KEY",
    "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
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

if ($Reset) {
    Write-Host "==> Removing Antigravity Enterprise Gateway user configuration..." -ForegroundColor Cyan
    foreach ($name in $AllGatewayEnvNames) {
        [Environment]::SetEnvironmentVariable($name, $null, "User")
        Remove-Item -Path ("Env:" + $name) -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $UserConfigPath) {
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
            if ($changed) {
                $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
                [System.IO.File]::WriteAllText($UserConfigPath, (($obj | ConvertTo-Json -Depth 10) + "`n"), $utf8NoBom)
                Set-OwnerOnlyUserAcl -FilePath $UserConfigPath
                Write-Host "[OK] Removed gateway/models keys from $UserConfigPath (other user settings preserved)." -ForegroundColor Green
            }
        }
        catch {
            Write-Warning "Could not parse $UserConfigPath; remove 'gateway' and 'models' keys manually if present."
        }
    }
    Write-Host "Reset complete. Restart Antigravity App / CLI to sign in normally." -ForegroundColor Green
    exit 0
}

# Normalize and validate Gateway URL
$GatewayUrl = $GatewayUrl.Trim().TrimEnd("/")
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

if ($Mode -eq "mtls") {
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

    # Remove legacy Phase 1 personal API key env var so workstation authenticates via mTLS exclusively
    [Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_API_KEY", $null, "User")
    Remove-Item -Path "Env:AGY_LLM_GATEWAY_API_KEY" -ErrorAction SilentlyContinue

    Write-Host "[OK] Installed mTLS workstation certificate ($installedCert), private key ($installedKey), and locked $settingsPath." -ForegroundColor Green
    Write-Host "     Launch Antigravity App, VS Code, or 'agy' directly — zero API key and zero login required."
}
elseif ($Mode -eq "env") {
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
        Write-UnifiedUserConfig -Url $GatewayUrl -Key $ApiKey -KeyOnly $true
        [Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_API_KEY", $ApiKey, "User")
        $env:AGY_LLM_GATEWAY_API_KEY = $ApiKey
        Write-Host "[OK] Persisted personal key separately in $UserConfigPath and User env var AGY_LLM_GATEWAY_API_KEY." -ForegroundColor Green
    }
    else {
        Write-Host "[INFO] No -ApiKey supplied. Save your personal key in $UserConfigPath or set User env var AGY_LLM_GATEWAY_API_KEY before running agy." -ForegroundColor Yellow
    }
}

if ($SkipTest) {
    Write-Host "`n[INFO] -SkipTest specified; skipping live agy CLI connectivity check." -ForegroundColor Yellow
    exit 0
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
    foreach ($k in $AllGatewayEnvNames) {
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
