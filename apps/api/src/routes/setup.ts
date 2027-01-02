import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  BRAND_NAME,
  DEFAULT_LAPTOP_SAFETY_POLICY,
  DirectPaygoMdmQuerySchema,
  EXTENSION_DISPLAY_NAME,
  LaptopSafetyPolicySchema,
  MINIMUM_ANTIGRAVITY_CLI_VERSION_FOR_LAPTOP_SAFETY,
  MtlsMdmQuerySchema,
  WorkstationOsSchema,
  buildAntigravityAdminSafetySettings,
  isModelSelectableForRouting,
  isModelVisibleToUser,
  pickCheapestEconomyModel,
  resolveModelAlias,
  type AntigravityAdminSafetySettings,
  type MdmBundleMode,
  type MdmBundleResponse,
  type MdmManagedToolPolicyFile,
  type ModelCatalogEntry,
  type ModelRouteSyncStatus,
  type OpsSettings,
  type SetupManifestArtifact,
  type SetupManifestResponse,
  type User,
  type UserRole,
  type WorkstationOs,
} from '@agy/shared';
import {
  CLIENT_LATEST_VERSION as CONFIG_CLIENT_LATEST_VERSION,
  DEFAULT_CLIENT_LATEST_VERSION,
  resolveEffectiveExtensionPublisherId,
} from '../config.js';
import {
  clearStampedVsixCache,
  getCachedImmutableVsix,
  type StampedVsixResult,
  type VsixRuntimeDefaultsInput,
} from '../services/vsixStamper.js';
import {
  getAuthenticatedUser,
  getIapIdentity,
  isAuthenticatedBrokerRelay,
  parseOrReply,
  recordAdminAudit,
  resolveAllowlistedServiceAccountUser,
  resolvePublicEndpoints,
  resolveVerifiedOidcBearerUser,
  type AppServices,
} from './context.js';

const BOOTSTRAP_CODE_REGEX = /^[A-Za-z0-9_-]{12,128}$/;

/** Roles permitted to download the standalone laptop safety `admin_settings.json` (matches `GET /api/v1/ops/settings`). */
const ADMIN_SETTINGS_READ_ROLES: readonly UserRole[] = ['org_admin', 'bu_admin'];

/** Roles permitted to generate turnkey MDM bundles (matches `server.ts` route RBAC). */
const MDM_BUNDLE_ROLES: readonly UserRole[] = ['org_admin', 'bu_admin', 'team_manager'];

async function resolveSetupCaller(
  req: FastifyRequest,
  services: AppServices,
): Promise<User | null> {
  const existing = getAuthenticatedUser(req);
  if (existing) return existing;

  const rawAuth = req.headers.authorization;
  const authHeader = (Array.isArray(rawAuth) ? rawAuth[0] : rawAuth)?.trim() ?? '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer && !bearer.startsWith('agy_bt_') && !bearer.startsWith('pat_agy_')) {
      const resolved = await resolveVerifiedOidcBearerUser(bearer, services);
      if (resolved.user) return resolved.user;
    }
  }

  const iap = getIapIdentity(req);
  if (iap) {
    const byEmail = await services.repo.getUserByEmail(iap.email);
    if (byEmail) return byEmail;
    return resolveAllowlistedServiceAccountUser(services, {
      email: iap.email,
      subject: iap.subject,
      provider: 'gcp_cloud_identity',
    });
  }

  return null;
}

async function enforceSetupAdminAccess(
  req: FastifyRequest,
  reply: FastifyReply,
  services: AppServices,
  allowedRoles: readonly UserRole[],
  requiredAction = 'download admin_settings.json',
): Promise<boolean> {
  const user = await resolveSetupCaller(req, services);
  if (user) {
    if (user.status !== 'active') {
      reply.code(403).send({
        error: `Access denied: enterprise account is '${user.status}'`,
        code: 'USER_INACTIVE',
      });
      return false;
    }
    if (!allowedRoles.includes(user.role)) {
      reply.code(403).send({
        error: `Insufficient role '${user.role}' for ${req.method} ${(req.url || '').split('?')[0]}`,
        code: 'FORBIDDEN_ROLE',
      });
      return false;
    }
    return true;
  }

  if (services.config.authMode === 'dev_open' && !services.config.oidcEnforce) {
    return true;
  }

  reply.code(401).send({
    error: `Authentication is required to ${requiredAction}`,
    code: 'UNAUTHORIZED',
  });
  return false;
}

const STANDARD_BASE64_REGEX = /^[A-Za-z0-9+/]*={0,2}$/;

function assertValidAdminSettingsBase64(value: string): void {
  if (!STANDARD_BASE64_REGEX.test(value)) {
    throw new Error('Invalid base64 payload for admin_settings.json');
  }
}

function renderValidatedAdminSafetySettings(
  opsSettings: Pick<OpsSettings, 'laptopSafetyPolicy'>,
  rawPolicyJson?: string | null,
): AntigravityAdminSafetySettings | null {
  if (typeof rawPolicyJson === 'string' && rawPolicyJson.length > 0) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(rawPolicyJson);
    } catch {
      return null;
    }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      return null;
    }
    const parsedRaw = LaptopSafetyPolicySchema.safeParse(decoded);
    if (!parsedRaw.success) {
      return null;
    }
    return buildAntigravityAdminSafetySettings(parsedRaw.data);
  }
  const parsed = LaptopSafetyPolicySchema.safeParse(
    opsSettings.laptopSafetyPolicy ?? DEFAULT_LAPTOP_SAFETY_POLICY,
  );
  if (!parsed.success) {
    return null;
  }
  return buildAntigravityAdminSafetySettings(parsed.data);
}

/**
 * Builds a Bash 3.2-portable snippet that merges a base64-encoded JSON object into
 * `TARGET_FILE` at the top level, preserving unrelated existing keys such as `proxy`,
 * `featureControls`, or `caCertPath`. Fails closed without touching `TARGET_FILE` if
 * the existing file is invalid JSON or neither `jq` nor `python3` is installed.
 */
export function renderUnixAdminSettingsMergeSnippet(params: {
  os: 'macos' | 'linux';
  adminSettingsJsonB64: string;
}): string {
  assertValidAdminSettingsBase64(params.adminSettingsJsonB64);
  const decodeCmd = params.os === 'macos' ? 'base64 -D' : 'base64 -d';
  const ownerGroup = params.os === 'macos' ? 'root -g wheel' : 'root -g root';
  const pythonCheck =
    params.os === 'macos'
      ? 'PYTHON_BIN="$(command -v python3 2>/dev/null || true)"\n    if [ -n "${PYTHON_BIN}" ] && { [ "${PYTHON_BIN}" != "/usr/bin/python3" ] || xcode-select -p >/dev/null 2>&1; }; then'
      : 'PYTHON_BIN="$(command -v python3 2>/dev/null || true)"\n    if [ -n "${PYTHON_BIN}" ]; then';

  return `mkdir -p "\${TARGET_DIR}"
INCOMING_FILE="\${TMP_DIR}/admin_settings.incoming.json"
MERGED_FILE="\${TMP_DIR}/admin_settings.merged.json"
printf '%s' '${params.adminSettingsJsonB64}' | ${decodeCmd} > "\${INCOMING_FILE}"
if [ -f "\${TARGET_FILE}" ] && test "$(LC_ALL=C tr -d '[:space:]' < "\${TARGET_FILE}" | wc -c)" -gt 0; then
  if command -v jq >/dev/null 2>&1; then
    jq -s 'if (.[0] | type) != "object" or (.[1] | type) != "object" then ("ERROR: admin_settings.json must contain a JSON object\\n" | halt_error(1)) else (.[0] + .[1]) end' \\
      "\${TARGET_FILE}" "\${INCOMING_FILE}" > "\${MERGED_FILE}"
  else
    ${pythonCheck}
      "\${PYTHON_BIN}" - "\${TARGET_FILE}" "\${INCOMING_FILE}" "\${MERGED_FILE}" <<'PYEOF'
import json, sys
target_path, incoming_path, out_path = sys.argv[1], sys.argv[2], sys.argv[3]
with open(incoming_path, "r", encoding="utf-8") as fh:
    incoming = json.load(fh)
if not isinstance(incoming, dict):
    sys.stderr.write("ERROR: incoming admin_settings.json must contain a JSON object\\n")
    sys.exit(1)
try:
    with open(target_path, "r", encoding="utf-8") as fh:
        existing = json.load(fh)
except Exception as exc:
    sys.stderr.write("ERROR: existing " + target_path + " is not valid JSON: " + str(exc) + "\\n")
    sys.exit(1)
if not isinstance(existing, dict):
    sys.stderr.write("ERROR: existing " + target_path + " must contain a JSON object\\n")
    sys.exit(1)
merged = dict(existing)
merged.update(incoming)
with open(out_path, "w", encoding="utf-8") as fh:
    json.dump(merged, fh, indent=2)
    fh.write("\\n")
PYEOF
    else
      echo "ERROR: Cannot merge existing \${TARGET_FILE} because neither jq nor python3 is installed (refusing to overwrite)" >&2
      exit 1
    fi
  fi
else
  cp "\${INCOMING_FILE}" "\${MERGED_FILE}"
fi
install -o ${ownerGroup} -m 0644 "\${MERGED_FILE}" "\${TARGET_FILE}"`;
}

const PS_ENSURE_TLS12 =
  '[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12';

const PS_ACL_DIR =
  "'*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' '*S-1-5-32-545:(OI)(CI)(RX)'";
const PS_ACL_FILE_R = "'*S-1-5-18:(F)' '*S-1-5-32-544:(F)' '*S-1-5-32-545:(R)'";
const PS_ACL_FILE_RX = "'*S-1-5-18:(F)' '*S-1-5-32-544:(F)' '*S-1-5-32-545:(RX)'";

const PS_ASSERT_NOT_REPARSE_FN = `function Assert-NotReparsePoint {
    param([Parameter(Mandatory = $true)][string]$PathToCheck)
    if (Test-Path -LiteralPath $PathToCheck) {
        $item = Get-Item -LiteralPath $PathToCheck -Force -ErrorAction Stop
        if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Refusing to write through reparse point or symlink: $PathToCheck"
        }
    }
}`;

function curlTlsFlagsForUrl(url: string): string {
  return url.toLowerCase().startsWith('https://') ? "--proto '=https' --tlsv1.2 " : '';
}

function isInsecureLoopbackUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

function canOptInInsecureLoopback(urls: readonly string[]): boolean {
  const nonEmpty = urls.map((u) => u.trim()).filter((u) => u.length > 0);
  if (!nonEmpty.some((u) => isInsecureLoopbackUrl(u))) return false;
  return nonEmpty.every((u) => !u.toLowerCase().startsWith('http://') || isInsecureLoopbackUrl(u));
}

function renderMacosOtelEnvSnippet(endpoint: string, installLaunchAgent: boolean): string {
  const plistXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.antigravity.otel-env</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>launchctl setenv ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT '${endpoint}' &amp;&amp; launchctl setenv ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL 'http/protobuf'</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
</dict>
</plist>
`;
  const plistB64 = Buffer.from(plistXml, 'utf8').toString('base64');
  const launchAgentInstall = installLaunchAgent
    ? `
mkdir -p /Library/LaunchAgents
OTEL_PLIST_PATH="/Library/LaunchAgents/com.antigravity.otel-env.plist"
printf '%s' '${plistB64}' | base64 -D > "\${TMP_DIR}/com.antigravity.otel-env.plist"
install -o root -g wheel -m 0644 "\${TMP_DIR}/com.antigravity.otel-env.plist" "\${OTEL_PLIST_PATH}"`
    : '';
  const launchAgentBootstrap = installLaunchAgent
    ? `
    launchctl bootout "gui/\${CONSOLE_UID}" "\${OTEL_PLIST_PATH}" >/dev/null 2>&1 || true
    launchctl bootstrap "gui/\${CONSOLE_UID}" "\${OTEL_PLIST_PATH}" >/dev/null 2>&1 || true`
    : '';

  return `# Configure system-wide OTLP/HTTP tool telemetry (metadata only - zero prompts/code/args).
# macOS zsh and bash login shells do not read /etc/profile.d; source from /etc/zshrc and /etc/profile.
OTEL_ENV_FILE="/Library/Application Support/Antigravity/otel-env.sh"
cat <<'OTELEOF' > "\${TMP_DIR}/otel-env.sh"
# ${BRAND_NAME} Native Client OTLP/HTTP Telemetry (metadata only)
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT='${endpoint}'
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'
OTELEOF
install -o root -g wheel -m 0644 "\${TMP_DIR}/otel-env.sh" "\${OTEL_ENV_FILE}"
for shell_rc in /etc/zshrc /etc/profile; do
  if [ -e "\${shell_rc}" ] && [ ! -L "\${shell_rc}" ]; then
    if ! grep -Fq '# >>> agy-otel >>>' "\${shell_rc}" 2>/dev/null; then
      printf '\\n# >>> agy-otel >>>\\n[ -r "%s" ] && . "%s"\\n# <<< agy-otel <<<\\n' "\${OTEL_ENV_FILE}" "\${OTEL_ENV_FILE}" >> "\${shell_rc}"
    fi
  elif [ ! -e "\${shell_rc}" ]; then
    printf '# >>> agy-otel >>>\\n[ -r "%s" ] && . "%s"\\n# <<< agy-otel <<<\\n' "\${OTEL_ENV_FILE}" "\${OTEL_ENV_FILE}" > "\${TMP_DIR}/rc-new"
    install -o root -g wheel -m 0644 "\${TMP_DIR}/rc-new" "\${shell_rc}"
  fi
done${launchAgentInstall}

# Propagate OTLP env vars to active GUI console user session (non-fatal on headless/loginwindow installs)
CONSOLE_USER="$(stat -f%Su /dev/console 2>/dev/null || true)"
if [ -n "\${CONSOLE_USER}" ] && [ "\${CONSOLE_USER}" != "root" ] && [ "\${CONSOLE_USER}" != "loginwindow" ]; then
  CONSOLE_UID="$(id -u "\${CONSOLE_USER}" 2>/dev/null || true)"
  if [ -n "\${CONSOLE_UID}" ] && launchctl print "gui/\${CONSOLE_UID}" >/dev/null 2>&1; then
    launchctl asuser "\${CONSOLE_UID}" launchctl setenv ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT '${endpoint}' >/dev/null 2>&1 || true
    launchctl asuser "\${CONSOLE_UID}" launchctl setenv ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL 'http/protobuf' >/dev/null 2>&1 || true${launchAgentBootstrap}
  fi
fi`;
}

/**
 * Builds a PowerShell 5.1+ snippet that merges a base64-encoded JSON object into
 * `$TargetFile` at the top level, preserving unrelated existing keys such as `proxy`,
 * `featureControls`, or `caCertPath`. Fails closed without touching `$TargetFile` if
 * the existing file is invalid JSON or a reparse point / symlink.
 */
export function renderWindowsAdminSettingsMergeSnippet(adminSettingsJsonB64: string): string {
  assertValidAdminSettingsBase64(adminSettingsJsonB64);
  return `${PS_ASSERT_NOT_REPARSE_FN}
Assert-NotReparsePoint -PathToCheck $TargetDir
if (-not (Test-Path -LiteralPath $TargetDir)) {
    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
}
& icacls $TargetDir /inheritance:r /grant:r ${PS_ACL_DIR} | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "Failed to set ACLs on $TargetDir (icacls exit code $LASTEXITCODE)"
}
Assert-NotReparsePoint -PathToCheck $TargetFile
$Utf8NoBom    = New-Object System.Text.UTF8Encoding($false)
$IncomingJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${adminSettingsJsonB64}'))
$IncomingObj  = $IncomingJson | ConvertFrom-Json
if ($null -eq $IncomingObj -or -not ($IncomingObj -is [System.Management.Automation.PSCustomObject])) {
    throw 'Incoming admin_settings.json must contain a JSON object'
}
$Merged = [ordered]@{}
if (Test-Path -LiteralPath $TargetFile) {
    $ExistingRaw = Get-Content -LiteralPath $TargetFile -Raw -Encoding UTF8
    if (-not [string]::IsNullOrWhiteSpace($ExistingRaw)) {
        try {
            $ExistingObj = $ExistingRaw | ConvertFrom-Json
        } catch {
            throw "Existing $TargetFile is not valid JSON (refusing to overwrite): $($_.Exception.Message)"
        }
        if ($null -eq $ExistingObj -or -not ($ExistingObj -is [System.Management.Automation.PSCustomObject])) {
            throw "Existing $TargetFile must contain a JSON object (refusing to overwrite)"
        }
        foreach ($prop in $ExistingObj.PSObject.Properties) {
            $Merged[$prop.Name] = $prop.Value
        }
    }
}
foreach ($prop in $IncomingObj.PSObject.Properties) {
    $Merged[$prop.Name] = $prop.Value
}
$MergedJson = ($Merged | ConvertTo-Json -Depth 20) + "\`n"
$TempMerged = Join-Path $TargetDir ('admin_settings.json.tmp.' + [System.Guid]::NewGuid().ToString('N'))
try {
    [System.IO.File]::WriteAllText($TempMerged, $MergedJson, $Utf8NoBom)
    & icacls $TempMerged /inheritance:r /grant:r ${PS_ACL_FILE_R} | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to set ACLs on $TempMerged (icacls exit code $LASTEXITCODE)"
    }
    Assert-NotReparsePoint -PathToCheck $TargetFile
    Move-Item -LiteralPath $TempMerged -Destination $TargetFile -Force
} finally {
    if (Test-Path -LiteralPath $TempMerged) {
        Remove-Item -LiteralPath $TempMerged -Force -ErrorAction SilentlyContinue
    }
}`;
}

const VSIX_FILENAME = 'agy-connect.vsix';
export const CLIENT_LATEST_VERSION = CONFIG_CLIENT_LATEST_VERSION;

const MAX_ARTIFACT_HASH_CACHE_ENTRIES = 128;

interface CachedArtifactSha {
  mtimeMs: number;
  size: number;
  sha256: string;
}

interface CachedChecksumsFile {
  mtimeMs: number;
  size: number;
  index: Map<string, string>;
}

const artifactShaCache = new Map<string, CachedArtifactSha>();
const checksumsFileCache = new Map<string, CachedChecksumsFile>();

export function clearSetupArtifactHashCache(): void {
  artifactShaCache.clear();
  checksumsFileCache.clear();
  clearStampedVsixCache();
}

const STAMPABLE_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function parseStampableEndpointUrl(
  raw: string | null | undefined,
): { url: string; hostname: string } | null {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname) return null;
  if (
    hostname === 'example.com' ||
    hostname.endsWith('.example.com') ||
    hostname === 'example' ||
    hostname.endsWith('.example')
  ) {
    return null;
  }
  if (parsed.protocol === 'https:') {
    return { url: parsed.toString().replace(/\/+$/, ''), hostname };
  }
  if (parsed.protocol === 'http:' && STAMPABLE_LOOPBACK_HOSTS.has(hostname)) {
    return { url: parsed.toString().replace(/\/+$/, ''), hostname };
  }
  return null;
}

/**
 * @deprecated Runtime `.vsix` stamping is disabled as of v2.0.0 (CLI-01).
 * Tenant host pinning is delivered via MDM `managed_extension_settings.json` so the release
 * `.vsix` and detached `SHA256SUMS.sig` signature remain immutable.
 */
export function resolveVsixRuntimeDefaults(
  opsSettings: Parameters<typeof resolvePublicEndpoints>[0],
  config: Parameters<typeof resolvePublicEndpoints>[1],
  isRelay: boolean,
): (VsixRuntimeDefaultsInput & { requirePinnedHost: boolean }) | null {
  const endpoints = resolvePublicEndpoints(opsSettings, config, isRelay);
  const broker = parseStampableEndpointUrl(endpoints.brokerPublicUrl);
  const controlPlane = parseStampableEndpointUrl(endpoints.controlPlaneHost);
  if (!broker || !controlPlane) {
    return null;
  }
  const gateway = parseStampableEndpointUrl(endpoints.gatewayPublicHost);
  const setupEndpoint = parseStampableEndpointUrl(endpoints.setupBaseUrl);
  const trustedBrokerHosts = [broker.hostname];
  if (controlPlane.hostname !== broker.hostname) {
    trustedBrokerHosts.push(controlPlane.hostname);
  }
  if (gateway && !trustedBrokerHosts.includes(gateway.hostname)) {
    trustedBrokerHosts.push(gateway.hostname);
  }
  if (setupEndpoint && !trustedBrokerHosts.includes(setupEndpoint.hostname)) {
    trustedBrokerHosts.push(setupEndpoint.hostname);
  }
  return {
    defaultPortalUrl: `${controlPlane.url}/me`,
    defaultBrokerUrl: broker.url,
    defaultGatewayUrl: gateway ? gateway.url : '',
    trustedBrokerHosts,
    preconfiguredHost: controlPlane.hostname,
    requirePinnedHost: trustedBrokerHosts.length > 0,
  };
}

async function resolveVsixArtifactForRequest(
  downloadsDir: string,
): Promise<
  | { status: 'invalid_path' }
  | { status: 'not_found' }
  | { status: 'ok'; result: StampedVsixResult }
> {
  const filePath = path.resolve(downloadsDir, VSIX_FILENAME);
  if (!filePath.startsWith(downloadsDir + path.sep)) {
    return { status: 'invalid_path' };
  }
  const stat = await safeStatFile(filePath);
  if (!stat) {
    return { status: 'not_found' };
  }
  // Serve the immutable release .vsix verbatim so SHA256SUMS and detached Ed25519 signatures hold (CLI-01).
  const result = await getCachedImmutableVsix(filePath, stat);
  return { status: 'ok', result };
}

/**
 * Returns the semantic client version this server currently hands out (the hosted
 * VSIX extension version when present, otherwise `clientLatestVersion`).
 */
export async function resolveServedClientVersion(
  services: Pick<AppServices, 'config' | 'repo'>,
  _opsSettings?: Parameters<typeof resolvePublicEndpoints>[0],
  _isRelay = false,
): Promise<string> {
  const configured = (services.config.clientLatestVersion || DEFAULT_CLIENT_LATEST_VERSION)
    .trim()
    .replace(/^v/i, '');
  const downloadsDir = path.resolve(services.config.clientDownloadsDir);
  const vsixResolved = await resolveVsixArtifactForRequest(downloadsDir);
  if (vsixResolved.status === 'ok' && vsixResolved.result.extensionVersion) {
    const extVer = vsixResolved.result.extensionVersion.trim().replace(/^v/i, '');
    if (extVer) return extVer;
  }
  return configured || DEFAULT_CLIENT_LATEST_VERSION;
}

async function findChecksumsSignatureFile(
  downloadsDir: string,
  candidates: readonly string[] = ['SHA256SUMS.sig', 'checksums.txt.sig'],
): Promise<{ filePath: string; stat: fs.Stats; filename: string } | null> {
  for (const filename of candidates) {
    const filePath = path.resolve(downloadsDir, filename);
    if (!filePath.startsWith(downloadsDir + path.sep)) continue;
    const stat = await safeStatFile(filePath);
    if (stat) {
      return { filePath, stat, filename };
    }
  }
  return null;
}

async function computeFileSha256Async(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function getCachedFileSha256(
  filePath: string,
  stat: fs.Stats,
): Promise<string> {
  const existing = artifactShaCache.get(filePath);
  if (
    existing &&
    existing.mtimeMs === stat.mtimeMs &&
    existing.size === stat.size
  ) {
    // LRU touch
    artifactShaCache.delete(filePath);
    artifactShaCache.set(filePath, existing);
    return existing.sha256;
  }
  const sha256 = await computeFileSha256Async(filePath);
  if (artifactShaCache.size >= MAX_ARTIFACT_HASH_CACHE_ENTRIES) {
    const oldest = artifactShaCache.keys().next().value;
    if (oldest !== undefined) artifactShaCache.delete(oldest);
  }
  artifactShaCache.set(filePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    sha256,
  });
  return sha256;
}

async function safeStatFile(filePath: string): Promise<fs.Stats | null> {
  try {
    const stat = await fs.promises.stat(filePath);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}

interface PackageArtifactSpec {
  filename: string;
  os: 'macos' | 'windows' | 'linux';
  arch: 'universal' | 'amd64' | 'arm64';
  contentType: string;
}

const PACKAGE_ALLOWLIST: Record<string, PackageArtifactSpec> = {
  'macos-pkg': {
    filename: 'agy-connect-macos-universal.pkg',
    os: 'macos',
    arch: 'universal',
    contentType: 'application/octet-stream',
  },
  'windows-msi': {
    filename: 'agy-connect-windows-amd64.msi',
    os: 'windows',
    arch: 'amd64',
    contentType: 'application/x-msi',
  },
  'windows-arm64-msi': {
    filename: 'agy-connect-windows-arm64.msi',
    os: 'windows',
    arch: 'arm64',
    contentType: 'application/x-msi',
  },
  'linux-deb': {
    filename: 'agy-connect-linux-amd64.deb',
    os: 'linux',
    arch: 'amd64',
    contentType: 'application/vnd.debian.binary-package',
  },
  'linux-arm64-deb': {
    filename: 'agy-connect-linux-arm64.deb',
    os: 'linux',
    arch: 'arm64',
    contentType: 'application/vnd.debian.binary-package',
  },
  'linux-rpm': {
    filename: 'agy-connect-linux-amd64.rpm',
    os: 'linux',
    arch: 'amd64',
    contentType: 'application/x-rpm',
  },
  'linux-arm64-rpm': {
    filename: 'agy-connect-linux-arm64.rpm',
    os: 'linux',
    arch: 'arm64',
    contentType: 'application/x-rpm',
  },
};

const BINARY_ALLOWLIST: Record<string, string> = {
  'darwin:arm64': 'agy-connect-darwin-arm64',
  'darwin:amd64': 'agy-connect-darwin-amd64',
  'linux:amd64': 'agy-connect-linux-amd64',
  'linux:arm64': 'agy-connect-linux-arm64',
  'windows:amd64': 'agy-connect-windows-amd64.exe',
  'windows:arm64': 'agy-connect-windows-arm64.exe',
};

const BINARY_MANIFEST_SPECS: Array<{
  id: string;
  routeOs: 'darwin' | 'linux' | 'windows';
  os: 'macos' | 'linux' | 'windows';
  arch: 'arm64' | 'amd64';
  filename: string;
}> = [
  {
    id: 'binary-darwin-arm64',
    routeOs: 'darwin',
    os: 'macos',
    arch: 'arm64',
    filename: 'agy-connect-darwin-arm64',
  },
  {
    id: 'binary-darwin-amd64',
    routeOs: 'darwin',
    os: 'macos',
    arch: 'amd64',
    filename: 'agy-connect-darwin-amd64',
  },
  {
    id: 'binary-linux-amd64',
    routeOs: 'linux',
    os: 'linux',
    arch: 'amd64',
    filename: 'agy-connect-linux-amd64',
  },
  {
    id: 'binary-linux-arm64',
    routeOs: 'linux',
    os: 'linux',
    arch: 'arm64',
    filename: 'agy-connect-linux-arm64',
  },
  {
    id: 'binary-windows-amd64',
    routeOs: 'windows',
    os: 'windows',
    arch: 'amd64',
    filename: 'agy-connect-windows-amd64.exe',
  },
  {
    id: 'binary-windows-arm64',
    routeOs: 'windows',
    os: 'windows',
    arch: 'arm64',
    filename: 'agy-connect-windows-arm64.exe',
  },
];

async function loadChecksumsIndex(downloadsDir: string): Promise<Map<string, string>> {
  for (const candidate of ['checksums.txt', 'SHA256SUMS']) {
    const candidatePath = path.resolve(downloadsDir, candidate);
    if (!candidatePath.startsWith(downloadsDir + path.sep)) continue;
    const stat = await safeStatFile(candidatePath);
    if (!stat) continue;

    const cached = checksumsFileCache.get(candidatePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.index;
    }

    const index = new Map<string, string>();
    const content = await fs.promises.readFile(candidatePath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(rawLine.trim());
      if (match) {
        index.set(match[2].trim(), match[1].toLowerCase());
      }
    }
    if (checksumsFileCache.size >= 32) {
      const oldest = checksumsFileCache.keys().next().value;
      if (oldest !== undefined) checksumsFileCache.delete(oldest);
    }
    checksumsFileCache.set(candidatePath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      index,
    });
    return index;
  }
  return new Map<string, string>();
}

async function inspectDownloadArtifact(
  downloadsDir: string,
  filename: string,
  checksumsIndex: Map<string, string>,
): Promise<{ available: boolean; sizeBytes: number | null; sha256: string | null }> {
  const filePath = path.resolve(downloadsDir, filename);
  if (!filePath.startsWith(downloadsDir + path.sep)) {
    return { available: false, sizeBytes: null, sha256: null };
  }
  try {
    const stat = await safeStatFile(filePath);
    if (!stat) {
      return { available: false, sizeBytes: null, sha256: null };
    }
    const sha256 =
      checksumsIndex.get(filename) ?? (await getCachedFileSha256(filePath, stat));
    return {
      available: true,
      sizeBytes: stat.size,
      sha256,
    };
  } catch {
    return { available: false, sizeBytes: null, sha256: null };
  }
}

function replyPipeToShellDisabled(reply: FastifyReply, setupBaseUrl: string) {
  reply.header('Cache-Control', 'private, no-store');
  reply.header('Vary', 'X-AGY-Broker-Relay');
  return reply.code(403).send({
    error:
      'Pipe-to-shell scripts are disabled by distribution policy. Use the official IDE extension or signed OS installer.',
    code: 'PIPE_TO_SHELL_DISABLED',
    manifestUrl: `${setupBaseUrl}/manifest`,
  });
}

const MTLS_DEFAULT_PATHS: Record<
  WorkstationOs,
  { certPath: string; keyPath: string; caCertPath: string; adminSettingsPath: string }
> = {
  macos: {
    certPath: '/Library/Application Support/Antigravity/certs/client.pem',
    keyPath: '/Library/Application Support/Antigravity/certs/client.key',
    caCertPath: '/Library/Application Support/Antigravity/certs/corp-ca.pem',
    adminSettingsPath: '/Library/Application Support/Antigravity/admin_settings.json',
  },
  linux: {
    certPath: '/etc/antigravity/certs/client.pem',
    keyPath: '/etc/antigravity/certs/client.key',
    caCertPath: '/etc/antigravity/certs/corp-ca.pem',
    adminSettingsPath: '/etc/antigravity/admin_settings.json',
  },
  windows: {
    certPath: 'C:\\ProgramData\\Antigravity\\certs\\client.pem',
    keyPath: 'C:\\ProgramData\\Antigravity\\certs\\client.key',
    caCertPath: 'C:\\ProgramData\\Antigravity\\certs\\corp-ca.pem',
    adminSettingsPath: 'C:\\ProgramData\\Antigravity\\admin_settings.json',
  },
};

function isExternalReleaseVersionMatch(baseUrl: string, latestVersion: string): boolean {
  const match = /\/v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:[/?#]|$)/.exec(baseUrl);
  if (!match) return true;
  const normalizedLatest = latestVersion.trim().replace(/^v/i, '');
  return match[1] === normalizedLatest;
}

function sanitizeSafeUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('URL must use http or https');
  }
  const normalized = parsed.toString().replace(/\/+$/, '');
  if (/['"`$\r\n;&|<>\\]/.test(normalized)) {
    throw new Error('URL contains forbidden shell characters');
  }
  return normalized;
}

