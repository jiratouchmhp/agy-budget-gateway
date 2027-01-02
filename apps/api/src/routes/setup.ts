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
  getCachedStampedVsix,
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

/**
 * Builds a PowerShell 5.1+ snippet that merges a base64-encoded JSON object into
 * `$TargetFile` at the top level, preserving unrelated existing keys such as `proxy`,
 * `featureControls`, or `caCertPath`. Fails closed without touching `$TargetFile` if
 * the existing file is invalid JSON.
 */
export function renderWindowsAdminSettingsMergeSnippet(adminSettingsJsonB64: string): string {
  assertValidAdminSettingsBase64(adminSettingsJsonB64);
  return `if (-not (Test-Path -LiteralPath $TargetDir)) {
    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
}
& icacls $TargetDir /inheritance:r /grant:r 'SYSTEM:(OI)(CI)(F)' 'Administrators:(OI)(CI)(F)' 'Users:(OI)(CI)(RX)' | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "Failed to set ACLs on $TargetDir (icacls exit code $LASTEXITCODE)"
}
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
    & icacls $TempMerged /inheritance:r /grant:r 'SYSTEM:(F)' 'Administrators:(F)' 'Users:(R)' | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to set ACLs on $TempMerged (icacls exit code $LASTEXITCODE)"
    }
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
  opsSettings: Parameters<typeof resolvePublicEndpoints>[0],
  services: Pick<AppServices, 'config' | 'repo'>,
  isRelay: boolean,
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
  const defaults = resolveVsixRuntimeDefaults(opsSettings, services.config, isRelay);
  // Everybody gets the same file, so it names a company only when there is just one.
  const companies = (await services.repo.listOrganizations()).filter((org) => org.active);
  const organizationName = companies.length === 1 ? companies[0].name : null;
  const result = await getCachedStampedVsix(
    filePath,
    stat,
    defaults && { ...defaults, organizationName },
  );
  return { status: 'ok', result };
}

/**
 * Returns the semantic client version this server currently hands out (the hosted
 * VSIX extension version when present, otherwise `clientLatestVersion`).
 */
export async function resolveServedClientVersion(
  services: Pick<AppServices, 'config' | 'repo'>,
  opsSettings?: Parameters<typeof resolvePublicEndpoints>[0],
  isRelay = false,
): Promise<string> {
  const configured = (services.config.clientLatestVersion || DEFAULT_CLIENT_LATEST_VERSION)
    .trim()
    .replace(/^v/i, '');
  const downloadsDir = path.resolve(services.config.clientDownloadsDir);
  const settings = opsSettings ?? (await services.repo.getOpsSettings());
  const vsixResolved = await resolveVsixArtifactForRequest(downloadsDir, settings, services, isRelay);
  if (vsixResolved.status === 'ok' && vsixResolved.result.extensionVersion) {
    const extVer = vsixResolved.result.extensionVersion.trim().replace(/^v/i, '');
    if (extVer) return extVer;
  }
  return configured || DEFAULT_CLIENT_LATEST_VERSION;
}

function replaceVsixChecksumInText(
  content: string,
  vsixSha256: string,
  appendIfMissing: boolean,
): string {
  const rawLines = content.split(/\r?\n/);
  const hasTrailingEmpty = rawLines.length > 0 && rawLines[rawLines.length - 1] === '';
  const bodyLines = hasTrailingEmpty ? rawLines.slice(0, -1) : rawLines;

  let replaced = false;
  const updatedLines = bodyLines.map((line) => {
    const match = /^([0-9a-fA-F]{64})(\s+\*?)(.+)$/.exec(line.trim());
    if (match && match[3].trim() === VSIX_FILENAME) {
      replaced = true;
      return `${vsixSha256}${match[2]}${VSIX_FILENAME}`;
    }
    return line;
  });

  if (!replaced && appendIfMissing) {
    updatedLines.push(`${vsixSha256}  ${VSIX_FILENAME}`);
  }
  return `${updatedLines.join('\n')}\n`;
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

function renderInstallSh(params: {
  controlPlaneUrl: string;
  gatewayUrl: string;
  brokerUrl: string;
  setupBaseUrl: string;
  bootstrapCode: string;
}): string {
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
curl -fsSL "\${SETUP_BASE_URL}/binary/\${OS_NAME}/\${ARCH_NAME}" -o "\${TMP_DIR}/\${BIN_FILENAME}"
curl -fsSL "\${SETUP_BASE_URL}/checksums.txt" -o "\${TMP_DIR}/checksums.txt"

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
if [ -n "\${BOOTSTRAP_CODE}" ]; then
  "\${INSTALL_PATH}" login \\
    --control-plane "\${CONTROL_PLANE_URL}" \\
    --broker-url "\${BROKER_URL}" \\
    --gateway-url "\${GATEWAY_URL}" \\
    --code "\${BOOTSTRAP_CODE}"
else
  "\${INSTALL_PATH}" login \\
    --control-plane "\${CONTROL_PLANE_URL}" \\
    --broker-url "\${BROKER_URL}" \\
    --gateway-url "\${GATEWAY_URL}"
fi
`;
}

