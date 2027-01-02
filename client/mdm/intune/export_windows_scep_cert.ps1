<#
.SYNOPSIS
    Exports an Intune SCEP / ADCS Windows X.509 workstation client certificate & private key
    to PEM files for AI Enterprise Gateway mTLS authentication (zero OpenSSL required).

.DESCRIPTION
    Searches Windows Certificate Stores (`Cert:\CurrentUser\My` and/or `Cert:\LocalMachine\My`)
    for the newest valid, non-expired Client Authentication certificate (EKU 1.3.6.1.5.5.7.3.2)
    with a corporate email SAN (`rfc822Name`) or Subject email, then exports:
      - `<OutputDir>\client.pem` (X.509 leaf certificate PEM, readable by Users)
      - `<OutputDir>\client.key` (PKCS#8 private key PEM, locked to SYSTEM + Administrators + target user)

    Idempotent: compares the existing `client.pem` SHA-256 thumbprint before rewriting, making
    it safe to run daily via Intune Proactive Remediations to handle automatic SCEP renewals.

    Prerequisite: The Intune SCEP / PKCS Certificate Profile MUST enable "Key exportable"
    (or issue a software KSP key marked exportable) so the private key can be exported to PEM
    for Antigravity's TLS client stack.

.PARAMETER StoreLocation
    Certificate store location to search: `CurrentUser` (default), `LocalMachine`, or `Both`.

.PARAMETER OutputDir
    Target directory for `client.pem` and `client.key` (default: `%ProgramData%\Antigravity\certs`).

.PARAMETER IssuerMatch
    Optional case-insensitive substring or regex matched against the certificate Issuer DN
    (e.g. "Corp Issuing CA").

.PARAMETER SubjectMatch
    Optional case-insensitive substring or regex matched against the certificate Subject DN.

.PARAMETER SanEmailDomain
    Optional corporate email domain required in SAN `rfc822Name` (e.g. "company.com").

.PARAMETER KeyReadPrincipal
    Optional Windows principal granted read access to `client.key` (defaults to the current
    interactive Windows identity).

.PARAMETER Force
    Rewrite `client.pem` and `client.key` even if the thumbprint matches the already-exported cert.

.EXAMPLE
    .\export_windows_scep_cert.ps1 -StoreLocation CurrentUser -SanEmailDomain "company.com"
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $false)]
    [ValidateSet("CurrentUser", "LocalMachine", "Both")]
    [string]$StoreLocation = "CurrentUser",

    [Parameter(Mandatory = $false)]
    [string]$OutputDir = (Join-Path (Join-Path $env:ProgramData "Antigravity") "certs"),

    [Parameter(Mandatory = $false)]
    [string]$IssuerMatch = "",

    [Parameter(Mandatory = $false)]
    [string]$SubjectMatch = "",

    [Parameter(Mandatory = $false)]
    [string]$SanEmailDomain = "",

    [Parameter(Mandatory = $false)]
    [string]$KeyReadPrincipal = "",

    [Parameter(Mandatory = $false)]
    [switch]$Force
)

$ErrorActionPreference = "Stop"

$ClientAuthEkuOid = "1.3.6.1.5.5.7.3.2"

function Convert-BytesToPem {
    param(
        [string]$Label,
        [byte[]]$DerBytes
    )
    $b64 = [Convert]::ToBase64String($DerBytes)
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.AppendLine("-----BEGIN $Label-----")
    for ($i = 0; $i -lt $b64.Length; $i += 64) {
        $len = [Math]::Min(64, $b64.Length - $i)
        [void]$sb.AppendLine($b64.Substring($i, $len))
    }
    [void]$sb.AppendLine("-----END $Label-----")
    return $sb.ToString()
}

function Test-HasClientAuthEku {
    param([System.Security.Cryptography.X509Certificates.X509Certificate2]$Cert)
    foreach ($ext in $Cert.Extensions) {
        if ($ext -is [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]) {
            foreach ($oid in $ext.EnhancedKeyUsages) {
                if ($oid.Value -eq $ClientAuthEkuOid) {
                    return $true
                }
            }
        }
    }
    return $false
}

