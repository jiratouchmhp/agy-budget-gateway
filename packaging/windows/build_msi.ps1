<#
.SYNOPSIS
  Builds and optionally Authenticode-signs the Windows WiX v4 MSI installer for AI Enterprise Gateway (agy-connect).

.EXAMPLE
  .\packaging\windows\build_msi.ps1 `
    -BinaryPath .\dist\agy-connect-windows-amd64.exe `
    -Version 2.0.0 `
    -Arch x64 `
    -Scope perUser `
    -OutFile .\dist\agy-connect-windows-amd64.msi
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$BinaryPath,

    [Parameter(Mandatory = $false)]
    [string]$Version = '2.0.0',

    [Parameter(Mandatory = $false)]
    [ValidateSet('x64', 'arm64')]
    [string]$Arch = 'x64',

    [Parameter(Mandatory = $false)]
    [ValidateSet('perUser', 'perMachine')]
    [string]$Scope = 'perUser',

    [Parameter(Mandatory = $true)]
    [string]$OutFile
)

$ErrorActionPreference = 'Stop'

$script:ImportedThumbprint = $null
$script:ResolvedThumbprint = $null
$script:ResolvedTimestampUrl = $null
$script:SignToolPath = $null

function Initialize-SigningCertificate {
    $PfxPath = $env:WINDOWS_SIGN_CERT_PFX
    $PfxPass = $env:WINDOWS_SIGN_CERT_PASSWORD
    $Thumbprint = $env:WINDOWS_SIGN_CERT_THUMBPRINT
    $TimestampUrl = if ($env:WINDOWS_SIGN_TIMESTAMP_URL) { $env:WINDOWS_SIGN_TIMESTAMP_URL.Trim() } else { 'https://timestamp.digicert.com' }

    if ([string]::IsNullOrWhiteSpace($PfxPath) -and [string]::IsNullOrWhiteSpace($Thumbprint)) {
        Write-Host "[INFO] Skipping Authenticode signing (no signing env vars configured)." -ForegroundColor Yellow
        return
    }

    if ($TimestampUrl -notmatch '^https://') {
        throw "WINDOWS_SIGN_TIMESTAMP_URL must use https:// (got '$TimestampUrl')."
    }

    $SignTool = Get-Command 'signtool.exe' -ErrorAction SilentlyContinue
    if (-not $SignTool) {
        throw "Authenticode signing requested, but signtool.exe was not found on PATH."
    }

    if (-not [string]::IsNullOrWhiteSpace($Thumbprint)) {
        $script:ResolvedThumbprint = ($Thumbprint -replace '[^0-9A-Fa-f]', '').ToUpperInvariant()
    } else {
        # Import PFX into CurrentUser\My using SecureString so signtool.exe never receives /p on CLI args.
        $importParams = @{
            FilePath          = $PfxPath
            CertStoreLocation = 'Cert:\CurrentUser\My'
        }
        if (-not [string]::IsNullOrWhiteSpace($PfxPass)) {
            $importParams['Password'] = ConvertTo-SecureString -String $PfxPass -AsPlainText -Force
        }
        $imported = Import-PfxCertificate @importParams | Select-Object -First 1
        if ($null -eq $imported -or [string]::IsNullOrWhiteSpace($imported.Thumbprint)) {
            throw "Failed to import signing certificate from $PfxPath into Cert:\CurrentUser\My."
        }
        $script:ImportedThumbprint = $imported.Thumbprint.ToUpperInvariant()
        $script:ResolvedThumbprint = $script:ImportedThumbprint
        Write-Host "==> Imported ephemeral signing certificate into Cert:\CurrentUser\My (thumbprint=$($script:ImportedThumbprint))." -ForegroundColor Cyan
    }

    $script:ResolvedTimestampUrl = $TimestampUrl
    $script:SignToolPath = $SignTool.Source
}

function Invoke-AuthenticodeSign {
    param([Parameter(Mandatory = $true)][string]$FilePath)

    if ([string]::IsNullOrWhiteSpace($script:ResolvedThumbprint)) {
        return
    }

    $SignArgs = @(
        'sign',
        '/fd', 'SHA256',
        '/tr', $script:ResolvedTimestampUrl,
        '/td', 'SHA256',
        '/s', 'My',
        '/sha1', $script:ResolvedThumbprint,
        $FilePath
    )

    Write-Host "==> Signing $FilePath via cert-store signtool.exe..." -ForegroundColor Cyan
    & $script:SignToolPath @SignArgs
    if ($LASTEXITCODE -ne 0) {
        throw "signtool.exe failed with exit code $LASTEXITCODE for $FilePath"
    }
}

try {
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
        throw "WiX v4 CLI ('wix') not found on PATH. Install with: dotnet tool install --global wix --version 4.0.5"
    }

    Initialize-SigningCertificate

    # Sign the embedded binary prior to MSI packaging when signing credentials are configured.
    Invoke-AuthenticodeSign -FilePath $ResolvedBinary

    # Ensure WixToolset.Util.wixext is available for util:CloseApplication.
    $extList = (& $WixCmd.Source extension list -g 2>&1 | Out-String)
    if ($extList -notmatch 'WixToolset\.Util\.wixext') {
        Write-Host "==> Installing WixToolset.Util.wixext/4.0.5..." -ForegroundColor Cyan
        & $WixCmd.Source extension add -g WixToolset.Util.wixext/4.0.5
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to install WixToolset.Util.wixext/4.0.5 (exit code $LASTEXITCODE)"
        }
    }

    Write-Host "==> Compiling WiX v4 MSI ($Arch, scope=$Scope, version=$MsiVersion) -> $OutFile..." -ForegroundColor Cyan
    & $WixCmd.Source build `
        -ext WixToolset.Util.wixext `
        -arch $Arch `
        -d "Version=$MsiVersion" `
        -d "Scope=$Scope" `
        -d "BinaryPath=$ResolvedBinary" `
        -o $OutFile `
        $WxsPath

    if ($LASTEXITCODE -ne 0) {
        throw "wix build failed with exit code $LASTEXITCODE"
    }

    Invoke-AuthenticodeSign -FilePath $OutFile

    $Hash = (Get-FileHash -LiteralPath $OutFile -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-Host "[OK] Built Windows MSI: $OutFile (scope=$Scope, sha256=$Hash)" -ForegroundColor Green
}
finally {
    if (-not [string]::IsNullOrWhiteSpace($script:ImportedThumbprint)) {
        $certItemPath = "Cert:\CurrentUser\My\$($script:ImportedThumbprint)"
        if (Test-Path -LiteralPath $certItemPath) {
            Remove-Item -LiteralPath $certItemPath -Force -ErrorAction SilentlyContinue
            Write-Host "==> Removed ephemeral signing certificate $($script:ImportedThumbprint) from Cert:\CurrentUser\My." -ForegroundColor Cyan
        }
    }
}