function renderInstallPs1(params: {
  controlPlaneUrl: string;
  gatewayUrl: string;
  brokerUrl: string;
  setupBaseUrl: string;
  bootstrapCode: string;
}): string {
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
mkdir -p "\${TARGET_DIR}/certs" /etc/profile.d
chmod 0755 "\${TARGET_DIR}/certs"

# Configure system-wide OTLP/HTTP tool telemetry (metadata only — zero prompts/code/args)
cat <<'OTELEOF' > "\${TMP_DIR}/antigravity-otel.sh"
# Antigravity Native Client OTLP/HTTP Telemetry (metadata only — zero prompts/code/args)
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT='${params.gatewayUrl}/agy-otel'
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'
OTELEOF
install -o root -g wheel -m 0644 "\${TMP_DIR}/antigravity-otel.sh" /etc/profile.d/antigravity-otel.sh

# Propagate OTLP env vars to active GUI console user session (non-fatal on headless/loginwindow installs)
CONSOLE_USER="$(stat -f%Su /dev/console 2>/dev/null || true)"
if [ -n "\${CONSOLE_USER}" ] && [ "\${CONSOLE_USER}" != "root" ] && [ "\${CONSOLE_USER}" != "loginwindow" ]; then
  CONSOLE_UID="$(id -u "\${CONSOLE_USER}" 2>/dev/null || true)"
  if [ -n "\${CONSOLE_UID}" ] && launchctl print "gui/\${CONSOLE_UID}" >/dev/null 2>&1; then
    launchctl asuser "\${CONSOLE_UID}" launchctl setenv ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT '${params.gatewayUrl}/agy-otel' >/dev/null 2>&1 || true
    launchctl asuser "\${CONSOLE_UID}" launchctl setenv ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL 'http/protobuf' >/dev/null 2>&1 || true
  fi
fi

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
curl -fsSL "${params.setupBaseUrl}/binary/darwin/\${ARCH_NAME}" -o "\${TMP_DIR}/\${BIN_FILENAME}"
curl -fsSL "${params.setupBaseUrl}/checksums.txt" -o "\${TMP_DIR}/checksums.txt"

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

mkdir -p /usr/local/bin /Library/LaunchAgents /etc/profile.d
install -o root -g wheel -m 0755 "\${TMP_DIR}/\${BIN_FILENAME}" /usr/local/bin/agy-connect
PLIST_PATH="/Library/LaunchAgents/com.antigravity.connect.plist"
printf '%s' '${plistB64}' | base64 -D > "\${TMP_DIR}/com.antigravity.connect.plist"
install -o root -g wheel -m 0644 "\${TMP_DIR}/com.antigravity.connect.plist" "\${PLIST_PATH}"

# Configure system-wide OTLP/HTTP tool telemetry via local DPoP broker (metadata only)
cat <<'OTELEOF' > "\${TMP_DIR}/antigravity-otel.sh"
# Antigravity Native Client OTLP/HTTP Telemetry (metadata only — zero prompts/code/args)
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT='http://127.0.0.1:8787/agy-otel'
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'
OTELEOF
install -o root -g wheel -m 0644 "\${TMP_DIR}/antigravity-otel.sh" /etc/profile.d/antigravity-otel.sh

# Bootstrap & kickstart LaunchAgent for the active console user (non-fatal on headless/loginwindow installs)
CONSOLE_USER="$(stat -f%Su /dev/console 2>/dev/null || true)"
if [ -n "\${CONSOLE_USER}" ] && [ "\${CONSOLE_USER}" != "root" ] && [ "\${CONSOLE_USER}" != "loginwindow" ]; then
  CONSOLE_UID="$(id -u "\${CONSOLE_USER}" 2>/dev/null || true)"
  if [ -n "\${CONSOLE_UID}" ] && launchctl print "gui/\${CONSOLE_UID}" >/dev/null 2>&1; then
    launchctl asuser "\${CONSOLE_UID}" launchctl setenv ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT 'http://127.0.0.1:8787/agy-otel' >/dev/null 2>&1 || true
    launchctl asuser "\${CONSOLE_UID}" launchctl setenv ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL 'http/protobuf' >/dev/null 2>&1 || true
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
New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null

${renderWindowsAdminSettingsMergeSnippet(adminJsonB64)}
${
  params.mode === 'mtls'
    ? `
$CertDir = Join-Path $TargetDir 'certs'
New-Item -ItemType Directory -Path $CertDir -Force | Out-Null
& icacls $CertDir /inheritance:r /grant:r 'SYSTEM:(F)' 'Administrators:(F)' 'Users:(RX)' | Out-Null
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

    Get-Process -Name 'agy-connect' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Path $InstallBinDir -Force | Out-Null
    Copy-Item -LiteralPath $TempBin -Destination $BinPath -Force
    & icacls $BinPath /inheritance:r /grant:r 'SYSTEM:(F)' 'Administrators:(F)' 'Users:(RX)' | Out-Null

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

    # Register AtLogon Scheduled Task running under each logged-in user (Users group) so DPAPI credentials stay per-user
    try {
        $Action    = New-ScheduledTaskAction -Execute $BinPath -Argument 'serve --port 8787'
        $Trigger   = New-ScheduledTaskTrigger -AtLogOn
        $Principal = New-ScheduledTaskPrincipal -GroupId 'BUILTIN\\Users' -RunLevel Limited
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
$StateObj  = [ordered]@{
    version     = '${safeClientVersion}'
    mode        = '${params.mode}'
    gatewayUrl  = '${params.gatewayUrl}'
    port        = 8787
    installedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
}
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($StatePath, (($StateObj | ConvertTo-Json -Depth 5) + "\`n"), $Utf8NoBom)
& icacls $StatePath /inheritance:r /grant:r 'SYSTEM:(F)' 'Administrators:(F)' 'Users:(R)' | Out-Null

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
curl -fsSL "${params.setupBaseUrl}/binary/linux/\${ARCH_NAME}" -o "\${TMP_DIR}/\${BIN_FILENAME}"
curl -fsSL "${params.setupBaseUrl}/checksums.txt" -o "\${TMP_DIR}/checksums.txt"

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

function renderExtensionOnlyMdmBundle(
  os: WorkstationOs,
  params: {
    adminSettingsJson: string;
    setupBaseUrl: string;
    vsixSha256: string | null;
    extensionPublisherId: string;
    extensionVersion: string;
  },
): Omit<MdmBundleResponse, 'generatedAt'> {
  const adminJsonB64 = Buffer.from(params.adminSettingsJson, 'utf8').toString('base64');
  const safeExpectedSha =
    params.vsixSha256 && /^[a-f0-9]{64}$/i.test(params.vsixSha256)
      ? params.vsixSha256.toLowerCase()
      : '';
  const safePublisherId = params.extensionPublisherId.replace(/[^a-zA-Z0-9._-]/g, '');
  const safeVersion =
    params.extensionVersion.replace(/[^a-zA-Z0-9._+-]/g, '') || DEFAULT_CLIENT_LATEST_VERSION;

  if (os === 'macos') {
    const policyPath = '/Library/Application Support/Antigravity/managed_extension_settings.json';
    const installScriptContent = `#!/usr/bin/env bash
# Jamf Pro Postinstall Script — ${EXTENSION_DISPLAY_NAME} IDE Extension (extension_only, macOS)
# Bash 3.2 portable. Verifies live stamped SHA-256, installs .vsix into installed editors,
# and writes minimal pinned-host managed policy JSON (zero extra background daemon).
set -euo pipefail

SETUP_BASE_URL='${params.setupBaseUrl}'
EXPECTED_SHA='${safeExpectedSha}'
POLICY_DIR="/Library/Application Support/Antigravity"
POLICY_FILE="${policyPath}"
TMP_DIR="$(mktemp -d /tmp/agy-ext-mdm.XXXXXX)"
chmod 0755 "\${TMP_DIR}"
trap 'rm -rf "\${TMP_DIR}"' EXIT

VSIX_PATH="\${TMP_DIR}/agy-connect.vsix"
echo "==> Downloading pre-configured agy-connect.vsix (v${safeVersion})..."
curl -fsSL "\${SETUP_BASE_URL}/extension.vsix" -o "\${VSIX_PATH}"

if [ -z "\${EXPECTED_SHA}" ]; then
  curl -fsSL "\${SETUP_BASE_URL}/checksums.txt" -o "\${TMP_DIR}/checksums.txt"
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
INSTALLED_COUNT=0

run_install_ext() {
  local cli_bin="$1"
  if [ -n "\${CONSOLE_USER}" ] && [ "\${CONSOLE_USER}" != "root" ] && [ "\${CONSOLE_USER}" != "loginwindow" ] && [ "$(id -u)" = "0" ]; then
    CONSOLE_UID="$(id -u "\${CONSOLE_USER}")"
    launchctl asuser "\${CONSOLE_UID}" sudo -H -u "\${CONSOLE_USER}" -- "$cli_bin" --install-extension "\${VSIX_PATH}" --force && INSTALLED_COUNT=$((INSTALLED_COUNT + 1)) || true
  else
    "\${cli_bin}" --install-extension "\${VSIX_PATH}" --force && INSTALLED_COUNT=$((INSTALLED_COUNT + 1)) || true
  fi
}

chmod 0644 "\${VSIX_PATH}"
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

if [ "\${INSTALLED_COUNT}" -eq 0 ]; then
  echo "[WARN] No Antigravity or VS Code editors were updated. Install an editor or install the extension manually." >&2
fi
echo "[OK] Deployed pinned extension policy to \${POLICY_FILE} (editors updated: \${INSTALLED_COUNT})"
`;

    const detectScript = `#!/usr/bin/env bash
# Jamf Extension Attribute / Compliance Check — ${EXTENSION_DISPLAY_NAME} Extension (extension_only)
set -euo pipefail
POLICY_FILE="${policyPath}"
if [ -f "\${POLICY_FILE}" ] && grep -q '"agyConnect.requirePinnedHost": true' "\${POLICY_FILE}"; then
  echo "<result>Installed:extension_only:${safePublisherId}</result>"
else
  echo "<result>Missing</result>"
fi
`;

    return {
      os: 'macos',
      mode: 'extension_only',
      adminSettingsJson: params.adminSettingsJson,
      installScriptFilename: 'jamf_install_antigravity_extension.sh',
      installScriptContent,
      detectOrServiceFilename: 'jamf_detect_antigravity_extension.sh',
      detectOrServiceContent: detectScript,
      notes: [
        `Extension-only fleet push: installs the pre-configured ${EXTENSION_DISPLAY_NAME} (.vsix) directly into Antigravity IDE / VS Code with zero background daemon or OS installer notarization.`,
        'Verifies the downloaded .vsix against its exact stamped SHA-256 checksum via `shasum -a 256` before calling `--install-extension` (failing closed on mismatch).',
        'Writes minimal host-pinning JSON (`agyConnect.requirePinnedHost: true`, `agyConnect.autoUpdate: "auto"`) to /Library/Application Support/Antigravity/managed_extension_settings.json so future updates apply automatically inside the IDE.',
        'Leaves each developer\'s Antigravity and VS Code settings.json untouched. Replace any rollout kit downloaded before 1 January 2027.',
      ],
    };
  }

  if (os === 'windows') {
    const policyPath = 'C:\\ProgramData\\Antigravity\\managed_extension_settings.json';
    const installScriptContent = `# Microsoft Intune Win32 Install Script — ${EXTENSION_DISPLAY_NAME} IDE Extension (extension_only, Windows)
# Verifies live stamped SHA-256, installs .vsix via antigravity/code CLI, and writes pinned-host policy JSON (zero extra daemon).
$ErrorActionPreference = 'Stop'

$SetupBaseUrl = '${params.setupBaseUrl}'
$ExpectedHash = '${safeExpectedSha}'
$PolicyDir    = 'C:\\ProgramData\\Antigravity'
$PolicyFile   = '${policyPath}'
$TempDir      = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-ext-mdm-" + [System.Guid]::NewGuid().ToString('N'))

New-Item -ItemType Directory -Path $TempDir -Force | Out-Null
try {
    $VsixPath = Join-Path $TempDir 'agy-connect.vsix'
    Write-Host "==> Downloading pre-configured agy-connect.vsix (v${safeVersion})..."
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

    if (-not (Test-Path -LiteralPath $PolicyDir)) {
        New-Item -ItemType Directory -Path $PolicyDir -Force | Out-Null
    }
    & icacls $PolicyDir /inheritance:r /grant:r 'SYSTEM:(OI)(CI)(F)' 'Administrators:(OI)(CI)(F)' 'Users:(OI)(CI)(RX)' | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to set ACLs on $PolicyDir (icacls exit code $LASTEXITCODE)"
    }
    $JsonBytes = [System.Convert]::FromBase64String('${adminJsonB64}')
    $TempPolicy = Join-Path $PolicyDir ((Split-Path -Leaf $PolicyFile) + '.tmp.' + [System.Guid]::NewGuid().ToString('N'))
    try {
        [System.IO.File]::WriteAllBytes($TempPolicy, $JsonBytes)
        & icacls $TempPolicy /inheritance:r /grant:r 'SYSTEM:(F)' 'Administrators:(F)' 'Users:(R)' | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to set ACLs on $TempPolicy (icacls exit code $LASTEXITCODE)"
        }
        Move-Item -LiteralPath $TempPolicy -Destination $PolicyFile -Force
    } finally {
        if (Test-Path -LiteralPath $TempPolicy) {
            Remove-Item -LiteralPath $TempPolicy -Force -ErrorAction SilentlyContinue
        }
    }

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

    $InstalledCount = 0
    foreach ($bin in ($EditorBins | Select-Object -Unique)) {
        Write-Host "==> Installing extension via $bin..."
        try {
            & $bin --install-extension $VsixPath --force
            if ($LASTEXITCODE -eq 0) { $InstalledCount += 1 }
        } catch {
            Write-Warning "Failed installing extension via $bin ($($_.Exception.Message))"
        }
    }

    Write-Host "[OK] Deployed pinned extension policy to $PolicyFile (editors updated: $InstalledCount)"
}
finally {
    Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}