function mapMdmProvider(provider: ModelCatalogEntry['provider']): 'google' | 'anthropic' | 'openai' {
  // Antigravity MDM admin_settings.schema.json accepts 'google' | 'openai' | 'anthropic'
  switch (provider) {
    case 'google':
      return 'google';
    case 'anthropic':
      return 'anthropic';
    case 'openai':
    case 'xai':
    case 'meta':
    case 'mistral':
    case 'deepseek':
    case 'azure_openai':
    case 'custom_openai':
    case 'qwen':
    case 'aws_bedrock':
    case 'groq':
    case 'together':
    case 'openrouter':
    case 'ai21':
    case 'zai':
    case 'writer':
    case 'moonshot':
    case 'minimax':
    case 'vertex_partner':
      return 'openai';
  }
}

function computeEffectiveAllowedModelSet(
  lists: Array<string[] | null | undefined>,
): Set<string> | null {
  let effective: Set<string> | null = null;
  for (const rawList of lists) {
    if (!Array.isArray(rawList) || rawList.length === 0) continue;
    const normalized = new Set(
      rawList
        .map((id) => resolveModelAlias(id.trim()))
        .filter((id) => id.length > 0),
    );
    if (normalized.size === 0) continue;
    if (effective === null) {
      effective = normalized;
    } else {
      const prev: Set<string> = effective;
      const next = new Set<string>();
      for (const id of prev) {
        if (normalized.has(id)) next.add(id);
      }
      effective = next;
    }
  }
  return effective;
}

function resolveDeploymentGcpProjectId(services: AppServices): string {
  const candidates = [
    process.env.GCP_PROJECT_ID,
    process.env.GOOGLE_CLOUD_PROJECT,
    services.config.bqFinopsTable ? services.config.bqFinopsTable.split('.')[0] : '',
  ];
  for (const raw of candidates) {
    const trimmed = (raw ?? '').trim();
    if (trimmed) return trimmed;
  }
  return '';
}

function computeEffectiveAllowedMcpServers(
  lists: Array<string[] | null | undefined>,
): string[] | null {
  let effective: Map<string, string> | null = null;
  for (const rawList of lists) {
    if (!Array.isArray(rawList) || rawList.length === 0) continue;
    const scopeMap = new Map<string, string>();
    for (const raw of rawList) {
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (!scopeMap.has(key)) scopeMap.set(key, trimmed);
    }
    if (scopeMap.size === 0) continue;
    if (effective === null) {
      effective = scopeMap;
    } else {
      const next = new Map<string, string>();
      for (const [key, label] of effective.entries()) {
        if (scopeMap.has(key)) next.set(key, label);
      }
      effective = next;
    }
  }
  if (effective === null) return null;
  return Array.from(effective.values()).sort((a, b) => a.localeCompare(b));
}

function renderInstallSh(params: {
  controlPlaneUrl: string;
  gatewayUrl: string;
  brokerUrl: string;
  setupBaseUrl: string;
  bootstrapCode: string;
}): string {
  const curlTlsFlags = curlTlsFlagsForUrl(params.setupBaseUrl);
  const allowLoopbackOptIn = canOptInInsecureLoopback([
    params.controlPlaneUrl,
    params.brokerUrl,
    params.gatewayUrl,
  ]);
  const loopbackOptInSnippet = allowLoopbackOptIn
    ? `ALLOW_INSECURE_LOCALHOST="0"
if [ "\${AGY_ALLOW_INSECURE_LOCALHOST:-}" = "1" ]; then
  ALLOW_INSECURE_LOCALHOST="1"
fi
if [ "$#" -gt 0 ]; then
  for _arg in "$@"; do
    if [ "\${_arg}" = "--allow-insecure-localhost" ]; then
      ALLOW_INSECURE_LOCALHOST="1"
    fi
  done
fi
if [ "\${ALLOW_INSECURE_LOCALHOST}" = "1" ]; then
  LOGIN_ARGS+=(--allow-insecure-localhost)
fi
`
    : '';
  return `#!/usr/bin/env bash
# ${BRAND_NAME} Zero-Key-Exposure Installer (macOS / Linux)
# Bash 3.2 portable — automatically backs up existing ~/.gemini/config/config.json.
set -euo pipefail

CONTROL_PLANE_URL='${params.controlPlaneUrl}'
GATEWAY_URL='${params.gatewayUrl}'
BROKER_URL='${params.brokerUrl}'
SETUP_BASE_URL='${params.setupBaseUrl}'
BOOTSTRAP_CODE='${params.bootstrapCode}'

UNAME_S="$(uname -s)"
case "\${UNAME_S}" in
  Darwin) OS_NAME="darwin" ;;
  Linux)  OS_NAME="linux" ;;
  *)
    echo "ERROR: Unsupported operating system: \${UNAME_S}" >&2
    exit 1
    ;;
esac

UNAME_M="$(uname -m)"
case "\${UNAME_M}" in
  arm64|aarch64) ARCH_NAME="arm64" ;;
  x86_64|amd64)  ARCH_NAME="amd64" ;;
  *)
    echo "ERROR: Unsupported CPU architecture: \${UNAME_M}" >&2
    exit 1
    ;;
esac

BIN_FILENAME="agy-connect-\${OS_NAME}-\${ARCH_NAME}"
INSTALL_DIR="\${HOME}/.local/bin"
INSTALL_PATH="\${INSTALL_DIR}/agy-connect"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "\${TMP_DIR}"' EXIT

echo "==> Downloading \${BIN_FILENAME}..."
curl -fsSL ${curlTlsFlags}"\${SETUP_BASE_URL}/binary/\${OS_NAME}/\${ARCH_NAME}" -o "\${TMP_DIR}/\${BIN_FILENAME}"
curl -fsSL ${curlTlsFlags}"\${SETUP_BASE_URL}/checksums.txt" -o "\${TMP_DIR}/checksums.txt"

EXPECTED_SHA="$(awk -v f="\${BIN_FILENAME}" '$2 == f || $2 == ("*" f) { print $1; exit }' "\${TMP_DIR}/checksums.txt")"
if [ -z "\${EXPECTED_SHA}" ]; then
  echo "ERROR: Could not find SHA-256 entry for \${BIN_FILENAME} in checksums.txt" >&2
  exit 1
fi

if command -v shasum >/dev/null 2>&1; then
  ACTUAL_SHA="$(shasum -a 256 "\${TMP_DIR}/\${BIN_FILENAME}" | awk '{ print $1 }')"
elif command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA="$(sha256sum "\${TMP_DIR}/\${BIN_FILENAME}" | awk '{ print $1 }')"
else
  echo "ERROR: Neither shasum nor sha256sum is available to verify binary integrity" >&2
  exit 1
fi

if [ "\${ACTUAL_SHA}" != "\${EXPECTED_SHA}" ]; then
  echo "ERROR: SHA-256 verification failed for \${BIN_FILENAME}" >&2
  echo "  Expected: \${EXPECTED_SHA}" >&2
  echo "  Actual:   \${ACTUAL_SHA}" >&2
  exit 1
fi

mkdir -p "\${INSTALL_DIR}"
install -m 0755 "\${TMP_DIR}/\${BIN_FILENAME}" "\${INSTALL_PATH}"
export PATH="\${INSTALL_DIR}:\${PATH}"
echo "[OK] Verified and installed agy-connect to \${INSTALL_PATH}"

if ! command -v agy >/dev/null 2>&1; then
  echo "[INFO] 'agy' CLI not detected in PATH. Install Antigravity App or CLI before running prompts."
fi

echo "==> Starting zero-key-exposure device enrollment..."
LOGIN_ARGS=(
  login
  --control-plane "\${CONTROL_PLANE_URL}"
  --broker-url "\${BROKER_URL}"
  --gateway-url "\${GATEWAY_URL}"
)
if [ -n "\${BOOTSTRAP_CODE}" ]; then
  LOGIN_ARGS+=(--code "\${BOOTSTRAP_CODE}")
fi
${loopbackOptInSnippet}"\${INSTALL_PATH}" "\${LOGIN_ARGS[@]}"
`;
}

function renderInstallPs1(params: {
  controlPlaneUrl: string;
  gatewayUrl: string;
  brokerUrl: string;
  setupBaseUrl: string;
  bootstrapCode: string;
}): string {
  const allowLoopbackOptIn = canOptInInsecureLoopback([
    params.controlPlaneUrl,
    params.brokerUrl,
    params.gatewayUrl,
  ]);
  const loopbackOptInSnippet = allowLoopbackOptIn
    ? `    if ($env:AGY_ALLOW_INSECURE_LOCALHOST -eq '1' -or ($args -contains '--allow-insecure-localhost')) {
        $LoginArgs += '--allow-insecure-localhost'
    }
`
    : '';
  return `# ${BRAND_NAME} Zero-Key-Exposure Installer (Windows PowerShell)
$ErrorActionPreference = 'Stop'

$ControlPlaneUrl = '${params.controlPlaneUrl}'
$GatewayUrl      = '${params.gatewayUrl}'
$BrokerUrl       = '${params.brokerUrl}'
$SetupBaseUrl    = '${params.setupBaseUrl}'
$BootstrapCode   = '${params.bootstrapCode}'

$RawArch = $env:PROCESSOR_ARCHITECTURE
if ($RawArch -eq 'ARM64') {
    $ArchName = 'arm64'
} else {
    $ArchName = 'amd64'
}

$BinFilename = "agy-connect-windows-$ArchName.exe"
$InstallDir  = Join-Path $env:LOCALAPPDATA 'Antigravity\\bin'
$InstallPath = Join-Path $InstallDir 'agy-connect.exe'
$TempDir     = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-install-" + [System.Guid]::NewGuid().ToString('N'))

New-Item -ItemType Directory -Path $TempDir -Force | Out-Null
try {
    $TempBin  = Join-Path $TempDir $BinFilename
    $TempSums = Join-Path $TempDir 'checksums.txt'

    Write-Host "==> Downloading $BinFilename..." -ForegroundColor Cyan
    ${PS_ENSURE_TLS12}
    Invoke-WebRequest -UseBasicParsing -Uri "$SetupBaseUrl/binary/windows/$ArchName" -OutFile $TempBin
    Invoke-WebRequest -UseBasicParsing -Uri "$SetupBaseUrl/checksums.txt" -OutFile $TempSums

    $ExpectedHash = $null
    foreach ($line in (Get-Content -LiteralPath $TempSums)) {
        $trimmed = $line.Trim()
        if ($trimmed -match '^([0-9a-fA-F]{64})\\s+\\*?(.+)$') {
            if ($Matches[2].Trim() -eq $BinFilename) {
                $ExpectedHash = $Matches[1].ToLowerInvariant()
                break
            }
        }
    }
    if (-not $ExpectedHash) {
        throw "SHA-256 entry for $BinFilename not found in checksums.txt"
    }

    $ActualHash = (Get-FileHash -LiteralPath $TempBin -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($ActualHash -ne $ExpectedHash) {
        throw "SHA-256 verification failed for $BinFilename (expected $ExpectedHash, got $ActualHash)"
    }

    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    Copy-Item -LiteralPath $TempBin -Destination $InstallPath -Force

    $UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ([string]::IsNullOrWhiteSpace($UserPath)) {
        [Environment]::SetEnvironmentVariable('Path', $InstallDir, 'User')
    } elseif ($UserPath.Split(';') -notcontains $InstallDir) {
        [Environment]::SetEnvironmentVariable('Path', "$UserPath;$InstallDir", 'User')
    }
    if ($env:Path.Split(';') -notcontains $InstallDir) {
        $env:Path = "$InstallDir;$env:Path"
    }
    Write-Host "[OK] Verified and installed agy-connect.exe to $InstallPath" -ForegroundColor Green

    $LoginArgs = @(
        'login',
        '--control-plane', $ControlPlaneUrl,
        '--broker-url', $BrokerUrl,
        '--gateway-url', $GatewayUrl
    )
    if (-not [string]::IsNullOrWhiteSpace($BootstrapCode)) {
        $LoginArgs += @('--code', $BootstrapCode)
    }
${loopbackOptInSnippet}
    Write-Host "==> Starting zero-key-exposure device enrollment..." -ForegroundColor Cyan
    & $InstallPath @LoginArgs
}
finally {
    Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}
`;
}

function renderUninstallSh(): string {
  return `#!/usr/bin/env bash
# ${BRAND_NAME} 1-Command Clean Revert (macOS / Linux)
# Bash 3.2 portable — restores backed-up ~/.gemini/config/config.json even if agy-connect was deleted.
set -euo pipefail

AGY_CONNECT_BIN=""
if command -v agy-connect >/dev/null 2>&1; then
  AGY_CONNECT_BIN="$(command -v agy-connect)"
elif [ -x "\${HOME}/.local/bin/agy-connect" ]; then
  AGY_CONNECT_BIN="\${HOME}/.local/bin/agy-connect"
fi

if [ -n "\${AGY_CONNECT_BIN}" ]; then
  echo "==> Running agy-connect revert --yes..."
  "\${AGY_CONNECT_BIN}" revert --yes || true
fi

# Stop and remove background LaunchAgent (macOS) or systemd user unit (Linux)
PLIST_PATH="\${HOME}/Library/LaunchAgents/com.antigravity.connect.plist"
if [ -f "\${PLIST_PATH}" ]; then
  if command -v launchctl >/dev/null 2>&1; then
    launchctl bootout "gui/$(id -u)" "\${PLIST_PATH}" >/dev/null 2>&1 || launchctl unload "\${PLIST_PATH}" >/dev/null 2>&1 || true
  fi
  rm -f "\${PLIST_PATH}"
  echo "[OK] Removed macOS LaunchAgent \${PLIST_PATH}"
fi

SYSTEMD_UNIT="\${HOME}/.config/systemd/user/agy-connect.service"
if [ -f "\${SYSTEMD_UNIT}" ]; then
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user disable --now agy-connect.service >/dev/null 2>&1 || true
  fi
  rm -f "\${SYSTEMD_UNIT}"
  echo "[OK] Removed systemd user unit \${SYSTEMD_UNIT}"
fi

# Restore original backup of ~/.gemini/config/config.json or strip gateway/models cleanly
BACKUP_DIR="\${HOME}/.config/antigravity/backups"
USER_CONFIG="\${HOME}/.gemini/config/config.json"
RESTORED="false"

if [ -f "\${BACKUP_DIR}/original-config.json" ]; then
  mkdir -p "\${HOME}/.gemini/config"
  cp "\${BACKUP_DIR}/original-config.json" "\${USER_CONFIG}"
  chmod 600 "\${USER_CONFIG}"
  RESTORED="true"
  echo "[OK] Restored previous Antigravity config from \${BACKUP_DIR}/original-config.json"
elif [ -f "\${BACKUP_DIR}/original-config.absent" ]; then
  rm -f "\${USER_CONFIG}"
  RESTORED="true"
  echo "[OK] Removed \${USER_CONFIG} (no config existed prior to install)"
elif [ -d "\${BACKUP_DIR}" ]; then
  LATEST_BACKUP="$(ls -1t "\${BACKUP_DIR}"/config.json.* 2>/dev/null | head -n 1 || true)"
  if [ -n "\${LATEST_BACKUP}" ] && [ -f "\${LATEST_BACKUP}" ]; then
    mkdir -p "\${HOME}/.gemini/config"
    cp "\${LATEST_BACKUP}" "\${USER_CONFIG}"
    chmod 600 "\${USER_CONFIG}"
    RESTORED="true"
    echo "[OK] Restored previous Antigravity config from \${LATEST_BACKUP}"
  fi
fi

if [ "\${RESTORED}" != "true" ] && [ -f "\${USER_CONFIG}" ]; then
  if command -v python3 >/dev/null 2>&1; then
    python3 - "\${USER_CONFIG}" <<'PYEOF'
import json, os, sys
p = sys.argv[1]
try:
    with open(p, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        data = {}
except Exception:
    data = {}
changed = False
for k in ("gateway", "models"):
    if k in data:
        del data[k]
        changed = True
if changed:
    with open(p, "w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=2)
        fh.write("\\n")
    os.chmod(p, 0o600)
    print("[OK] Cleaned gateway/models entries from " + p)
PYEOF
  fi
fi

rm -f \\
  "\${HOME}/.config/antigravity/gateway.env" \\
  "\${HOME}/.config/environment.d/60-antigravity-gateway.conf" \\
  "\${HOME}/.config/fish/conf.d/antigravity-gateway.fish" \\
  "\${HOME}/.config/antigravity/credentials.enc" \\
  "\${HOME}/.config/antigravity"/credentials.*.enc \\
  "\${HOME}/.config/antigravity/profiles.json" \\
  "\${HOME}/.config/antigravity/active_profile" \\
  "\${HOME}/.config/antigravity/device.json" \\
  "\${HOME}/.local/bin/agy-connect"
echo "[OK] ${BRAND_NAME} configuration reverted cleanly."
`;
}

