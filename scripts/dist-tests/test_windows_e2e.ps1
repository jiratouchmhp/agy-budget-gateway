<#
.SYNOPSIS
    Real Windows End-to-End Distribution, MSI, DPAPI & Microsoft Intune MDM Test Suite.

.DESCRIPTION
    Runs on `windows-latest` GitHub Actions runners (Administrator):
      1. Cross-compiles `windows/amd64` + `windows/arm64` Go binaries, installs WiX v4 CLI
         if missing, builds BOTH `x64` and `arm64` MSIs via `packaging/windows/build_msi.ps1`,
         generates `SHA256SUMS`, and starts the real local Control Plane + Gateway Relay Shim.
      2. Tests real `msiexec /i` -> HKCU protocol registry + binary -> real `enroll-uri`
         (real Windows DPAPI!) + `serve` + `status` + `doctor` -> real `msiexec /x` verifying
         `RunAgyConnectRevertOnUninstall` restores exact `config.json` SHA-256 and removes
         the exe and HKCU registry keys.
      3. Tests real `client/mdm/intune/install_antigravity_intune.ps1 -Mode broker`, verifying
         `%ProgramFiles%\Antigravity\agy-connect.exe` grants `BUILTIN\Users:(RX)`,
         `detect_antigravity_intune.ps1` exits `0` with non-empty stdout, Scheduled Task
         `AntigravityConnect` exists, AND creates a real temporary non-admin local Windows
         standard user (`agytestuser`) to execute `agy-connect.exe version` and
         `agy-connect.exe login --code ... --no-browser` proving zero NTFS or Task Scheduler
         Access Denied errors.
      4. Tests real `install_antigravity_intune.ps1 -Mode mtls -ExportScepCert` using a freshly
         generated exportable self-signed Client Auth cert in `Cert:\CurrentUser\My`, verifies
         `client.pem` / `client.key` and `detect_antigravity_intune.ps1` exit `0`, then runs
         `-Uninstall` verifying `detect_antigravity_intune.ps1` exits `1`.
      5. Fetches & executes all 3 server-generated `/api/v1/ops/mdm-bundle/windows` bundles
         (`broker`, `mtls`, `direct_paygo`) and their detect scripts.
      6. Tests `client/setup/setup_laptop_windows.ps1` (`env`, `broker`, `-Reset`) plus hosted
         `/api/v1/setup/install.ps1` and `/uninstall.ps1` (including post-delete fallback restore).
      7. Validates `packaging/winget/Antigravity.AgyConnect.yaml` via Python `yaml.safe_load`.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $false)]
    [string]$Version = '1.1.0'
)

$ErrorActionPreference = 'Stop'

$RepoRoot  = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location $RepoRoot

$WorkDir   = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-win-e2e-" + [Guid]::NewGuid().ToString('N'))
$DistDir   = Join-Path $WorkDir 'dist'
$StateFile = Join-Path $WorkDir 'cp-state.json'
$CpStdout  = Join-Path $WorkDir 'local-cp.stdout.log'
$CpStderr  = Join-Path $WorkDir 'local-cp.stderr.log'
New-Item -ItemType Directory -Path $DistDir -Force | Out-Null

$UserConfigDir   = Join-Path (Join-Path $env:USERPROFILE '.gemini') 'config'
$UserConfigPath  = Join-Path $UserConfigDir 'config.json'
$SavedRealConfig = $null
if (Test-Path -LiteralPath $UserConfigPath) {
    $SavedRealConfig = Join-Path $WorkDir 'saved-real-config.json'
    Copy-Item -LiteralPath $UserConfigPath -Destination $SavedRealConfig -Force
}

$CpProc       = $null
$ServeProc    = $null
$CreatedCert  = $null
$StdTestUser  = 'agytestuser'
$StdUserPubDir = Join-Path 'C:\Users\Public' ("agy-stduser-" + [Guid]::NewGuid().ToString('N'))
$MsiAmd64     = Join-Path $DistDir 'agy-connect-windows-amd64.msi'

function Get-FileSha256Lower {
    param([Parameter(Mandatory = $true)][string]$Path)
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-FreeLoopbackPort {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $port = $listener.LocalEndpoint.Port
    $listener.Stop()
    return [int]$port
}

function Wait-ForHealthUrl {
    param([string]$Url, [int]$Retries = 60)
    for ($i = 0; $i -lt $Retries; $i++) {
        try {
            $r = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 2
            if ($r.StatusCode -eq 200) { return $true }
        } catch {}
        Start-Sleep -Milliseconds 250
    }
    return $false
}

function Write-Utf8NoBom {
    param([string]$Path, [string]$Content)
    $dir = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $enc)
}