`;

    const detectScript = `# Microsoft Intune Win32 Detection Script — ${EXTENSION_DISPLAY_NAME} Extension (extension_only)
$ErrorActionPreference = 'Stop'
$PolicyFile = '${policyPath}'
try {
    if (-not (Test-Path -LiteralPath $PolicyFile)) { exit 1 }
    $policy = (Get-Content -LiteralPath $PolicyFile -Raw -Encoding UTF8) | ConvertFrom-Json
    if ($null -eq $policy) { exit 1 }
    if ($policy.'agyConnect.requirePinnedHost' -ne $true) { exit 1 }
    if ($null -eq $policy.'agyConnect.trustedBrokerHosts' -or $policy.'agyConnect.trustedBrokerHosts'.Count -lt 1) { exit 1 }
    Write-Output "Detected: $PolicyFile (mode=extension_only, extension=${safePublisherId})"
    exit 0
} catch {
    exit 1
}
`;

    return {
      os: 'windows',
      mode: 'extension_only',
      adminSettingsJson: params.adminSettingsJson,
      installScriptFilename: 'intune_install_antigravity_extension.ps1',
      installScriptContent,
      detectOrServiceFilename: 'intune_detect_antigravity_extension.ps1',
      detectOrServiceContent: detectScript,
      notes: [
        `Extension-only Intune deployment: installs the pre-configured ${EXTENSION_DISPLAY_NAME} (.vsix) directly into Antigravity IDE / VS Code with zero extra daemon or background service.`,
        'Verifies the downloaded .vsix against its exact stamped SHA-256 checksum via `Get-FileHash -Algorithm SHA256` before calling `--install-extension` (failing closed on mismatch).',
        'Writes C:\\ProgramData\\Antigravity\\managed_extension_settings.json with strict NTFS ACLs (SYSTEM:F, Administrators:F, Users:R) pinning `agyConnect.requirePinnedHost: true` and `agyConnect.autoUpdate: "auto"`.',
        'Leaves each developer\'s Antigravity and VS Code settings.json untouched. Replace any rollout kit downloaded before 1 January 2027.',
      ],
    };
  }

  // Linux (Ansible / Bash)
  const policyPath = '/etc/antigravity/managed_extension_settings.json';
  const installScriptContent = `#!/usr/bin/env bash