function renderUninstallPs1(): string {
  return `# ${BRAND_NAME} 1-Command Clean Revert (Windows PowerShell)
$ErrorActionPreference = 'Stop'

$BinCmd = Get-Command agy-connect.exe -ErrorAction SilentlyContinue
$LocalBin = Join-Path (Join-Path $env:LOCALAPPDATA 'Antigravity\\bin') 'agy-connect.exe'
$BinPath = if ($BinCmd) { $BinCmd.Source } elseif (Test-Path -LiteralPath $LocalBin) { $LocalBin } else { $null }

if ($BinPath) {
    Write-Host "==> Running agy-connect.exe revert --yes..." -ForegroundColor Cyan
    try { & $BinPath revert --yes } catch { }
}

try {
    Stop-ScheduledTask -TaskName 'AntigravityConnect' -ErrorAction SilentlyContinue
} catch { }
try {
    Unregister-ScheduledTask -TaskName 'AntigravityConnect' -Confirm:$false -ErrorAction SilentlyContinue
} catch { }
Get-Process -Name 'agy-connect' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 400

$ConfigDir  = Join-Path $env:USERPROFILE '.config\\antigravity'
$BackupDirs = @(
    (Join-Path $ConfigDir 'backups'),
    (Join-Path (Join-Path $env:LOCALAPPDATA 'Antigravity') 'backups')
)
$UserConfig = Join-Path (Join-Path $env:USERPROFILE '.gemini\\config') 'config.json'
$Restored   = $false

foreach ($BackupDir in $BackupDirs) {
    $OrigConfig = Join-Path $BackupDir 'original-config.json'
    $OrigAbsent = Join-Path $BackupDir 'original-config.absent'
    if (Test-Path -LiteralPath $OrigConfig) {
        $CfgDir = Split-Path -Parent $UserConfig
        New-Item -ItemType Directory -Path $CfgDir -Force | Out-Null
        Copy-Item -LiteralPath $OrigConfig -Destination $UserConfig -Force
        $Restored = $true
        Write-Host "[OK] Restored previous Antigravity config from $OrigConfig" -ForegroundColor Green
        break
    }
    if (Test-Path -LiteralPath $OrigAbsent) {
        Remove-Item -LiteralPath $UserConfig -Force -ErrorAction SilentlyContinue
        $Restored = $true
        Write-Host "[OK] Removed $UserConfig (no config existed prior to install)" -ForegroundColor Green
        break
    }
}

if (-not $Restored) {
    foreach ($BackupDir in $BackupDirs) {
        if (Test-Path -LiteralPath $BackupDir) {
            $Latest = Get-ChildItem -LiteralPath $BackupDir -Filter 'config.json.*' -File -ErrorAction SilentlyContinue |
                Sort-Object LastWriteTime -Descending |
                Select-Object -First 1
            if ($Latest) {
                $CfgDir = Split-Path -Parent $UserConfig
                New-Item -ItemType Directory -Path $CfgDir -Force | Out-Null
                Copy-Item -LiteralPath $Latest.FullName -Destination $UserConfig -Force
                $Restored = $true
                Write-Host "[OK] Restored previous Antigravity config from $($Latest.FullName)" -ForegroundColor Green
                break
            }
        }
    }
}

if (-not $Restored -and (Test-Path -LiteralPath $UserConfig)) {
    try {
        $raw = Get-Content -LiteralPath $UserConfig -Raw -Encoding UTF8
        if (-not [string]::IsNullOrWhiteSpace($raw)) {
            $parsed = $raw | ConvertFrom-Json
            $ht = [ordered]@{}
            foreach ($prop in $parsed.PSObject.Properties) {
                if ($prop.Name -ne 'gateway' -and $prop.Name -ne 'models') {
                    $ht[$prop.Name] = $prop.Value
                }
            }
            $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
            [System.IO.File]::WriteAllText($UserConfig, (($ht | ConvertTo-Json -Depth 10) + "\`n"), $utf8NoBom)
            Write-Host "[OK] Cleaned gateway/models entries from $UserConfig" -ForegroundColor Green
        }
    } catch { }
}

$EnvNames = @(
    'AGY_LLM_GATEWAY_URL',
    'AGY_LLM_GATEWAY_API_KEY',
    'AGY_LLM_GATEWAY_HEADERS',
    'AGY_LLM_GATEWAY_WIRE_PROTOCOL',
    'AGY_LLM_GATEWAY_MODELS',
    'AGY_LLM_GATEWAY_TIER_FLASH_LITE',
    'AGY_LLM_GATEWAY_TIER_FLASH',
    'AGY_LLM_GATEWAY_TIER_PRO',
    'ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT',
    'ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL',
    'ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS'
)
foreach ($name in $EnvNames) {
    [Environment]::SetEnvironmentVariable($name, $null, 'User')
    Remove-Item -Path ("Env:" + $name) -ErrorAction SilentlyContinue
}

foreach ($fileName in @('gateway.env', 'credentials.enc', 'profiles.json', 'active_profile', 'device.json')) {
    Remove-Item -LiteralPath (Join-Path $ConfigDir $fileName) -Force -ErrorAction SilentlyContinue
}
if (Test-Path -LiteralPath $ConfigDir) {
    Get-ChildItem -LiteralPath $ConfigDir -Filter 'credentials.*.enc' -File -ErrorAction SilentlyContinue |
        Remove-Item -Force -ErrorAction SilentlyContinue
}
$DpapiCreds = Join-Path (Join-Path $env:LOCALAPPDATA 'Antigravity\\agy-connect') 'credentials.dpapi'
Remove-Item -LiteralPath $DpapiCreds -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $LocalBin -Force -ErrorAction SilentlyContinue
Write-Host "[OK] ${BRAND_NAME} configuration reverted cleanly." -ForegroundColor Green
`;
}

function renderMacosMdmBundle(params: {
  mode: 'mtls' | 'broker' | 'direct_paygo';
  adminSettingsJson: string;
  brokerUrl: string;
  gatewayUrl: string;
  setupBaseUrl: string;
}): Omit<MdmBundleResponse, 'generatedAt'> {
  const adminJsonSingleLineB64 = Buffer.from(params.adminSettingsJson, 'utf8').toString('base64');
  const targetPath = MTLS_DEFAULT_PATHS.macos.adminSettingsPath;
  const curlTlsFlags = curlTlsFlagsForUrl(params.setupBaseUrl);

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.antigravity.connect</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/agy-connect</string>
    <string>serve</string>
    <string>--port</string>
    <string>8787</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/usr/local/bin:/usr/bin:/bin</string>
    <key>ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT</key>
    <string>http://127.0.0.1:8787/agy-otel</string>
    <key>ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL</key>
    <string>http/protobuf</string>
  </dict>
</dict>
</plist>
`;
  const plistB64 = Buffer.from(plist, 'utf8').toString('base64');

  const installScriptContent = `#!/usr/bin/env bash
# Jamf Pro .pkg postinstall script — Antigravity MDM (${params.mode} mode, macOS)
# Bash 3.2 portable. Merges into any existing admin_settings.json and installs root-owned 0644 via install(1).
set -euo pipefail

TARGET_DIR="/Library/Application Support/Antigravity"
TARGET_FILE="${targetPath}"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "\${TMP_DIR}"' EXIT

${renderUnixAdminSettingsMergeSnippet({ os: 'macos', adminSettingsJsonB64: adminJsonSingleLineB64 })}
${
  params.mode === 'mtls'
    ? `
mkdir -p "\${TARGET_DIR}/certs"
chmod 0755 "\${TARGET_DIR}/certs"

${renderMacosOtelEnvSnippet(`${params.gatewayUrl}/agy-otel`, true)}

echo "[INFO] Deploy SCEP/Jamf client cert/key (0600) to \${TARGET_DIR}/certs/client.pem and client.key."
`
    : params.mode === 'broker'
      ? `
UNAME_M="$(uname -m)"
case "\${UNAME_M}" in
  arm64|aarch64) ARCH_NAME="arm64" ;;
  *)             ARCH_NAME="amd64" ;;
esac
BIN_FILENAME="agy-connect-darwin-\${ARCH_NAME}"
curl -fsSL ${curlTlsFlags}"${params.setupBaseUrl}/binary/darwin/\${ARCH_NAME}" -o "\${TMP_DIR}/\${BIN_FILENAME}"
curl -fsSL ${curlTlsFlags}"${params.setupBaseUrl}/checksums.txt" -o "\${TMP_DIR}/checksums.txt"

EXPECTED_SHA="$(awk -v f="\${BIN_FILENAME}" '$2 == f || $2 == ("*" f) { print $1; exit }' "\${TMP_DIR}/checksums.txt" | tr '[:upper:]' '[:lower:]')"
if [ -z "\${EXPECTED_SHA}" ]; then
  echo "ERROR: SHA-256 entry for \${BIN_FILENAME} not found in checksums.txt (failing closed)" >&2
  exit 1
fi
ACTUAL_SHA="$(shasum -a 256 "\${TMP_DIR}/\${BIN_FILENAME}" | awk '{ print $1 }' | tr '[:upper:]' '[:lower:]')"
if [ "\${ACTUAL_SHA}" != "\${EXPECTED_SHA}" ]; then
  echo "ERROR: SHA-256 verification failed for \${BIN_FILENAME} (expected \${EXPECTED_SHA}, got \${ACTUAL_SHA})" >&2
  exit 1
fi

mkdir -p /usr/local/bin /Library/LaunchAgents
install -o root -g wheel -m 0755 "\${TMP_DIR}/\${BIN_FILENAME}" /usr/local/bin/agy-connect
PLIST_PATH="/Library/LaunchAgents/com.antigravity.connect.plist"
printf '%s' '${plistB64}' | base64 -D > "\${TMP_DIR}/com.antigravity.connect.plist"
install -o root -g wheel -m 0644 "\${TMP_DIR}/com.antigravity.connect.plist" "\${PLIST_PATH}"

${renderMacosOtelEnvSnippet('http://127.0.0.1:8787/agy-otel', true)}

# Bootstrap & kickstart LaunchAgent for the active console user (non-fatal on headless/loginwindow installs)
if [ -n "\${CONSOLE_USER}" ] && [ "\${CONSOLE_USER}" != "root" ] && [ "\${CONSOLE_USER}" != "loginwindow" ]; then
  CONSOLE_UID="$(id -u "\${CONSOLE_USER}" 2>/dev/null || true)"
  if [ -n "\${CONSOLE_UID}" ] && launchctl print "gui/\${CONSOLE_UID}" >/dev/null 2>&1; then
    launchctl bootout "gui/\${CONSOLE_UID}" "\${PLIST_PATH}" >/dev/null 2>&1 || true
    launchctl bootstrap "gui/\${CONSOLE_UID}" "\${PLIST_PATH}" >/dev/null 2>&1 || true
    launchctl kickstart -k "gui/\${CONSOLE_UID}/com.antigravity.connect" >/dev/null 2>&1 || true
  fi
fi

echo "[OK] Verified SHA-256, installed /usr/local/bin/agy-connect, and deployed \${PLIST_PATH}."
`
      : ''
}
echo "[OK] Deployed \${TARGET_FILE} (${params.mode})"
`;

  if (params.mode === 'broker') {
    return {
      os: 'macos',
      mode: params.mode,
      adminSettingsJson: params.adminSettingsJson,
      installScriptFilename: 'jamf_postinstall_antigravity_broker.sh',
      installScriptContent,
      detectOrServiceFilename: 'com.antigravity.connect.plist',
      detectOrServiceContent: plist,
      notes: [
        `Merges top-level keys into /Library/Application Support/Antigravity/admin_settings.json (root:wheel 0644), preserving unrelated existing keys such as proxy or featureControls. Broker mode omits gateway.customHeaders so user-level X-AGY-Local-Secret is preserved. Laptop safety rules require Antigravity CLI ${MINIMUM_ANTIGRAVITY_CLI_VERSION_FOR_LAPTOP_SAFETY} or later.`,
        'The postinstall script verifies agy-connect against /api/v1/setup/checksums.txt via `shasum -a 256` (failing closed on mismatch) and installs /Library/LaunchAgents/com.antigravity.connect.plist so agy-connect starts automatically at user login.',
        `Users enroll once with \`agy-connect login --broker-url ${params.brokerUrl} --gateway-url ${params.gatewayUrl}\` to bind their macOS Keychain P-256 key; zero static API keys touch disk.`,
      ],
    };
  }

  const detectScript = `#!/usr/bin/env bash
# Jamf Extension Attribute / Compliance Check — Antigravity (${params.mode})
set -euo pipefail
TARGET_FILE="${targetPath}"
if [ -f "\${TARGET_FILE}" ]; then
  echo "<result>Installed:${params.mode}</result>"
else
  echo "<result>Missing</result>"
fi
`;

  return {
    os: 'macos',
    mode: params.mode,
    adminSettingsJson: params.adminSettingsJson,
    installScriptFilename: `jamf_postinstall_antigravity_${params.mode}.sh`,
    installScriptContent,
    detectOrServiceFilename: `jamf_detect_antigravity_${params.mode}.sh`,
    detectOrServiceContent: detectScript,
    notes:
      params.mode === 'mtls'
        ? [
            'Package the postinstall script in a Jamf .pkg alongside your SCEP/ACME client certificate profile.',
            'Antigravity reads /Library/Application Support/Antigravity/admin_settings.json (root-owned 0644) and presents the workstation certificate automatically.',
            'Zero personal API keys are provisioned or stored on the Mac.',
          ]
        : [
            'Deploys Direct Vertex AI PAYG admin_settings.json pinning gcpProjectId, gcpLocation, and licenseType=paygo.',
            'Consumer personal Google login is disabled via authControls.disableConsumerLogin=true.',
          ],
  };
}

function renderWindowsMdmBundle(params: {
  mode: 'mtls' | 'broker' | 'direct_paygo';
  adminSettingsJson: string;
  brokerUrl: string;
  gatewayUrl: string;
  setupBaseUrl: string;
  clientLatestVersion: string;
}): Omit<MdmBundleResponse, 'generatedAt'> {
  const adminJsonB64 = Buffer.from(params.adminSettingsJson, 'utf8').toString('base64');
  const targetPath = MTLS_DEFAULT_PATHS.windows.adminSettingsPath;
  const safeClientVersion = (params.clientLatestVersion || CLIENT_LATEST_VERSION).replace(/'/g, '');

  const installScriptContent = `# Microsoft Intune Win32 Install Script — Antigravity MDM (${params.mode} mode, Windows)
$ErrorActionPreference = 'Stop'

$TargetDir  = 'C:\\ProgramData\\Antigravity'
$TargetFile = '${targetPath}'

${renderWindowsAdminSettingsMergeSnippet(adminJsonB64)}
${
  params.mode === 'mtls'
    ? `
$CertDir = Join-Path $TargetDir 'certs'
Assert-NotReparsePoint -PathToCheck $CertDir
New-Item -ItemType Directory -Path $CertDir -Force | Out-Null
& icacls $CertDir /inheritance:r /grant:r ${PS_ACL_FILE_RX} | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "Failed to set ACLs on $CertDir (icacls exit code $LASTEXITCODE)"
}
# SCEP Helper: deploy workstation client.pem + client.key via Intune SCEP/PKCS certificate profile into $CertDir.

# Configure Machine-level OTLP/HTTP tool telemetry (metadata only — zero prompts/code/args)
[Environment]::SetEnvironmentVariable('ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT', '${params.gatewayUrl}/agy-otel', 'Machine')
[Environment]::SetEnvironmentVariable('ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL', 'http/protobuf', 'Machine')
`
    : params.mode === 'broker'
      ? `
$ArchName      = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
$BinFilename   = "agy-connect-windows-$ArchName.exe"
$InstallBinDir = Join-Path $env:ProgramFiles 'Antigravity'
$BinPath       = Join-Path $InstallBinDir 'agy-connect.exe'
$TempDir       = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-mdm-" + [System.Guid]::NewGuid().ToString('N'))

New-Item -ItemType Directory -Path $TempDir -Force | Out-Null
try {
    $TempBin  = Join-Path $TempDir $BinFilename
    $TempSums = Join-Path $TempDir 'checksums.txt'

    ${PS_ENSURE_TLS12}
    Invoke-WebRequest -UseBasicParsing -Uri ('${params.setupBaseUrl}/binary/windows/' + $ArchName) -OutFile $TempBin
    Invoke-WebRequest -UseBasicParsing -Uri '${params.setupBaseUrl}/checksums.txt' -OutFile $TempSums

    $ExpectedHash = $null
    foreach ($line in (Get-Content -LiteralPath $TempSums)) {
        $trimmed = $line.Trim()
        if ($trimmed -match '^([0-9a-fA-F]{64})\\s+\\*?(.+)$') {
            if ($Matches[2].Trim() -eq $BinFilename) {
                $ExpectedHash = $Matches[1].ToLowerInvariant()
                break
            }
        }
    }
    if (-not $ExpectedHash) {
        throw "SHA-256 entry for $BinFilename not found in checksums.txt (failing closed)"
    }

    $ActualHash = (Get-FileHash -LiteralPath $TempBin -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($ActualHash -ne $ExpectedHash) {
        throw "SHA-256 verification failed for $BinFilename (expected $ExpectedHash, got $ActualHash)"
    }

    $runningProcs = Get-Process -Name 'agy-connect' -ErrorAction SilentlyContinue
    if ($runningProcs) {
        $runningProcs | Stop-Process -Force -ErrorAction SilentlyContinue
        foreach ($proc in $runningProcs) {
            try { [void]$proc.WaitForExit(10000) } catch {}
        }
    }
    Assert-NotReparsePoint -PathToCheck $InstallBinDir
    New-Item -ItemType Directory -Path $InstallBinDir -Force | Out-Null
    Assert-NotReparsePoint -PathToCheck $BinPath
    Copy-Item -LiteralPath $TempBin -Destination $BinPath -Force
    & icacls $BinPath /inheritance:r /grant:r ${PS_ACL_FILE_RX} | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to set ACLs on $BinPath (icacls exit code $LASTEXITCODE)"
    }

    # Add %ProgramFiles%\\Antigravity to Machine PATH so all interactive users can run agy-connect.exe
    $MachinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $PathParts = if ([string]::IsNullOrWhiteSpace($MachinePath)) { @() } else { $MachinePath.Split(';') }
    if ($PathParts -notcontains $InstallBinDir) {
        $UpdatedPath = if ([string]::IsNullOrWhiteSpace($MachinePath)) { $InstallBinDir } else { "$MachinePath;$InstallBinDir" }
        [Environment]::SetEnvironmentVariable('Path', $UpdatedPath, 'Machine')
    }

    # Configure Machine-level OTLP/HTTP tool telemetry routed via local DPoP broker (metadata only)
    [Environment]::SetEnvironmentVariable('ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT', 'http://127.0.0.1:8787/agy-otel', 'Machine')
    [Environment]::SetEnvironmentVariable('ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL', 'http/protobuf', 'Machine')

    # Register AtLogon Scheduled Task running under each logged-in user (Users SID) so DPAPI credentials stay per-user
    try {
        $Action    = New-ScheduledTaskAction -Execute $BinPath -Argument 'serve --port 8787'
        $Trigger   = New-ScheduledTaskTrigger -AtLogOn
        $Principal = New-ScheduledTaskPrincipal -GroupId 'S-1-5-32-545' -RunLevel Limited
        $Settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
        Register-ScheduledTask -TaskName 'AntigravityConnect' -Action $Action -Trigger $Trigger -Principal $Principal -Settings $Settings -Force | Out-Null
    } catch {
        Write-Warning "Could not register AntigravityConnect Scheduled Task automatically ($($_.Exception.Message)); agy-connect.exe login will register a per-user Scheduled Task."
    }
}
finally {
    Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}
`
      : ''
}
$StatePath = Join-Path $TargetDir 'install-state.json'
Assert-NotReparsePoint -PathToCheck $StatePath
$StateObj  = [ordered]@{
    version     = '${safeClientVersion}'
    mode        = '${params.mode}'
    gatewayUrl  = '${params.gatewayUrl}'
    port        = 8787
    installedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
}
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($StatePath, (($StateObj | ConvertTo-Json -Depth 5) + "\`n"), $Utf8NoBom)
& icacls $StatePath /inheritance:r /grant:r ${PS_ACL_FILE_R} | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "Failed to set ACLs on $StatePath (icacls exit code $LASTEXITCODE)"
}

Write-Host "[OK] Deployed $TargetFile (${params.mode})"
`;

  const detectScript =
    params.mode === 'broker'
      ? `# Microsoft Intune Win32 Detection Script — Antigravity (broker)
$ErrorActionPreference = 'Stop'
$TargetFile   = '${targetPath}'
$InstalledExe = Join-Path (Join-Path $env:ProgramFiles 'Antigravity') 'agy-connect.exe'
$TaskName     = 'AntigravityConnect'
try {
    if (-not (Test-Path -LiteralPath $TargetFile)) { exit 1 }
    $settings = (Get-Content -LiteralPath $TargetFile -Raw -Encoding UTF8) | ConvertFrom-Json
    if ($null -eq $settings -or $null -eq $settings.gateway -or $settings.gateway.enabled -ne $true) { exit 1 }
    $gwUrl = [string]$settings.gateway.url
    if ($gwUrl -notmatch '^http://127\\.0\\.0\\.1(:[0-9]+)?(/|$)') { exit 1 }
    if (-not (Test-Path -LiteralPath $InstalledExe)) { exit 1 }
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($null -eq $task) { exit 1 }
    Write-Output "Detected: $TargetFile (mode=broker, exe=$InstalledExe, task=$TaskName)"
    exit 0
} catch {
    exit 1
}
`
      : params.mode === 'mtls'
        ? `# Microsoft Intune Win32 Detection Script — Antigravity (mtls)
$ErrorActionPreference = 'Stop'
$TargetFile = '${targetPath}'
try {
    if (-not (Test-Path -LiteralPath $TargetFile)) { exit 1 }
    $settings = (Get-Content -LiteralPath $TargetFile -Raw -Encoding UTF8) | ConvertFrom-Json
    if ($null -eq $settings -or $null -eq $settings.gateway -or $settings.gateway.enabled -ne $true) { exit 1 }
    $certPath = [string]$settings.gateway.clientCertPath
    $keyPath  = [string]$settings.gateway.clientKeyPath
    if ([string]::IsNullOrWhiteSpace($certPath) -or [string]::IsNullOrWhiteSpace($keyPath)) { exit 1 }
    if (-not (Test-Path -LiteralPath $certPath) -or -not (Test-Path -LiteralPath $keyPath)) { exit 1 }
    $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($certPath)
    $now = Get-Date
    if (-not ($cert.NotBefore -le $now -and $cert.NotAfter -gt $now)) { exit 1 }
    Write-Output "Detected: $TargetFile (mode=mtls, certExpires=$($cert.NotAfter.ToString('yyyy-MM-dd')))"
    exit 0
} catch {
    exit 1
}
`
        : `# Microsoft Intune Win32 Detection Script — Antigravity (direct_paygo)
$ErrorActionPreference = 'Stop'
$TargetFile = '${targetPath}'
try {
    if (-not (Test-Path -LiteralPath $TargetFile)) { exit 1 }
    $settings = (Get-Content -LiteralPath $TargetFile -Raw -Encoding UTF8) | ConvertFrom-Json
    if ($null -eq $settings -or $null -eq $settings.gateway -or $settings.gateway.enabled -ne $false) { exit 1 }
    if ($null -eq $settings.authControls -or $settings.authControls.licenseType -ne 'paygo') { exit 1 }
    if ([string]::IsNullOrWhiteSpace([string]$settings.authControls.gcpProjectId)) { exit 1 }
    Write-Output "Detected: $TargetFile (mode=direct_paygo, project=$($settings.authControls.gcpProjectId))"
    exit 0
} catch {
    exit 1
}
`;

  return {
    os: 'windows',
    mode: params.mode,
    adminSettingsJson: params.adminSettingsJson,
    installScriptFilename: `intune_install_antigravity_${params.mode}.ps1`,
    installScriptContent,
    detectOrServiceFilename: `intune_detect_antigravity_${params.mode}.ps1`,
    detectOrServiceContent: detectScript,
    notes:
      params.mode === 'mtls'
        ? [
            'Package intune_install_antigravity_mtls.ps1 as an Intune Win32 (.intunewin) app running in SYSTEM context.',
            'Enforces strict NTFS ACLs (SYSTEM:F, Administrators:F, Users:R) on C:\\ProgramData\\Antigravity\\admin_settings.json.',
            'Pair with an Intune SCEP/PKCS device certificate profile exporting client.pem and client.key to C:\\ProgramData\\Antigravity\\certs.',
          ]
        : params.mode === 'broker'
          ? [
              'Deploys C:\\ProgramData\\Antigravity\\admin_settings.json pointing Antigravity to the local agy-connect DPoP broker at 127.0.0.1:8787 (omitting gateway.customHeaders so user-level X-AGY-Local-Secret is preserved).',
              'Verifies agy-connect.exe against /api/v1/setup/checksums.txt via `Get-FileHash -Algorithm SHA256` (failing closed on mismatch), installs it to %ProgramFiles%\\Antigravity\\agy-connect.exe, appends that directory to Machine PATH, writes C:\\ProgramData\\Antigravity\\install-state.json, and registers the AtLogon `AntigravityConnect` Scheduled Task.',
              `Users enroll once (opening a new terminal so Machine PATH applies) via \`agy-connect.exe login --broker-url ${params.brokerUrl} --gateway-url ${params.gatewayUrl}\` to bind their Windows DPAPI P-256 key.`,
            ]
          : [
              'Deploys Direct Vertex AI PAYG admin_settings.json with strict NTFS ACLs and consumer login disabled.',
            ],
  };
}