function Invoke-MintCode {
    param([string]$Field = 'bootstrapCode')
    $out = (& node (Join-Path $PSScriptRoot 'start_local_cp.mjs') --mint-code --state-file $StateFile --relay --field $Field)
    if ($LASTEXITCODE -ne 0) { throw "start_local_cp.mjs --mint-code failed (exit $LASTEXITCODE)" }
    return ($out | Select-Object -Last 1).Trim()
}

function Set-PipeToShell {
    param([bool]$Enabled)
    $val = if ($Enabled) { 'true' } else { 'false' }
    & node (Join-Path $PSScriptRoot 'start_local_cp.mjs') --set-pipe-to-shell $val --state-file $StateFile | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "start_local_cp.mjs --set-pipe-to-shell $val failed" }
}

function Invoke-DetectIntune {
    param([string]$ScriptPath)
    $output = (& pwsh -NoProfile -ExecutionPolicy Bypass -File $ScriptPath 2>&1 | Out-String).Trim()
    return [PSCustomObject]@{
        ExitCode = $LASTEXITCODE
        Output   = $output
    }
}

try {
    Write-Host "======================================================================" -ForegroundColor Cyan
    Write-Host "==> Windows Distribution E2E Suite (Version=$Version)" -ForegroundColor Cyan
    Write-Host "======================================================================" -ForegroundColor Cyan

    # --------------------------------------------------------------------------
    # 1. Build Control Plane (if needed), Go binaries, WiX v4 MSIs & SHA256SUMS
    # --------------------------------------------------------------------------
    $apiDist = Join-Path $RepoRoot 'apps\api\dist\server.js'
    if (-not (Test-Path -LiteralPath $apiDist)) {
        Write-Host "==> Building @agy/shared and @agy/api..." -ForegroundColor Cyan
        & pnpm --filter @agy/shared build
        if ($LASTEXITCODE -ne 0) { throw "pnpm @agy/shared build failed" }
        & pnpm --filter @agy/api build
        if ($LASTEXITCODE -ne 0) { throw "pnpm @agy/api build failed" }
    }

    if (-not (Get-Command 'wix' -ErrorAction SilentlyContinue)) {
        Write-Host "==> Installing WiX v4 CLI..." -ForegroundColor Cyan
        & dotnet tool install --global wix --version 4.0.5
        $toolsDir = Join-Path $env:USERPROFILE '.dotnet\tools'
        if ($env:PATH -notlike "*$toolsDir*") {
            $env:PATH = "$toolsDir;$env:PATH"
        }
    }
    & wix --version
    if ($LASTEXITCODE -ne 0) { throw "wix --version failed" }

    Write-Host "==> Cross-compiling windows/amd64 and windows/arm64 Go binaries..." -ForegroundColor Cyan
    Push-Location (Join-Path $RepoRoot 'client\agy-connect')
    try {
        $ldflags = "-s -w -X main.Version=$Version"
        $env:CGO_ENABLED = '0'
        $env:GOOS = 'windows'
        $env:GOARCH = 'amd64'
        & go build -trimpath -ldflags $ldflags -o (Join-Path $DistDir 'agy-connect-windows-amd64.exe') .
        if ($LASTEXITCODE -ne 0) { throw "go build windows/amd64 failed" }

        $env:GOARCH = 'arm64'
        & go build -trimpath -ldflags $ldflags -o (Join-Path $DistDir 'agy-connect-windows-arm64.exe') .
        if ($LASTEXITCODE -ne 0) { throw "go build windows/arm64 failed" }
    }
    finally {
        Pop-Location
    }

    Write-Host "==> Building x64 and arm64 WiX v4 MSIs..." -ForegroundColor Cyan
    $msiArm64 = Join-Path $DistDir 'agy-connect-windows-arm64.msi'
    & (Join-Path $RepoRoot 'packaging\windows\build_msi.ps1') `
        -BinaryPath (Join-Path $DistDir 'agy-connect-windows-amd64.exe') `
        -Version $Version `
        -Arch x64 `
        -OutFile $MsiAmd64

    & (Join-Path $RepoRoot 'packaging\windows\build_msi.ps1') `
        -BinaryPath (Join-Path $DistDir 'agy-connect-windows-arm64.exe') `
        -Version $Version `
        -Arch arm64 `
        -OutFile $msiArm64

    # Generate SHA256SUMS in standard `sha256sum` format
    $sumLines = @()
    foreach ($fname in @(
        'agy-connect-windows-amd64.exe',
        'agy-connect-windows-arm64.exe',
        'agy-connect-windows-amd64.msi',
        'agy-connect-windows-arm64.msi'
    )) {
        $h = Get-FileSha256Lower -Path (Join-Path $DistDir $fname)
        $sumLines += "$h  $fname"
    }
    Write-Utf8NoBom -Path (Join-Path $DistDir 'SHA256SUMS') -Content (($sumLines -join "`n") + "`n")

    Write-Host "==> Starting local Control Plane + Gateway Relay Shim..." -ForegroundColor Cyan
    $CpProc = Start-Process -FilePath 'node' `
        -ArgumentList @(
            (Join-Path $PSScriptRoot 'start_local_cp.mjs'),
            '--downloads-dir', $DistDir,
            '--sqlite-path', (Join-Path $WorkDir 'cp.db'),
            '--state-file', $StateFile
        ) `
        -RedirectStandardOutput $CpStdout `
        -RedirectStandardError $CpStderr `
        -PassThru -WindowStyle Hidden

    $ready = $false
    for ($i = 0; $i -lt 80; $i++) {
        if (Test-Path -LiteralPath $StateFile) { $ready = $true; break }
        if ($CpProc.HasExited) {
            throw "Local CP exited early (code $($CpProc.ExitCode)): $(Get-Content -LiteralPath $CpStderr -Raw -ErrorAction SilentlyContinue)"
        }
        Start-Sleep -Milliseconds 250
    }
    if (-not $ready) { throw "Timed out waiting for $StateFile" }

    $state        = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $cpUrl        = [string]$state.controlPlaneUrl
    $gatewayUrl   = [string]$state.gatewayUrl
    $brokerUrl    = [string]$state.brokerUrl
    $setupBaseUrl = [string]$state.setupBaseUrl
    $adminCookie  = [string]$state.adminCookie
    $relaySecret  = [string]$state.relaySecret
    Write-Host "[OK] Local CP=$cpUrl Gateway=$gatewayUrl" -ForegroundColor Green

    # --------------------------------------------------------------------------
    # 2. Real MSI install -> enroll-uri (DPAPI) -> doctor/status -> MSI uninstall
    # --------------------------------------------------------------------------
    Write-Host "`n==> [Windows 1/7] Real MSI install -> enroll-uri (DPAPI) -> doctor/status -> MSI uninstall..." -ForegroundColor Cyan
    Remove-Item -LiteralPath (Join-Path $env:USERPROFILE '.config\antigravity') -Recurse -Force -ErrorAction SilentlyContinue
    Write-Utf8NoBom -Path $UserConfigPath -Content "{`n  `"theme`": `"dark`",`n  `"userPreference`": `"preserve-win-msi-uninstall`"`n}`n"
    $msiOrigSha = Get-FileSha256Lower -Path $UserConfigPath

    $installLog = Join-Path $WorkDir 'msi-install.log'
    $instProc = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', $MsiAmd64, '/qn', '/l*v', $installLog) -Wait -PassThru
    if ($instProc.ExitCode -ne 0) {
        Get-Content -LiteralPath $installLog -Tail 40 -ErrorAction SilentlyContinue | Write-Host
        throw "msiexec /i failed with exit code $($instProc.ExitCode)"
    }

    $msiExe = Join-Path $env:LOCALAPPDATA 'Antigravity\bin\agy-connect.exe'
    if (-not (Test-Path -LiteralPath $msiExe)) {
        throw "Expected MSI binary at $msiExe was not found!"
    }
    $verOut = (& $msiExe version) | Out-String
    if ($LASTEXITCODE -ne 0 -or $verOut -notmatch [regex]::Escape($Version)) {
        throw "MSI agy-connect.exe version check failed: $verOut"
    }

    $protoCmdKey = 'HKCU:\Software\Classes\agy-connect\shell\open\command'
    if (-not (Test-Path -LiteralPath $protoCmdKey)) {
        throw "HKCU agy-connect protocol handler registry key missing after MSI install!"
    }
    $protoVal = (Get-ItemProperty -LiteralPath $protoCmdKey).'(default)'
    if ($protoVal -notmatch 'enroll-uri') {
        throw "Unexpected agy-connect protocol command: $protoVal"
    }

    $proxyPort = Get-FreeLoopbackPort
    $deepLink = Invoke-MintCode -Field 'desktopApp'
    & $msiExe enroll-uri --yes --allow-insecure-localhost --no-service --port "$proxyPort" "$deepLink"
    if ($LASTEXITCODE -ne 0) { throw "agy-connect.exe enroll-uri failed (exit $LASTEXITCODE)" }

    $ServeProc = Start-Process -FilePath $msiExe -ArgumentList @('serve', '--port', "$proxyPort") -PassThru -WindowStyle Hidden
    if (-not (Wait-ForHealthUrl -Url "http://127.0.0.1:$proxyPort/_agy_connect/health")) {
        throw "Local loopback proxy did not become healthy on port $proxyPort"
    }

    $statusObj = (& $msiExe status --port "$proxyPort" --json | Out-String) | ConvertFrom-Json
    if (-not $statusObj.enrolled -or -not $statusObj.serviceHealthy) {
        throw "agy-connect.exe status --json reported unhealthy/unenrolled"
    }
    $doctorObj = (& $msiExe doctor --port "$proxyPort" --json | Out-String) | ConvertFrom-Json
    if (-not $doctorObj.ok -or $doctorObj.summary.fail -ne 0) {
        throw "agy-connect.exe doctor --json reported failures: $($doctorObj | ConvertTo-Json -Depth 6)"
    }

    Stop-Process -Id $ServeProc.Id -Force -ErrorAction SilentlyContinue
    $ServeProc = $null

    $uninstallLog = Join-Path $WorkDir 'msi-uninstall.log'
    $uninstProc = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/x', $MsiAmd64, '/qn', '/l*v', $uninstallLog) -Wait -PassThru
    if ($uninstProc.ExitCode -ne 0) {
        Get-Content -LiteralPath $uninstallLog -Tail 40 -ErrorAction SilentlyContinue | Write-Host
        throw "msiexec /x failed with exit code $($uninstProc.ExitCode)"
    }

    if (Test-Path -LiteralPath $msiExe) {
        throw "MSI binary $msiExe still exists after msiexec /x!"
    }
    if (Test-Path -LiteralPath 'HKCU:\Software\Classes\agy-connect') {
        throw "HKCU agy-connect protocol registry key still exists after msiexec /x!"
    }
    $msiRestoredSha = Get-FileSha256Lower -Path $UserConfigPath
    if ($msiRestoredSha -ne $msiOrigSha) {
        throw "MSI RunAgyConnectRevertOnUninstall did not restore exact config.json SHA-256 ($msiRestoredSha != $msiOrigSha)!"
    }
    Write-Host "[PASS] MSI install -> DPAPI enroll-uri -> status/doctor -> uninstall exact restore verified" -ForegroundColor Green

    # --------------------------------------------------------------------------
    # 3. Intune broker mode + icacls Users:(RX) + detect + REAL non-admin user test
    # --------------------------------------------------------------------------
    Write-Host "`n==> [Windows 2/7] Real Intune broker install + Users:(RX) + detect + non-admin standard user test..." -ForegroundColor Cyan
    $intuneInstall = Join-Path $RepoRoot 'client\mdm\intune\install_antigravity_intune.ps1'
    $intuneDetect  = Join-Path $RepoRoot 'client\mdm\intune\detect_antigravity_intune.ps1'

    & $intuneInstall -Mode broker -GatewayUrl $gatewayUrl -Version $Version
    if ($LASTEXITCODE -ne 0) { throw "install_antigravity_intune.ps1 -Mode broker failed (exit $LASTEXITCODE)" }

    $pfExe = Join-Path $env:ProgramFiles 'Antigravity\agy-connect.exe'
    if (-not (Test-Path -LiteralPath $pfExe)) {
        throw "Expected $pfExe after Intune broker install!"
    }

    $icaclsOut = (& icacls $pfExe 2>&1 | Out-String)
    Write-Host $icaclsOut
    if ($icaclsOut -notmatch 'BUILTIN\\Users:(?:\([^)]*\))*\(RX\)') {
        throw "Expected BUILTIN\Users:(RX) execute permission on $pfExe, got:`n$icaclsOut"
    }

    $detBroker = Invoke-DetectIntune -ScriptPath $intuneDetect
    if ($detBroker.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($detBroker.Output)) {
        throw "detect_antigravity_intune.ps1 failed after broker install (exit=$($detBroker.ExitCode), out=$($detBroker.Output))"
    }
    Write-Host "[OK] Intune detect output: $($detBroker.Output)" -ForegroundColor Green

    $schedTask = Get-ScheduledTask -TaskName 'AntigravityConnect' -ErrorAction SilentlyContinue
    if ($null -eq $schedTask) {
        throw "Scheduled Task 'AntigravityConnect' not found after Intune broker install!"
    }

    # Real non-admin standard Windows user execution & login test
    Write-Host "==> Creating temporary non-admin standard Windows user '$StdTestUser'..." -ForegroundColor Cyan
    # Use a complex password with zero overlap against username or full name (Windows Server complexity policy)
    $stdPassPlain = 'K9#vM4!pQ7$wR2@x'
    $stdPassSec   = ConvertTo-SecureString $stdPassPlain -AsPlainText -Force
    if (Get-LocalUser -Name $StdTestUser -ErrorAction SilentlyContinue) {
        Remove-LocalUser -Name $StdTestUser -ErrorAction SilentlyContinue
    }
    New-LocalUser -Name $StdTestUser -Password $stdPassSec -FullName 'Standard Test Account' -PasswordNeverExpires -UserMayNotChangePassword | Out-Null
    Add-LocalGroupMember -Group 'Users' -Member $StdTestUser -ErrorAction SilentlyContinue

    # Confirm user is NOT in Administrators
    $admins = Get-LocalGroupMember -Group 'Administrators' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name
    if ($admins -match "\\$StdTestUser$") {
        throw "$StdTestUser must NOT be in Administrators group!"
    }

    # Ensure Secondary Logon service is running for Start-Process -Credential -LoadUserProfile
    try {
        Set-Service -Name 'seclogon' -StartupType Manual -ErrorAction SilentlyContinue
        Start-Service -Name 'seclogon' -ErrorAction SilentlyContinue
    } catch {}

    New-Item -ItemType Directory -Path $StdUserPubDir -Force | Out-Null
    & icacls $StdUserPubDir /grant 'Users:(OI)(CI)(F)' | Out-Null

    $cred = New-Object System.Management.Automation.PSCredential("$env:COMPUTERNAME\$StdTestUser", $stdPassSec)

    $stdVerOut = Join-Path $StdUserPubDir 'ver.stdout.txt'
    $stdVerErr = Join-Path $StdUserPubDir 'ver.stderr.txt'
    $stdVerProc = Start-Process -FilePath $pfExe -ArgumentList @('version') `
        -Credential $cred -LoadUserProfile -WorkingDirectory $StdUserPubDir `
        -RedirectStandardOutput $stdVerOut -RedirectStandardError $stdVerErr `
        -Wait -PassThru -WindowStyle Hidden
    if ($stdVerProc.ExitCode -ne 0) {
        $errTxt = Get-Content -LiteralPath $stdVerErr -Raw -ErrorAction SilentlyContinue
        throw "Non-admin user failed to run agy-connect.exe version (exit $($stdVerProc.ExitCode)): $errTxt"
    }
    Write-Host "[PASS] Standard user executed $pfExe version: $((Get-Content -LiteralPath $stdVerOut -Raw).Trim())" -ForegroundColor Green

    $stdCode     = Invoke-MintCode -Field 'bootstrapCode'
    $stdLoginOut = Join-Path $StdUserPubDir 'login.stdout.txt'
    $stdLoginErr = Join-Path $StdUserPubDir 'login.stderr.txt'
    # Start-Process -Credential inherits the caller's USERPROFILE/LOCALAPPDATA env vars;
    # run a tiny wrapper script under the standard user's token that sets their own profile paths
    # (matching real interactive Windows logon).
    $stdWrapper = Join-Path $StdUserPubDir 'run-std-login.ps1'
    @"
`$ErrorActionPreference = 'Stop'
`$uHome = "C:\Users\$StdTestUser"
if (-not (Test-Path -LiteralPath `$uHome)) { `$uHome = "$StdUserPubDir\home" }
New-Item -ItemType Directory -Path `$uHome -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path `$uHome 'AppData\Local') -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path `$uHome 'AppData\Roaming') -Force | Out-Null
`$env:USERPROFILE  = `$uHome
`$env:HOME         = `$uHome
`$env:LOCALAPPDATA = Join-Path `$uHome 'AppData\Local'
`$env:APPDATA      = Join-Path `$uHome 'AppData\Roaming'
& '$pfExe' login --broker-url '$brokerUrl' --gateway-url '$gatewayUrl' --code '$stdCode' --no-browser
`$rc = `$LASTEXITCODE
if (`$rc -ne 0) { exit `$rc }
& '$pfExe' revert --yes | Out-Null
exit 0
"@ | Set-Content -LiteralPath $stdWrapper -Encoding UTF8

    $pwshBin = (Get-Command 'pwsh.exe' -ErrorAction SilentlyContinue).Source
    if (-not $pwshBin) { $pwshBin = 'powershell.exe' }

    $stdLoginProc = Start-Process -FilePath $pwshBin `
        -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $stdWrapper) `
        -Credential $cred -LoadUserProfile -WorkingDirectory $StdUserPubDir `
        -RedirectStandardOutput $stdLoginOut -RedirectStandardError $stdLoginErr `
        -Wait -PassThru -WindowStyle Hidden
    $stdLoginOutTxt = Get-Content -LiteralPath $stdLoginOut -Raw -ErrorAction SilentlyContinue
    $stdLoginErrTxt = Get-Content -LiteralPath $stdLoginErr -Raw -ErrorAction SilentlyContinue
    if ($stdLoginProc.ExitCode -ne 0) {
        throw "Standard user agy-connect.exe login failed (exit $($stdLoginProc.ExitCode))`nSTDOUT: $stdLoginOutTxt`nSTDERR: $stdLoginErrTxt"
    }
    Write-Host "[PASS] Standard user completed agy-connect.exe login + revert with zero NTFS or Scheduled Task Access Denied errors!" -ForegroundColor Green

    # --------------------------------------------------------------------------
    # 4. Intune mTLS mode with real Windows SCEP cert export + -Uninstall
    # --------------------------------------------------------------------------
    Write-Host "`n==> [Windows 3/7] Real Intune mTLS + -ExportScepCert + -Uninstall..." -ForegroundColor Cyan
    $CreatedCert = New-SelfSignedCertificate `
        -Subject 'CN=e2e-workstation' `
        -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.2', '2.5.29.17={text}email=test@example.com') `
        -KeyAlgorithm RSA `
        -KeyLength 2048 `
        -KeyExportPolicy Exportable `
        -CertStoreLocation 'Cert:\CurrentUser\My' `
        -NotAfter (Get-Date).AddDays(7)

    & $intuneInstall -Mode mtls -GatewayUrl $gatewayUrl -ExportScepCert -SanEmailDomain 'example.com' -Version $Version
    if ($LASTEXITCODE -ne 0) { throw "install_antigravity_intune.ps1 -Mode mtls -ExportScepCert failed (exit $LASTEXITCODE)" }

    $clientPem = Join-Path $env:ProgramData 'Antigravity\certs\client.pem'
    $clientKey = Join-Path $env:ProgramData 'Antigravity\certs\client.key'
    if (-not (Test-Path -LiteralPath $clientPem) -or -not (Test-Path -LiteralPath $clientKey)) {
        throw "Exported SCEP PEM/key files missing!"
    }
    $pemTxt = Get-Content -LiteralPath $clientPem -Raw -Encoding UTF8
    $keyTxt = Get-Content -LiteralPath $clientKey -Raw -Encoding UTF8
    $pemCertMarker = 'BEGIN ' + 'CERTIFICATE'
    $pemKeyMarker  = 'BEGIN ' + 'PRIVATE KEY'
    if ($pemTxt -notmatch $pemCertMarker -or $keyTxt -notmatch $pemKeyMarker) {
        throw "Exported SCEP cert/key are not valid PEM!"
    }

    $detMtls = Invoke-DetectIntune -ScriptPath $intuneDetect
    if ($detMtls.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($detMtls.Output)) {
        throw "detect_antigravity_intune.ps1 failed after mTLS install (exit=$($detMtls.ExitCode))"
    }
    Write-Host "[PASS] Intune mTLS + SCEP cert export verified: $($detMtls.Output)" -ForegroundColor Green

    & $intuneInstall -Uninstall
    if ($LASTEXITCODE -ne 0) { throw "install_antigravity_intune.ps1 -Uninstall failed (exit $LASTEXITCODE)" }
    $detAfterUninstall = Invoke-DetectIntune -ScriptPath $intuneDetect
    if ($detAfterUninstall.ExitCode -ne 1) {
        throw "Expected detect_antigravity_intune.ps1 exit code 1 after -Uninstall, got $($detAfterUninstall.ExitCode)"
    }
    Remove-Item -LiteralPath (Join-Path $env:ProgramData 'Antigravity\certs') -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "[PASS] Intune -Uninstall verified (detect exited 1)" -ForegroundColor Green

    # --------------------------------------------------------------------------
    # 5. Server-generated /api/v1/ops/mdm-bundle/windows (broker, mtls, direct_paygo)
    # --------------------------------------------------------------------------
    Write-Host "`n==> [Windows 4/7] Executing all 3 server-generated Windows MDM bundles..." -ForegroundColor Cyan
    foreach ($bMode in @('broker', 'mtls', 'direct_paygo')) {
        $q = "mode=$bMode"
        if ($bMode -eq 'direct_paygo') {
            $q += '&gcpProjectId=e2e-example-project-01&gcpLocation=global'
        }
        $headers = @{
            'Cookie'             = $adminCookie
            'X-AGY-Broker-Relay' = '1'
            'X-AGY-Relay-Secret' = $relaySecret
        }
        $bundle = Invoke-RestMethod -Uri "$cpUrl/api/v1/ops/mdm-bundle/windows?$q" -Headers $headers -Method Get
        $adminCfg = $bundle.adminSettingsJson | ConvertFrom-Json
        if ($bMode -eq 'broker' -and ($null -ne $adminCfg.gateway.customHeaders)) {
            throw "Windows broker MDM bundle must omit gateway.customHeaders!"
        }

        $instScript = Join-Path $WorkDir "srv-mdm-install-$bMode.ps1"
        $detScript  = Join-Path $WorkDir "srv-mdm-detect-$bMode.ps1"
        Write-Utf8NoBom -Path $instScript -Content ([string]$bundle.installScriptContent)
        Write-Utf8NoBom -Path $detScript  -Content ([string]$bundle.detectOrServiceContent)

        & pwsh -NoProfile -ExecutionPolicy Bypass -File $instScript
        if ($LASTEXITCODE -ne 0) { throw "Server-generated Windows MDM install ($bMode) failed (exit $LASTEXITCODE)" }

        if ($bMode -eq 'mtls') {
            # Server-generated Windows mTLS detect script validates X.509 cert presence & expiry;
            # export our real test cert into C:\ProgramData\Antigravity\certs to verify full detection.
            $exportScript = Join-Path $RepoRoot 'client\mdm\intune\export_windows_scep_cert.ps1'
            & $exportScript -OutputDir (Join-Path $env:ProgramData 'Antigravity\certs') -SanEmailDomain 'example.com' -Force
            if ($LASTEXITCODE -ne 0) { throw "export_windows_scep_cert.ps1 failed for server-generated mTLS bundle test" }
        }

        $detRes = Invoke-DetectIntune -ScriptPath $detScript
        if ($detRes.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($detRes.Output)) {
            throw "Server-generated Windows MDM detect ($bMode) failed after install (exit=$($detRes.ExitCode), out=$($detRes.Output))"
        }

        # Clean up managed files and confirm detect exits 1
        try { Unregister-ScheduledTask -TaskName 'AntigravityConnect' -Confirm:$false -ErrorAction SilentlyContinue } catch {}
        Remove-Item -LiteralPath (Join-Path $env:ProgramData 'Antigravity\admin_settings.json') -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath (Join-Path $env:ProgramData 'Antigravity\install-state.json') -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath (Join-Path $env:ProgramData 'Antigravity\certs') -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath (Join-Path $env:ProgramData 'Antigravity\bin') -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath (Join-Path $env:ProgramFiles 'Antigravity\agy-connect.exe') -Force -ErrorAction SilentlyContinue

        $detAfter = Invoke-DetectIntune -ScriptPath $detScript
        if ($detAfter.ExitCode -ne 1) {
            throw "Expected server-generated Windows MDM detect ($bMode) exit 1 after cleanup, got $($detAfter.ExitCode)"
        }
        Write-Host "[PASS] Executed & verified server-generated Windows MDM bundle ($bMode)" -ForegroundColor Green
    }

    # --------------------------------------------------------------------------
    # 6. setup_laptop_windows.ps1 (env, broker, -Reset) + hosted install.ps1/uninstall.ps1
    # --------------------------------------------------------------------------
    Write-Host "`n==> [Windows 5/7] Testing setup_laptop_windows.ps1 (env, broker, -Reset)..." -ForegroundColor Cyan
    $setupWin = Join-Path $RepoRoot 'client\setup\setup_laptop_windows.ps1'
    Remove-Item -LiteralPath (Join-Path $env:LOCALAPPDATA 'Antigravity\backups') -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath (Join-Path $env:USERPROFILE '.config\antigravity') -Recurse -Force -ErrorAction SilentlyContinue
    Write-Utf8NoBom -Path $UserConfigPath -Content "{`n  `"theme`": `"win-light`",`n  `"userPreference`": `"preserve-win-setup`"`n}`n"
    $setupOrigSha = Get-FileSha256Lower -Path $UserConfigPath

    & $setupWin -Mode env -GatewayUrl $gatewayUrl -ApiKey 'sk-e2e-win-key' -SkipTest
    if ($LASTEXITCODE -ne 0) { throw "setup_laptop_windows.ps1 -Mode env failed" }
    if ([Environment]::GetEnvironmentVariable('AGY_LLM_GATEWAY_URL', 'User') -ne $gatewayUrl) {
        throw "User env var AGY_LLM_GATEWAY_URL was not set by setup_laptop_windows.ps1"
    }

    & $setupWin -Reset
    if ($LASTEXITCODE -ne 0) { throw "setup_laptop_windows.ps1 -Reset (after env) failed" }
    if ((Get-FileSha256Lower -Path $UserConfigPath) -ne $setupOrigSha) {
        throw "setup_laptop_windows.ps1 -Reset did not restore exact config.json after env mode"
    }
    if (-not [string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable('AGY_LLM_GATEWAY_URL', 'User'))) {
        throw "AGY_LLM_GATEWAY_URL User env var still set after -Reset"
    }

    $brokerCode = Invoke-MintCode -Field 'bootstrapCode'
    $setupPort = Get-FreeLoopbackPort
    & $setupWin -Mode broker -GatewayUrl $gatewayUrl -BrokerUrl $brokerUrl -ControlPlaneUrl $cpUrl -Code $brokerCode -Port $setupPort -NoBrowser -NoService -SkipTest
    if ($LASTEXITCODE -ne 0) { throw "setup_laptop_windows.ps1 -Mode broker failed" }

    & $setupWin -Reset
    if ($LASTEXITCODE -ne 0) { throw "setup_laptop_windows.ps1 -Reset (after broker) failed" }
    if ((Get-FileSha256Lower -Path $UserConfigPath) -ne $setupOrigSha) {
        throw "setup_laptop_windows.ps1 -Reset did not restore exact config.json after broker mode"
    }
    Write-Host "[PASS] setup_laptop_windows.ps1 (env, broker, -Reset) verified" -ForegroundColor Green

    Write-Host "`n==> [Windows 6/7] Testing hosted /setup/install.ps1 + post-delete /uninstall.ps1 fallback..." -ForegroundColor Cyan
    Set-PipeToShell -Enabled $true
    Remove-Item -LiteralPath (Join-Path $env:USERPROFILE '.config\antigravity') -Recurse -Force -ErrorAction SilentlyContinue
    Write-Utf8NoBom -Path $UserConfigPath -Content "{`n  `"theme`": `"win-nord`",`n  `"userPreference`": `"preserve-win-hosted`"`n}`n"
    $hostedOrigSha = Get-FileSha256Lower -Path $UserConfigPath

    $hostedCode = Invoke-MintCode -Field 'bootstrapCode'
    $hostedInstPath = Join-Path $WorkDir 'hosted-install.ps1'
    $hostedUninstPath = Join-Path $WorkDir 'hosted-uninstall.ps1'
    Invoke-WebRequest -UseBasicParsing -Uri "$setupBaseUrl/install.ps1?code=$hostedCode" -OutFile $hostedInstPath
    & pwsh -NoProfile -ExecutionPolicy Bypass -File $hostedInstPath
    if ($LASTEXITCODE -ne 0) { throw "Hosted install.ps1 failed (exit $LASTEXITCODE)" }

    $hostedExe = Join-Path $env:LOCALAPPDATA 'Antigravity\bin\agy-connect.exe'
    if (-not (Test-Path -LiteralPath $hostedExe)) {
        throw "Hosted install.ps1 did not install $hostedExe"
    }

    # Delete agy-connect.exe BEFORE running uninstall.ps1 to exercise pure PowerShell fallback restore!
    try { Stop-ScheduledTask -TaskName 'AntigravityConnect' -ErrorAction SilentlyContinue } catch {}
    try { Unregister-ScheduledTask -TaskName 'AntigravityConnect' -Confirm:$false -ErrorAction SilentlyContinue } catch {}
    Get-Process -Name 'agy-connect' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    for ($w = 0; $w -lt 20; $w++) {
        if (-not (Get-Process -Name 'agy-connect' -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Milliseconds 200
    }
    Start-Sleep -Milliseconds 300
    Remove-Item -LiteralPath $hostedExe -Force
    Invoke-WebRequest -UseBasicParsing -Uri "$setupBaseUrl/uninstall.ps1" -OutFile $hostedUninstPath
    & pwsh -NoProfile -ExecutionPolicy Bypass -File $hostedUninstPath
    if ($LASTEXITCODE -ne 0) { throw "Hosted uninstall.ps1 failed (exit $LASTEXITCODE)" }

    $hostedRestoredSha = Get-FileSha256Lower -Path $UserConfigPath
    if ($hostedRestoredSha -ne $hostedOrigSha) {
        throw "Hosted uninstall.ps1 fallback did not restore exact config.json SHA-256 ($hostedRestoredSha != $hostedOrigSha)"
    }
    Set-PipeToShell -Enabled $false
    Write-Host "[PASS] Hosted install.ps1 + post-delete uninstall.ps1 fallback verified" -ForegroundColor Green

    # --------------------------------------------------------------------------
    # 7. Validate Winget manifest YAML
    # --------------------------------------------------------------------------
    Write-Host "`n==> [Windows 7/7] Validating packaging/winget/Antigravity.AgyConnect.yaml..." -ForegroundColor Cyan
    $pyCmd = if (Get-Command 'python' -ErrorAction SilentlyContinue) { 'python' } else { 'python3' }
    & $pyCmd -c "import pathlib, yaml; d = yaml.safe_load(pathlib.Path('packaging/winget/Antigravity.AgyConnect.yaml').read_text(encoding='utf-8')); assert d['ManifestType'] == 'singleton' and len(d['Installers']) == 2; print('[PASS] Validated Winget YAML manifest')"
    if ($LASTEXITCODE -ne 0) { throw "Winget YAML validation failed" }

    Write-Host "`n[ALL PASS] Windows full E2E distribution suite succeeded!" -ForegroundColor Green
}
finally {
    if ($null -ne $ServeProc -and -not $ServeProc.HasExited) {
        Stop-Process -Id $ServeProc.Id -Force -ErrorAction SilentlyContinue
    }
    Get-Process -Name 'agy-connect' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    if ($null -ne $CpProc -and -not $CpProc.HasExited) {
        Stop-Process -Id $CpProc.Id -Force -ErrorAction SilentlyContinue
    }
    if ($null -ne $CreatedCert) {
        Remove-Item -LiteralPath ("Cert:\CurrentUser\My\" + $CreatedCert.Thumbprint) -Force -ErrorAction SilentlyContinue
    }
    if (Get-LocalUser -Name $StdTestUser -ErrorAction SilentlyContinue) {
        Remove-LocalUser -Name $StdTestUser -ErrorAction SilentlyContinue
    }
    Remove-Item -LiteralPath $StdUserPubDir -Recurse -Force -ErrorAction SilentlyContinue
    if ($null -ne $SavedRealConfig -and (Test-Path -LiteralPath $SavedRealConfig)) {
        Copy-Item -LiteralPath $SavedRealConfig -Destination $UserConfigPath -Force -ErrorAction SilentlyContinue
    }
    Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue
}