# Linux Ansible / Fleet Install Script — ${EXTENSION_DISPLAY_NAME} IDE Extension (extension_only)
# Bash 3.2 portable. Verifies live stamped SHA-256, installs .vsix into installed editors,
# and writes minimal pinned-host managed policy JSON (zero extra background daemon).
set -euo pipefail

SETUP_BASE_URL='${params.setupBaseUrl}'
EXPECTED_SHA='${safeExpectedSha}'
POLICY_DIR="/etc/antigravity"
POLICY_FILE="${policyPath}"
TMP_DIR="$(mktemp -d /tmp/agy-ext-mdm.XXXXXX)"
chmod 0755 "\${TMP_DIR}"
trap 'rm -rf "\${TMP_DIR}"' EXIT

VSIX_PATH="\${TMP_DIR}/agy-connect.vsix"
echo "==> Downloading pre-configured agy-connect.vsix (v${safeVersion})..."
curl -fsSL "\${SETUP_BASE_URL}/extension.vsix" -o "\${VSIX_PATH}"

if [ -z "\${EXPECTED_SHA}" ]; then
  curl -fsSL "\${SETUP_BASE_URL}/checksums.txt" -o "\${TMP_DIR}/checksums.txt"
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
INSTALLED_COUNT=0
chmod 0644 "\${VSIX_PATH}"