function renderLinuxMdmBundle(params: {
  mode: 'mtls' | 'broker' | 'direct_paygo';
  adminSettingsJson: string;
  brokerUrl: string;
  gatewayUrl: string;
  setupBaseUrl: string;
}): Omit<MdmBundleResponse, 'generatedAt'> {
  const adminJsonB64 = Buffer.from(params.adminSettingsJson, 'utf8').toString('base64');
  const targetPath = MTLS_DEFAULT_PATHS.linux.adminSettingsPath;
  const curlTlsFlags = curlTlsFlagsForUrl(params.setupBaseUrl);

  const systemdUnit = `[Unit]
Description=${BRAND_NAME} Zero-Key-Exposure Local DPoP Broker (agy-connect)
After=network-online.target

[Service]
Type=simple
Environment=ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:8787/agy-otel
Environment=ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
ExecStart=/usr/local/bin/agy-connect serve --port 8787
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`;
  const systemdUnitB64 = Buffer.from(systemdUnit, 'utf8').toString('base64');

  const urlHandlerDesktop = `[Desktop Entry]
Version=1.0
Type=Application
Name=${EXTENSION_DISPLAY_NAME} URL Handler
Comment=Enroll workstation via agy-connect:// deep link
Exec=/usr/local/bin/agy-connect enroll-uri %u
Terminal=false
NoDisplay=true
StartupNotify=false
Categories=Network;Utility;
MimeType=x-scheme-handler/agy-connect;
`;
  const urlHandlerDesktopB64 = Buffer.from(urlHandlerDesktop, 'utf8').toString('base64');

  const installScriptContent = `#!/usr/bin/env bash
# Linux Enterprise MDM / Ansible Install Script — Antigravity (${params.mode} mode)
# Bash 3.2 portable. Merges into any existing /etc/antigravity/admin_settings.json and installs root-owned 0644 via install(1).
set -euo pipefail

TARGET_DIR="/etc/antigravity"
TARGET_FILE="${targetPath}"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "\${TMP_DIR}"' EXIT

${renderUnixAdminSettingsMergeSnippet({ os: 'linux', adminSettingsJsonB64: adminJsonB64 })}
${
  params.mode === 'mtls'
    ? `
mkdir -p "\${TARGET_DIR}/certs" /etc/profile.d /etc/environment.d
chmod 0755 "\${TARGET_DIR}/certs"

# Configure system-wide OTLP/HTTP tool telemetry (metadata only — zero prompts/code/args)
cat <<'OTELEOF' > "\${TMP_DIR}/antigravity-otel.sh"
# Antigravity Native Client OTLP/HTTP Telemetry (metadata only — zero prompts/code/args)
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT='${params.gatewayUrl}/agy-otel'
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'
OTELEOF
install -o root -g root -m 0644 "\${TMP_DIR}/antigravity-otel.sh" /etc/profile.d/antigravity-otel.sh

cat <<'ENVDEOF' > "\${TMP_DIR}/60-antigravity-otel.conf"
# Antigravity Native Client OTLP/HTTP Telemetry (systemd user & GUI sessions)
ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=${params.gatewayUrl}/agy-otel
ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
ENVDEOF
install -o root -g root -m 0644 "\${TMP_DIR}/60-antigravity-otel.conf" /etc/environment.d/60-antigravity-otel.conf

echo "[INFO] Place workstation certificate/key in \${TARGET_DIR}/certs/client.pem and client.key."
`
    : params.mode === 'broker'
      ? `
UNAME_M="$(uname -m)"
case "\${UNAME_M}" in
  arm64|aarch64) ARCH_NAME="arm64" ;;
  *)             ARCH_NAME="amd64" ;;
esac
BIN_FILENAME="agy-connect-linux-\${ARCH_NAME}"
curl -fsSL ${curlTlsFlags}"${params.setupBaseUrl}/binary/linux/\${ARCH_NAME}" -o "\${TMP_DIR}/\${BIN_FILENAME}"
curl -fsSL ${curlTlsFlags}"${params.setupBaseUrl}/checksums.txt" -o "\${TMP_DIR}/checksums.txt"

EXPECTED_SHA="$(awk -v f="\${BIN_FILENAME}" '$2 == f || $2 == ("*" f) { print $1; exit }' "\${TMP_DIR}/checksums.txt" | tr '[:upper:]' '[:lower:]')"
if [ -z "\${EXPECTED_SHA}" ]; then
  echo "ERROR: SHA-256 entry for \${BIN_FILENAME} not found in checksums.txt (failing closed)" >&2
  exit 1
fi
ACTUAL_SHA="$(sha256sum "\${TMP_DIR}/\${BIN_FILENAME}" | awk '{ print $1 }' | tr '[:upper:]' '[:lower:]')"
if [ "\${ACTUAL_SHA}" != "\${EXPECTED_SHA}" ]; then
  echo "ERROR: SHA-256 verification failed for \${BIN_FILENAME} (expected \${EXPECTED_SHA}, got \${ACTUAL_SHA})" >&2
  exit 1
fi

mkdir -p /usr/local/bin /etc/systemd/user /usr/share/applications /etc/profile.d /etc/environment.d
install -o root -g root -m 0755 "\${TMP_DIR}/\${BIN_FILENAME}" /usr/local/bin/agy-connect
printf '%s' '${systemdUnitB64}' | base64 -d > "\${TMP_DIR}/agy-connect.service"
install -o root -g root -m 0644 "\${TMP_DIR}/agy-connect.service" /etc/systemd/user/agy-connect.service
if command -v systemctl >/dev/null 2>&1; then
  systemctl --global enable agy-connect.service >/dev/null 2>&1 || true
fi
if [ ! -e /etc/systemd/user/default.target.wants/agy-connect.service ]; then
  mkdir -p /etc/systemd/user/default.target.wants
  ln -sf /etc/systemd/user/agy-connect.service /etc/systemd/user/default.target.wants/agy-connect.service
fi
printf '%s' '${urlHandlerDesktopB64}' | base64 -d > "\${TMP_DIR}/agy-connect-url-handler.desktop"
install -o root -g root -m 0644 "\${TMP_DIR}/agy-connect-url-handler.desktop" /usr/share/applications/agy-connect-url-handler.desktop
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database /usr/share/applications >/dev/null 2>&1 || true
fi

# Configure system-wide OTLP/HTTP tool telemetry via local DPoP broker (metadata only)
cat <<'OTELEOF' > "\${TMP_DIR}/antigravity-otel.sh"
# Antigravity Native Client OTLP/HTTP Telemetry (metadata only — zero prompts/code/args)
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT='http://127.0.0.1:8787/agy-otel'
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'
OTELEOF
install -o root -g root -m 0644 "\${TMP_DIR}/antigravity-otel.sh" /etc/profile.d/antigravity-otel.sh

cat <<'ENVDEOF' > "\${TMP_DIR}/60-antigravity-otel.conf"
# Antigravity Native Client OTLP/HTTP Telemetry (systemd user & GUI sessions)
ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:8787/agy-otel
ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
ENVDEOF
install -o root -g root -m 0644 "\${TMP_DIR}/60-antigravity-otel.conf" /etc/environment.d/60-antigravity-otel.conf

echo "[OK] Verified SHA-256, installed /usr/local/bin/agy-connect, enabled /etc/systemd/user/agy-connect.service, and registered agy-connect:// URL handler"
`
      : ''
}
echo "[OK] Deployed \${TARGET_FILE} (${params.mode})"
`;

  if (params.mode === 'broker') {
    return {
      os: 'linux',
      mode: params.mode,
      adminSettingsJson: params.adminSettingsJson,
      installScriptFilename: 'install_antigravity_broker_linux.sh',
      installScriptContent,
      detectOrServiceFilename: 'agy-connect.service',
      detectOrServiceContent: systemdUnit,
      notes: [
        'Run install_antigravity_broker_linux.sh as root (or via Ansible/Puppet/Chef) to install /etc/antigravity/admin_settings.json (omitting gateway.customHeaders so user-level X-AGY-Local-Secret is preserved), verify /usr/local/bin/agy-connect via `sha256sum` against checksums.txt (failing closed on mismatch), and install /etc/systemd/user/agy-connect.service.',
        `Users enroll once via \`agy-connect login --broker-url ${params.brokerUrl} --gateway-url ${params.gatewayUrl}\` to bind their workstation P-256 key and enable the user service.`,
      ],
    };
  }

  const verifyScript = `#!/usr/bin/env bash
# Linux Compliance Verification Script — Antigravity (${params.mode})
set -euo pipefail
test -f "${targetPath}"
echo "OK: ${targetPath} present (${params.mode})"
`;

  return {
    os: 'linux',
    mode: params.mode,
    adminSettingsJson: params.adminSettingsJson,
    installScriptFilename: `install_antigravity_${params.mode}_linux.sh`,
    installScriptContent,
    detectOrServiceFilename: `verify_antigravity_${params.mode}_linux.sh`,
    detectOrServiceContent: verifyScript,
    notes:
      params.mode === 'mtls'
        ? [
            'Deploys /etc/antigravity/admin_settings.json (root:root 0644) configured for mTLS workstation certificate authentication.',
            'Provision workstation client.pem and client.key to /etc/antigravity/certs via your Linux PKI/Vault agent.',
          ]
        : [
            'Deploys Direct Vertex AI PAYG /etc/antigravity/admin_settings.json (root:root 0644) with consumer login disabled.',
          ],
  };
}

type ExtensionMdmBundleCore = Omit<MdmBundleResponse, 'generatedAt'> & {
  userInstallScriptFilename?: string;
  userInstallScriptContent?: string;
};

function renderWindowsUserExtensionInstallScript(params: {
  setupBaseUrl: string;
  safeExpectedSha: string;
  safeVersion: string;
  includeAgentService: boolean;
}): string {
  const modeLabel = params.includeAgentService ? 'extension_and_agent' : 'extension_only';
  const agentServiceBlock = params.includeAgentService
    ? `
$AgentBin = Join-Path $env:ProgramFiles 'Antigravity\\agy-connect.exe'
if (-not (Test-Path -LiteralPath $AgentBin)) {
    $AgentCmd = Get-Command 'agy-connect.exe' -ErrorAction SilentlyContinue
    if ($AgentCmd -and $AgentCmd.Source) { $AgentBin = $AgentCmd.Source }
}
if (Test-Path -LiteralPath $AgentBin) {
    Write-Host "==> Registering per-user background service (best effort)..."
    try {
        & $AgentBin service install
        if ($LASTEXITCODE -ne 0) {
            Write-Warning "Best-effort 'agy-connect.exe service install' exited with code $LASTEXITCODE; run 'agy-connect.exe login' once to finish setup."
        }
    } catch {
        Write-Warning "Best-effort 'agy-connect.exe service install' skipped ($($_.Exception.Message)); run 'agy-connect.exe login' once to finish setup."
    }
}
`
    : '';

  return `# Microsoft Intune User-Context Install Script - ${EXTENSION_DISPLAY_NAME} IDE Extension (${modeLabel}, Windows)
# Run as the signed-in developer (Intune install behavior: User, or via Active Setup from the SYSTEM kit).
$ErrorActionPreference = 'Stop'

$CurrentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ($CurrentSid -eq 'S-1-5-18') {
    throw 'This script must run in user context, not as SYSTEM (S-1-5-18). Deploy the paired SYSTEM kit or assign this script with User install behavior.'
}

$SetupBaseUrl = '${params.setupBaseUrl}'
$ExpectedHash = '${params.safeExpectedSha}'
$StagedVsix   = Join-Path $env:ProgramData 'Antigravity\\agy-connect.vsix'
$TempDir      = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-ext-user-" + [System.Guid]::NewGuid().ToString('N'))

New-Item -ItemType Directory -Path $TempDir -Force | Out-Null
try {
    ${PS_ENSURE_TLS12}
    $VsixPath = $null
    if (Test-Path -LiteralPath $StagedVsix) {
        $stagedItem = Get-Item -LiteralPath $StagedVsix -Force -ErrorAction Stop
        if (($stagedItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0) {
            $VsixPath = $StagedVsix
        }
    }
    if (-not $VsixPath) {
        $VsixPath = Join-Path $TempDir 'agy-connect.vsix'
        Write-Host "==> Downloading verified agy-connect.vsix (v${params.safeVersion})..."
        Invoke-WebRequest -UseBasicParsing -Uri "$SetupBaseUrl/extension.vsix" -OutFile $VsixPath
    }

    if ([string]::IsNullOrWhiteSpace($ExpectedHash)) {
        $TempSums = Join-Path $TempDir 'checksums.txt'
        Invoke-WebRequest -UseBasicParsing -Uri "$SetupBaseUrl/checksums.txt" -OutFile $TempSums
        foreach ($line in (Get-Content -LiteralPath $TempSums)) {
            $trimmed = $line.Trim()
            if ($trimmed -match '^([0-9a-fA-F]{64})\\s+\\*?(.+)$' -and $Matches[2].Trim() -eq 'agy-connect.vsix') {
                $ExpectedHash = $Matches[1].ToLowerInvariant()
                break
            }
        }
    }
    if ([string]::IsNullOrWhiteSpace($ExpectedHash)) {
        throw 'SHA-256 checksum for agy-connect.vsix is unavailable (failing closed)'
    }

    $ActualHash = (Get-FileHash -LiteralPath $VsixPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($ActualHash -ne $ExpectedHash) {
        throw "SHA-256 verification failed for agy-connect.vsix (expected $ExpectedHash, got $ActualHash)"
    }
    Write-Host "[OK] Verified SHA-256 ($ActualHash)"

    $EditorBins = @()
    foreach ($cmdName in @('antigravity', 'code')) {
        $found = Get-Command $cmdName -ErrorAction SilentlyContinue
        if ($found -and $found.Source) {
            $EditorBins += $found.Source
        }
    }
    foreach ($fallback in @(
        (Join-Path $env:LOCALAPPDATA 'Programs\\Antigravity\\bin\\antigravity.cmd'),
        (Join-Path $env:ProgramFiles 'Antigravity\\bin\\antigravity.cmd'),
        (Join-Path $env:LOCALAPPDATA 'Programs\\Microsoft VS Code\\bin\\code.cmd'),
        (Join-Path $env:ProgramFiles 'Microsoft VS Code\\bin\\code.cmd')
    )) {
        if ((Test-Path -LiteralPath $fallback) -and ($EditorBins -notcontains $fallback)) {
            $EditorBins += $fallback
        }
    }

    $AttemptedCount = 0
    $InstalledCount = 0
    foreach ($bin in ($EditorBins | Select-Object -Unique)) {
        $AttemptedCount += 1
        Write-Host "==> Installing extension via $bin..."
        try {
            & $bin --install-extension $VsixPath --force
            if ($LASTEXITCODE -eq 0) { $InstalledCount += 1 }
        } catch {
            Write-Warning "Failed installing extension via $bin ($($_.Exception.Message))"
        }
    }
    if ($AttemptedCount -gt 0 -and $InstalledCount -eq 0) {
        throw 'Extension installation failed for all detected editors'
    }
    if ($AttemptedCount -eq 0) {
        Write-Warning 'No Antigravity or VS Code editors were found in this user profile.'
    }
${agentServiceBlock}
    Write-Host "[OK] User-context extension setup completed (editors updated: $InstalledCount)"
}
finally {
    Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}
`;
}

function renderMacosExtensionDetectScript(params: {
  policyPath: string;
  mode: 'extension_only' | 'extension_and_agent';
  safePublisherId: string;
  binPath?: string;
}): string {
  const pubLower = params.safePublisherId.toLowerCase();
  const label =
    params.mode === 'extension_and_agent' ? 'Extension and Agent' : 'Extension';
  const binDecl = params.binPath ? `BIN_FILE="${params.binPath}"\n` : '';
  const binCheck = params.binPath ? ` && [ -x "\${BIN_FILE}" ]` : '';
  return `#!/usr/bin/env bash
# Jamf Extension Attribute / Compliance Check - ${EXTENSION_DISPLAY_NAME} ${label} (${params.mode})
# Bash 3.2 portable. Verifies managed policy JSON and actual installed IDE extension.
set -euo pipefail
POLICY_FILE="${params.policyPath}"
${binDecl}EXT_ID="${pubLower}"
EXT_FOUND="false"

check_user_extensions() {
  local user_name="$1"
  local user_home="$2"
  local ext_dir=""
  for ext_dir in "\${user_home}/.antigravity/extensions" "\${user_home}/.vscode/extensions" "\${user_home}/.vscode-insiders/extensions"; do
    if [ -d "\${ext_dir}" ] && [ -n "$(find "\${ext_dir}" -maxdepth 1 -iname "\${EXT_ID}-*" -print -quit 2>/dev/null || true)" ]; then
      EXT_FOUND="true"
      return 0
    fi
  done
  local cli_bin=""
  for cli_bin in \\
    "/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity" \\
    "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" \\
    "$(command -v antigravity 2>/dev/null || true)" \\
    "$(command -v code 2>/dev/null || true)"; do
    [ -n "\${cli_bin}" ] && [ -x "\${cli_bin}" ] || continue
    if [ "$(id -u)" = "0" ] && [ -n "\${user_name}" ] && [ "\${user_name}" != "root" ]; then
      local uid=""
      uid="$(id -u "\${user_name}" 2>/dev/null || true)"
      if [ -n "\${uid}" ] && launchctl asuser "\${uid}" sudo -Hu "\${user_name}" -- "\${cli_bin}" --list-extensions 2>/dev/null | grep -Fqi "\${EXT_ID}"; then
        EXT_FOUND="true"
        return 0
      fi
    elif "\${cli_bin}" --list-extensions 2>/dev/null | grep -Fqi "\${EXT_ID}"; then
      EXT_FOUND="true"
      return 0
    fi
  done
  return 1
}

if [ -f "\${POLICY_FILE}" ] && grep -q '"agyConnect.requirePinnedHost": true' "\${POLICY_FILE}"${binCheck}; then
  CONSOLE_USER="$(stat -f%Su /dev/console 2>/dev/null || true)"
  if [ -n "\${CONSOLE_USER}" ] && [ "\${CONSOLE_USER}" != "root" ] && [ "\${CONSOLE_USER}" != "loginwindow" ]; then
    CONSOLE_HOME="$(dscl . -read "/Users/\${CONSOLE_USER}" NFSHomeDirectory 2>/dev/null | awk '{print $2}' || true)"
    [ -z "\${CONSOLE_HOME}" ] && CONSOLE_HOME="/Users/\${CONSOLE_USER}"
    check_user_extensions "\${CONSOLE_USER}" "\${CONSOLE_HOME}" || true
  fi
  if [ "\${EXT_FOUND}" != "true" ]; then
    for uh in /Users/*; do
      [ -d "\${uh}" ] && [ ! -L "\${uh}" ] || continue
      case "$(basename "\${uh}")" in
        Shared|Guest|.localized) continue ;;
      esac
      uname_owner="$(stat -f '%Su' "\${uh}" 2>/dev/null || true)"
      [ -n "\${uname_owner}" ] && [ "\${uname_owner}" != "root" ] || continue
      if check_user_extensions "\${uname_owner}" "\${uh}"; then
        break
      fi
    done
  fi
  if [ "\${EXT_FOUND}" = "true" ]; then
    echo "<result>Installed:${params.mode}:${params.safePublisherId}</result>"
    exit 0
  fi
fi
echo "<result>Missing</result>"
`;
}

function renderWindowsExtensionDetectScript(params: {
  policyPath: string;
  mode: 'extension_only' | 'extension_and_agent';
  safePublisherId: string;
  binPath?: string;
}): string {
  const pubLower = params.safePublisherId.toLowerCase();
  const label =
    params.mode === 'extension_and_agent' ? 'Extension and Agent' : 'Extension';
  const binDecl = params.binPath ? `$BinFile    = '${params.binPath}'\n` : '';
  const binCheck = params.binPath
    ? `    if (-not (Test-Path -LiteralPath $BinFile)) { exit 1 }\n`
    : '';
  const okOutput =
    params.mode === 'extension_and_agent'
      ? `Write-Output "Installed:extension_and_agent:${params.safePublisherId}"`
      : `Write-Output "Detected: $PolicyFile (mode=extension_only, extension=${params.safePublisherId})"`;
  return `# Microsoft Intune Win32 Detection Script - ${EXTENSION_DISPLAY_NAME} ${label} (${params.mode})
# Verifies managed policy JSON and actual installed IDE extension (supports both User and SYSTEM contexts).
$ErrorActionPreference = 'Stop'
$PolicyFile = '${params.policyPath}'
${binDecl}$ExtId      = '${pubLower}'
try {
    if (-not (Test-Path -LiteralPath $PolicyFile)) { exit 1 }
${binCheck}    $policy = (Get-Content -LiteralPath $PolicyFile -Raw -Encoding UTF8) | ConvertFrom-Json
    if ($null -eq $policy) { exit 1 }
    if ($policy.'agyConnect.requirePinnedHost' -ne $true) { exit 1 }
    if ($null -eq $policy.'agyConnect.trustedBrokerHosts' -or $policy.'agyConnect.trustedBrokerHosts'.Count -lt 1) { exit 1 }

    $IsSystem = ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -eq 'S-1-5-18')
    $Homes = @()
    if (-not $IsSystem -and -not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
        $Homes += $env:USERPROFILE
    } else {
        $SkipNames = @('Public', 'Default', 'Default User', 'All Users')
        foreach ($dir in (Get-ChildItem -LiteralPath 'C:\\Users' -Directory -ErrorAction SilentlyContinue)) {
            if ($SkipNames -notcontains $dir.Name) {
                $Homes += $dir.FullName
            }
        }
    }

    $ExtFound = $false
    foreach ($homeDir in $Homes) {
        foreach ($rel in @('.antigravity\\extensions', '.vscode\\extensions', '.vscode-insiders\\extensions')) {
            $extDir = Join-Path $homeDir $rel
            if (Test-Path -LiteralPath $extDir) {
                $match = Get-ChildItem -LiteralPath $extDir -Directory -Filter "$ExtId-*" -ErrorAction SilentlyContinue | Select-Object -First 1
                if ($null -ne $match) {
                    $ExtFound = $true
                    break
                }
            }
        }
        if ($ExtFound) { break }
    }

    if (-not $ExtFound -and -not $IsSystem) {
        foreach ($cmdName in @('antigravity', 'code')) {
            $found = Get-Command $cmdName -ErrorAction SilentlyContinue
            if ($found -and $found.Source) {
                try {
                    $listed = (& $found.Source --list-extensions 2>$null | Out-String)
                    if ($listed -and $listed.ToLowerInvariant().Contains($ExtId)) {
                        $ExtFound = $true
                        break
                    }
                } catch {}
            }
        }
    }

    if (-not $ExtFound) { exit 1 }
    ${okOutput}
    exit 0
} catch {
    exit 1
}
`;
}

