<#
.SYNOPSIS
  Builds and optionally Authenticode-signs the per-user Windows WiX v4 MSI installer for agy-connect.

.EXAMPLE
  .\packaging\windows\build_msi.ps1 `
    -BinaryPath .\dist\agy-connect-windows-amd64.exe `
    -Version 1.1.0 `
    -Arch x64 `
    -OutFile .\dist\agy-connect-windows-amd64.msi
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$BinaryPath,

    [Parameter(Mandatory = $false)]
    [string]$Version = '1.1.0',

    [Parameter(Mandatory = $false)]
    [ValidateSet('x64', 'arm64')]
    [string]$Arch = 'x64',

    [Parameter(Mandatory = $true)]
    [string]$OutFile
)

$ErrorActionPreference = 'Stop'

function Invoke-AuthenticodeSign {
    param([Parameter(Mandatory = $true)][string]$FilePath)

    $PfxPath = $env:WINDOWS_SIGN_CERT_PFX
    $PfxPass = $env:WINDOWS_SIGN_CERT_PASSWORD
    $Thumbprint = $env:WINDOWS_SIGN_CERT_THUMBPRINT
    $TimestampUrl = if ($env:WINDOWS_SIGN_TIMESTAMP_URL) { $env:WINDOWS_SIGN_TIMESTAMP_URL } else { 'http://timestamp.digicert.com' }

    if ([string]::IsNullOrWhiteSpace($PfxPath) -and [string]::IsNullOrWhiteSpace($Thumbprint)) {
        Write-Host "[INFO] Skipping Authenticode signing for $FilePath (no signing env vars configured)." -ForegroundColor Yellow
        return
    }

    $SignTool = Get-Command 'signtool.exe' -ErrorAction SilentlyContinue
    if (-not $SignTool) {
        throw "Authenticode signing requested, but signtool.exe was not found on PATH."
    }

    $SignArgs = @('sign', '/fd', 'SHA256', '/tr', $TimestampUrl, '/td', 'SHA256')
    if (-not [string]::IsNullOrWhiteSpace($PfxPath)) {
        $SignArgs += @('/f', $PfxPath)
        if (-not [string]::IsNullOrWhiteSpace($PfxPass)) {
            $SignArgs += @('/p', $PfxPass)
        }
    } else {
        $SignArgs += @('/sha1', $Thumbprint)
    }
    $SignArgs += $FilePath

    Write-Host "==> Signing $FilePath via signtool.exe..." -ForegroundColor Cyan
    & $SignTool.Source @SignArgs
    if ($LASTEXITCODE -ne 0) {
        throw "signtool.exe failed with exit code $LASTEXITCODE for $FilePath"
    }
}

$ResolvedBinary = (Resolve-Path -LiteralPath $BinaryPath).Path
$WxsPath = Join-Path $PSScriptRoot 'agy-connect.wxs'
$OutDir = Split-Path -Parent $OutFile
if (-not [string]::IsNullOrWhiteSpace($OutDir)) {
    New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
}

# Normalize semver (WiX MSI version requires 3 or 4 dot-separated integers; strip prerelease suffix if present)
$MsiVersion = ($Version -replace '[-+].*$', '')
if ($MsiVersion -notmatch '^\d+\.\d+\.\d+(\.\d+)?$') {
    throw "Invalid MSI version '$Version' (expected numeric major.minor.patch[.build])"
}

$WixCmd = Get-Command 'wix' -ErrorAction SilentlyContinue
if (-not $WixCmd) {
    throw "WiX v4 CLI ('wix') not found on PATH. Install with: dotnet tool install --global wix"
}

# Sign the embedded binary prior to MSI packaging when signing credentials are configured.
Invoke-AuthenticodeSign -FilePath $ResolvedBinary

Write-Host "==> Compiling WiX v4 MSI ($Arch, version $MsiVersion) -> $OutFile..." -ForegroundColor Cyan
& $WixCmd.Source build `
    -arch $Arch `
    -d "Version=$MsiVersion" `
    -d "BinaryPath=$ResolvedBinary" `
    -o $OutFile `
    $WxsPath

if ($LASTEXITCODE -ne 0) {
    throw "wix build failed with exit code $LASTEXITCODE"
}

Invoke-AuthenticodeSign -FilePath $OutFile

$Hash = (Get-FileHash -LiteralPath $OutFile -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Host "[OK] Built Windows MSI: $OutFile (sha256=$Hash)" -ForegroundColor Green