for cli_name in antigravity code; do
  if command -v "\${cli_name}" >/dev/null 2>&1; then
    CLI_BIN="$(command -v "\${cli_name}")"
    echo "==> Installing extension via \${CLI_BIN}..."
    if [ -n "\${TARGET_USER}" ] && [ "\${TARGET_USER}" != "root" ] && [ "$(id -u)" = "0" ]; then
      if command -v runuser >/dev/null 2>&1; then
        runuser -u "\${TARGET_USER}" -- "\${CLI_BIN}" --install-extension "\${VSIX_PATH}" --force && INSTALLED_COUNT=$((INSTALLED_COUNT + 1)) || true
      elif command -v sudo >/dev/null 2>&1; then
        sudo -H -u "\${TARGET_USER}" -- "\${CLI_BIN}" --install-extension "\${VSIX_PATH}" --force && INSTALLED_COUNT=$((INSTALLED_COUNT + 1)) || true
      else
        su -s /bin/sh -c 'exec "$1" --install-extension "$2" --force' - "\${TARGET_USER}" -- _ "\${CLI_BIN}" "\${VSIX_PATH}" && INSTALLED_COUNT=$((INSTALLED_COUNT + 1)) || true
      fi
    else
      "\${CLI_BIN}" --install-extension "\${VSIX_PATH}" --force && INSTALLED_COUNT=$((INSTALLED_COUNT + 1)) || true
    fi
  fi
done