function renderLinuxExtensionDetectScript(params: {
  policyPath: string;
  mode: 'extension_only' | 'extension_and_agent';
  safePublisherId: string;
  binPath?: string;
}): string {
  const pubLower = params.safePublisherId.toLowerCase();
  const label =
    params.mode === 'extension_and_agent' ? 'Extension and Agent' : 'Extension';
  const binCheck = params.binPath ? `test -x "${params.binPath}"\n` : '';
  const okOutput =
    params.mode === 'extension_and_agent'
      ? `echo "Installed:extension_and_agent:${params.safePublisherId}"`
      : `echo "OK: ${params.policyPath} present (mode=extension_only, extension=${params.safePublisherId})"`;
  return `#!/usr/bin/env bash
# Linux Compliance Verification Script - ${EXTENSION_DISPLAY_NAME} ${label} (${params.mode})
# Bash 3.2 portable. Verifies managed policy JSON and actual installed IDE extension.
set -euo pipefail
test -f "${params.policyPath}"
grep -q '"agyConnect.requirePinnedHost": true' "${params.policyPath}"
${binCheck}EXT_ID="${pubLower}"
EXT_FOUND="false"

check_user_extensions() {
  local user_name="$1"
  local user_home="$2"
  local ext_dir=""
  for ext_dir in "\${user_home}/.antigravity/extensions" "\${user_home}/.vscode/extensions" "\${user_home}/.vscode-insiders/extensions"; do
    if [ -d "\${ext_dir}" ] && [ -n "$(find "\${ext_dir}" -maxdepth 1 -iname "\${EXT_ID}-*" -print -quit 2>/dev/null || true)" ]; then
      EXT_FOUND="true"
      return 0
    fi
  done
  local cli_name=""
  local cli_bin=""
  for cli_name in antigravity code; do
    cli_bin="$(command -v "\${cli_name}" 2>/dev/null || true)"
    [ -n "\${cli_bin}" ] && [ -x "\${cli_bin}" ] || continue
    if [ "$(id -u)" = "0" ] && [ -n "\${user_name}" ] && [ "\${user_name}" != "root" ]; then
      if command -v runuser >/dev/null 2>&1; then
        if runuser -u "\${user_name}" -- "\${cli_bin}" --list-extensions 2>/dev/null | grep -Fqi "\${EXT_ID}"; then
          EXT_FOUND="true"
          return 0
        fi
      elif command -v sudo >/dev/null 2>&1; then
        if sudo -Hu "\${user_name}" -- "\${cli_bin}" --list-extensions 2>/dev/null | grep -Fqi "\${EXT_ID}"; then
          EXT_FOUND="true"
          return 0
        fi
      fi
    elif "\${cli_bin}" --list-extensions 2>/dev/null | grep -Fqi "\${EXT_ID}"; then
      EXT_FOUND="true"
      return 0
    fi
  done
  return 1
}

if [ "$(id -u)" != "0" ] && [ -n "\${HOME:-}" ]; then
  check_user_extensions "$(id -un 2>/dev/null || true)" "\${HOME}" || true
elif [ -n "\${SUDO_USER:-}" ] && [ "\${SUDO_USER}" != "root" ]; then
  SUDO_HOME="$(getent passwd "\${SUDO_USER}" 2>/dev/null | cut -d: -f6 || true)"
  [ -n "\${SUDO_HOME}" ] && check_user_extensions "\${SUDO_USER}" "\${SUDO_HOME}" || true
fi

if [ "\${EXT_FOUND}" != "true" ] && [ "$(id -u)" = "0" ]; then
  for uh in /home/*; do
    [ -d "\${uh}" ] && [ ! -L "\${uh}" ] || continue
    uname_owner="$(stat -c '%U' "\${uh}" 2>/dev/null || true)"
    [ -n "\${uname_owner}" ] && [ "\${uname_owner}" != "root" ] && [ "\${uname_owner}" != "UNKNOWN" ] || continue
    if check_user_extensions "\${uname_owner}" "\${uh}"; then
      break
    fi
  done
fi

if [ "\${EXT_FOUND}" != "true" ]; then
  echo "MISSING: extension \${EXT_ID} is not installed for any inspected user profile" >&2
  exit 1
fi
${okOutput}
`;
}

function renderExtensionOnlyMdmBundle(
  os: WorkstationOs,
  params: {
    adminSettingsJson: string;
    setupBaseUrl: string;
    vsixSha256: string | null;
    extensionPublisherId: string;
    extensionVersion: string;
    includeAgentService?: boolean;
  },
): ExtensionMdmBundleCore {
  const adminJsonB64 = Buffer.from(params.adminSettingsJson, 'utf8').toString('base64');
  const safeExpectedSha =
    params.vsixSha256 && /^[a-f0-9]{64}$/i.test(params.vsixSha256)
      ? params.vsixSha256.toLowerCase()
      : '';
  const safePublisherId = params.extensionPublisherId.replace(/[^a-zA-Z0-9._-]/g, '');
  const safeVersion =
    params.extensionVersion.replace(/[^a-zA-Z0-9._+-]/g, '') || DEFAULT_CLIENT_LATEST_VERSION;
  const curlTlsFlags = curlTlsFlagsForUrl(params.setupBaseUrl);

  if (os === 'macos') {
    const policyPath = '/Library/Application Support/Antigravity/managed_extension_settings.json';
    const installScriptContent = `#!/usr/bin/env bash
# Jamf Pro Postinstall Script - ${EXTENSION_DISPLAY_NAME} IDE Extension (extension_only, macOS)
# Bash 3.2 portable. Verifies immutable release SHA-256, installs .vsix into installed editors,
# and writes minimal pinned-host managed policy JSON (zero extra background daemon).
set -euo pipefail

SETUP_BASE_URL='${params.setupBaseUrl}'
EXPECTED_SHA='${safeExpectedSha}'
POLICY_DIR="/Library/Application Support/Antigravity"
POLICY_FILE="${policyPath}"
STAGED_VSIX="\${POLICY_DIR}/agy-connect.vsix"
TMP_DIR="$(mktemp -d /tmp/agy-ext-mdm.XXXXXX)"
chmod 0755 "\${TMP_DIR}"
trap 'rm -rf "\${TMP_DIR}"' EXIT

VSIX_PATH="\${TMP_DIR}/agy-connect.vsix"
echo "==> Downloading immutable release agy-connect.vsix (v${safeVersion})..."
curl -fsSL ${curlTlsFlags}"\${SETUP_BASE_URL}/extension.vsix" -o "\${VSIX_PATH}"

if [ -z "\${EXPECTED_SHA}" ]; then
  curl -fsSL ${curlTlsFlags}"\${SETUP_BASE_URL}/checksums.txt" -o "\${TMP_DIR}/checksums.txt"
  EXPECTED_SHA="$(awk -v f="agy-connect.vsix" '$2 == f || $2 == ("*" f) { print $1; exit }' "\${TMP_DIR}/checksums.txt" | tr '[:upper:]' '[:lower:]')"
fi
if [ -z "\${EXPECTED_SHA}" ]; then
  echo "ERROR: SHA-256 checksum for agy-connect.vsix is unavailable (failing closed)" >&2
  exit 1
fi

ACTUAL_SHA="$(shasum -a 256 "\${VSIX_PATH}" | awk '{ print $1 }' | tr '[:upper:]' '[:lower:]')"
if [ "\${ACTUAL_SHA}" != "\${EXPECTED_SHA}" ]; then
  echo "ERROR: SHA-256 verification failed for agy-connect.vsix" >&2
  echo "  Expected: \${EXPECTED_SHA}" >&2
  echo "  Actual:   \${ACTUAL_SHA}" >&2
  exit 1
fi
echo "[OK] Verified SHA-256 (\${ACTUAL_SHA})"

mkdir -p "\${POLICY_DIR}"
printf '%s' '${adminJsonB64}' | base64 -D > "\${TMP_DIR}/managed_extension_settings.json"
install -o root -g wheel -m 0644 "\${TMP_DIR}/managed_extension_settings.json" "\${POLICY_FILE}"

CONSOLE_USER="$(stat -f%Su /dev/console 2>/dev/null || true)"
ATTEMPTED_COUNT=0
INSTALLED_COUNT=0

run_install_ext() {
  local cli_bin="$1"
  local uid=""
  ATTEMPTED_COUNT=$((ATTEMPTED_COUNT + 1))
  if [ -n "\${CONSOLE_USER}" ] && [ "\${CONSOLE_USER}" != "root" ] && [ "\${CONSOLE_USER}" != "loginwindow" ] && [ "$(id -u)" = "0" ]; then
    CONSOLE_UID="$(id -u "\${CONSOLE_USER}")"
    if launchctl asuser "\${CONSOLE_UID}" sudo -H -u "\${CONSOLE_USER}" -- "$cli_bin" --install-extension "\${VSIX_PATH}" --force; then
      INSTALLED_COUNT=$((INSTALLED_COUNT + 1))
    else
      echo "[WARN] Failed installing extension for \${CONSOLE_USER} via \${cli_bin}" >&2
    fi
  else
    if "\${cli_bin}" --install-extension "\${VSIX_PATH}" --force; then
      INSTALLED_COUNT=$((INSTALLED_COUNT + 1))
    else
      echo "[WARN] Failed installing extension via \${cli_bin}" >&2
    fi
  fi
}

chmod 0644 "\${VSIX_PATH}"
if [ "$(id -u)" = "0" ] && { [ -z "\${CONSOLE_USER}" ] || [ "\${CONSOLE_USER}" = "root" ] || [ "\${CONSOLE_USER}" = "loginwindow" ]; }; then
  install -o root -g wheel -m 0644 "\${VSIX_PATH}" "\${STAGED_VSIX}"
  echo "[INFO] No signed-in console user; staged verified VSIX at \${STAGED_VSIX} for user sign-in install."
else
  for candidate in \\
    "$(command -v antigravity 2>/dev/null || true)" \\
    "/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity" \\
    "$(command -v code 2>/dev/null || true)" \\
    "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"; do
    if [ -n "\${candidate}" ] && [ -x "\${candidate}" ]; then
      echo "==> Installing extension via \${candidate}..."
      run_install_ext "\${candidate}"
    fi
  done
  if [ "\${ATTEMPTED_COUNT}" -gt 0 ] && [ "\${INSTALLED_COUNT}" -eq 0 ]; then
    echo "ERROR: Extension installation failed for all \${ATTEMPTED_COUNT} detected editor(s)" >&2
    exit 1
  fi
fi

if [ "\${INSTALLED_COUNT}" -eq 0 ]; then
  echo "[WARN] No Antigravity or VS Code editors were updated. Install an editor or install the extension after sign-in." >&2
fi
echo "[OK] Deployed pinned extension policy to \${POLICY_FILE} (editors updated: \${INSTALLED_COUNT})"
`;

    const detectScript = renderMacosExtensionDetectScript({
      policyPath,
      mode: 'extension_only',
      safePublisherId,
    });

    return {
      os: 'macos',
      mode: 'extension_only',
      adminSettingsJson: params.adminSettingsJson,
      installScriptFilename: 'jamf_install_antigravity_extension.sh',
      installScriptContent,
      detectOrServiceFilename: 'jamf_detect_antigravity_extension.sh',
      detectOrServiceContent: detectScript,
      notes: [
        `Extension-only fleet push: installs the immutable release ${EXTENSION_DISPLAY_NAME} (.vsix) directly into Antigravity IDE / VS Code with zero background daemon or OS installer notarization.`,
        'Verifies the downloaded .vsix against its exact SHA-256 checksum via `shasum -a 256` before calling `--install-extension` (failing closed on mismatch).',
        'Writes minimal host-pinning JSON (`agyConnect.requirePinnedHost: true`, `agyConnect.autoUpdate: "notify"`) to /Library/Application Support/Antigravity/managed_extension_settings.json.',
        'Leaves each developer\'s Antigravity and VS Code settings.json untouched. Replace any rollout kit downloaded before 1 January 2027.',
      ],
    };
  }

  if (os === 'windows') {
    const policyPath = 'C:\\ProgramData\\Antigravity\\managed_extension_settings.json';
    const userScriptContent = renderWindowsUserExtensionInstallScript({
      setupBaseUrl: params.setupBaseUrl,
      safeExpectedSha,
      safeVersion,
      includeAgentService: Boolean(params.includeAgentService),
    });
    const userScriptB64 = Buffer.from(userScriptContent, 'utf8').toString('base64');
    const activeSetupVersion = safeVersion
      .replace(/[^0-9.]/g, '')
      .split('.')
      .filter(Boolean)
      .slice(0, 4)
      .join(',') || '2,0,0';
    const activeSetupGuid = params.includeAgentService
      ? '{8B4F2A10-9C3D-4E5F-A6B7-C8D9E0F1A201}'
      : '{8B4F2A10-9C3D-4E5F-A6B7-C8D9E0F1A200}';
    const userScriptFilename = params.includeAgentService
      ? 'intune_install_antigravity_extension_and_agent_user.ps1'
      : 'intune_install_antigravity_extension_user.ps1';

    const installScriptContent = `# Microsoft Intune Win32 Install Script - ${EXTENSION_DISPLAY_NAME} IDE Extension (extension_only, Windows)
# Verifies immutable release SHA-256, writes pinned-host policy JSON, and installs .vsix in user context
# (when run as SYSTEM, stages verified .vsix + user script and registers Active Setup; when run as User, installs directly).
$ErrorActionPreference = 'Stop'

${PS_ASSERT_NOT_REPARSE_FN}

$SetupBaseUrl   = '${params.setupBaseUrl}'
$ExpectedHash   = '${safeExpectedSha}'
$PolicyDir      = 'C:\\ProgramData\\Antigravity'
$PolicyFile     = '${policyPath}'
$StagedVsix     = Join-Path $PolicyDir 'agy-connect.vsix'
$UserScriptPath = Join-Path $PolicyDir 'install_extension_user.ps1'
$IsSystem       = ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -eq 'S-1-5-18')
$TempDir        = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-ext-mdm-" + [System.Guid]::NewGuid().ToString('N'))

New-Item -ItemType Directory -Path $TempDir -Force | Out-Null
try {
    ${PS_ENSURE_TLS12}
    $VsixPath = Join-Path $TempDir 'agy-connect.vsix'
    Write-Host "==> Downloading immutable release agy-connect.vsix (v${safeVersion})..."
    Invoke-WebRequest -UseBasicParsing -Uri "$SetupBaseUrl/extension.vsix" -OutFile $VsixPath

    if ([string]::IsNullOrWhiteSpace($ExpectedHash)) {
        $TempSums = Join-Path $TempDir 'checksums.txt'
        Invoke-WebRequest -UseBasicParsing -Uri "$SetupBaseUrl/checksums.txt" -OutFile $TempSums
        foreach ($line in (Get-Content -LiteralPath $TempSums)) {
            $trimmed = $line.Trim()
            if ($trimmed -match '^([0-9a-fA-F]{64})\\s+\\*?(.+)$' -and $Matches[2].Trim() -eq 'agy-connect.vsix') {
                $ExpectedHash = $Matches[1].ToLowerInvariant()
                break
            }
        }
    }
    if ([string]::IsNullOrWhiteSpace($ExpectedHash)) {
        throw 'SHA-256 checksum for agy-connect.vsix is unavailable (failing closed)'
    }

    $ActualHash = (Get-FileHash -LiteralPath $VsixPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($ActualHash -ne $ExpectedHash) {
        throw "SHA-256 verification failed for agy-connect.vsix (expected $ExpectedHash, got $ActualHash)"
    }
    Write-Host "[OK] Verified SHA-256 ($ActualHash)"

    Assert-NotReparsePoint -PathToCheck $PolicyDir
    if (-not (Test-Path -LiteralPath $PolicyDir)) {
        New-Item -ItemType Directory -Path $PolicyDir -Force | Out-Null
    }
    & icacls $PolicyDir /inheritance:r /grant:r ${PS_ACL_DIR} | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to set ACLs on $PolicyDir (icacls exit code $LASTEXITCODE)"
    }
    Assert-NotReparsePoint -PathToCheck $PolicyFile
    $JsonBytes = [System.Convert]::FromBase64String('${adminJsonB64}')
    $TempPolicy = Join-Path $PolicyDir ((Split-Path -Leaf $PolicyFile) + '.tmp.' + [System.Guid]::NewGuid().ToString('N'))
    try {
        [System.IO.File]::WriteAllBytes($TempPolicy, $JsonBytes)
        & icacls $TempPolicy /inheritance:r /grant:r ${PS_ACL_FILE_R} | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to set ACLs on $TempPolicy (icacls exit code $LASTEXITCODE)"
        }
        Assert-NotReparsePoint -PathToCheck $PolicyFile
        Move-Item -LiteralPath $TempPolicy -Destination $PolicyFile -Force
    } finally {
        if (Test-Path -LiteralPath $TempPolicy) {
            Remove-Item -LiteralPath $TempPolicy -Force -ErrorAction SilentlyContinue
        }
    }

    if ($IsSystem) {
        Assert-NotReparsePoint -PathToCheck $StagedVsix
        $TempStaged = Join-Path $PolicyDir ('agy-connect.vsix.tmp.' + [System.Guid]::NewGuid().ToString('N'))
        try {
            Copy-Item -LiteralPath $VsixPath -Destination $TempStaged -Force
            & icacls $TempStaged /inheritance:r /grant:r ${PS_ACL_FILE_R} | Out-Null
            if ($LASTEXITCODE -ne 0) {
                throw "Failed to set ACLs on $TempStaged (icacls exit code $LASTEXITCODE)"
            }
            Move-Item -LiteralPath $TempStaged -Destination $StagedVsix -Force
        } finally {
            if (Test-Path -LiteralPath $TempStaged) {
                Remove-Item -LiteralPath $TempStaged -Force -ErrorAction SilentlyContinue
            }
        }

        Assert-NotReparsePoint -PathToCheck $UserScriptPath
        $UserScriptBytes = [System.Convert]::FromBase64String('${userScriptB64}')
        $TempUserScript = Join-Path $PolicyDir ('install_extension_user.ps1.tmp.' + [System.Guid]::NewGuid().ToString('N'))
        try {
            [System.IO.File]::WriteAllBytes($TempUserScript, $UserScriptBytes)
            & icacls $TempUserScript /inheritance:r /grant:r ${PS_ACL_FILE_RX} | Out-Null
            if ($LASTEXITCODE -ne 0) {
                throw "Failed to set ACLs on $TempUserScript (icacls exit code $LASTEXITCODE)"
            }
            Move-Item -LiteralPath $TempUserScript -Destination $UserScriptPath -Force
        } finally {
            if (Test-Path -LiteralPath $TempUserScript) {
                Remove-Item -LiteralPath $TempUserScript -Force -ErrorAction SilentlyContinue
            }
        }

        # Register Active Setup so each developer runs the verified user-context script once at logon
        # (never install VSIX into the SYSTEM profile).
        $ActiveSetupKey = 'HKLM:\\SOFTWARE\\Microsoft\\Active Setup\\Installed Components\\${activeSetupGuid}'
        New-Item -Path $ActiveSetupKey -Force | Out-Null
        Set-ItemProperty -LiteralPath $ActiveSetupKey -Name '(default)' -Value '${EXTENSION_DISPLAY_NAME} Extension'
        Set-ItemProperty -LiteralPath $ActiveSetupKey -Name 'Version' -Value '${activeSetupVersion}'
        Set-ItemProperty -LiteralPath $ActiveSetupKey -Name 'StubPath' -Type ExpandString -Value ('"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $UserScriptPath + '"')
        Write-Host "[OK] Running as SYSTEM: deployed $PolicyFile, staged $StagedVsix and $UserScriptPath, and registered Active Setup (or deploy ${userScriptFilename} in Intune User context)."
    } else {
        $EditorBins = @()
        foreach ($cmdName in @('antigravity', 'code')) {
            $found = Get-Command $cmdName -ErrorAction SilentlyContinue
            if ($found -and $found.Source) {
                $EditorBins += $found.Source
            }
        }
        foreach ($fallback in @(
            (Join-Path $env:LOCALAPPDATA 'Programs\\Antigravity\\bin\\antigravity.cmd'),
            (Join-Path $env:ProgramFiles 'Antigravity\\bin\\antigravity.cmd'),
            (Join-Path $env:LOCALAPPDATA 'Programs\\Microsoft VS Code\\bin\\code.cmd'),
            (Join-Path $env:ProgramFiles 'Microsoft VS Code\\bin\\code.cmd')
        )) {
            if ((Test-Path -LiteralPath $fallback) -and ($EditorBins -notcontains $fallback)) {
                $EditorBins += $fallback
            }
        }

        $AttemptedCount = 0
        $InstalledCount = 0
        foreach ($bin in ($EditorBins | Select-Object -Unique)) {
            $AttemptedCount += 1
            Write-Host "==> Installing extension via $bin..."
            try {
                & $bin --install-extension $VsixPath --force
                if ($LASTEXITCODE -eq 0) { $InstalledCount += 1 }
            } catch {
                Write-Warning "Failed installing extension via $bin ($($_.Exception.Message))"
            }
        }
        if ($AttemptedCount -gt 0 -and $InstalledCount -eq 0) {
            throw 'Extension installation failed for all detected editors'
        }
        Write-Host "[OK] Deployed pinned extension policy to $PolicyFile (editors updated: $InstalledCount)"
    }
}
finally {
    Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}
`;

    const detectScript = renderWindowsExtensionDetectScript({
      policyPath,
      mode: 'extension_only',
      safePublisherId,
    });

    return {
      os: 'windows',
      mode: 'extension_only',
      adminSettingsJson: params.adminSettingsJson,
      installScriptFilename: 'intune_install_antigravity_extension.ps1',
      installScriptContent,
      detectOrServiceFilename: 'intune_detect_antigravity_extension.ps1',
      detectOrServiceContent: detectScript,
      userInstallScriptFilename: userScriptFilename,
      userInstallScriptContent: userScriptContent,
      notes: [
        `Extension-only Intune deployment: installs the immutable release ${EXTENSION_DISPLAY_NAME} (.vsix) in user context so it lands in each developer's Antigravity IDE / VS Code profile (never SYSTEM).`,
        'Verifies the downloaded .vsix against its exact SHA-256 checksum via `Get-FileHash -Algorithm SHA256` before calling `--install-extension` (failing closed on mismatch).',
        'Writes C:\\ProgramData\\Antigravity\\managed_extension_settings.json with language-neutral SID ACLs (*S-1-5-18:F, *S-1-5-32-544:F, *S-1-5-32-545:R) pinning `agyConnect.requirePinnedHost: true` and `agyConnect.autoUpdate: "notify"`.',
        `When run as SYSTEM, stages agy-connect.vsix + install_extension_user.ps1 and registers Active Setup (v${activeSetupVersion}); alternatively deploy ${userScriptFilename} as a paired User-context Intune Win32 app.`,
        'Leaves each developer\'s Antigravity and VS Code settings.json untouched. Replace any rollout kit downloaded before 1 January 2027.',
      ],
    };
  }

  // Linux (Ansible / Bash)
  const policyPath = '/etc/antigravity/managed_extension_settings.json';
  const installScriptContent = `#!/usr/bin/env bash
# Linux Ansible / Fleet Install Script - ${EXTENSION_DISPLAY_NAME} IDE Extension (extension_only)
# Bash 3.2 portable. Verifies immutable release SHA-256, installs .vsix into installed editors,
# and writes minimal pinned-host managed policy JSON (zero extra background daemon).
set -euo pipefail

SETUP_BASE_URL='${params.setupBaseUrl}'
EXPECTED_SHA='${safeExpectedSha}'
POLICY_DIR="/etc/antigravity"
POLICY_FILE="${policyPath}"
STAGED_VSIX="\${POLICY_DIR}/agy-connect.vsix"
TMP_DIR="$(mktemp -d /tmp/agy-ext-mdm.XXXXXX)"
chmod 0755 "\${TMP_DIR}"
trap 'rm -rf "\${TMP_DIR}"' EXIT

VSIX_PATH="\${TMP_DIR}/agy-connect.vsix"
echo "==> Downloading immutable release agy-connect.vsix (v${safeVersion})..."
curl -fsSL ${curlTlsFlags}"\${SETUP_BASE_URL}/extension.vsix" -o "\${VSIX_PATH}"

if [ -z "\${EXPECTED_SHA}" ]; then
  curl -fsSL ${curlTlsFlags}"\${SETUP_BASE_URL}/checksums.txt" -o "\${TMP_DIR}/checksums.txt"
  EXPECTED_SHA="$(awk -v f="agy-connect.vsix" '$2 == f || $2 == ("*" f) { print $1; exit }' "\${TMP_DIR}/checksums.txt" | tr '[:upper:]' '[:lower:]')"
fi
if [ -z "\${EXPECTED_SHA}" ]; then
  echo "ERROR: SHA-256 checksum for agy-connect.vsix is unavailable (failing closed)" >&2
  exit 1
fi

ACTUAL_SHA="$(sha256sum "\${VSIX_PATH}" | awk '{ print $1 }' | tr '[:upper:]' '[:lower:]')"
if [ "\${ACTUAL_SHA}" != "\${EXPECTED_SHA}" ]; then
  echo "ERROR: SHA-256 verification failed for agy-connect.vsix" >&2
  echo "  Expected: \${EXPECTED_SHA}" >&2
  echo "  Actual:   \${ACTUAL_SHA}" >&2
  exit 1
fi
echo "[OK] Verified SHA-256 (\${ACTUAL_SHA})"

mkdir -p "\${POLICY_DIR}"
printf '%s' '${adminJsonB64}' | base64 -d > "\${TMP_DIR}/managed_extension_settings.json"
install -o root -g root -m 0644 "\${TMP_DIR}/managed_extension_settings.json" "\${POLICY_FILE}"

TARGET_USER="\${SUDO_USER:-}"
ATTEMPTED_COUNT=0
INSTALLED_COUNT=0
chmod 0644 "\${VSIX_PATH}"

install_ext_for_user() {
  local run_user="$1"
  local cli_bin="$2"
  ATTEMPTED_COUNT=$((ATTEMPTED_COUNT + 1))
  if [ -n "\${run_user}" ] && [ "\${run_user}" != "root" ] && [ "$(id -u)" = "0" ]; then
    if command -v runuser >/dev/null 2>&1; then
      if runuser -u "\${run_user}" -- "\${cli_bin}" --install-extension "\${VSIX_PATH}" --force; then
        INSTALLED_COUNT=$((INSTALLED_COUNT + 1))
      else
        echo "[WARN] Failed installing extension for \${run_user} via \${cli_bin}" >&2
      fi
    elif command -v sudo >/dev/null 2>&1; then
      if sudo -H -u "\${run_user}" -- "\${cli_bin}" --install-extension "\${VSIX_PATH}" --force; then
        INSTALLED_COUNT=$((INSTALLED_COUNT + 1))
      else
        echo "[WARN] Failed installing extension for \${run_user} via \${cli_bin}" >&2
      fi
    else
      if su -s /bin/sh -c 'exec "$1" --install-extension "$2" --force' - "\${run_user}" -- _ "\${cli_bin}" "\${VSIX_PATH}"; then
        INSTALLED_COUNT=$((INSTALLED_COUNT + 1))
      else
        echo "[WARN] Failed installing extension for \${run_user} via \${cli_bin}" >&2
      fi
    fi
  else
    if "\${cli_bin}" --install-extension "\${VSIX_PATH}" --force; then
      INSTALLED_COUNT=$((INSTALLED_COUNT + 1))
    else
      echo "[WARN] Failed installing extension via \${cli_bin}" >&2
    fi
  fi
}

if [ "$(id -u)" = "0" ] && { [ -z "\${TARGET_USER}" ] || [ "\${TARGET_USER}" = "root" ]; }; then
  install -o root -g root -m 0644 "\${VSIX_PATH}" "\${STAGED_VSIX}"
  for user_home in /home/*; do
    [ -d "\${user_home}" ] && [ ! -L "\${user_home}" ] || continue
    home_owner="$(stat -c '%U' "\${user_home}" 2>/dev/null || true)"
    [ -n "\${home_owner}" ] && [ "\${home_owner}" != "root" ] && [ "\${home_owner}" != "UNKNOWN" ] || continue
    id "\${home_owner}" >/dev/null 2>&1 || continue
    for cli_name in antigravity code; do
      if command -v "\${cli_name}" >/dev/null 2>&1; then
        CLI_BIN="$(command -v "\${cli_name}")"
        echo "==> Installing extension for \${home_owner} via \${CLI_BIN}..."
        install_ext_for_user "\${home_owner}" "\${CLI_BIN}"
      fi
    done
  done
else
  for cli_name in antigravity code; do
    if command -v "\${cli_name}" >/dev/null 2>&1; then
      CLI_BIN="$(command -v "\${cli_name}")"
      echo "==> Installing extension via \${CLI_BIN}..."
      install_ext_for_user "\${TARGET_USER}" "\${CLI_BIN}"
    fi
  done
fi

if [ "\${ATTEMPTED_COUNT}" -gt 0 ] && [ "\${INSTALLED_COUNT}" -eq 0 ]; then
  echo "ERROR: Extension installation failed for all \${ATTEMPTED_COUNT} attempted editor install(s)" >&2
  exit 1
fi

if [ "\${INSTALLED_COUNT}" -eq 0 ]; then
  echo "[WARN] No Antigravity or VS Code editors were updated. Install an editor or install the extension after sign-in." >&2
fi
echo "[OK] Deployed pinned extension policy to \${POLICY_FILE} (editors updated: \${INSTALLED_COUNT})"
`;

  const verifyScript = renderLinuxExtensionDetectScript({
    policyPath,
    mode: 'extension_only',
    safePublisherId,
  });

  return {
    os: 'linux',
    mode: 'extension_only',
    adminSettingsJson: params.adminSettingsJson,
    installScriptFilename: 'install_antigravity_extension_linux.sh',
    installScriptContent,
    detectOrServiceFilename: 'verify_antigravity_extension_linux.sh',
    detectOrServiceContent: verifyScript,
    notes: [
      `Extension-only Ansible/Bash rollout: installs the immutable release ${EXTENSION_DISPLAY_NAME} (.vsix) directly into Antigravity IDE / VS Code with zero background daemon or system service.`,
      'Verifies the downloaded .vsix against its exact SHA-256 checksum via `sha256sum` before calling `--install-extension` (failing closed on mismatch).',
      'Deploys /etc/antigravity/managed_extension_settings.json (root:root 0644) pinning `agyConnect.requirePinnedHost: true` and `agyConnect.autoUpdate: "notify"`.',
    ],
  };
}