function Get-CertSanEmails {
    param([System.Security.Cryptography.X509Certificates.X509Certificate2]$Cert)
    $emails = @()
    # Prefer locale-independent .NET X509NameType lookups over English-only formatted extension text.
    foreach ($nameType in @(
        [System.Security.Cryptography.X509Certificates.X509NameType]::EmailName,
        [System.Security.Cryptography.X509Certificates.X509NameType]::UpnName
    )) {
        try {
            $val = $Cert.GetNameInfo($nameType, $false)
            if (-not [string]::IsNullOrWhiteSpace($val) -and $val -match "^[^\s,]+@[^\s,]+$") {
                $emails += $val.Trim().ToLowerInvariant()
            }
        } catch {}
    }
    foreach ($ext in $Cert.Extensions) {
        if ($ext.Oid.Value -eq "2.5.29.17") {
            $formatted = $ext.Format($true)
            foreach ($line in ($formatted -split "`r?`n")) {
                if ($line -match "(?:RFC822 Name|Principal Name)=([^\s,]+@[^\s,]+)") {
                    $emails += $Matches[1].Trim().ToLowerInvariant()
                }
            }
        }
    }
    if ($emails.Count -eq 0 -and $Cert.Subject -match "(?:E|emailAddress)=([^,\s]+@[^,\s]+)") {
        $emails += $Matches[1].Trim().ToLowerInvariant()
    }
    return ($emails | Select-Object -Unique)
}

function Export-PrivateKeyPkcs8Der {
    param([System.Security.Cryptography.X509Certificates.X509Certificate2]$Cert)

    $rsa = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($Cert)
    if ($null -ne $rsa) {
        try {
            if ($rsa -is [System.Security.Cryptography.RSACng]) {
                $policy = $rsa.Key.ExportPolicy
                if (-not ($policy -band [System.Security.Cryptography.CngExportPolicies]::AllowPlaintextExport)) {
                    throw "RSA private key is marked non-exportable in Windows KSP. Enable 'Key exportable' in the Intune SCEP/PKCS profile."
                }
            }
            if ($rsa.PSObject.Methods.Name -contains "ExportPkcs8PrivateKey") {
                return $rsa.ExportPkcs8PrivateKey()
            }
            if ($rsa -is [System.Security.Cryptography.RSACng]) {
                return $rsa.Key.Export([System.Security.Cryptography.CngKeyBlobFormat]::Pkcs8PrivateBlob)
            }
        }
        finally {
            $rsa.Dispose()
        }
    }

    $ecdsa = [System.Security.Cryptography.X509Certificates.ECDsaCertificateExtensions]::GetECDsaPrivateKey($Cert)
    if ($null -ne $ecdsa) {
        try {
            if ($ecdsa -is [System.Security.Cryptography.ECDsaCng]) {
                $policy = $ecdsa.Key.ExportPolicy
                if (-not ($policy -band [System.Security.Cryptography.CngExportPolicies]::AllowPlaintextExport)) {
                    throw "ECDSA private key is marked non-exportable in Windows KSP. Enable 'Key exportable' in the Intune SCEP/PKCS profile."
                }
            }
            if ($ecdsa.PSObject.Methods.Name -contains "ExportPkcs8PrivateKey") {
                return $ecdsa.ExportPkcs8PrivateKey()
            }
            if ($ecdsa -is [System.Security.Cryptography.ECDsaCng]) {
                return $ecdsa.Key.Export([System.Security.Cryptography.CngKeyBlobFormat]::Pkcs8PrivateBlob)
            }
        }
        finally {
            $ecdsa.Dispose()
        }
    }

    throw "Could not export RSA or ECDSA private key in PKCS#8 format from certificate $($Cert.Thumbprint). Ensure the certificate uses a software CNG KSP with 'Key exportable' enabled."
}