if [ "\${INSTALLED_COUNT}" -eq 0 ]; then
  echo "[WARN] No Antigravity or VS Code editors were updated. Install an editor or install the extension manually." >&2
fi
echo "[OK] Deployed pinned extension policy to \${POLICY_FILE} (editors updated: \${INSTALLED_COUNT})"
`;

  const verifyScript = `#!/usr/bin/env bash
# Linux Compliance Verification Script — ${EXTENSION_DISPLAY_NAME} Extension (extension_only)
set -euo pipefail
test -f "${policyPath}"
grep -q '"agyConnect.requirePinnedHost": true' "${policyPath}"
echo "OK: ${policyPath} present (mode=extension_only, extension=${safePublisherId})"
`;

  return {
    os: 'linux',
    mode: 'extension_only',
    adminSettingsJson: params.adminSettingsJson,
    installScriptFilename: 'install_antigravity_extension_linux.sh',
    installScriptContent,
    detectOrServiceFilename: 'verify_antigravity_extension_linux.sh',
    detectOrServiceContent: verifyScript,
    notes: [
      `Extension-only Ansible/Bash rollout: installs the pre-configured ${EXTENSION_DISPLAY_NAME} (.vsix) directly into Antigravity IDE / VS Code with zero background daemon or system service.`,
      'Verifies the downloaded .vsix against its exact stamped SHA-256 checksum via `sha256sum` before calling `--install-extension` (failing closed on mismatch).',
      'Deploys /etc/antigravity/managed_extension_settings.json (root:root 0644) pinning `agyConnect.requirePinnedHost: true` and `agyConnect.autoUpdate: "auto"`.',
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
): Omit<MdmBundleResponse, 'generatedAt'> {
  const base = renderExtensionOnlyMdmBundle(os, params);
  const safePublisherId = params.extensionPublisherId.replace(/[^a-zA-Z0-9._-]/g, '');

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
curl -fsSL "\${SETUP_BASE_URL}/binary/darwin/\${ARCH_NAME}" -o "\${BIN_TMP}"
if [ ! -f "\${TMP_DIR}/checksums.txt" ]; then
  curl -fsSL "\${SETUP_BASE_URL}/checksums.txt" -o "\${TMP_DIR}/checksums.txt"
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

# Background service setup runs when the user completes agy-connect login.
echo "[INFO] Background service setup runs when the user completes agy-connect login."
`;

    const detectScript = `#!/usr/bin/env bash
# Jamf Extension Attribute / Compliance Check - ${EXTENSION_DISPLAY_NAME} Extension and Agent (extension_and_agent)
set -euo pipefail
POLICY_FILE="${policyPath}"
BIN_FILE="${binPath}"
if [ -f "\${POLICY_FILE}" ] && grep -q '"agyConnect.requirePinnedHost": true' "\${POLICY_FILE}" && [ -x "\${BIN_FILE}" ]; then
  echo "<result>Installed:extension_and_agent:${safePublisherId}</result>"
else
  echo "<result>Missing</result>"
fi
`;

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
        `Installs both the pre-configured ${EXTENSION_DISPLAY_NAME} extension (.vsix) and the standalone agy-connect terminal agent binary to ${binPath}.`,
        'Verifies both agy-connect.vsix and agy-connect-darwin-<arch> against SHA-256 checksums before installing (failing closed on mismatch).',
        'Writes pinned-host policy JSON to /Library/Application Support/Antigravity/managed_extension_settings.json and leaves each developer\'s Antigravity and VS Code settings.json untouched.',
        'Background service setup runs when the user completes agy-connect login.',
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

    Get-Process -Name 'agy-connect' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Path $InstallBinDir -Force | Out-Null
    Copy-Item -LiteralPath $TempBin -Destination $BinPath -Force
    & icacls $BinPath /inheritance:r /grant:r 'SYSTEM:(F)' 'Administrators:(F)' 'Users:(RX)' | Out-Null

    # Add C:\\Program Files\\Antigravity to Machine PATH so all interactive users can run agy-connect.exe
    $MachinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $PathParts = if ([string]::IsNullOrWhiteSpace($MachinePath)) { @() } else { $MachinePath.Split(';') }
    if ($PathParts -notcontains $InstallBinDir) {
        $UpdatedPath = if ([string]::IsNullOrWhiteSpace($MachinePath)) { $InstallBinDir } else { "$MachinePath;$InstallBinDir" }
        [Environment]::SetEnvironmentVariable('Path', $UpdatedPath, 'Machine')
    }

    Write-Host "[OK] Verified SHA-256 and installed $BinPath"
    # Background service setup runs when the user completes agy-connect login.
    Write-Host "[INFO] Background service setup runs when the user completes agy-connect login."
}
finally {
    Remove-Item -LiteralPath $AgentTempDir -Recurse -Force -ErrorAction SilentlyContinue
}
`;

    const detectScript = `# Microsoft Intune Win32 Detection Script - ${EXTENSION_DISPLAY_NAME} Extension and Agent (extension_and_agent)