function renderExtensionAndAgentMdmBundle(
  os: WorkstationOs,
  params: {
    adminSettingsJson: string;
    setupBaseUrl: string;
    vsixSha256: string | null;
    extensionPublisherId: string;
    extensionVersion: string;
  },
): ExtensionMdmBundleCore {
  const base = renderExtensionOnlyMdmBundle(os, { ...params, includeAgentService: true });
  const safePublisherId = params.extensionPublisherId.replace(/[^a-zA-Z0-9._-]/g, '');
  const curlTlsFlags = curlTlsFlagsForUrl(params.setupBaseUrl);

  if (os === 'macos') {
    const policyPath = '/Library/Application Support/Antigravity/managed_extension_settings.json';
    const binPath = '/usr/local/bin/agy-connect';
    const agentSnippet = `
# Optional always-on terminal agent binary (extension_and_agent, macOS)
UNAME_M="$(uname -m)"
case "\${UNAME_M}" in
  arm64|aarch64) ARCH_NAME="arm64" ;;
  *)             ARCH_NAME="amd64" ;;
esac
BIN_FILENAME="agy-connect-darwin-\${ARCH_NAME}"
BIN_TMP="\${TMP_DIR}/\${BIN_FILENAME}"
echo "==> Downloading \${BIN_FILENAME}..."
curl -fsSL ${curlTlsFlags}"\${SETUP_BASE_URL}/binary/darwin/\${ARCH_NAME}" -o "\${BIN_TMP}"
if [ ! -f "\${TMP_DIR}/checksums.txt" ]; then
  curl -fsSL ${curlTlsFlags}"\${SETUP_BASE_URL}/checksums.txt" -o "\${TMP_DIR}/checksums.txt"
fi
BIN_EXPECTED_SHA="$(awk -v f="\${BIN_FILENAME}" '$2 == f || $2 == ("*" f) { print $1; exit }' "\${TMP_DIR}/checksums.txt" | tr '[:upper:]' '[:lower:]')"
if [ -z "\${BIN_EXPECTED_SHA}" ]; then
  echo "ERROR: SHA-256 checksum for \${BIN_FILENAME} is unavailable (failing closed)" >&2
  exit 1
fi
BIN_ACTUAL_SHA="$(shasum -a 256 "\${BIN_TMP}" | awk '{ print $1 }' | tr '[:upper:]' '[:lower:]')"
if [ "\${BIN_ACTUAL_SHA}" != "\${BIN_EXPECTED_SHA}" ]; then
  echo "ERROR: SHA-256 verification failed for \${BIN_FILENAME}" >&2
  echo "  Expected: \${BIN_EXPECTED_SHA}" >&2
  echo "  Actual:   \${BIN_ACTUAL_SHA}" >&2
  exit 1
fi
mkdir -p /usr/local/bin
install -o root -g wheel -m 0755 "\${BIN_TMP}" "${binPath}"
echo "[OK] Verified SHA-256 and installed ${binPath}"

# Best-effort per-user background service install via agy-connect v2.0.0.
if [ -n "\${CONSOLE_USER}" ] && [ "\${CONSOLE_USER}" != "root" ] && [ "\${CONSOLE_USER}" != "loginwindow" ] && [ "$(id -u)" = "0" ]; then
  CONSOLE_UID="$(id -u "\${CONSOLE_USER}" 2>/dev/null || true)"
  if [ -n "\${CONSOLE_UID}" ]; then
    launchctl asuser "\${CONSOLE_UID}" sudo -Hu "\${CONSOLE_USER}" -- "${binPath}" service install >/dev/null 2>&1 || \\
      echo "[WARN] Best-effort 'agy-connect service install' skipped for \${CONSOLE_USER}; run 'agy-connect service install' or 'agy-connect login' after sign-in." >&2
  fi
elif [ "$(id -u)" != "0" ]; then
  "${binPath}" service install >/dev/null 2>&1 || \\
    echo "[WARN] Best-effort 'agy-connect service install' skipped; run 'agy-connect service install' or 'agy-connect login' after sign-in." >&2
else
  echo "[INFO] No signed-in console user; each developer runs 'agy-connect service install' or 'agy-connect login' after sign-in."
fi
`;

    const detectScript = renderMacosExtensionDetectScript({
      policyPath,
      mode: 'extension_and_agent',
      safePublisherId,
      binPath,
    });

    return {
      os: 'macos',
      mode: 'extension_and_agent',
      adminSettingsJson: base.adminSettingsJson,
      installScriptFilename: 'jamf_install_antigravity_extension_and_agent.sh',
      installScriptContent:
        base.installScriptContent.replace('(extension_only, macOS)', '(extension_and_agent, macOS)') +
        agentSnippet,
      detectOrServiceFilename: 'jamf_detect_antigravity_extension_and_agent.sh',
      detectOrServiceContent: detectScript,
      notes: [
        `Installs both the immutable release ${EXTENSION_DISPLAY_NAME} extension (.vsix) and the standalone agy-connect terminal agent binary to ${binPath}.`,
        'Verifies both agy-connect.vsix and agy-connect-darwin-<arch> against SHA-256 checksums before installing (failing closed on mismatch).',
        'Writes pinned-host policy JSON to /Library/Application Support/Antigravity/managed_extension_settings.json and leaves each developer\'s Antigravity and VS Code settings.json untouched.',
        'Runs `agy-connect service install` in user context for a signed-in console user when present (best effort); otherwise the user runs `agy-connect service install` or `agy-connect login` after sign-in.',
      ],
    };
  }

  if (os === 'windows') {
    const policyPath = 'C:\\ProgramData\\Antigravity\\managed_extension_settings.json';
    const installBinDir = 'C:\\Program Files\\Antigravity';
    const binPath = 'C:\\Program Files\\Antigravity\\agy-connect.exe';
    const agentSnippet = `
# Optional always-on terminal agent binary (extension_and_agent, Windows)
$AgentTempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-agent-mdm-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $AgentTempDir -Force | Out-Null
try {
    ${PS_ENSURE_TLS12}
    $ArchName      = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'amd64' }
    $BinFilename   = "agy-connect-windows-$ArchName.exe"
    $InstallBinDir = '${installBinDir}'
    $BinPath       = '${binPath}'
    $TempBin       = Join-Path $AgentTempDir $BinFilename
    $AgentSums     = Join-Path $AgentTempDir 'checksums.txt'

    Write-Host "==> Downloading $BinFilename..."
    Invoke-WebRequest -UseBasicParsing -Uri "$SetupBaseUrl/binary/windows/$ArchName" -OutFile $TempBin
    Invoke-WebRequest -UseBasicParsing -Uri "$SetupBaseUrl/checksums.txt" -OutFile $AgentSums

    $BinExpectedHash = $null
    foreach ($line in (Get-Content -LiteralPath $AgentSums)) {
        $trimmed = $line.Trim()
        if ($trimmed -match '^([0-9a-fA-F]{64})\\s+\\*?(.+)$' -and $Matches[2].Trim() -eq $BinFilename) {
            $BinExpectedHash = $Matches[1].ToLowerInvariant()
            break
        }
    }
    if ([string]::IsNullOrWhiteSpace($BinExpectedHash)) {
        throw "SHA-256 checksum for $BinFilename is unavailable (failing closed)"
    }

    $BinActualHash = (Get-FileHash -LiteralPath $TempBin -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($BinActualHash -ne $BinExpectedHash) {
        throw "SHA-256 verification failed for $BinFilename (expected $BinExpectedHash, got $BinActualHash)"
    }

    $runningProcs = Get-Process -Name 'agy-connect' -ErrorAction SilentlyContinue
    if ($runningProcs) {
        $runningProcs | Stop-Process -Force -ErrorAction SilentlyContinue
        foreach ($proc in $runningProcs) {
            try { [void]$proc.WaitForExit(10000) } catch {}
        }
    }
    Assert-NotReparsePoint -PathToCheck $InstallBinDir
    New-Item -ItemType Directory -Path $InstallBinDir -Force | Out-Null
    Assert-NotReparsePoint -PathToCheck $BinPath
    Copy-Item -LiteralPath $TempBin -Destination $BinPath -Force
    & icacls $BinPath /inheritance:r /grant:r ${PS_ACL_FILE_RX} | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to set ACLs on $BinPath (icacls exit code $LASTEXITCODE)"
    }

    # Add C:\\Program Files\\Antigravity to Machine PATH so all interactive users can run agy-connect.exe
    $MachinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $PathParts = if ([string]::IsNullOrWhiteSpace($MachinePath)) { @() } else { $MachinePath.Split(';') }
    if ($PathParts -notcontains $InstallBinDir) {
        $UpdatedPath = if ([string]::IsNullOrWhiteSpace($MachinePath)) { $InstallBinDir } else { "$MachinePath;$InstallBinDir" }
        [Environment]::SetEnvironmentVariable('Path', $UpdatedPath, 'Machine')
    }

    Write-Host "[OK] Verified SHA-256 and installed $BinPath"
    if ($IsSystem) {
        Write-Host "[INFO] Running as SYSTEM; the staged user-context script runs 'agy-connect.exe service install' (best effort) at sign-in, or run 'agy-connect.exe login' once."
    } else {
        try {
            & $BinPath service install
        } catch {
            Write-Warning "Best-effort 'agy-connect.exe service install' skipped ($($_.Exception.Message)); run 'agy-connect.exe login' once."
        }
    }
}
finally {
    Remove-Item -LiteralPath $AgentTempDir -Recurse -Force -ErrorAction SilentlyContinue
}
`;

    const detectScript = renderWindowsExtensionDetectScript({
      policyPath,
      mode: 'extension_and_agent',
      safePublisherId,
      binPath,
    });

    return {
      os: 'windows',
      mode: 'extension_and_agent',
      adminSettingsJson: base.adminSettingsJson,
      installScriptFilename: 'intune_install_antigravity_extension_and_agent.ps1',
      installScriptContent:
        base.installScriptContent.replace(
          '(extension_only, Windows)',
          '(extension_and_agent, Windows)',
        ) + agentSnippet,
      detectOrServiceFilename: 'intune_detect_antigravity_extension_and_agent.ps1',
      detectOrServiceContent: detectScript,
      ...(base.userInstallScriptFilename
        ? { userInstallScriptFilename: base.userInstallScriptFilename }
        : {}),
      ...(base.userInstallScriptContent
        ? { userInstallScriptContent: base.userInstallScriptContent }
        : {}),
      notes: [
        `Installs both the immutable release ${EXTENSION_DISPLAY_NAME} extension (.vsix) and the standalone agy-connect.exe terminal agent binary to ${binPath}.`,
        'Verifies both agy-connect.vsix and agy-connect-windows-<arch>.exe via Get-FileHash -Algorithm SHA256 against checksums.txt before installing (failing closed on mismatch).',
        'Writes C:\\ProgramData\\Antigravity\\managed_extension_settings.json with language-neutral SID ACLs (*S-1-5-18:F, *S-1-5-32-544:F, *S-1-5-32-545:R) and leaves each developer\'s Antigravity and VS Code settings.json untouched.',
        'The paired user-context script (run via Active Setup or a User-context Intune Win32 app) installs the VSIX and runs `agy-connect.exe service install` in user context (best effort) so credentials stay isolated per user.',
      ],
    };
  }

  // Linux
  const policyPath = '/etc/antigravity/managed_extension_settings.json';
  const binPath = '/usr/local/bin/agy-connect';
  const agentSnippet = `
# Optional always-on terminal agent binary (extension_and_agent, Linux)
UNAME_M="$(uname -m)"
case "\${UNAME_M}" in
  arm64|aarch64) ARCH_NAME="arm64" ;;
  *)             ARCH_NAME="amd64" ;;
esac
BIN_FILENAME="agy-connect-linux-\${ARCH_NAME}"
BIN_TMP="\${TMP_DIR}/\${BIN_FILENAME}"
echo "==> Downloading \${BIN_FILENAME}..."
curl -fsSL ${curlTlsFlags}"\${SETUP_BASE_URL}/binary/linux/\${ARCH_NAME}" -o "\${BIN_TMP}"
if [ ! -f "\${TMP_DIR}/checksums.txt" ]; then
  curl -fsSL ${curlTlsFlags}"\${SETUP_BASE_URL}/checksums.txt" -o "\${TMP_DIR}/checksums.txt"
fi
BIN_EXPECTED_SHA="$(awk -v f="\${BIN_FILENAME}" '$2 == f || $2 == ("*" f) { print $1; exit }' "\${TMP_DIR}/checksums.txt" | tr '[:upper:]' '[:lower:]')"
if [ -z "\${BIN_EXPECTED_SHA}" ]; then
  echo "ERROR: SHA-256 checksum for \${BIN_FILENAME} is unavailable (failing closed)" >&2
  exit 1
fi
BIN_ACTUAL_SHA="$(sha256sum "\${BIN_TMP}" | awk '{ print $1 }' | tr '[:upper:]' '[:lower:]')"
if [ "\${BIN_ACTUAL_SHA}" != "\${BIN_EXPECTED_SHA}" ]; then
  echo "ERROR: SHA-256 verification failed for \${BIN_FILENAME}" >&2
  echo "  Expected: \${BIN_EXPECTED_SHA}" >&2
  echo "  Actual:   \${BIN_ACTUAL_SHA}" >&2
  exit 1
fi
mkdir -p /usr/local/bin
install -o root -g root -m 0755 "\${BIN_TMP}" "${binPath}"
echo "[OK] Verified SHA-256 and installed ${binPath}"

# Best-effort per-user background service install via agy-connect v2.0.0.
if [ -n "\${TARGET_USER}" ] && [ "\${TARGET_USER}" != "root" ] && [ "$(id -u)" = "0" ]; then
  TARGET_UID="$(id -u "\${TARGET_USER}" 2>/dev/null || true)"
  if [ -n "\${TARGET_UID}" ] && [ -d "/run/user/\${TARGET_UID}" ]; then
    if command -v runuser >/dev/null 2>&1; then
      runuser -u "\${TARGET_USER}" -- env "XDG_RUNTIME_DIR=/run/user/\${TARGET_UID}" "${binPath}" service install >/dev/null 2>&1 || \\
        echo "[WARN] Best-effort 'agy-connect service install' skipped for \${TARGET_USER}; run 'agy-connect service install' or 'agy-connect login' after sign-in." >&2
    elif command -v sudo >/dev/null 2>&1; then
      sudo -H -u "\${TARGET_USER}" -- env "XDG_RUNTIME_DIR=/run/user/\${TARGET_UID}" "${binPath}" service install >/dev/null 2>&1 || \\
        echo "[WARN] Best-effort 'agy-connect service install' skipped for \${TARGET_USER}; run 'agy-connect service install' or 'agy-connect login' after sign-in." >&2
    fi
  else
    echo "[INFO] No active user session for \${TARGET_USER}; run 'agy-connect service install' or 'agy-connect login' after sign-in."
  fi
elif [ "$(id -u)" != "0" ]; then
  "${binPath}" service install >/dev/null 2>&1 || \\
    echo "[WARN] Best-effort 'agy-connect service install' skipped; run 'agy-connect service install' or 'agy-connect login' after sign-in." >&2
else
  echo "[INFO] No target user detected; each developer runs 'agy-connect service install' or 'agy-connect login' in their own session."
fi
`;

  const verifyScript = renderLinuxExtensionDetectScript({
    policyPath,
    mode: 'extension_and_agent',
    safePublisherId,
    binPath,
  });

  return {
    os: 'linux',
    mode: 'extension_and_agent',
    adminSettingsJson: base.adminSettingsJson,
    installScriptFilename: 'install_antigravity_extension_and_agent_linux.sh',
    installScriptContent:
      base.installScriptContent.replace('(extension_only)', '(extension_and_agent)') + agentSnippet,
    detectOrServiceFilename: 'verify_antigravity_extension_and_agent_linux.sh',
    detectOrServiceContent: verifyScript,
    notes: [
      `Installs both the immutable release ${EXTENSION_DISPLAY_NAME} extension (.vsix) and the standalone agy-connect terminal agent binary to ${binPath}.`,
      'Verifies both agy-connect.vsix and agy-connect-linux-<arch> via sha256sum against checksums.txt before installing (failing closed on mismatch).',
      'Deploys /etc/antigravity/managed_extension_settings.json (root:root 0644) and leaves each developer\'s Antigravity and VS Code settings.json untouched.',
      'Runs `agy-connect service install` in user context when invoked for an active user session (best effort); otherwise each developer runs `agy-connect service install` or `agy-connect login` in their own session.',
    ],
  };
}

const MANAGED_CLAUDE_CODE_DENY_RULES = [
  'Read(./.env)',
  'Read(./.env.*)',
  'Read(**/.env)',
  'Read(**/.env.*)',
  'Read(./secrets/**)',
  'Read(**/secrets/**)',
  'Read(~/.config/antigravity/*.key)',
  'Read(~/.gemini/config/config.json)',
  'Read(~/.config/antigravity/gateway.env)',
  'Read(~/.config/antigravity/credentials.enc)',
  'Read(%LOCALAPPDATA%\\Antigravity\\**)',
  'Read(~/.ssh/**)',
  'Read(/etc/shadow)',
] as const;

function renderManagedClaudeCodeSettingsJson(allowedMcpServers: readonly string[] | null): string {
  const payload: Record<string, unknown> = {
    env: {
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    },
    permissions: {
      deny: [...MANAGED_CLAUDE_CODE_DENY_RULES],
      disableBypassPermissionsMode: 'disable',
    },
  };
  // Only emit allowManagedMcpServersOnly + allowedMcpServers when org policy configures an allowlist (CLI-06).
  if (allowedMcpServers !== null) {
    payload.allowManagedMcpServersOnly = true;
    payload.allowedMcpServers = allowedMcpServers.map((serverName) => ({ serverName }));
  }
  return `${JSON.stringify(payload, null, 2)}\n`;
}

const MANAGED_CODEX_REQUIREMENTS_TOML = [
  '# Managed by AI Enterprise Gateway: baseline guardrails for OpenAI Codex.',
  'allowed_approval_policies = ["on-request"]',
  '',
  '[permissions.filesystem]',
  'deny_read = [',
  '  "/**/*.env",',
  '  "/**/*.env.*",',
  '  "/**/secrets/**",',
  '  "~/.config/antigravity/*.key",',
  '  "~/.gemini/config/config.json",',
  '  "~/.config/antigravity/gateway.env",',
  '  "~/.config/antigravity/credentials.enc",',
  '  "%LOCALAPPDATA%\\\\Antigravity\\\\**",',
  '  "~/.ssh",',
  '  "/etc/shadow",',
  ']',
  '',
].join('\n');

function buildMdmManagedToolPolicies(
  os: WorkstationOs,
  allowedMcpServers: readonly string[] | null = null,
): MdmManagedToolPolicyFile[] {
  const claudeTargetPath =
    os === 'macos'
      ? '/Library/Application Support/ClaudeCode/managed-settings.json'
      : os === 'windows'
        ? 'C:\\Program Files\\ClaudeCode\\managed-settings.json'
        : '/etc/claude-code/managed-settings.json';
  const codexTargetPath =
    os === 'windows'
      ? '%ProgramData%\\OpenAI\\Codex\\requirements.toml'
      : '/etc/codex/requirements.toml';

  return [
    {
      tool: 'claude-code',
      filename: 'managed-settings.json',
      targetPath: claudeTargetPath,
      content: renderManagedClaudeCodeSettingsJson(allowedMcpServers),
      format: 'json',
    },
    {
      tool: 'codex',
      filename: 'requirements.toml',
      targetPath: codexTargetPath,
      content: MANAGED_CODEX_REQUIREMENTS_TOML,
      format: 'toml',
    },
  ];
}

