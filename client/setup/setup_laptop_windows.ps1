<#
.SYNOPSIS
    Antigravity Enterprise Budget Gateway — Windows PowerShell Laptop Onboarding Script.

.DESCRIPTION
    Configures a Windows developer workstation to route `agy` CLI and Antigravity IDE
    clients directly to the Cloud Run LiteLLM Enterprise Gateway over HTTPS:
      - `env` mode (default): Persists User-scoped AGY_LLM_GATEWAY_* environment variables.
      - `mdm` mode: Writes %ProgramData%\Antigravity\admin_settings.json (omitting caCertPath
        for public Cloud Run HTTPS endpoints unless -CaCertPath is supplied) and enforces
        strict NTFS ACLs (`SYSTEM:(F)`, `Administrators:(F)`, `Users:(R)`) via `icacls`.

.PARAMETER GatewayUrl
    HTTPS URL of the Antigravity Enterprise Gateway (e.g. https://agy-litellm-gateway-pilot-<PROJECT_NUMBER>.asia-southeast1.run.app).

.PARAMETER ApiKey
    Personal LiteLLM virtual API key minted from the Developer Portal (required in `env` mode).

.PARAMETER Mode
    Configuration mode: `env` (default) or `mdm`.

.PARAMETER CaCertPath
    Optional custom CA certificate path to include in `mdm` admin_settings.json. Omit for public HTTPS URLs.

.PARAMETER SkipTest
    Skip `agy models` and live inference verification after configuration.

.EXAMPLE
    .\client\setup\setup_laptop_windows.ps1 `
      -GatewayUrl "https://agy-litellm-gateway-pilot-<PROJECT_NUMBER>.asia-southeast1.run.app" `
      -ApiKey "sk-..."

.EXAMPLE
    .\client\setup\setup_laptop_windows.ps1 `
      -GatewayUrl "https://agy-litellm-gateway-pilot-<PROJECT_NUMBER>.asia-southeast1.run.app" `
      -ApiKey "sk-..." `
      -Mode mdm
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$GatewayUrl,

    [Parameter(Mandatory = $false)]
    [string]$ApiKey = "",

    [Parameter(Mandatory = $false)]
    [ValidateSet("env", "mdm")]
    [string]$Mode = "env",

    [Parameter(Mandatory = $false)]
    [string]$CaCertPath = "",

    [Parameter(Mandatory = $false)]
    [switch]$SkipTest
)

$ErrorActionPreference = "Stop"

# Normalize and validate Gateway URL
$GatewayUrl = $GatewayUrl.Trim().TrimEnd("/")
if ($GatewayUrl -notmatch "^https?://") {
    throw "GatewayUrl must start with https:// or http:// (got '$GatewayUrl')."
}

if ($Mode -eq "env" -and [string]::IsNullOrWhiteSpace($ApiKey)) {
    throw "-ApiKey is required when -Mode is 'env'."
}

$ModelsCsv     = "gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon"
$TierFlashLite = "gemini-4-hydrogen"
$TierFlash     = "gemini-4-hydrogen"
$TierPro       = "gemini-4-neon"

function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if ($Mode -eq "env") {
    Write-Host "==> Setting User-scoped AGY_LLM_GATEWAY_* environment variables..." -ForegroundColor Cyan

    $envVars = [ordered]@{
        "AGY_LLM_GATEWAY_URL"             = $GatewayUrl
        "AGY_LLM_GATEWAY_API_KEY"         = $ApiKey
        "AGY_LLM_GATEWAY_WIRE_PROTOCOL"   = "genai"
        "AGY_LLM_GATEWAY_MODELS"          = $ModelsCsv
        "AGY_LLM_GATEWAY_TIER_FLASH_LITE" = $TierFlashLite
        "AGY_LLM_GATEWAY_TIER_FLASH"      = $TierFlash
        "AGY_LLM_GATEWAY_TIER_PRO"        = $TierPro
    }

    foreach ($entry in $envVars.GetEnumerator()) {
        [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value, "User")
        Set-Item -Path ("Env:" + $entry.Key) -Value $entry.Value
    }

    Write-Host "[OK] Persisted User-scoped AGY_LLM_GATEWAY_* environment variables (API key value redacted)." -ForegroundColor Green
    Write-Host "     Open a new PowerShell/Terminal window (or continue in this session) to use 'agy'."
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
        [Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_API_KEY", $ApiKey, "User")
        $env:AGY_LLM_GATEWAY_API_KEY = $ApiKey
        Write-Host "[OK] Persisted User-scoped AGY_LLM_GATEWAY_API_KEY separately." -ForegroundColor Green
    }
    else {
        Write-Host "[INFO] No -ApiKey supplied. Set User env var AGY_LLM_GATEWAY_API_KEY before running agy." -ForegroundColor Yellow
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
if ($Mode -eq "mdm") {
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
    Write-Host "`nSetup complete! Your Windows workstation is connected to $GatewayUrl." -ForegroundColor Green
}
finally {
    foreach ($entry in $savedEnv.GetEnumerator()) {
        if ($null -ne $entry.Value) {
            Set-Item -Path ("Env:" + $entry.Key) -Value $entry.Value
        }
    }
}