$ErrorActionPreference = 'Stop'
$PolicyFile = '${policyPath}'
$BinFile    = '${binPath}'
try {
    if (-not (Test-Path -LiteralPath $PolicyFile)) { exit 1 }
    if (-not (Test-Path -LiteralPath $BinFile)) { exit 1 }
    $policy = (Get-Content -LiteralPath $PolicyFile -Raw -Encoding UTF8) | ConvertFrom-Json
    if ($null -eq $policy) { exit 1 }
    if ($policy.'agyConnect.requirePinnedHost' -ne $true) { exit 1 }
    if ($null -eq $policy.'agyConnect.trustedBrokerHosts' -or $policy.'agyConnect.trustedBrokerHosts'.Count -lt 1) { exit 1 }
    Write-Output "Installed:extension_and_agent:${safePublisherId}"
    exit 0
} catch {
    exit 1
}
`;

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
      notes: [
        `Installs both the pre-configured ${EXTENSION_DISPLAY_NAME} extension (.vsix) and the standalone agy-connect.exe terminal agent binary to ${binPath}.`,
        'Verifies both agy-connect.vsix and agy-connect-windows-<arch>.exe via Get-FileHash -Algorithm SHA256 against checksums.txt before installing (failing closed on mismatch).',
        'Writes C:\\ProgramData\\Antigravity\\managed_extension_settings.json with strict NTFS ACLs (SYSTEM:F, Administrators:F, Users:R) and leaves each developer\'s Antigravity and VS Code settings.json untouched.',
        'Background service setup runs when the user completes agy-connect login in their own session so credentials stay isolated per user.',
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
curl -fsSL "\${SETUP_BASE_URL}/binary/linux/\${ARCH_NAME}" -o "\${BIN_TMP}"
if [ ! -f "\${TMP_DIR}/checksums.txt" ]; then
  curl -fsSL "\${SETUP_BASE_URL}/checksums.txt" -o "\${TMP_DIR}/checksums.txt"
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
# Background service setup runs when the user completes agy-connect login.
echo "[INFO] Background service setup runs when the user completes agy-connect login."
`;

  const verifyScript = `#!/usr/bin/env bash
# Linux Compliance Verification Script - ${EXTENSION_DISPLAY_NAME} Extension and Agent (extension_and_agent)
set -euo pipefail
test -f "${policyPath}"
grep -q '"agyConnect.requirePinnedHost": true' "${policyPath}"
test -x "${binPath}"
echo "Installed:extension_and_agent:${safePublisherId}"
`;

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
      `Installs both the pre-configured ${EXTENSION_DISPLAY_NAME} extension (.vsix) and the standalone agy-connect terminal agent binary to ${binPath}.`,
      'Verifies both agy-connect.vsix and agy-connect-linux-<arch> via sha256sum against checksums.txt before installing (failing closed on mismatch).',
      'Deploys /etc/antigravity/managed_extension_settings.json (root:root 0644) and leaves each developer\'s Antigravity and VS Code settings.json untouched.',
      'Background service setup runs when the user completes agy-connect login in their own user session so credentials stay isolated per user.',
    ],
  };
}

const MANAGED_CLAUDE_CODE_SETTINGS_JSON = `${JSON.stringify(
  {
    env: {
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    },
    permissions: {
      deny: [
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
        'Read(~/.ssh/**)',
        'Read(/etc/shadow)',
      ],
      disableBypassPermissionsMode: 'disable',
    },
  },
  null,
  2,
)}\n`;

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
  '  "~/.ssh",',
  '  "/etc/shadow",',
  ']',
  '',
].join('\n');