function renderManagedToolPoliciesScriptSnippet(
  os: WorkstationOs,
  policies: readonly MdmManagedToolPolicyFile[],
): string {
  const claudePolicy = policies.find((p) => p.tool === 'claude-code');
  const codexPolicy = policies.find((p) => p.tool === 'codex');
  if (!claudePolicy || !codexPolicy) return '';
  const claudeB64 = Buffer.from(claudePolicy.content, 'utf8').toString('base64');
  const codexB64 = Buffer.from(codexPolicy.content, 'utf8').toString('base64');

  if (os === 'macos') {
    return `
# Optional managed tool lock-down policies (Claude Code and OpenAI Codex, macOS)
mkdir -p "/Library/Application Support/ClaudeCode"
printf '%s' '${claudeB64}' | base64 -D > "\${TMP_DIR}/claude-managed-settings.json"
if [ -e "/Library/Application Support/ClaudeCode/managed-settings.json" ] || [ -L "/Library/Application Support/ClaudeCode/managed-settings.json" ]; then
  install -o root -g wheel -m 0644 "\${TMP_DIR}/claude-managed-settings.json" "/Library/Application Support/ClaudeCode/managed-settings.json.agy-recommended"
  echo "[WARN] Existing file preserved; review and merge /Library/Application Support/ClaudeCode/managed-settings.json.agy-recommended manually."
else
  install -o root -g wheel -m 0644 "\${TMP_DIR}/claude-managed-settings.json" "/Library/Application Support/ClaudeCode/managed-settings.json"
fi
mkdir -p "/etc/codex"
printf '%s' '${codexB64}' | base64 -D > "\${TMP_DIR}/codex-requirements.toml"
if [ -e "/etc/codex/requirements.toml" ] || [ -L "/etc/codex/requirements.toml" ]; then
  install -o root -g wheel -m 0644 "\${TMP_DIR}/codex-requirements.toml" "/etc/codex/requirements.toml.agy-recommended"
  echo "[WARN] Existing file preserved; review and merge /etc/codex/requirements.toml.agy-recommended manually."
else
  install -o root -g wheel -m 0644 "\${TMP_DIR}/codex-requirements.toml" "/etc/codex/requirements.toml"
fi
echo "[OK] Processed managed tool policy files for Claude Code and Codex (review any warnings above)"
`;
  }

  if (os === 'windows') {
    return `
# Optional managed tool lock-down policies (Claude Code and OpenAI Codex, Windows)
$Utf8NoBom        = New-Object System.Text.UTF8Encoding($false)
$ClaudePolicyDir  = Join-Path $env:ProgramFiles 'ClaudeCode'
$ClaudePolicyFile = Join-Path $ClaudePolicyDir 'managed-settings.json'
Assert-NotReparsePoint -PathToCheck $ClaudePolicyDir
if (-not (Test-Path -LiteralPath $ClaudePolicyDir)) {
    New-Item -ItemType Directory -Path $ClaudePolicyDir -Force | Out-Null
}
& icacls $ClaudePolicyDir /inheritance:r /grant:r ${PS_ACL_DIR} | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "Failed to set ACLs on $ClaudePolicyDir (icacls exit code $LASTEXITCODE)"
}
$ClaudePolicyText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${claudeB64}'))
Assert-NotReparsePoint -PathToCheck $ClaudePolicyFile
$ClaudeExists = Test-Path -LiteralPath $ClaudePolicyFile
$ClaudeDest = if ($ClaudeExists) { $ClaudePolicyFile + '.agy-recommended' } else { $ClaudePolicyFile }
Assert-NotReparsePoint -PathToCheck $ClaudeDest
$ClaudeTemp = Join-Path $ClaudePolicyDir ((Split-Path -Leaf $ClaudeDest) + '.tmp.' + [System.Guid]::NewGuid().ToString('N'))
try {
    [System.IO.File]::WriteAllText($ClaudeTemp, $ClaudePolicyText, $Utf8NoBom)
    & icacls $ClaudeTemp /inheritance:r /grant:r ${PS_ACL_FILE_R} | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to set ACLs on $ClaudeTemp (icacls exit code $LASTEXITCODE)"
    }
    Move-Item -LiteralPath $ClaudeTemp -Destination $ClaudeDest -Force
} finally {
    if (Test-Path -LiteralPath $ClaudeTemp) {
        Remove-Item -LiteralPath $ClaudeTemp -Force -ErrorAction SilentlyContinue
    }
}
if ($ClaudeExists) {
    Write-Warning "[WARN] Existing file preserved; review and merge $ClaudeDest manually."
}

$OpenAiRootDir   = Join-Path $env:ProgramData 'OpenAI'
Assert-NotReparsePoint -PathToCheck $OpenAiRootDir
$CodexPolicyFile = Join-Path $env:ProgramData 'OpenAI\\Codex\\requirements.toml'
$CodexPolicyDir  = Split-Path -Parent $CodexPolicyFile
Assert-NotReparsePoint -PathToCheck $CodexPolicyDir
if (-not (Test-Path -LiteralPath $CodexPolicyDir)) {
    New-Item -ItemType Directory -Path $CodexPolicyDir -Force | Out-Null
}
& icacls $CodexPolicyDir /inheritance:r /grant:r ${PS_ACL_DIR} | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "Failed to set ACLs on $CodexPolicyDir (icacls exit code $LASTEXITCODE)"
}
$CodexPolicyText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${codexB64}'))
Assert-NotReparsePoint -PathToCheck $CodexPolicyFile
$CodexExists = Test-Path -LiteralPath $CodexPolicyFile
$CodexDest = if ($CodexExists) { $CodexPolicyFile + '.agy-recommended' } else { $CodexPolicyFile }
Assert-NotReparsePoint -PathToCheck $CodexDest
$CodexTemp = Join-Path $CodexPolicyDir ((Split-Path -Leaf $CodexDest) + '.tmp.' + [System.Guid]::NewGuid().ToString('N'))
try {
    [System.IO.File]::WriteAllText($CodexTemp, $CodexPolicyText, $Utf8NoBom)
    & icacls $CodexTemp /inheritance:r /grant:r ${PS_ACL_FILE_R} | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to set ACLs on $CodexTemp (icacls exit code $LASTEXITCODE)"
    }
    Move-Item -LiteralPath $CodexTemp -Destination $CodexDest -Force
} finally {
    if (Test-Path -LiteralPath $CodexTemp) {
        Remove-Item -LiteralPath $CodexTemp -Force -ErrorAction SilentlyContinue
    }
}
if ($CodexExists) {
    Write-Warning "[WARN] Existing file preserved; review and merge $CodexDest manually."
}
Write-Host "[OK] Processed managed tool policy files for Claude Code and Codex (review any warnings above)"
`;
  }

  return `
# Optional managed tool lock-down policies (Claude Code and OpenAI Codex, Linux)
mkdir -p "/etc/claude-code"
printf '%s' '${claudeB64}' | base64 -d > "\${TMP_DIR}/claude-managed-settings.json"
if [ -e "/etc/claude-code/managed-settings.json" ] || [ -L "/etc/claude-code/managed-settings.json" ]; then
  install -o root -g root -m 0644 "\${TMP_DIR}/claude-managed-settings.json" "/etc/claude-code/managed-settings.json.agy-recommended"
  echo "[WARN] Existing file preserved; review and merge /etc/claude-code/managed-settings.json.agy-recommended manually."
else
  install -o root -g root -m 0644 "\${TMP_DIR}/claude-managed-settings.json" "/etc/claude-code/managed-settings.json"
fi
mkdir -p "/etc/codex"
printf '%s' '${codexB64}' | base64 -d > "\${TMP_DIR}/codex-requirements.toml"
if [ -e "/etc/codex/requirements.toml" ] || [ -L "/etc/codex/requirements.toml" ]; then
  install -o root -g root -m 0644 "\${TMP_DIR}/codex-requirements.toml" "/etc/codex/requirements.toml.agy-recommended"
  echo "[WARN] Existing file preserved; review and merge /etc/codex/requirements.toml.agy-recommended manually."
else
  install -o root -g root -m 0644 "\${TMP_DIR}/codex-requirements.toml" "/etc/codex/requirements.toml"
fi
echo "[OK] Processed managed tool policy files for Claude Code and Codex (review any warnings above)"
`;
}

