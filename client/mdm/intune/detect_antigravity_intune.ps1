<#
.SYNOPSIS
    Microsoft Intune Win32 App Custom Detection Script for Antigravity Enterprise Gateway.

.DESCRIPTION
    Intune marks a Win32 App as "Detected" ONLY when this script exits with code 0 AND
    writes a non-empty string to STDOUT. Any missing file, invalid JSON, expired mTLS
    certificate, missing agy-connect binary, or missing Scheduled Task returns exit code 1.

.PARAMETER ExpectedVersion
    Optional semantic version string to enforce during Intune app upgrades.

.PARAMETER ExpectedGatewayUrl
    Optional gateway URL to verify against `%ProgramData%\Antigravity\install-state.json`.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $false)]
    [string]$ExpectedVersion = "",

    [Parameter(Mandatory = $false)]
    [string]$ExpectedGatewayUrl = ""
)

$ErrorActionPreference = "Stop"

$ProgramDataDir = Join-Path $env:ProgramData "Antigravity"
$SettingsPath   = Join-Path $ProgramDataDir "admin_settings.json"
$StatePath      = Join-Path $ProgramDataDir "install-state.json"
$InstalledExe   = Join-Path (Join-Path $env:ProgramFiles "Antigravity") "agy-connect.exe"
$TaskName       = "AntigravityConnect"

try {
    if (-not (Test-Path -LiteralPath $SettingsPath)) {
        exit 1
    }

    $rawSettings = Get-Content -LiteralPath $SettingsPath -Raw -Encoding UTF8
    $settings = $rawSettings | ConvertFrom-Json
    if ($null -eq $settings -or $null -eq $settings.gateway) {
        exit 1
    }

    $installedVersion = "unknown"
    $installedMode = "unknown"
    if (Test-Path -LiteralPath $StatePath) {
        $state = (Get-Content -LiteralPath $StatePath -Raw -Encoding UTF8) | ConvertFrom-Json
        if ($null -ne $state) {
            if (-not [string]::IsNullOrWhiteSpace([string]$state.version)) {
                $installedVersion = [string]$state.version
            }
            if (-not [string]::IsNullOrWhiteSpace([string]$state.mode)) {
                $installedMode = [string]$state.mode
            }
            if (-not [string]::IsNullOrWhiteSpace($ExpectedVersion) -and $installedVersion -ne $ExpectedVersion) {
                exit 1
            }
            if (-not [string]::IsNullOrWhiteSpace($ExpectedGatewayUrl)) {
                $normExpected = $ExpectedGatewayUrl.Trim().TrimEnd("/")
                $normActual = ([string]$state.gatewayUrl).Trim().TrimEnd("/")
                if ($normActual -ne $normExpected) {
                    exit 1
                }
            }
        }
    }
    elseif (-not [string]::IsNullOrWhiteSpace($ExpectedVersion)) {
        exit 1
    }

    # Direct Google Cloud PAYGO mode (gateway.enabled = false with paygo license + GCP project)
    if ($settings.gateway.enabled -is [bool] -and $settings.gateway.enabled -eq $false) {
        if ($null -ne $settings.authControls -and
            $settings.authControls.licenseType -eq "paygo" -and
            -not [string]::IsNullOrWhiteSpace([string]$settings.authControls.gcpProjectId)) {
            Write-Output "Detected Antigravity Enterprise Gateway (mode=direct_paygo, version=$installedVersion, project=$($settings.authControls.gcpProjectId))"
            exit 0
        }
        exit 1
    }

    if (-not ($settings.gateway.enabled -is [bool] -and $settings.gateway.enabled -eq $true)) {
        exit 1
    }

    $gwUrl = [string]$settings.gateway.url
    if ([string]::IsNullOrWhiteSpace($gwUrl)) {
        exit 1
    }

    if ($gwUrl -match "^http://127\.0\.0\.1(:[0-9]+)?") {
        # Zero-Key-Exposure Broker mode verification
        if (-not (Test-Path -LiteralPath $InstalledExe)) {
            exit 1
        }
        $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        if ($null -eq $task) {
            exit 1
        }
        Write-Output "Detected Antigravity Enterprise Gateway (mode=broker, version=$installedVersion, exe=$InstalledExe, task=$TaskName)"
        exit 0
    }
    elseif (-not [string]::IsNullOrWhiteSpace([string]$settings.gateway.clientCertPath)) {
        # Corporate mTLS mode verification
        $certPath = [string]$settings.gateway.clientCertPath
        $keyPath  = [string]$settings.gateway.clientKeyPath
        if (-not (Test-Path -LiteralPath $certPath) -or -not (Test-Path -LiteralPath $keyPath)) {
            exit 1
        }
        $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($certPath)
        $now = Get-Date
        if ($cert.NotAfter -le $now -or $cert.NotBefore -gt $now) {
            exit 1
        }
        Write-Output "Detected Antigravity Enterprise Gateway (mode=mtls, version=$installedVersion, certExpires=$($cert.NotAfter.ToString('yyyy-MM-dd')))"
        exit 0
    }
    else {
        Write-Output "Detected Antigravity Enterprise Gateway (mode=$installedMode, version=$installedVersion, url=$gwUrl)"
        exit 0
    }
}
catch {
    exit 1
}