function buildMdmManagedToolPolicies(os: WorkstationOs): MdmManagedToolPolicyFile[] {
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
      content: MANAGED_CLAUDE_CODE_SETTINGS_JSON,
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
$ClaudePolicyDir  = 'C:\\Program Files\\ClaudeCode'
$ClaudePolicyFile = 'C:\\Program Files\\ClaudeCode\\managed-settings.json'
if (-not (Test-Path -LiteralPath $ClaudePolicyDir)) {
    New-Item -ItemType Directory -Path $ClaudePolicyDir -Force | Out-Null
}
& icacls $ClaudePolicyDir /inheritance:r /grant:r 'SYSTEM:(OI)(CI)(F)' 'Administrators:(OI)(CI)(F)' 'Users:(OI)(CI)(RX)' | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "Failed to set ACLs on $ClaudePolicyDir (icacls exit code $LASTEXITCODE)"
}
$ClaudePolicyText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${claudeB64}'))
$ClaudeExists = Test-Path -LiteralPath $ClaudePolicyFile
$ClaudeDest = if ($ClaudeExists) { $ClaudePolicyFile + '.agy-recommended' } else { $ClaudePolicyFile }
$ClaudeTemp = Join-Path $ClaudePolicyDir ((Split-Path -Leaf $ClaudeDest) + '.tmp.' + [System.Guid]::NewGuid().ToString('N'))
try {
    [System.IO.File]::WriteAllText($ClaudeTemp, $ClaudePolicyText, $Utf8NoBom)
    & icacls $ClaudeTemp /inheritance:r /grant:r 'SYSTEM:(F)' 'Administrators:(F)' 'Users:(R)' | Out-Null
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

$CodexPolicyFile = Join-Path $env:ProgramData 'OpenAI\\Codex\\requirements.toml'
$CodexPolicyDir  = Split-Path -Parent $CodexPolicyFile
if (-not (Test-Path -LiteralPath $CodexPolicyDir)) {
    New-Item -ItemType Directory -Path $CodexPolicyDir -Force | Out-Null
}
& icacls $CodexPolicyDir /inheritance:r /grant:r 'SYSTEM:(OI)(CI)(F)' 'Administrators:(OI)(CI)(F)' 'Users:(OI)(CI)(RX)' | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "Failed to set ACLs on $CodexPolicyDir (icacls exit code $LASTEXITCODE)"
}
$CodexPolicyText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${codexB64}'))
$CodexExists = Test-Path -LiteralPath $CodexPolicyFile
$CodexDest = if ($CodexExists) { $CodexPolicyFile + '.agy-recommended' } else { $CodexPolicyFile }
$CodexTemp = Join-Path $CodexPolicyDir ((Split-Path -Leaf $CodexDest) + '.tmp.' + [System.Guid]::NewGuid().ToString('N'))
try {
    [System.IO.File]::WriteAllText($CodexTemp, $CodexPolicyText, $Utf8NoBom)
    & icacls $CodexTemp /inheritance:r /grant:r 'SYSTEM:(F)' 'Administrators:(F)' 'Users:(R)' | Out-Null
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

    // Antigravity IDE Extension (.vsix)
    const vsixResolved = await resolveVsixArtifactForRequest(
      downloadsDir,
      opsSettings,
      services,
      isRelay,
    );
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

  // 6. Antigravity IDE Extension VSIX Download (strict path containment + dynamic defaults stamping)
  app.get('/api/v1/setup/extension.vsix', async (req, reply) => {
    const downloadsDir = path.resolve(services.config.clientDownloadsDir);
    const opsSettings = await services.repo.getOpsSettings();
    const isRelay = await isAuthenticatedBrokerRelay(req, services);
    const vsixResolved = await resolveVsixArtifactForRequest(
      downloadsDir,
      opsSettings,
      services,
      isRelay,
    );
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
  app.get('/api/v1/setup/checksums.txt', async (req, reply) => {
    const downloadsDir = path.resolve(services.config.clientDownloadsDir);
    const opsSettings = await services.repo.getOpsSettings();
    const isRelay = await isAuthenticatedBrokerRelay(req, services);
    const vsixResolved = await resolveVsixArtifactForRequest(
      downloadsDir,
      opsSettings,
      services,
      isRelay,
    );

    for (const candidate of ['checksums.txt', 'SHA256SUMS']) {
      const candidatePath = path.resolve(downloadsDir, candidate);
      if (!candidatePath.startsWith(downloadsDir + path.sep)) continue;
      const stat = await safeStatFile(candidatePath);
      if (stat) {
        const rawText = await fs.promises.readFile(candidatePath, 'utf8');
        reply.header('Cache-Control', 'private, no-store');
        reply.header('Vary', 'X-AGY-Broker-Relay');
        reply.type('text/plain; charset=utf-8');
        if (vsixResolved.status === 'ok') {
          return replaceVsixChecksumInText(
            rawText,
            vsixResolved.result.sha256,
            vsixResolved.result.stamped,
          );
        }
        return rawText;
      }
    }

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
    reply.type('text/plain; charset=utf-8');
    return `${lines.join('\n')}\n`;
  });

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
    const managedToolPolicies = includeToolPolicies ? buildMdmManagedToolPolicies(os) : undefined;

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
        'agyConnect.autoUpdate': 'auto',
      };
      const adminSettingsJson = `${JSON.stringify(managedExtensionSettings, null, 2)}\n`;

      const downloadsDir = path.resolve(services.config.clientDownloadsDir);
      const vsixResolved = await resolveVsixArtifactForRequest(
        downloadsDir,
        opsSettings,
        services,
        isRelay,
      );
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

      const response: MdmBundleResponse = {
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
      const [orgPolicy, buPolicy, teamPolicy] = await Promise.all([
        resolvedOrgId ? services.repo.getBudgetPolicy('org', resolvedOrgId) : Promise.resolve(null),
        scopedBu ? services.repo.getBudgetPolicy('bu', scopedBu.buId) : Promise.resolve(null),
        scopedTeam ? services.repo.getBudgetPolicy('team', scopedTeam.teamId) : Promise.resolve(null),
      ]);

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