$storePaths = switch ($StoreLocation) {
    "CurrentUser"  { @("Cert:\CurrentUser\My") }
    "LocalMachine" { @("Cert:\LocalMachine\My") }
    "Both"         { @("Cert:\CurrentUser\My", "Cert:\LocalMachine\My") }
}

$now = Get-Date
$candidates = @()

foreach ($sp in $storePaths) {
    if (-not (Test-Path -LiteralPath $sp)) { continue }
    $certs = Get-ChildItem -LiteralPath $sp -ErrorAction SilentlyContinue
    foreach ($c in $certs) {
        if (-not $c.HasPrivateKey) { continue }
        if ($c.NotBefore -gt $now -or $c.NotAfter -le $now) { continue }
        if (-not (Test-HasClientAuthEku -Cert $c)) { continue }
        if (-not [string]::IsNullOrWhiteSpace($IssuerMatch) -and $c.Issuer -notmatch $IssuerMatch) { continue }
        if (-not [string]::IsNullOrWhiteSpace($SubjectMatch) -and $c.Subject -notmatch $SubjectMatch) { continue }

        $sanEmails = Get-CertSanEmails -Cert $c
        if (-not [string]::IsNullOrWhiteSpace($SanEmailDomain)) {
            $domainNeedle = "@" + $SanEmailDomain.Trim().TrimStart("@").ToLowerInvariant()
            $matchedDomain = $false
            foreach ($em in $sanEmails) {
                if ($em.EndsWith($domainNeedle)) {
                    $matchedDomain = $true
                    break
                }
            }
            if (-not $matchedDomain) { continue }
        }
        elseif ($sanEmails.Count -eq 0) {
            continue
        }

        $candidates += $c
    }
}

if ($candidates.Count -eq 0) {
    throw "No valid non-expired Client Authentication (EKU $ClientAuthEkuOid) certificate with email SAN and private key found in $($storePaths -join ', ')."
}

# Select the certificate with the furthest expiry date (handles seamless SCEP renewal)
$selected = $candidates | Sort-Object -Property NotAfter -Descending | Select-Object -First 1
$selectedThumbprint = $selected.Thumbprint.ToUpperInvariant()

if (-not (Test-Path -LiteralPath $OutputDir)) {
    New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
}

$certOutPath = Join-Path $OutputDir "client.pem"
$keyOutPath  = Join-Path $OutputDir "client.key"

if (-not $Force -and (Test-Path -LiteralPath $certOutPath) -and (Test-Path -LiteralPath $keyOutPath)) {
    try {
        $existingCert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($certOutPath)
        if ($existingCert.Thumbprint.ToUpperInvariant() -eq $selectedThumbprint) {
            Write-Host "[OK] Exported SCEP certificate is already up to date (thumbprint=$selectedThumbprint, expires=$($selected.NotAfter.ToString('yyyy-MM-dd')))." -ForegroundColor Green
            exit 0
        }
    }
    catch {
        # Re-export if existing file is unreadable
    }
}

$certPem = Convert-BytesToPem -Label "CERTIFICATE" -DerBytes $selected.RawData
$pkcs8Der = Export-PrivateKeyPkcs8Der -Cert $selected
$keyPem = Convert-BytesToPem -Label "PRIVATE KEY" -DerBytes $pkcs8Der

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$effectiveKeyPrincipal = $KeyReadPrincipal.Trim()
if ([string]::IsNullOrWhiteSpace($effectiveKeyPrincipal)) {
    if ($currentSid -ne "S-1-5-18") {
        $effectiveKeyPrincipal = "*$currentSid"
    }
}
if ($effectiveKeyPrincipal -match "^(?:\*?S-1-5-32-545|\*?S-1-1-0|\*?S-1-5-11|BUILTIN\\Users|Users|Everyone|NT AUTHORITY\\Authenticated Users)$") {
    throw "Refusing to grant broad read access ('$effectiveKeyPrincipal') to mTLS private key client.key. Specify a single user SID (e.g. '*S-1-5-21-...')."
}