export function registerSetupRoutes(app: FastifyInstance, services: AppServices): void {
  // 1. Hosted macOS / Linux 1-line installer (hard server-side kill switch + Bash 3.2 portable + strict ?code= guard)
  app.get<{ Querystring: { code?: string } }>('/api/v1/setup/install.sh', async (req, reply) => {
    const opsSettings = await services.repo.getOpsSettings();
    const isRelay = await isAuthenticatedBrokerRelay(req, services);
    const endpoints = resolvePublicEndpoints(opsSettings, services.config, isRelay);
    if (opsSettings.allowPipeToShellInstallers !== true) {
      return replyPipeToShellDisabled(reply, endpoints.setupBaseUrl);
    }

    const rawCode = req.query.code?.trim() ?? '';
    if (rawCode && !BOOTSTRAP_CODE_REGEX.test(rawCode)) {
      return reply.code(400).send({
        error: 'Invalid bootstrap code format',
        code: 'INVALID_BOOTSTRAP_CODE',
      });
    }

    let script: string;
    try {
      script = renderInstallSh({
        controlPlaneUrl: sanitizeSafeUrl(endpoints.controlPlaneHost),
        gatewayUrl: sanitizeSafeUrl(endpoints.gatewayPublicHost),
        brokerUrl: sanitizeSafeUrl(endpoints.brokerPublicUrl),
        setupBaseUrl: sanitizeSafeUrl(endpoints.setupBaseUrl),
        bootstrapCode: rawCode,
      });
    } catch (err) {
      return reply.code(500).send({
        error: `Configured host URL failed shell safety validation: ${err instanceof Error ? err.message : String(err)}`,
        code: 'INVALID_HOST_URL',
      });
    }

    reply.header('Cache-Control', 'private, no-store');
    reply.header('Vary', 'X-AGY-Broker-Relay');
    reply.type('text/x-shellscript; charset=utf-8');
    return script;
  });

  // 2. Hosted Windows PowerShell 1-line installer (hard server-side kill switch + strict ?code= guard)
  app.get<{ Querystring: { code?: string } }>('/api/v1/setup/install.ps1', async (req, reply) => {
    const opsSettings = await services.repo.getOpsSettings();
    const isRelay = await isAuthenticatedBrokerRelay(req, services);
    const endpoints = resolvePublicEndpoints(opsSettings, services.config, isRelay);
    if (opsSettings.allowPipeToShellInstallers !== true) {
      return replyPipeToShellDisabled(reply, endpoints.setupBaseUrl);
    }

    const rawCode = req.query.code?.trim() ?? '';
    if (rawCode && !BOOTSTRAP_CODE_REGEX.test(rawCode)) {
      return reply.code(400).send({
        error: 'Invalid bootstrap code format',
        code: 'INVALID_BOOTSTRAP_CODE',
      });
    }

    let script: string;
    try {
      script = renderInstallPs1({
        controlPlaneUrl: sanitizeSafeUrl(endpoints.controlPlaneHost),
        gatewayUrl: sanitizeSafeUrl(endpoints.gatewayPublicHost),
        brokerUrl: sanitizeSafeUrl(endpoints.brokerPublicUrl),
        setupBaseUrl: sanitizeSafeUrl(endpoints.setupBaseUrl),
        bootstrapCode: rawCode,
      });
    } catch (err) {
      return reply.code(500).send({
        error: `Configured host URL failed script safety validation: ${err instanceof Error ? err.message : String(err)}`,
        code: 'INVALID_HOST_URL',
      });
    }

    reply.header('Cache-Control', 'private, no-store');
    reply.header('Vary', 'X-AGY-Broker-Relay');
    reply.type('text/plain; charset=utf-8');
    return script;
  });

  // 3. Hosted 1-command clean revert script (macOS / Linux)
  app.get('/api/v1/setup/uninstall.sh', async (req, reply) => {
    const opsSettings = await services.repo.getOpsSettings();
    const isRelay = await isAuthenticatedBrokerRelay(req, services);
    const endpoints = resolvePublicEndpoints(opsSettings, services.config, isRelay);
    if (opsSettings.allowPipeToShellInstallers !== true) {
      return replyPipeToShellDisabled(reply, endpoints.setupBaseUrl);
    }
    reply.header('Cache-Control', 'private, no-store');
    reply.header('Vary', 'X-AGY-Broker-Relay');
    reply.type('text/x-shellscript; charset=utf-8');
    return renderUninstallSh();
  });

  // 4. Hosted 1-command clean revert script (Windows PowerShell)
  app.get('/api/v1/setup/uninstall.ps1', async (req, reply) => {
    const opsSettings = await services.repo.getOpsSettings();
    const isRelay = await isAuthenticatedBrokerRelay(req, services);
    const endpoints = resolvePublicEndpoints(opsSettings, services.config, isRelay);
    if (opsSettings.allowPipeToShellInstallers !== true) {
      return replyPipeToShellDisabled(reply, endpoints.setupBaseUrl);
    }
    reply.header('Cache-Control', 'private, no-store');
    reply.header('Vary', 'X-AGY-Broker-Relay');
    reply.type('text/plain; charset=utf-8');
    return renderUninstallPs1();
  });

  // 5. Public Distribution Manifest (channels, endpoints, and verified artifact metadata)
  app.get('/api/v1/setup/manifest', async (req, reply) => {
    const opsSettings = await services.repo.getOpsSettings();
    const isRelay = await isAuthenticatedBrokerRelay(req, services);
    const endpoints = resolvePublicEndpoints(opsSettings, services.config, isRelay);
    const downloadsDir = path.resolve(services.config.clientDownloadsDir);
    const checksumsIndex = await loadChecksumsIndex(downloadsDir);

    const artifacts: Array<SetupManifestArtifact & { preconfiguredForHost?: string | null }> = [];

    // Antigravity IDE Extension (.vsix) — served immutable verbatim (CLI-01)
    const [vsixResolved, sigFile] = await Promise.all([
      resolveVsixArtifactForRequest(downloadsDir),
      findChecksumsSignatureFile(downloadsDir),
    ]);
    const vsixAvailable = vsixResolved.status === 'ok';
    artifacts.push({
      id: 'extension-vsix',
      kind: 'vsix',
      os: 'all',
      arch: 'universal',
      filename: VSIX_FILENAME,
      available: vsixAvailable,
      sizeBytes: vsixAvailable ? vsixResolved.result.sizeBytes : null,
      sha256: vsixAvailable ? vsixResolved.result.sha256 : null,
      downloadUrl: `${endpoints.setupBaseUrl}/extension.vsix`,
      preconfiguredForHost: vsixAvailable ? vsixResolved.result.preconfiguredHost : null,
    });

    const latestVersion = services.config.clientLatestVersion || CLIENT_LATEST_VERSION;
    const externalReleaseBaseUrl = endpoints.externalReleaseBaseUrl;
    const externalVersionMatches = externalReleaseBaseUrl
      ? isExternalReleaseVersionMatch(externalReleaseBaseUrl, latestVersion)
      : false;

    // Signed OS Desktop Installers (.pkg, .msi, .deb, .rpm)
    const packageEntries = Object.entries(PACKAGE_ALLOWLIST);
    const packageMetas = await Promise.all(
      packageEntries.map(([, spec]) =>
        inspectDownloadArtifact(downloadsDir, spec.filename, checksumsIndex),
      ),
    );
    for (let i = 0; i < packageEntries.length; i += 1) {
      const [formatKey, spec] = packageEntries[i];
      const meta = packageMetas[i];
      const externalSha256 = checksumsIndex.get(spec.filename)?.trim() ?? '';
      if (meta.available) {
        artifacts.push({
          id: formatKey,
          kind: 'installer',
          os: spec.os,
          arch: spec.arch,
          filename: spec.filename,
          available: true,
          sizeBytes: meta.sizeBytes,
          sha256: meta.sha256,
          downloadUrl: `${endpoints.setupBaseUrl}/package/${formatKey}`,
        });
      } else if (externalReleaseBaseUrl && externalVersionMatches && externalSha256.length > 0) {
        artifacts.push({
          id: formatKey,
          kind: 'installer',
          os: spec.os,
          arch: spec.arch,
          filename: spec.filename,
          available: true,
          sizeBytes: null,
          sha256: externalSha256,
          downloadUrl: `${externalReleaseBaseUrl}/${spec.filename}`,
        });
      } else {
        artifacts.push({
          id: formatKey,
          kind: 'installer',
          os: spec.os,
          arch: spec.arch,
          filename: spec.filename,
          available: false,
          sizeBytes: null,
          sha256: null,
          downloadUrl: `${endpoints.setupBaseUrl}/package/${formatKey}`,
        });
      }
    }

    // Standalone Cross-OS agy-connect Binaries
    const binaryMetas = await Promise.all(
      BINARY_MANIFEST_SPECS.map((binSpec) =>
        inspectDownloadArtifact(downloadsDir, binSpec.filename, checksumsIndex),
      ),
    );
    for (let i = 0; i < BINARY_MANIFEST_SPECS.length; i += 1) {
      const binSpec = BINARY_MANIFEST_SPECS[i];
      const meta = binaryMetas[i];
      artifacts.push({
        id: binSpec.id,
        kind: 'binary',
        os: binSpec.os,
        arch: binSpec.arch,
        filename: binSpec.filename,
        available: meta.available,
        sizeBytes: meta.sizeBytes,
        sha256: meta.sha256,
        downloadUrl: `${endpoints.setupBaseUrl}/binary/${binSpec.routeOs}/${binSpec.arch}`,
      });
    }

    const response: SetupManifestResponse & {
      latestVersion: string;
      minSupportedVersion: string | null;
      checksumsSigUrl: string | null;
    } = {
      generatedAt: new Date().toISOString(),
      latestVersion,
      minSupportedVersion: opsSettings.minClientVersion ?? null,
      deploymentProfile: opsSettings.deploymentProfile ?? 'enterprise',
      primaryDistributionChannel: opsSettings.primaryDistributionChannel ?? 'ide_extension',
      channels: {
        ideExtension: opsSettings.distIdeExtensionEnabled ?? true,
        desktopInstaller: opsSettings.distDesktopInstallerEnabled ?? false,
        mdmKits: opsSettings.distMdmKitsEnabled ?? true,
        browserWorkspace: opsSettings.distBrowserWorkspaceEnabled ?? false,
        terminalAgent: opsSettings.distTerminalAgentEnabled ?? false,
        pipeToShell: opsSettings.allowPipeToShellInstallers ?? false,
      },
      extensionPublisherId: resolveEffectiveExtensionPublisherId(
        opsSettings.extensionPublisherId,
        services.config,
      ),
      extensionMarketplaceUrl: opsSettings.extensionMarketplaceUrl ?? null,
      officialDownloadDomain: opsSettings.officialDownloadDomain ?? null,
      hostedCloudIdeUrl: opsSettings.hostedCloudIdeUrl ?? null,
      brokerUrl: endpoints.brokerPublicUrl,
      gatewayUrl: endpoints.gatewayPublicHost,
      controlPlaneUrl: endpoints.controlPlaneHost,
      checksumsUrl: `${endpoints.setupBaseUrl}/checksums.txt`,
      checksumsSigUrl: sigFile ? `${endpoints.setupBaseUrl}/checksums.txt.sig` : null,
      extensionVersion: vsixAvailable
        ? (vsixResolved.result.extensionVersion ?? DEFAULT_CLIENT_LATEST_VERSION)
        : DEFAULT_CLIENT_LATEST_VERSION,
      extensionBuildHash: vsixAvailable ? (vsixResolved.result.extensionBuildHash ?? null) : null,
      minClientVersion: opsSettings.minClientVersion ?? null,
      vsixSha256: vsixAvailable ? vsixResolved.result.sha256 : null,
      autoUpdateSupported: true,
      copilotModelHeading: vsixAvailable ? vsixResolved.result.copilotModelHeading : null,
      artifacts,
    };

    reply.header('Cache-Control', 'private, no-store');
    reply.header('Vary', 'X-AGY-Broker-Relay');
    return response;
  });

  // 6. Antigravity IDE Extension VSIX Download (strict path containment, immutable release bytes)
  app.get('/api/v1/setup/extension.vsix', async (_req, reply) => {
    const downloadsDir = path.resolve(services.config.clientDownloadsDir);
    const vsixResolved = await resolveVsixArtifactForRequest(downloadsDir);
    if (vsixResolved.status === 'invalid_path') {
      return reply.code(400).send({
        error: 'Invalid download path',
        code: 'INVALID_PATH',
      });
    }
    if (vsixResolved.status === 'not_found') {
      return reply.code(404).send({
        error: `IDE extension package '${VSIX_FILENAME}' is not available on this server`,
        code: 'VSIX_NOT_FOUND',
      });
    }

    reply.header('Content-Disposition', `attachment; filename="${VSIX_FILENAME}"`);
    reply.header('Content-Length', String(vsixResolved.result.sizeBytes));
    reply.header('Cache-Control', 'private, no-store');
    reply.header('Vary', 'X-AGY-Broker-Relay');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.type('application/vsix');
    return reply.send(vsixResolved.result.buffer);
  });

  // 7. Signed OS Desktop Installer Package Download (strict allowlist + path containment)
  app.get<{ Params: { format: string } }>(
    '/api/v1/setup/package/:format',
    async (req, reply) => {
      const formatKey = req.params.format.trim().toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(PACKAGE_ALLOWLIST, formatKey)) {
        return reply.code(400).send({
          error: `Unsupported package format '${formatKey}'. Allowed: ${Object.keys(PACKAGE_ALLOWLIST).join(', ')}.`,
          code: 'UNSUPPORTED_PACKAGE_FORMAT',
        });
      }
      const spec = PACKAGE_ALLOWLIST[formatKey];
      const downloadsDir = path.resolve(services.config.clientDownloadsDir);
      const filePath = path.resolve(downloadsDir, spec.filename);
      if (!filePath.startsWith(downloadsDir + path.sep)) {
        return reply.code(400).send({
          error: 'Invalid download path',
          code: 'INVALID_PATH',
        });
      }

      const stat = await safeStatFile(filePath);
      if (!stat) {
        const opsSettings = await services.repo.getOpsSettings();
        const endpoints = resolvePublicEndpoints(
          opsSettings,
          services.config,
          await isAuthenticatedBrokerRelay(req, services),
        );
        if (endpoints.externalReleaseBaseUrl) {
          const latestVersion = services.config.clientLatestVersion || CLIENT_LATEST_VERSION;
          const checksumsIndex = await loadChecksumsIndex(downloadsDir);
          const externalSha256 = checksumsIndex.get(spec.filename)?.trim() ?? '';
          if (
            !isExternalReleaseVersionMatch(endpoints.externalReleaseBaseUrl, latestVersion) ||
            externalSha256.length === 0
          ) {
            reply.header('Cache-Control', 'private, no-store');
            reply.header('Vary', 'X-AGY-Broker-Relay');
            return reply.code(404).send({
              error: `Installer package '${spec.filename}' is not available from a verified release matching v${latestVersion}`,
              code: 'PACKAGE_NOT_FOUND',
            });
          }
          reply.header('Cache-Control', 'private, no-store');
          reply.header('Vary', 'X-AGY-Broker-Relay');
          return reply.code(302).redirect(`${endpoints.externalReleaseBaseUrl}/${spec.filename}`);
        }
        return reply.code(404).send({
          error: `Installer package '${spec.filename}' is not installed on this server`,
          code: 'PACKAGE_NOT_FOUND',
        });
      }

      reply.header('Content-Disposition', `attachment; filename="${spec.filename}"`);
      reply.header('Content-Length', String(stat.size));
      reply.header('Cache-Control', 'public, max-age=300');
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.type(spec.contentType);
      return reply.send(fs.createReadStream(filePath));
    },
  );

  // 8. SHA-256 Checksums for agy-connect binaries, VSIX extension, and signed OS installers
  // Serves static checksums.txt / SHA256SUMS verbatim so detached Ed25519 signatures verify byte-for-byte (CLI-01).
  app.get('/api/v1/setup/checksums.txt', async (_req, reply) => {
    const downloadsDir = path.resolve(services.config.clientDownloadsDir);

    for (const candidate of ['checksums.txt', 'SHA256SUMS']) {
      const candidatePath = path.resolve(downloadsDir, candidate);
      if (!candidatePath.startsWith(downloadsDir + path.sep)) continue;
      const stat = await safeStatFile(candidatePath);
      if (stat) {
        const rawBuf = await fs.promises.readFile(candidatePath);
        reply.header('Content-Length', String(rawBuf.length));
        reply.header('Cache-Control', 'private, no-store');
        reply.header('Vary', 'X-AGY-Broker-Relay');
        reply.header('X-Content-Type-Options', 'nosniff');
        reply.type('text/plain; charset=utf-8');
        return reply.send(rawBuf);
      }
    }

    const vsixResolved = await resolveVsixArtifactForRequest(downloadsDir);

    // Fallback: compute SHA-256 asynchronously and cache by (filePath, mtimeMs, size)
    const hashTargets = [
      ...Object.values(BINARY_ALLOWLIST),
      VSIX_FILENAME,
      ...Object.values(PACKAGE_ALLOWLIST).map((spec) => spec.filename),
    ];
    const lines: string[] = [];
    for (const filename of hashTargets) {
      if (filename === VSIX_FILENAME) {
        if (vsixResolved.status === 'ok') {
          lines.push(`${vsixResolved.result.sha256}  ${VSIX_FILENAME}`);
        }
        continue;
      }
      const binPath = path.resolve(downloadsDir, filename);
      if (!binPath.startsWith(downloadsDir + path.sep)) continue;
      const stat = await safeStatFile(binPath);
      if (stat) {
        const digest = await getCachedFileSha256(binPath, stat);
        lines.push(`${digest}  ${filename}`);
      }
    }
    if (lines.length === 0) {
      return reply.code(404).send({
        error: 'Client artifact checksums are not available on this server',
        code: 'CHECKSUMS_NOT_FOUND',
      });
    }

    reply.header('Cache-Control', 'private, no-store');
    reply.header('Vary', 'X-AGY-Broker-Relay');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.type('text/plain; charset=utf-8');
    return `${lines.join('\n')}\n`;
  });

  // 8b. Optional detached Ed25519 signature over SHA256SUMS / checksums.txt (CLI-01)
  const serveChecksumsSignature = async (
    preferredCandidates: readonly string[],
    reply: FastifyReply,
  ) => {
    const downloadsDir = path.resolve(services.config.clientDownloadsDir);
    const sigFile = await findChecksumsSignatureFile(downloadsDir, preferredCandidates);
    if (!sigFile) {
      return reply.code(404).send({
        error: 'Detached checksums signature is not available on this server',
        code: 'CHECKSUMS_SIGNATURE_NOT_FOUND',
      });
    }
    const rawBuf = await fs.promises.readFile(sigFile.filePath);
    reply.header('Content-Length', String(rawBuf.length));
    reply.header('Cache-Control', 'private, no-store');
    reply.header('Vary', 'X-AGY-Broker-Relay');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.type('application/octet-stream');
    return reply.send(rawBuf);
  };

  app.get('/api/v1/setup/checksums.txt.sig', async (_req, reply) =>
    serveChecksumsSignature(['checksums.txt.sig', 'SHA256SUMS.sig'], reply),
  );
  app.get('/api/v1/setup/SHA256SUMS.sig', async (_req, reply) =>
    serveChecksumsSignature(['SHA256SUMS.sig', 'checksums.txt.sig'], reply),
  );

  // 6. Cross-OS agy-connect binary download (strict allowlist + path containment)
  app.get<{ Params: { os: string; arch: string } }>(
    '/api/v1/setup/binary/:os/:arch',
    async (req, reply) => {
      const osKey = req.params.os.trim().toLowerCase();
      const archKey = req.params.arch.trim().toLowerCase();
      const filename = BINARY_ALLOWLIST[`${osKey}:${archKey}`];
      if (!filename) {
        return reply.code(400).send({
          error: `Unsupported platform '${osKey}/${archKey}'. Allowed: darwin/linux/windows on arm64/amd64.`,
          code: 'UNSUPPORTED_PLATFORM',
        });
      }

      const downloadsDir = path.resolve(services.config.clientDownloadsDir);
      const filePath = path.resolve(downloadsDir, filename);
      if (!filePath.startsWith(downloadsDir + path.sep)) {
        return reply.code(400).send({
          error: 'Invalid download path',
          code: 'INVALID_PATH',
        });
      }

      const stat = await safeStatFile(filePath);
      if (!stat) {
        return reply.code(404).send({
          error: `Prebuilt binary '${filename}' is not installed on this server`,
          code: 'BINARY_NOT_FOUND',
        });
      }

      reply.header('Content-Disposition', `attachment; filename="${filename}"`);
      reply.header('Content-Length', String(stat.size));
      reply.header('Cache-Control', 'public, max-age=300');
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.type('application/octet-stream');
      return reply.send(fs.createReadStream(filePath));
    },
  );

  // 6b. Standalone Laptop Safety admin_settings.json download (authenticated admin; safety keys only)
  // Updates reuse PUT / PATCH /api/v1/ops/settings (strictly org_admin, records ops.settings_update audit event).
  app.get('/api/v1/setup/admin-settings.json', async (req, reply) => {
    const allowed = await enforceSetupAdminAccess(req, reply, services, ADMIN_SETTINGS_READ_ROLES);
    if (!allowed) return;

    const [opsSettings, rawLaptopSafetyPolicyJson] = await Promise.all([
      services.repo.getOpsSettings(),
      typeof services.repo.getRawLaptopSafetyPolicyJson === 'function'
        ? services.repo.getRawLaptopSafetyPolicyJson()
        : Promise.resolve(null),
    ]);
    const safetySettings = renderValidatedAdminSafetySettings(
      opsSettings,
      rawLaptopSafetyPolicyJson,
    );
    if (!safetySettings) {
      return reply.code(500).send({
        error: 'Stored laptop safety policy failed validation',
        code: 'INVALID_LAPTOP_SAFETY_POLICY',
      });
    }

    reply.header('Content-Disposition', 'attachment; filename="admin_settings.json"');
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.type('application/json; charset=utf-8');
    return `${JSON.stringify(safetySettings, null, 2)}\n`;
  });

  // 7. Turnkey MDM Bundle Generator (macOS Jamf / Windows Intune / Linux systemd)
  app.get<{
    Params: { os: string };
    Querystring: {
      mode?: string;
      buId?: string;
      teamId?: string;
      gcpProjectId?: string;
      gcpLocation?: string;
      wifProvider?: string;
      certPath?: string;
      keyPath?: string;
      caCertPath?: string;
      routeWebFetch?: string;
      includeSafety?: string;
      includeToolPolicies?: string;
    };
  }>('/api/v1/ops/mdm-bundle/:os', async (req, reply) => {
    const allowed = await enforceSetupAdminAccess(
      req,
      reply,
      services,
      MDM_BUNDLE_ROLES,
      'generate MDM bundles',
    );
    if (!allowed) return;

    const parsedOs = WorkstationOsSchema.safeParse(req.params.os.trim().toLowerCase());
    if (!parsedOs.success) {
      return reply.code(400).send({
        error: "OS must be 'macos', 'windows', or 'linux'",
        code: 'INVALID_OS',
      });
    }
    const os: WorkstationOs = parsedOs.data;

    const rawMode = (req.query.mode ?? 'extension_only').trim().toLowerCase();
    if (
      rawMode !== 'extension_only' &&
      rawMode !== 'extension_and_agent' &&
      rawMode !== 'mtls' &&
      rawMode !== 'broker' &&
      rawMode !== 'direct_paygo'
    ) {
      return reply.code(400).send({
        error:
          "Mode must be 'extension_only', 'extension_and_agent', 'broker', 'mtls', or 'direct_paygo'",
        code: 'INVALID_MODE',
      });
    }
    const mode: MdmBundleMode = rawMode;
    const rawIncludeToolPolicies = req.query.includeToolPolicies?.trim().toLowerCase();
    const includeToolPolicies = rawIncludeToolPolicies === 'true' || rawIncludeToolPolicies === '1';

    const isRelay = await isAuthenticatedBrokerRelay(req, services);
    reply.header('Cache-Control', 'private, no-store');
    reply.header('Vary', 'X-AGY-Broker-Relay');
    const [opsSettings, models, orgs, servedSet] = await Promise.all([
      services.repo.getOpsSettings(),
      services.repo.listModels(),
      services.repo.listOrganizations(),
      services.litellmClient.isRemote
        ? services.litellmClient.listServedModels().catch(() => null)
        : Promise.resolve(null),
    ]);

    const authUser = getAuthenticatedUser(req);
    let reqTeamId = req.query.teamId?.trim() || '';
    let reqBuId = req.query.buId?.trim() || '';

    // Enforce RBAC scope isolation for team_manager and bu_admin
    if (authUser?.role === 'team_manager') {
      reqTeamId = authUser.teamId;
      reqBuId = authUser.buId;
    } else if (authUser?.role === 'bu_admin') {
      if (reqBuId && reqBuId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only generate MDM bundles scoped to their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      reqBuId = authUser.buId;
    }

    const scopedTeam = reqTeamId ? await services.repo.getTeam(reqTeamId) : null;
    if (reqTeamId && !scopedTeam) {
      return reply.code(404).send({
        error: `Team '${reqTeamId}' not found`,
        code: 'TEAM_NOT_FOUND',
      });
    }
    if (authUser?.role === 'bu_admin' && scopedTeam && scopedTeam.buId !== authUser.buId) {
      return reply.code(403).send({
        error: 'BU admins can only scope MDM bundles to teams within their own business unit',
        code: 'FORBIDDEN_BU_SCOPE',
      });
    }

    const resolvedBuId = scopedTeam?.buId ?? reqBuId;
    const scopedBu = resolvedBuId ? await services.repo.getBusinessUnit(resolvedBuId) : null;
    if (reqBuId && !scopedBu) {
      return reply.code(404).send({
        error: `Business unit '${reqBuId}' not found`,
        code: 'BU_NOT_FOUND',
      });
    }
    const resolvedOrgId = scopedTeam?.orgId ?? scopedBu?.orgId ?? orgs[0]?.orgId ?? '';
    const [orgPolicy, buPolicy, teamPolicy] = await Promise.all([
      resolvedOrgId ? services.repo.getBudgetPolicy('org', resolvedOrgId) : Promise.resolve(null),
      scopedBu ? services.repo.getBudgetPolicy('bu', scopedBu.buId) : Promise.resolve(null),
      scopedTeam ? services.repo.getBudgetPolicy('team', scopedTeam.teamId) : Promise.resolve(null),
    ]);
    const effectiveAllowedMcpServers = includeToolPolicies
      ? computeEffectiveAllowedMcpServers([
          orgPolicy?.allowedMcpServers,
          buPolicy?.allowedMcpServers,
          teamPolicy?.allowedMcpServers,
        ])
      : null;
    const managedToolPolicies = includeToolPolicies
      ? buildMdmManagedToolPolicies(os, effectiveAllowedMcpServers)
      : undefined;

    if (mode === 'extension_only' || mode === 'extension_and_agent') {
      const endpoints = resolvePublicEndpoints(opsSettings, services.config, isRelay);
      let safeControlPlaneUrl: string;
      let safeBrokerUrl: string;
      let safeGatewayUrl: string;
      let safeSetupBaseUrl: string;
      try {
        safeControlPlaneUrl = sanitizeSafeUrl(endpoints.controlPlaneHost);
        safeBrokerUrl = sanitizeSafeUrl(endpoints.brokerPublicUrl);
        safeGatewayUrl = sanitizeSafeUrl(endpoints.gatewayPublicHost);
        safeSetupBaseUrl = sanitizeSafeUrl(endpoints.setupBaseUrl);
      } catch (err) {
        return reply.code(500).send({
          error: `Configured host URL failed safety validation: ${err instanceof Error ? err.message : String(err)}`,
          code: 'INVALID_HOST_URL',
        });
      }

      const trustedBrokerHosts: string[] = [];
      for (const candidateUrl of [
        safeBrokerUrl,
        safeControlPlaneUrl,
        safeGatewayUrl,
        safeSetupBaseUrl,
      ]) {
        const host = new URL(candidateUrl).hostname.toLowerCase().replace(/\.$/, '');
        if (host && !trustedBrokerHosts.includes(host)) {
          trustedBrokerHosts.push(host);
        }
      }

      const managedExtensionSettings = {
        'agyConnect.defaultPortalUrl': `${safeControlPlaneUrl}/me`,
        'agyConnect.defaultBrokerUrl': safeBrokerUrl,
        'agyConnect.defaultGatewayUrl': safeGatewayUrl,
        'agyConnect.trustedBrokerHosts': trustedBrokerHosts,
        'agyConnect.requirePinnedHost': true,
        'agyConnect.autoUpdate': 'notify',
      };
      const adminSettingsJson = `${JSON.stringify(managedExtensionSettings, null, 2)}\n`;

      const downloadsDir = path.resolve(services.config.clientDownloadsDir);
      const vsixResolved = await resolveVsixArtifactForRequest(downloadsDir);
      const vsixSha256 = vsixResolved.status === 'ok' ? vsixResolved.result.sha256 : null;
      const extensionVersion =
        vsixResolved.status === 'ok'
          ? (vsixResolved.result.extensionVersion ?? DEFAULT_CLIENT_LATEST_VERSION)
          : DEFAULT_CLIENT_LATEST_VERSION;
      const extensionPublisherId = resolveEffectiveExtensionPublisherId(
        opsSettings.extensionPublisherId,
        services.config,
      );

      const bundleParams = {
        adminSettingsJson,
        setupBaseUrl: safeSetupBaseUrl,
        vsixSha256,
        extensionPublisherId,
        extensionVersion,
      };
      const bundleCore =
        mode === 'extension_and_agent'
          ? renderExtensionAndAgentMdmBundle(os, bundleParams)
          : renderExtensionOnlyMdmBundle(os, bundleParams);
      const installScriptContent = managedToolPolicies
        ? bundleCore.installScriptContent +
          renderManagedToolPoliciesScriptSnippet(os, managedToolPolicies)
        : bundleCore.installScriptContent;
      const notes = managedToolPolicies
        ? [
            ...bundleCore.notes,
            'Includes optional managed baseline policy files for Claude Code and OpenAI Codex written to their system directories without modifying per-user configuration files.',
          ]
        : bundleCore.notes;

      const response: MdmBundleResponse & {
        userInstallScriptFilename?: string;
        userInstallScriptContent?: string;
      } = {
        ...bundleCore,
        installScriptContent,
        notes,
        ...(managedToolPolicies ? { managedToolPolicies } : {}),
        generatedAt: new Date().toISOString(),
      };
      await recordAdminAudit(services, req, {
        action: 'ops.mdm_bundle_download',
        targetType: 'mdm_bundle',
        targetId: `${os}:${mode}`,
        buId: resolvedBuId || null,
        summary: `Generated ${os} MDM bundle (${mode} mode)`,
        after: {
          os,
          mode,
          teamId: reqTeamId || null,
          buId: resolvedBuId || null,
          includeSafety: false,
          includeToolPolicies,
        },
      });
      return response;
    }

    const rawIncludeSafety = req.query.includeSafety?.trim().toLowerCase();
    const includeSafety =
      rawIncludeSafety === 'true' || rawIncludeSafety === '1'
        ? true
        : rawIncludeSafety === 'false' || rawIncludeSafety === '0'
          ? false
          : mode === 'broker' || mode === 'mtls';
    let safetySettings: AntigravityAdminSafetySettings | null = null;
    if (includeSafety) {
      const rawLaptopSafetyPolicyJson =
        typeof services.repo.getRawLaptopSafetyPolicyJson === 'function'
          ? await services.repo.getRawLaptopSafetyPolicyJson()
          : null;
      safetySettings = renderValidatedAdminSafetySettings(opsSettings, rawLaptopSafetyPolicyJson);
      if (!safetySettings) {
        return reply.code(500).send({
          error: 'Stored laptop safety policy failed validation',
          code: 'INVALID_LAPTOP_SAFETY_POLICY',
        });
      }
    }

    let adminSettingsObj: Record<string, unknown>;
    if (mode === 'direct_paygo') {
      const parsedPaygo = parseOrReply(DirectPaygoMdmQuerySchema, req.query ?? {}, reply);
      if (!parsedPaygo) return;
      const resolvedProject =
        parsedPaygo.gcpProjectId?.trim() || resolveDeploymentGcpProjectId(services);
      if (!resolvedProject) {
        return reply.code(400).send({
          error:
            'gcpProjectId is required for direct_paygo MDM bundles (Antigravity pins gcpProjectId, gcpLocation, and licenseType together).',
          code: 'MISSING_GCP_PROJECT_ID',
        });
      }
      const wifProvider = parsedPaygo.wifProvider?.trim() || '';
      adminSettingsObj = {
        gateway: { enabled: false },
        authControls: {
          disableConsumerLogin: true,
          ...(wifProvider ? { wifProvider } : {}),
          gcpProjectId: resolvedProject,
          gcpLocation: parsedPaygo.gcpLocation,
          licenseType: 'paygo',
        },
        ...(safetySettings ?? {}),
      };
    } else {
      const effectiveAllowed = computeEffectiveAllowedModelSet([
        orgPolicy?.allowedModelIds,
        buPolicy?.allowedModelIds,
        teamPolicy?.allowedModelIds,
      ]);

      const enabledModels = models.filter((m) => {
        const lifecycle = m.lifecycleStatus ?? 'active';
        let routeSyncStatus: ModelRouteSyncStatus;
        if (servedSet !== null) {
          const isServed =
            servedSet.has(m.modelId) || servedSet.has(resolveModelAlias(m.modelId));
          routeSyncStatus =
            lifecycle === 'draft' && !isServed
              ? 'draft_not_routed'
              : isServed
                ? m.litellmModelId
                  ? 'synced'
                  : 'config_yaml'
                : 'drift_missing_in_gateway';
        } else {
          routeSyncStatus = lifecycle === 'draft' ? 'draft_not_routed' : 'offline';
        }
        const candidate = { ...m, routeSyncStatus };
        if (scopedTeam) {
          return isModelVisibleToUser(candidate, {
            teamId: scopedTeam.teamId,
            allowedModelIds: effectiveAllowed,
            allowPilot: true,
          });
        }
        if (!isModelSelectableForRouting(candidate)) return false;
        if (
          effectiveAllowed !== null &&
          !effectiveAllowed.has(m.modelId) &&
          !effectiveAllowed.has(resolveModelAlias(m.modelId))
        ) {
          return false;
        }
        return true;
      });
      const defaultFlash =
        pickCheapestEconomyModel(enabledModels) ??
        enabledModels.find((m) => m.tier === 'flash') ??
        enabledModels[0];

      const flashTier = enabledModels.filter((m) => m.tier === 'flash').map((m) => m.modelId);
      const explicitFlashLite = enabledModels
        .filter((m) => m.tier === 'flash_lite')
        .map((m) => m.modelId);
      const flashLiteTier =
        explicitFlashLite.length > 0
          ? explicitFlashLite
          : defaultFlash
            ? [defaultFlash.modelId]
            : flashTier.slice(0, 1);
      const proTier = enabledModels
        .filter((m) => m.tier === 'pro' || m.tier === 'frontier')
        .map((m) => m.modelId);

      const modelList = enabledModels.map((m) => {
        const item: Record<string, unknown> = {
          modelId: m.modelId,
          displayName: m.displayName,
          provider: mapMdmProvider(m.provider),
        };
        if (m.tier !== 'flash_lite') {
          item.supportsThinking = true;
        }
        if (m.provider === 'anthropic') {
          item.supportsThoughtCirculation = true;
        }
        return item;
      });

      const routeWebFetchParam = req.query.routeWebFetch?.trim().toLowerCase();
      const explicitRouteWebFetch =
        routeWebFetchParam === 'true' ? true : routeWebFetchParam === 'false' ? false : undefined;
      const scopeHeader = scopedTeam
        ? `team:${scopedTeam.teamId}`
        : scopedBu
          ? `bu:${scopedBu.buId}`
          : null;

      let gatewayConfig: Record<string, unknown>;
      let resolvedCaCertPath = services.config.corpCaCertPath.trim();

      if (mode === 'mtls') {
        const mtlsQuery = parseOrReply(
          MtlsMdmQuerySchema,
          { ...req.query, os },
          reply,
        );
        if (!mtlsQuery) return;
        const defaults = MTLS_DEFAULT_PATHS[os];
        const certPath = mtlsQuery.certPath?.trim() || defaults.certPath;
        const keyPath = mtlsQuery.keyPath?.trim() || defaults.keyPath;
        const isDefaultLinuxCa = resolvedCaCertPath === '/etc/antigravity/corp-ca.pem';
        resolvedCaCertPath =
          mtlsQuery.caCertPath !== undefined
            ? mtlsQuery.caCertPath.trim()
            : !resolvedCaCertPath
              ? ''
              : isDefaultLinuxCa && os !== 'linux'
                ? defaults.caCertPath
                : resolvedCaCertPath;

        gatewayConfig = {
          enabled: true,
          url: opsSettings.gatewayPublicHost,
          wireProtocol: 'genai',
          apiKey: 'mtls-workstation-managed',
          clientCertPath: certPath,
          clientKeyPath: keyPath,
          routeWebFetch: explicitRouteWebFetch ?? true,
          customHeaders: {
            'X-Enterprise-Deployment': 'mtls-workstation-cert',
            ...(scopeHeader ? { 'X-Enterprise-Scope': scopeHeader } : {}),
          },
        };
      } else {
        resolvedCaCertPath = '';
        // IMPORTANT: Intentionally omit `gateway.customHeaders` in broker mode!
        // Antigravity merges system admin_settings.json over user-level ~/.gemini/config/config.json
        // at the `gateway.customHeaders` map level; defining `customHeaders` here would clobber the
        // per-user `X-AGY-Local-Secret` written by `agy-connect` / the VS Code extension and break
        // local loopback DPoP proxy authentication (HTTP 401/403).
        gatewayConfig = {
          enabled: true,
          url: 'http://127.0.0.1:8787',
          wireProtocol: 'genai',
          apiKey: 'local-broker-managed',
          routeWebFetch: explicitRouteWebFetch ?? false,
        };
      }

      adminSettingsObj = {
        ...(resolvedCaCertPath ? { caCertPath: resolvedCaCertPath } : {}),
        gateway: gatewayConfig,
        models: {
          defaultModelId:
            defaultFlash?.modelId ??
            opsSettings.defaultDowngradeModelId ??
            '',
          list: modelList,
          tiers: {
            flashLite: flashLiteTier,
            flash: flashTier,
            pro: proTier,
          },
        },
        authControls: {
          disableConsumerLogin: true,
        },
        ...(safetySettings ?? {}),
      };
    }

    const adminSettingsJson = `${JSON.stringify(adminSettingsObj, null, 2)}\n`;
    const endpoints = resolvePublicEndpoints(opsSettings, services.config, isRelay);
    let safeBrokerUrl: string;
    let safeGatewayUrl: string;
    let safeSetupBaseUrl: string;
    try {
      safeBrokerUrl = sanitizeSafeUrl(endpoints.brokerPublicUrl);
      safeGatewayUrl = sanitizeSafeUrl(endpoints.gatewayPublicHost);
      safeSetupBaseUrl = sanitizeSafeUrl(endpoints.setupBaseUrl);
    } catch (err) {
      return reply.code(500).send({
        error: `Configured host URL failed safety validation: ${err instanceof Error ? err.message : String(err)}`,
        code: 'INVALID_HOST_URL',
      });
    }

    const bundleCore =
      os === 'macos'
        ? renderMacosMdmBundle({
            mode,
            adminSettingsJson,
            brokerUrl: safeBrokerUrl,
            gatewayUrl: safeGatewayUrl,
            setupBaseUrl: safeSetupBaseUrl,
          })
        : os === 'windows'
          ? renderWindowsMdmBundle({
              mode,
              adminSettingsJson,
              brokerUrl: safeBrokerUrl,
              gatewayUrl: safeGatewayUrl,
              setupBaseUrl: safeSetupBaseUrl,
              clientLatestVersion: services.config.clientLatestVersion || CLIENT_LATEST_VERSION,
            })
          : renderLinuxMdmBundle({
              mode,
              adminSettingsJson,
              brokerUrl: safeBrokerUrl,
              gatewayUrl: safeGatewayUrl,
              setupBaseUrl: safeSetupBaseUrl,
            });

    const notes = managedToolPolicies
      ? [
          ...bundleCore.notes,
          'Optional managed tool policy files (managed-settings.json and requirements.toml) are returned in managedToolPolicies; deploy them to their targetPath locations separately or switch to extension_only or extension_and_agent mode to write them automatically from the install script.',
        ]
      : bundleCore.notes;

    const response: MdmBundleResponse = {
      ...bundleCore,
      notes,
      ...(managedToolPolicies ? { managedToolPolicies } : {}),
      generatedAt: new Date().toISOString(),
    };
    await recordAdminAudit(services, req, {
      action: 'ops.mdm_bundle_download',
      targetType: 'mdm_bundle',
      targetId: `${os}:${mode}`,
      buId: resolvedBuId || null,
      summary: `Generated ${os} MDM bundle (${mode} mode)`,
      after: {
        os,
        mode,
        teamId: reqTeamId || null,
        buId: resolvedBuId || null,
        includeSafety,
        includeToolPolicies,
      },
    });
    return response;
  });
}