$aclGrants = @("*S-1-5-18:(F)", "*S-1-5-32-544:(F)")
if (-not [string]::IsNullOrWhiteSpace($effectiveKeyPrincipal) -and $effectiveKeyPrincipal -ne "*S-1-5-18" -and $effectiveKeyPrincipal -ne "S-1-5-18") {
    $aclGrants += "${effectiveKeyPrincipal}:(R)"
}
$writeAclGrants = @("*S-1-5-18:(F)", "*S-1-5-32-544:(F)")
$grantWriterSid = -not [string]::IsNullOrWhiteSpace($currentSid) -and $currentSid -ne "S-1-5-18"
if ($grantWriterSid) {
    $writeAclGrants += "*${currentSid}:(F)"
}

# Write cert atomically and lock with language-neutral SIDs
$certTmpPath = "$certOutPath.tmp." + [Guid]::NewGuid().ToString("N")
try {
    [System.IO.File]::WriteAllText($certTmpPath, $certPem, $utf8NoBom)
    & icacls $certTmpPath /inheritance:r /grant:r "*S-1-5-18:(F)" "*S-1-5-32-544:(F)" "*S-1-5-32-545:(R)" | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "icacls failed (exit $LASTEXITCODE) setting ACL on $certTmpPath"
    }
    Move-Item -LiteralPath $certTmpPath -Destination $certOutPath -Force
} finally {
    if (Test-Path -LiteralPath $certTmpPath) {
        Remove-Item -LiteralPath $certTmpPath -Force -ErrorAction SilentlyContinue
    }
}

# Create empty private key temp file, lock NTFS ACL BEFORE writing key material (no TOCTOU),
# granting the current user temporary (F) so non-admin Proactive Remediations can write and rename,
# then move into place and tighten the final ACL to (R) for the target user.
$keyTmpPath = "$keyOutPath.tmp." + [Guid]::NewGuid().ToString("N")
try {
    [System.IO.File]::WriteAllBytes($keyTmpPath, [byte[]]@())
    & icacls $keyTmpPath /inheritance:r /grant:r @writeAclGrants | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "icacls failed (exit $LASTEXITCODE) setting ACL on $keyTmpPath"
    }
    [System.IO.File]::WriteAllText($keyTmpPath, $keyPem, $utf8NoBom)
    Move-Item -LiteralPath $keyTmpPath -Destination $keyOutPath -Force
    & icacls $keyOutPath /inheritance:r /grant:r @aclGrants | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "icacls failed (exit $LASTEXITCODE) tightening ACL on $keyOutPath"
    }
    if ($grantWriterSid) {
        $effectiveSid = $effectiveKeyPrincipal.TrimStart("*")
        if (-not [string]::IsNullOrWhiteSpace($effectiveKeyPrincipal) -and $effectiveSid -notmatch "^S-1-\d+(?:-\d+)+$") {
            try {
                $effectiveSid = (New-Object System.Security.Principal.NTAccount($effectiveKeyPrincipal)).Translate([System.Security.Principal.SecurityIdentifier]).Value
            } catch {
                $effectiveSid = ""
            }
        }
        if ($effectiveSid -ne $currentSid) {
            & icacls $keyOutPath /remove:g "*$currentSid" | Out-Null
            if ($LASTEXITCODE -ne 0) {
                throw "icacls failed (exit $LASTEXITCODE) removing temporary writer ACE on $keyOutPath"
            }
        }
    }
} finally {
    if (Test-Path -LiteralPath $keyTmpPath) {
        Remove-Item -LiteralPath $keyTmpPath -Force -ErrorAction SilentlyContinue
    }
}

$sanList = (Get-CertSanEmails -Cert $selected) -join ", "
Write-Host "[OK] Exported Windows SCEP client certificate to $certOutPath and private key to $keyOutPath." -ForegroundColor Green
Write-Host "     Subject   : $($selected.Subject)"
Write-Host "     SAN Email : $sanList"
Write-Host "     Thumbprint: $selectedThumbprint"
Write-Host "     Expires   : $($selected.NotAfter.ToString('yyyy-MM-dd HH:mm:ss'))"
