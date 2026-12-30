import crypto from 'node:crypto';
import {
  isSafeHttpsIssuerUrl,
  type DiscoveredIdpGroup,
  type IdpConfig,
  type IdpGroupMapping,
  type IdpSourceConfig,
  type IdpSyncMode,
} from '@agy/shared';
import type { AppConfig } from '../config.js';
import type { FetchImpl } from './litellmClient.js';

const CLOUD_IDENTITY_BASE_URL = 'https://cloudidentity.googleapis.com/v1';
const CLOUD_IDENTITY_SCOPE =
  'https://www.googleapis.com/auth/cloud-identity.groups.readonly';
const ADMIN_DIRECTORY_BASE_URL = 'https://admin.googleapis.com/admin/directory/v1';
const ADMIN_DIRECTORY_USER_READONLY_SCOPE =
  'https://www.googleapis.com/auth/admin.directory.user.readonly';
const SECRET_MANAGER_BASE_URL = 'https://secretmanager.googleapis.com/v1';
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const GRAPH_BASE_URL = 'https://graph.microsoft.com/v1.0';
const GCE_METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const GCE_METADATA_EMAIL_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email';

const METADATA_TIMEOUT_MS = 2_500;
const API_TIMEOUT_MS = 10_000;
const TOKEN_CACHE_TTL_MS = 45 * 60 * 1000;
const SECRET_CACHE_TTL_MS = 5 * 60 * 1000; // 5-minute TTL cache for GCP Secret Manager lookups
const MAX_DISCOVER_PAGES = 10;
const MAX_MEMBERSHIP_PAGES = 100;
const ENTRA_PAGE_SIZE = 999;
const CLOUD_IDENTITY_PAGE_SIZE = 500;
const MAX_TRANSIENT_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;
const MAX_RETRY_AFTER_MS = 5_000;
const RETRYABLE_HTTP_STATUSES = new Set([429, 503]);

const SAFE_ENV_SECRET_REF_RE = /^(?:env:)?([A-Z][A-Z0-9_]{1,127})$/;
const SAFE_GCP_SECRET_REF_RE =
  /^projects\/([a-zA-Z0-9._-]+)\/secrets\/([a-zA-Z0-9._-]+)(?:\/versions\/(latest|[0-9]+))?$/;

export type IdpDirectoryConfig = IdpConfig & {
  clientSecretRef?: string | null;
  directoryApiMode?: string | null;
};

export interface ResolvedIdpClientSecret {
  secret: string;
  source: 'env' | 'gcp_secret_manager' | 'fallback_global' | 'none';
  ref: string | null;
  resolvedFromRef: boolean;
  error?: string;
}

export interface ResolveIdpClientSecretOptions {
  fetchImpl?: FetchImpl;
  metadataTokenFetcher?: (scope?: string) => Promise<string>;
  now?: () => number;
  nodeEnv?: string;
  allowGlobalFallback?: boolean;
}

const gcpSecretValueCache = new Map<string, { value: string; expiresAtMs: number }>();

/**
 * Clears the in-memory 5-minute GCP Secret Manager cache (intended for deterministic unit tests).
 */
export function clearIdpClientSecretCache(): void {
  gcpSecretValueCache.clear();
}

async function fetchGcpSecretManagerAccessToken(
  options: ResolveIdpClientSecretOptions,
): Promise<string> {
  if (options.metadataTokenFetcher) {
    const token = (await options.metadataTokenFetcher(CLOUD_PLATFORM_SCOPE)).trim();
    if (!token) {
      throw new Error('Metadata token fetcher returned an empty Secret Manager token');
    }
    return token;
  }
  const hasCustomFetch = Boolean(options.fetchImpl);
  if (!hasCustomFetch && options.nodeEnv === 'test') {
    throw new Error('GCE metadata server is unavailable in local test environment');
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const tokenUrl = `${GCE_METADATA_TOKEN_URL}?scopes=${encodeURIComponent(CLOUD_PLATFORM_SCOPE)}`;
  const res = await fetchImpl(tokenUrl, {
    method: 'GET',
    headers: { 'Metadata-Flavor': 'Google' },
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`GCE metadata token endpoint returned HTTP ${res.status}`);
  }
  const payload = (await res.json()) as { access_token?: string };
  const token = payload.access_token?.trim();
  if (!token) {
    throw new Error('GCE metadata token response missing access_token');
  }
  return token;
}

/**
 * Resolves a per-source IdP client secret or directory API token reference:
 * - `env:VAR_NAME` (or uppercase `VAR_NAME`) -> reads `process.env[VAR_NAME]`
 * - `projects/<proj>/secrets/<name>[/versions/<ver|latest>]` -> accesses GCP Secret Manager REST API
 *   with a 5-minute in-memory TTL cache
 * - Cleanly falls back to `fallbackSecret` (typically `services.config.oidcClientSecret`) when
 *   `clientSecretRef` is unset or unavailable (unless `allowGlobalFallback === false`).
 */
export async function resolveIdpClientSecret(
  clientSecretRef: string | null | undefined,
  fallbackSecret = '',
  options: ResolveIdpClientSecretOptions = {},
): Promise<ResolvedIdpClientSecret> {
  const ref = (clientSecretRef ?? '').trim();
  const fallback = (fallbackSecret ?? '').trim();
  const allowGlobalFallback = options.allowGlobalFallback !== false;

  if (!ref) {
    if (allowGlobalFallback && fallback) {
      return {
        secret: fallback,
        source: 'fallback_global',
        ref: null,
        resolvedFromRef: false,
      };
    }
    return {
      secret: '',
      source: 'none',
      ref: null,
      resolvedFromRef: false,
    };
  }

  // 1. Environment variable reference (`env:VAR_NAME` or `VAR_NAME`)
  const envMatch = SAFE_ENV_SECRET_REF_RE.exec(ref);
  if (envMatch) {
    const varName = envMatch[1];
    const envVal = process.env[varName]?.trim() ?? '';
    if (envVal) {
      return {
        secret: envVal,
        source: 'env',
        ref,
        resolvedFromRef: true,
      };
    }
    const errMsg = `Environment variable '${varName}' referenced by clientSecretRef '${ref}' is not set`;
    if (allowGlobalFallback && fallback) {
      return {
        secret: fallback,
        source: 'fallback_global',
        ref,
        resolvedFromRef: false,
        error: errMsg,
      };
    }
    return {
      secret: '',
      source: 'none',
      ref,
      resolvedFromRef: false,
      error: errMsg,
    };
  }

  // 2. GCP Secret Manager reference (`projects/<proj>/secrets/<name>[/versions/<ver|latest>]`)
  const gcpMatch = SAFE_GCP_SECRET_REF_RE.exec(ref);
  if (gcpMatch) {
    const project = gcpMatch[1];
    const secretName = gcpMatch[2];
    const version = gcpMatch[3] || 'latest';
    const normalizedPath = `projects/${project}/secrets/${secretName}/versions/${version}`;
    const nowMs = (options.now ?? (() => Date.now()))();
    const cached = gcpSecretValueCache.get(normalizedPath);
    if (cached && cached.expiresAtMs > nowMs) {
      return {
        secret: cached.value,
        source: 'gcp_secret_manager',
        ref,
        resolvedFromRef: true,
      };
    }

    try {
      const token = await fetchGcpSecretManagerAccessToken(options);
      const fetchImpl = options.fetchImpl ?? fetch;
      const accessUrl = `${SECRET_MANAGER_BASE_URL}/${normalizedPath}:access`;
      const res = await fetchImpl(accessUrl, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`Secret Manager returned HTTP ${res.status}`);
      }
      const body = (await res.json()) as { payload?: { data?: string } };
      const encoded = body.payload?.data?.trim();
      if (!encoded) {
        throw new Error('Secret Manager response missing payload.data');
      }
      const decoded = Buffer.from(encoded, 'base64').toString('utf8').trim();
      if (!decoded) {
        throw new Error('Secret Manager payload decoded to an empty string');
      }
      gcpSecretValueCache.set(normalizedPath, {
        value: decoded,
        expiresAtMs: nowMs + SECRET_CACHE_TTL_MS,
      });
      return {
        secret: decoded,
        source: 'gcp_secret_manager',
        ref,
        resolvedFromRef: true,
      };
    } catch (err) {
      const errMsg = `Failed to access GCP Secret Manager '${normalizedPath}': ${
        err instanceof Error ? err.message : 'unknown error'
      }`;
      if (allowGlobalFallback && fallback) {
        return {
          secret: fallback,
          source: 'fallback_global',
          ref,
          resolvedFromRef: false,
          error: errMsg,
        };
      }
      return {
        secret: '',
        source: 'none',
        ref,
        resolvedFromRef: false,
        error: errMsg,
      };
    }
  }

  const invalidErr = `Unsupported clientSecretRef format '${ref}'`;
  if (allowGlobalFallback && fallback) {
    return {
      secret: fallback,
      source: 'fallback_global',
      ref,
      resolvedFromRef: false,
      error: invalidErr,
    };
  }
  return {
    secret: '',
    source: 'none',
    ref,
    resolvedFromRef: false,
    error: invalidErr,
  };
}

/**
 * Extracts the HTTPS Okta tenant origin (`https://<domain>`) from an OIDC issuer URL
 * when targeting Okta (`okta.com` / `oktapreview.com` / `okta-emea.com` / `okta-gov.com`),
 * or any safe HTTPS issuer when `directoryApiMode === 'okta'`.
 */
export function extractOktaBaseUrl(
  issuerUrl: string | null | undefined,
  directoryApiMode?: string | null,
): string | null {
  const trimmed = (issuerUrl ?? '').trim();
  if (!trimmed || !isSafeHttpsIssuerUrl(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const isOktaHost =
      host === 'okta.com' ||
      host.endsWith('.okta.com') ||
      host === 'oktapreview.com' ||
      host.endsWith('.oktapreview.com') ||
      host === 'okta-emea.com' ||
      host.endsWith('.okta-emea.com') ||
      host === 'okta-gov.com' ||
      host.endsWith('.okta-gov.com');
    if (isOktaHost || (directoryApiMode ?? '').trim().toLowerCase() === 'okta') {
      return `${parsed.protocol}//${parsed.host}`;
    }
    return null;
  } catch {
    return null;
  }
}

export function isOktaDirectorySource(idpConfig: IdpDirectoryConfig): boolean {
  if (idpConfig.activeProvider !== 'generic_oidc') return false;
  return extractOktaBaseUrl(idpConfig.oidcIssuerUrl, idpConfig.directoryApiMode) !== null;
}

function parseOktaNextLink(linkHeader: string | null | undefined, expectedBaseUrl: string): string {
  if (!linkHeader) return '';
  // RFC 5988: <https://acme.okta.com/api/v1/users?after=...&limit=200>; rel="next"
  const parts = linkHeader.split(',');
  for (const part of parts) {
    const match = /<([^>]+)>\s*;\s*rel\s*=\s*"?next"?/i.exec(part.trim());
    if (match?.[1]) {
      const candidate = match[1].trim();
      if (candidate.startsWith(`${expectedBaseUrl}/api/v1/`)) {
        return candidate;
      }
    }
  }
  return '';
}

function buildOktaActionRequired(): string {
  return (
    `Configure a read-only Okta API token via the source's clientSecretRef ` +
    `(e.g. env:OKTA_API_TOKEN or projects/<project>/secrets/okta-api-token/versions/latest) ` +
    `with Read-Only Admin permissions to enable live Okta directory sync and auto-offboarding.`
  );
}

export interface IdpDirectorySyncOptions {
  fetchImpl?: FetchImpl;
  metadataTokenFetcher?: (scope?: string) => Promise<string>;
  saEmailFetcher?: () => Promise<string | null>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  retryBaseDelayMs?: number;
}

export interface IdpGroupDiscoverResult {
  syncMode: IdpSyncMode;
  groups: DiscoveredIdpGroup[];
  warning: string | null;
  actionRequired: string | null;
  serviceAccountEmail: string | null;
  readFailed?: boolean;
  readError?: string | null;
}

export interface MissingIdpGroup {
  groupId: string;
  groupName: string;
  status: number;
}

export interface IdpDirectoryMember {
  email: string;
  displayName: string;
  idpSubject: string;
  accountEnabled: boolean;
  groupIds: string[];
}

export interface IdpMappedMembershipsResult {
  syncMode: IdpSyncMode;
  groupsDiscovered: number;
  members: IdpDirectoryMember[];
  allMappedGroupsSucceeded: boolean;
  truncated: boolean;
  warning: string | null;
  actionRequired: string | null;
  serviceAccountEmail: string | null;
  /** Mapped groups that returned HTTP 404 (not found or deleted in the IdP). */
  missingGroups?: MissingIdpGroup[];
  /** Count of mapped groups that failed with a non-404 error. */
  failedGroupsCount?: number;
  /** Member counts per mapped groupId for groups queried successfully in this run. */
  groupMemberCounts?: Record<string, number>;
  /** True when the directory itself could not be read due to auth, permission, or upstream error. */
  readFailed?: boolean;
  /** Concise error summary when `readFailed === true`. */
  readError?: string | null;
  /** Nested group emails or resource names skipped so they are not imported as users. */
  skippedNestedGroups?: string[];
}

export interface IdpUserGroupsResult {
  syncMode: IdpSyncMode;
  groups: string[];
  warning: string | null;
}

interface CloudIdentityGroupDoc {
  name?: string;
  groupKey?: { id?: string };
  displayName?: string;
}

interface CloudIdentityMembershipDoc {
  name?: string;
  member?: string;
  preferredMemberKey?: { id?: string } | Array<{ id?: string }>;
  type?: string;
  displayName?: string;
}

function extractCloudIdentityMemberEmail(doc: CloudIdentityMembershipDoc): string {
  const key = doc.preferredMemberKey;
  if (Array.isArray(key)) {
    for (const item of key) {
      const id = item?.id?.trim().toLowerCase() ?? '';
      if (id.includes('@')) return id;
    }
    return '';
  }
  return key?.id?.trim().toLowerCase() || '';
}

interface CloudIdentitySearchGroupDoc {
  group?: string;
  groupKey?: { id?: string };
  displayName?: string;
}

interface AdminDirectoryUserDoc {
  id?: string;
  name?: { fullName?: string; givenName?: string; familyName?: string };
  primaryEmail?: string;
  suspended?: boolean;
  archived?: boolean;
  emails?: Array<{ address?: string }>;
}

interface GraphGroupDoc {
  id?: string;
  displayName?: string;
  mail?: string;
}

interface GraphUserDoc {
  id?: string;
  displayName?: string;
  mail?: string;
  userPrincipalName?: string;
  accountEnabled?: boolean;
}

interface OktaUserDoc {
  id?: string;
  status?: string;
  profile?: {
    email?: string;
    login?: string;
    firstName?: string;
    lastName?: string;
    displayName?: string;
  };
}

interface OktaGroupDoc {
  id?: string;
  type?: string;
  profile?: {
    name?: string;
    description?: string;
  };
}

function mapOktaUserStatusEnabled(rawStatus: string | undefined): boolean {
  const status = (rawStatus ?? '').trim().toUpperCase();
  if (status === 'SUSPENDED' || status === 'DEPROVISIONED' || status === 'LOCKED_OUT') {
    return false;
  }
  return true;
}

function deriveDisplayNameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? 'User';
  const formatted = local
    .split(/[._+-]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ')
    .trim();
  return formatted.length >= 2 ? formatted.slice(0, 120) : email.slice(0, 120);
}

function buildCloudIdentityActionRequired(saEmail: string | null): string {
  const principal =
    saEmail || '<control-plane-service-account>@<project-id>.iam.gserviceaccount.com';
  return (
    `Grant the Groups Reader admin role to service account '${principal}' in Google Admin Console ` +
    `(admin.google.com -> Account -> Admin roles -> Groups Reader -> Assign service accounts) ` +
    `and verify cloudidentity.googleapis.com is enabled.`
  );
}

function buildEntraActionRequired(): string {
  return (
    `Configure Microsoft Entra ID app credentials in Secret Manager (agy-oidc-client-secret -> OIDC_CLIENT_SECRET) ` +
    `and grant admin-consented Microsoft Graph Application permissions GroupMember.Read.All and User.Read.All.`
  );
}

function parseRetryAfterMs(raw: string | null, nowMs: number): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(MAX_RETRY_AFTER_MS, seconds * 1000);
    }
    return null;
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return null;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, targetMs - nowMs));
}

function formatGroupDisplayLabel(groupId: string, groupName: string): string {
  const id = groupId.trim();
  const name = groupName.trim();
  if (!name || name === id) return `'${id}'`;
  return `'${name}' (${id})`;
}

/**
 * Pluggable real external IdP directory sync connector using Node 24 built-in `fetch`.
 * Supports:
 * - Google Cloud Identity Groups API (`cloudidentity.googleapis.com/v1`) via keyless GCE metadata tokens
 * - Microsoft Entra ID Graph API (`graph.microsoft.com/v1.0`) via OAuth2 client_credentials
 * - Honest `jit_claims_only` / `standalone_local` reporting when directory API access is unavailable
 */
export class IdpDirectorySyncService {
  private readonly fetchImpl: FetchImpl;
  private readonly hasCustomFetch: boolean;
  private readonly customTokenFetcher?: (scope?: string) => Promise<string>;
  private readonly customSaEmailFetcher?: () => Promise<string | null>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly retryBaseDelayMs: number;

  private saEmailResolved = false;
  private cachedSaEmail: string | null = null;
  private cachedGcpToken: { token: string; expiresAtMs: number } | null = null;
  private cachedGcpAdminDirToken: { token: string; expiresAtMs: number } | null = null;
  private readonly cachedEntraTokens = new Map<
    string,
    { token: string; expiresAtMs: number }
  >();
  private readonly sourceSecretRefRegistry = new Map<string, string>();

  constructor(
    private readonly config: Pick<
      AppConfig,
      'nodeEnv' | 'oidcClientId' | 'oidcClientSecret' | 'gcpDirectoryCustomerId'
    >,
    options: IdpDirectorySyncOptions = {},
  ) {
    this.hasCustomFetch = Boolean(options.fetchImpl);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.customTokenFetcher = options.metadataTokenFetcher;
    this.customSaEmailFetcher = options.saEmailFetcher;
    this.now = options.now ?? (() => Date.now());
    this.sleep =
      options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.retryBaseDelayMs = Math.max(
      0,
      Math.min(MAX_RETRY_AFTER_MS, options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS),
    );
  }

  /**
   * Executes a directory HTTP request with up to 2 short exponential-backoff retries on
   * HTTP 429 and 503, honoring `Retry-After` headers capped at 5 seconds.
   */
  private async fetchWithRetry(
    url: string,
    init: Omit<RequestInit, 'signal'>,
    timeoutMs = API_TIMEOUT_MS,
  ): Promise<Response> {
    for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt += 1) {
      const res = await this.fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!RETRYABLE_HTTP_STATUSES.has(res.status) || attempt === MAX_TRANSIENT_RETRIES) {
        return res;
      }
      const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'), this.now());
      const backoffMs = Math.min(MAX_RETRY_AFTER_MS, this.retryBaseDelayMs * 2 ** attempt);
      const delayMs = retryAfterMs ?? backoffMs;
      if (res.body && typeof res.body.cancel === 'function') {
        await res.body.cancel().catch(() => {});
      }
      if (delayMs > 0) {
        await this.sleep(delayMs);
      }
    }
    throw new Error('Unreachable retry state');
  }

  /**
   * Registers per-source `clientSecretRef` entries keyed by provider identity coordinates
   * so callers invoking `IdpDirectorySyncService` through `IdpAdapter` (`idpSourceToConfig`)
   * automatically inherit each source's Secret Manager / env var secret reference.
   */
  public registerSourceSecretRefs(sources: IdpSourceConfig[]): void {
    this.sourceSecretRefRegistry.clear();
    for (const src of sources) {
      const ref = src.clientSecretRef?.trim();
      if (!ref) continue;
      if (src.provider === 'entra_id') {
        if (src.entraTenantId.trim() && src.entraClientId.trim()) {
          this.sourceSecretRefRegistry.set(
            `entra_id:${src.entraTenantId.trim().toLowerCase()}:${src.entraClientId.trim().toLowerCase()}`,
            ref,
          );
        }
        if (src.entraTenantId.trim()) {
          this.sourceSecretRefRegistry.set(
            `entra_id:tenant:${src.entraTenantId.trim().toLowerCase()}`,
            ref,
          );
        }
      } else if (src.provider === 'generic_oidc') {
        if (src.oidcIssuerUrl.trim() && src.oidcClientId.trim()) {
          this.sourceSecretRefRegistry.set(
            `generic_oidc:${src.oidcIssuerUrl.trim().toLowerCase()}:${src.oidcClientId.trim().toLowerCase()}`,
            ref,
          );
        }
        if (src.oidcIssuerUrl.trim()) {
          this.sourceSecretRefRegistry.set(
            `generic_oidc:issuer:${src.oidcIssuerUrl.trim().toLowerCase()}`,
            ref,
          );
        }
      }
    }
  }

  private resolveSecretRefForConfig(idpConfig: IdpDirectoryConfig): string | null {
    const direct = idpConfig.clientSecretRef?.trim();
    if (direct) return direct;
    if (idpConfig.activeProvider === 'entra_id') {
      const tenant = idpConfig.entraTenantId.trim().toLowerCase();
      const client = idpConfig.entraClientId.trim().toLowerCase();
      return (
        this.sourceSecretRefRegistry.get(`entra_id:${tenant}:${client}`) ??
        this.sourceSecretRefRegistry.get(`entra_id:tenant:${tenant}`) ??
        null
      );
    }
    if (idpConfig.activeProvider === 'generic_oidc') {
      const issuer = idpConfig.oidcIssuerUrl.trim().toLowerCase();
      const client = idpConfig.oidcClientId.trim().toLowerCase();
      return (
        this.sourceSecretRefRegistry.get(`generic_oidc:${issuer}:${client}`) ??
        this.sourceSecretRefRegistry.get(`generic_oidc:issuer:${issuer}`) ??
        null
      );
    }
    return null;
  }

  public async getControlPlaneServiceAccountEmail(): Promise<string | null> {
    if (this.saEmailResolved) {
      return this.cachedSaEmail;
    }

    if (this.customSaEmailFetcher) {
      try {
        const email = await this.customSaEmailFetcher();
        this.cachedSaEmail = email?.trim() || null;
      } catch {
        this.cachedSaEmail = null;
      }
      this.saEmailResolved = true;
      return this.cachedSaEmail;
    }

    // Avoid stalling unit tests on non-GCE hosts when no fetch override is injected
    if (!this.hasCustomFetch && this.config.nodeEnv === 'test') {
      this.saEmailResolved = true;
      this.cachedSaEmail = null;
      return null;
    }

    try {
      const res = await this.fetchImpl(GCE_METADATA_EMAIL_URL, {
        method: 'GET',
        headers: { 'Metadata-Flavor': 'Google' },
        signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
      });
      if (res.ok) {
        const raw = (await res.text()).trim();
        this.cachedSaEmail = raw.includes('@') ? raw : null;
      } else {
        this.cachedSaEmail = null;
      }
    } catch {
      this.cachedSaEmail = null;
    }
    this.saEmailResolved = true;
    return this.cachedSaEmail;
  }

  private async getGoogleCloudIdentityToken(): Promise<string> {
    const nowMs = this.now();
    if (this.cachedGcpToken && this.cachedGcpToken.expiresAtMs > nowMs) {
      return this.cachedGcpToken.token;
    }

    if (this.customTokenFetcher) {
      const token = (await this.customTokenFetcher(CLOUD_IDENTITY_SCOPE)).trim();
      if (!token) {
        throw new Error('Metadata token fetcher returned an empty token');
      }
      this.cachedGcpToken = { token, expiresAtMs: nowMs + TOKEN_CACHE_TTL_MS };
      return token;
    }

    if (!this.hasCustomFetch && this.config.nodeEnv === 'test') {
      throw new Error('GCE metadata server is unavailable in local test environment');
    }

    const tokenUrl = `${GCE_METADATA_TOKEN_URL}?scopes=${encodeURIComponent(CLOUD_IDENTITY_SCOPE)}`;
    const res = await this.fetchImpl(tokenUrl, {
      method: 'GET',
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`GCE metadata token endpoint returned HTTP ${res.status}`);
    }
    const payload = (await res.json()) as { access_token?: string; expires_in?: number };
    const token = payload.access_token?.trim();
    if (!token) {
      throw new Error('GCE metadata token response missing access_token');
    }
    const ttlMs =
      typeof payload.expires_in === 'number' && payload.expires_in > 180
        ? Math.min(TOKEN_CACHE_TTL_MS, (payload.expires_in - 120) * 1000)
        : TOKEN_CACHE_TTL_MS;
    this.cachedGcpToken = { token, expiresAtMs: nowMs + ttlMs };
    return token;
  }

  private async getGoogleAdminDirectoryToken(): Promise<string> {
    const nowMs = this.now();
    if (this.cachedGcpAdminDirToken && this.cachedGcpAdminDirToken.expiresAtMs > nowMs) {
      return this.cachedGcpAdminDirToken.token;
    }

    if (this.customTokenFetcher) {
      const token = (await this.customTokenFetcher(ADMIN_DIRECTORY_USER_READONLY_SCOPE)).trim();
      if (!token) {
        throw new Error('Metadata token fetcher returned an empty Admin Directory token');
      }
      this.cachedGcpAdminDirToken = { token, expiresAtMs: nowMs + TOKEN_CACHE_TTL_MS };
      return token;
    }

    if (!this.hasCustomFetch && this.config.nodeEnv === 'test') {
      throw new Error('GCE metadata server is unavailable in local test environment');
    }

    const tokenUrl = `${GCE_METADATA_TOKEN_URL}?scopes=${encodeURIComponent(ADMIN_DIRECTORY_USER_READONLY_SCOPE)}`;
    const res = await this.fetchImpl(tokenUrl, {
      method: 'GET',
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`GCE metadata Admin Directory token returned HTTP ${res.status}`);
    }
    const payload = (await res.json()) as { access_token?: string; expires_in?: number };
    const token = payload.access_token?.trim();
    if (!token) {
      throw new Error('GCE metadata Admin Directory token response missing access_token');
    }
    const ttlMs =
      typeof payload.expires_in === 'number' && payload.expires_in > 180
        ? Math.min(TOKEN_CACHE_TTL_MS, (payload.expires_in - 120) * 1000)
        : TOKEN_CACHE_TTL_MS;
    this.cachedGcpAdminDirToken = { token, expiresAtMs: nowMs + ttlMs };
    return token;
  }

  /**
   * ACC-02: Optional Google Workspace Admin SDK Directory lookup for suspended/archived users.
   * Gracefully warns and falls back when the Control Plane SA lacks `admin.directory.user.readonly`
   * scope or Workspace User Management Reader role.
   */
  private async fetchGoogleSuspendedUserEmails(
    customerId: string,
  ): Promise<{ ok: boolean; suspendedEmails: Set<string>; warning: string | null }> {
    const suspendedEmails = new Set<string>();
    let token: string;
    try {
      token = await this.getGoogleAdminDirectoryToken();
    } catch {
      return {
        ok: false,
        suspendedEmails,
        warning:
          'Google Admin SDK Directory suspended-user check skipped (SA lacks admin.directory.user.readonly scope); continuing with Cloud Identity group memberships.',
      };
    }

    let pageToken = '';
    try {
      for (let page = 0; page < 20; page += 1) {
        const url = new URL(`${ADMIN_DIRECTORY_BASE_URL}/users`);
        url.searchParams.set('customer', customerId);
        url.searchParams.set('query', 'isSuspended=true');
        url.searchParams.set('projection', 'basic');
        url.searchParams.set('maxResults', '500');
        if (pageToken) {
          url.searchParams.set('pageToken', pageToken);
        }

        const res = await this.fetchWithRetry(url.toString(), {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          return {
            ok: false,
            suspendedEmails: new Set<string>(),
            warning:
              `Google Admin SDK Directory suspended-user lookup unavailable (HTTP ${res.status}; ` +
              `grant admin.directory.user.readonly / User Management Reader to detect suspended Workspace users while still in groups).`,
          };
        }
        if (!res.ok) {
          return {
            ok: false,
            suspendedEmails: new Set<string>(),
            warning: `Google Admin SDK Directory suspended-user lookup returned HTTP ${res.status}; continuing with group memberships.`,
          };
        }

        const body = (await res.json()) as {
          users?: AdminDirectoryUserDoc[];
          nextPageToken?: string;
        };
        for (const u of body.users ?? []) {
          if (u.suspended === true || u.archived === true) {
            const primary = u.primaryEmail?.trim().toLowerCase();
            if (primary && primary.includes('@')) {
              suspendedEmails.add(primary);
            }
            for (const alias of u.emails ?? []) {
              const addr = alias.address?.trim().toLowerCase();
              if (addr && addr.includes('@')) {
                suspendedEmails.add(addr);
              }
            }
          }
        }

        pageToken = body.nextPageToken?.trim() || '';
        if (!pageToken) break;
      }
      return { ok: true, suspendedEmails, warning: null };
    } catch (err) {
      return {
        ok: false,
        suspendedEmails: new Set<string>(),
        warning:
          `Google Admin SDK Directory suspended-user check unavailable (${err instanceof Error ? err.message : 'network error'}); ` +
          `continuing with Cloud Identity group memberships.`,
      };
    }
  }

  private async getEntraGraphToken(
    idpConfig: IdpDirectoryConfig,
  ): Promise<
    | { ok: true; token: string }
    | { ok: false; warning: string; actionRequired: string; readFailed: boolean }
  > {
    const tenantId = idpConfig.entraTenantId.trim();
    const explicitConfigClientId =
      this.config.oidcClientId && this.config.oidcClientId !== 'agy-enterprise-control-plane'
        ? this.config.oidcClientId
        : '';
    const clientId = (idpConfig.entraClientId || explicitConfigClientId).trim();
    const secretRef = this.resolveSecretRefForConfig(idpConfig);
    const resolvedSecret = await resolveIdpClientSecret(secretRef, this.config.oidcClientSecret, {
      fetchImpl: this.fetchImpl,
      metadataTokenFetcher: this.customTokenFetcher,
      now: this.now,
      nodeEnv: this.config.nodeEnv,
    });
    const clientSecret = resolvedSecret.secret;

    if (!tenantId || !clientId || !clientSecret) {
      const missing: string[] = [];
      if (!tenantId) missing.push('entraTenantId');
      if (!clientId) missing.push('entraClientId');
      if (!clientSecret) missing.push(secretRef ? `clientSecretRef (${secretRef})` : 'OIDC_CLIENT_SECRET');
      return {
        ok: false,
        warning: `Microsoft Graph directory sync unavailable: missing ${missing.join(', ')}. Falling back to JIT OIDC claims.`,
        actionRequired: buildEntraActionRequired(),
        readFailed: Boolean(tenantId && clientId && secretRef),
      };
    }

    const secretHash = crypto.createHash('sha256').update(clientSecret, 'utf8').digest('hex').slice(0, 12);
    const cacheKey = `${tenantId}:${clientId}:${secretHash}`;
    const nowMs = this.now();
    const cached = this.cachedEntraTokens.get(cacheKey);
    if (cached && cached.expiresAtMs > nowMs) {
      return { ok: true, token: cached.token };
    }

    const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`;
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
      scope: 'https://graph.microsoft.com/.default',
    });

    try {
      const res = await this.fetchWithRetry(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });
      if (!res.ok) {
        return {
          ok: false,
          warning: `Microsoft Entra ID token request failed with HTTP ${res.status}. Falling back to JIT OIDC claims.`,
          actionRequired: buildEntraActionRequired(),
          readFailed: true,
        };
      }
      const data = (await res.json()) as { access_token?: string; expires_in?: number };
      const token = data.access_token?.trim();
      if (!token) {
        return {
          ok: false,
          warning: 'Microsoft Entra ID token response omitted access_token. Falling back to JIT OIDC claims.',
          actionRequired: buildEntraActionRequired(),
          readFailed: true,
        };
      }
      const ttlMs =
        typeof data.expires_in === 'number' && data.expires_in > 180
          ? Math.min(TOKEN_CACHE_TTL_MS, (data.expires_in - 120) * 1000)
          : TOKEN_CACHE_TTL_MS;
      this.cachedEntraTokens.set(cacheKey, { token, expiresAtMs: nowMs + ttlMs });
      return { ok: true, token };
    } catch (err) {
      return {
        ok: false,
        warning: `Microsoft Entra ID token request failed: ${err instanceof Error ? err.message : 'network error'}.`,
        actionRequired: buildEntraActionRequired(),
        readFailed: true,
      };
    }
  }

  private async getOktaApiCredentials(
    idpConfig: IdpDirectoryConfig,
  ): Promise<
    | { ok: true; baseUrl: string; token: string }
    | { ok: false; warning: string; actionRequired: string | null; readFailed: boolean }
  > {
    const baseUrl = extractOktaBaseUrl(idpConfig.oidcIssuerUrl, idpConfig.directoryApiMode);
    if (!baseUrl) {
      return {
        ok: false,
        warning: 'Issuer URL is not an Okta tenant domain.',
        actionRequired: null,
        readFailed: false,
      };
    }
    const secretRef = this.resolveSecretRefForConfig(idpConfig);
    if (!secretRef) {
      return {
        ok: false,
        warning:
          'Okta directory API sync requires an Okta SSWS API token configured via clientSecretRef. Falling back to JIT OIDC claims.',
        actionRequired: buildOktaActionRequired(),
        readFailed: false,
      };
    }
    const resolved = await resolveIdpClientSecret(secretRef, '', {
      fetchImpl: this.fetchImpl,
      metadataTokenFetcher: this.customTokenFetcher,
      now: this.now,
      nodeEnv: this.config.nodeEnv,
      allowGlobalFallback: false,
    });
    if (!resolved.secret) {
      return {
        ok: false,
        warning:
          resolved.error ??
          `Okta API token referenced by '${secretRef}' could not be resolved. Falling back to JIT OIDC claims.`,
        actionRequired: buildOktaActionRequired(),
        readFailed: true,
      };
    }
    return { ok: true, baseUrl, token: resolved.secret };
  }

  private async discoverOktaGroups(
    idpConfig: IdpDirectoryConfig,
  ): Promise<IdpGroupDiscoverResult> {
    const creds = await this.getOktaApiCredentials(idpConfig);
    if (!creds.ok) {
      return {
        syncMode: 'jit_claims_only',
        groups: [],
        warning: creds.warning,
        actionRequired: creds.actionRequired,
        serviceAccountEmail: null,
        readFailed: creds.readFailed,
        readError: creds.readFailed ? creds.warning : null,
      };
    }

    const discovered: DiscoveredIdpGroup[] = [];
    let nextUrl = `${creds.baseUrl}/api/v1/groups?limit=200`;
    try {
      for (let page = 0; page < MAX_DISCOVER_PAGES && nextUrl; page += 1) {
        const res = await this.fetchWithRetry(nextUrl, {
          method: 'GET',
          headers: {
            Authorization: `SSWS ${creds.token}`,
            Accept: 'application/json',
          },
        });
        if (res.status === 401 || res.status === 403) {
          const msg = `Okta /api/v1/groups returned HTTP ${res.status} (verify SSWS API token permissions).`;
          return {
            syncMode: 'jit_claims_only',
            groups: [],
            warning: msg,
            actionRequired: buildOktaActionRequired(),
            serviceAccountEmail: null,
            readFailed: true,
            readError: msg,
          };
        }
        if (!res.ok) {
          const msg = `Okta /api/v1/groups returned HTTP ${res.status}.`;
          return {
            syncMode: 'jit_claims_only',
            groups: [],
            warning: msg,
            actionRequired: buildOktaActionRequired(),
            serviceAccountEmail: null,
            readFailed: true,
            readError: msg,
          };
        }
        const rows = (await res.json()) as OktaGroupDoc[];
        for (const g of Array.isArray(rows) ? rows : []) {
          const groupId = g.id?.trim() || '';
          if (!groupId) continue;
          discovered.push({
            groupId,
            displayName: g.profile?.name?.trim() || groupId,
            provider: 'generic_oidc',
          });
        }
        nextUrl = parseOktaNextLink(res.headers.get('link'), creds.baseUrl);
      }
    } catch (err) {
      const msg = `Okta group discovery failed: ${err instanceof Error ? err.message : 'network error'}.`;
      return {
        syncMode: 'jit_claims_only',
        groups: [],
        warning: msg,
        actionRequired: buildOktaActionRequired(),
        serviceAccountEmail: null,
        readFailed: true,
        readError: msg,
      };
    }

    return {
      syncMode: 'directory_api_live',
      groups: discovered,
      warning: null,
      actionRequired: null,
      serviceAccountEmail: null,
      readFailed: false,
      readError: null,
    };
  }

  private async fetchAllOktaDirectoryUsers(
    idpConfig: IdpDirectoryConfig,
  ): Promise<IdpMappedMembershipsResult> {
    const creds = await this.getOktaApiCredentials(idpConfig);
    if (!creds.ok) {
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning: creds.warning,
        actionRequired: creds.actionRequired,
        serviceAccountEmail: null,
        readFailed: creds.readFailed,
        readError: creds.readFailed ? creds.warning : null,
      };
    }

    const memberByEmail = new Map<string, IdpDirectoryMember>();
    let nextUrl = `${creds.baseUrl}/api/v1/users?limit=200`;

    try {
      for (let page = 0; page < MAX_MEMBERSHIP_PAGES && nextUrl; page += 1) {
        const res = await this.fetchWithRetry(nextUrl, {
          method: 'GET',
          headers: {
            Authorization: `SSWS ${creds.token}`,
            Accept: 'application/json',
          },
        });
        if (res.status === 401 || res.status === 403) {
          const msg = `Okta /api/v1/users returned HTTP ${res.status} (verify SSWS API token permissions).`;
          return {
            syncMode: 'jit_claims_only',
            groupsDiscovered: 0,
            members: [],
            allMappedGroupsSucceeded: false,
            truncated: false,
            warning: msg,
            actionRequired: buildOktaActionRequired(),
            serviceAccountEmail: null,
            readFailed: true,
            readError: msg,
          };
        }
        if (!res.ok) {
          const msg = `Okta /api/v1/users returned HTTP ${res.status}.`;
          return {
            syncMode: 'jit_claims_only',
            groupsDiscovered: 0,
            members: [],
            allMappedGroupsSucceeded: false,
            truncated: false,
            warning: msg,
            actionRequired: buildOktaActionRequired(),
            serviceAccountEmail: null,
            readFailed: true,
            readError: msg,
          };
        }

        const users = (await res.json()) as OktaUserDoc[];
        for (const u of Array.isArray(users) ? users : []) {
          const status = (u.status ?? '').trim().toUpperCase();
          if (status === 'STAGED') continue;
          const email = (u.profile?.email || u.profile?.login || '').trim().toLowerCase();
          if (!email || !email.includes('@')) continue;
          const accountEnabled = mapOktaUserStatusEnabled(status);
          const displayName =
            u.profile?.displayName?.trim() ||
            [u.profile?.firstName, u.profile?.lastName].filter(Boolean).join(' ').trim() ||
            deriveDisplayNameFromEmail(email);
          const idpSubject = u.id?.trim() || `okta:${email}`;
          const existing = memberByEmail.get(email);
          if (existing) {
            existing.accountEnabled = existing.accountEnabled && accountEnabled;
          } else {
            memberByEmail.set(email, {
              email,
              displayName,
              idpSubject,
              accountEnabled,
              groupIds: [],
            });
          }
        }

        nextUrl = parseOktaNextLink(res.headers.get('link'), creds.baseUrl);
      }
    } catch (err) {
      const msg = `Okta /api/v1/users directory sync failed: ${err instanceof Error ? err.message : 'network error'}.`;
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning: msg,
        actionRequired: buildOktaActionRequired(),
        serviceAccountEmail: null,
        readFailed: true,
        readError: msg,
      };
    }

    const truncated = Boolean(nextUrl);
    return {
      syncMode: 'directory_api_live',
      groupsDiscovered: 0,
      members: Array.from(memberByEmail.values()),
      allMappedGroupsSucceeded: true,
      truncated,
      warning: truncated
        ? `Okta /api/v1/users exceeded the ${MAX_MEMBERSHIP_PAGES * 200}-user pagination cap; auto-offboarding paused for safety.`
        : null,
      actionRequired: null,
      serviceAccountEmail: null,
      readFailed: false,
      readError: null,
    };
  }

  private async fetchOktaMappedMemberships(
    idpConfig: IdpDirectoryConfig,
    providerMappings: IdpGroupMapping[],
  ): Promise<IdpMappedMembershipsResult> {
    const creds = await this.getOktaApiCredentials(idpConfig);
    if (!creds.ok) {
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning: creds.warning,
        actionRequired: creds.actionRequired,
        serviceAccountEmail: null,
        readFailed: creds.readFailed,
        readError: creds.readFailed ? creds.warning : null,
      };
    }

    const memberByEmail = new Map<string, IdpDirectoryMember>();
    const groupWarnings: string[] = [];
    const missingGroups: MissingIdpGroup[] = [];
    const groupMemberCounts: Record<string, number> = {};
    let groupsDiscovered = 0;
    let failedGroups = 0;
    let truncated = false;

    try {
      for (const mapping of providerMappings) {
        let nextUrl = `${creds.baseUrl}/api/v1/groups/${encodeURIComponent(mapping.idpGroupId)}/users?limit=200`;
        let groupListed = false;
        let groupFailed = false;
        let groupMissing = false;
        const groupSeenEmails = new Set<string>();

        for (let page = 0; page < MAX_MEMBERSHIP_PAGES && nextUrl; page += 1) {
          const res = await this.fetchWithRetry(nextUrl, {
            method: 'GET',
            headers: {
              Authorization: `SSWS ${creds.token}`,
              Accept: 'application/json',
            },
          });
          if (res.status === 401 || res.status === 403) {
            const msg = `Okta group membership lookup returned HTTP ${res.status} (verify SSWS API token permissions).`;
            return {
              syncMode: 'jit_claims_only',
              groupsDiscovered: 0,
              members: [],
              allMappedGroupsSucceeded: false,
              truncated: false,
              warning: msg,
              actionRequired: buildOktaActionRequired(),
              serviceAccountEmail: null,
              readFailed: true,
              readError: msg,
            };
          }
          if (res.status === 404) {
            groupMissing = true;
            const groupName = mapping.idpGroupName?.trim() || mapping.idpGroupId;
            missingGroups.push({ groupId: mapping.idpGroupId, groupName, status: 404 });
            groupWarnings.push(
              `Okta group ${formatGroupDisplayLabel(mapping.idpGroupId, groupName)} returned HTTP 404 (not found or deleted).`,
            );
            break;
          }
          if (!res.ok) {
            groupFailed = true;
            groupWarnings.push(
              `Okta group '${mapping.idpGroupId}' returned HTTP ${res.status}.`,
            );
            break;
          }
          groupListed = true;

          const users = (await res.json()) as OktaUserDoc[];
          for (const u of Array.isArray(users) ? users : []) {
            const status = (u.status ?? '').trim().toUpperCase();
            if (status === 'STAGED') continue;
            const email = (u.profile?.email || u.profile?.login || '').trim().toLowerCase();
            if (!email || !email.includes('@')) continue;
            groupSeenEmails.add(email);
            const accountEnabled = mapOktaUserStatusEnabled(status);
            const displayName =
              u.profile?.displayName?.trim() ||
              [u.profile?.firstName, u.profile?.lastName].filter(Boolean).join(' ').trim() ||
              deriveDisplayNameFromEmail(email);
            const idpSubject = u.id?.trim() || `okta:${email}`;
            const existing = memberByEmail.get(email);
            if (existing) {
              existing.accountEnabled = existing.accountEnabled && accountEnabled;
              if (!existing.groupIds.includes(mapping.idpGroupId)) {
                existing.groupIds.push(mapping.idpGroupId);
              }
            } else {
              memberByEmail.set(email, {
                email,
                displayName,
                idpSubject,
                accountEnabled,
                groupIds: [mapping.idpGroupId],
              });
            }
          }

          nextUrl = parseOktaNextLink(res.headers.get('link'), creds.baseUrl);
        }

        if (!groupFailed && !groupMissing && nextUrl) {
          truncated = true;
          groupWarnings.push(
            `Okta group '${mapping.idpGroupId}' exceeded the ${MAX_MEMBERSHIP_PAGES * 200}-member pagination cap; auto-offboarding paused for safety.`,
          );
        }
        if (groupFailed) {
          failedGroups += 1;
        } else if (!groupMissing && groupListed) {
          groupsDiscovered += 1;
          groupMemberCounts[mapping.idpGroupId] = groupSeenEmails.size;
        }
      }
    } catch (err) {
      const msg = `Okta directory sync failed: ${err instanceof Error ? err.message : 'network error'}.`;
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning: msg,
        actionRequired: buildOktaActionRequired(),
        serviceAccountEmail: null,
        readFailed: true,
        readError: msg,
      };
    }

    if (groupsDiscovered === 0) {
      if (missingGroups.length > 0 && failedGroups === 0) {
        return {
          syncMode: 'directory_api_live',
          groupsDiscovered: 0,
          members: [],
          allMappedGroupsSucceeded: true,
          truncated,
          warning: groupWarnings.length > 0 ? groupWarnings.join(' ') : null,
          actionRequired: null,
          serviceAccountEmail: null,
          missingGroups,
          failedGroupsCount: 0,
          groupMemberCounts,
          readFailed: false,
          readError: null,
        };
      }
      const msg =
        groupWarnings.join(' ') || 'None of the configured Okta groups could be queried.';
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated,
        warning: msg,
        actionRequired: buildOktaActionRequired(),
        serviceAccountEmail: null,
        missingGroups,
        failedGroupsCount: failedGroups,
        groupMemberCounts,
        readFailed: true,
        readError: msg,
      };
    }

    return {
      syncMode: 'directory_api_live',
      groupsDiscovered,
      members: Array.from(memberByEmail.values()),
      allMappedGroupsSucceeded:
        failedGroups === 0 && groupsDiscovered + missingGroups.length === providerMappings.length,
      truncated,
      warning: groupWarnings.length > 0 ? groupWarnings.join(' ') : null,
      actionRequired: null,
      serviceAccountEmail: null,
      missingGroups,
      failedGroupsCount: failedGroups,
      groupMemberCounts,
      readFailed: false,
      readError: null,
    };
  }

  private resolveGcpCustomerId(idpConfig: IdpConfig): string {
    return (idpConfig.gcpCustomerId || this.config.gcpDirectoryCustomerId || '').trim();
  }

  public async discoverGroups(idpConfig: IdpDirectoryConfig): Promise<IdpGroupDiscoverResult> {
    const provider = idpConfig.activeProvider;
    const saEmail =
      provider === 'gcp_cloud_identity'
        ? await this.getControlPlaneServiceAccountEmail()
        : null;

    if (provider === 'standalone_local' || provider === 'self_serve') {
      return {
        syncMode: 'standalone_local',
        groups: [],
        warning: null,
        actionRequired: null,
        serviceAccountEmail: null,
      };
    }

    if (provider === 'generic_oidc') {
      if (isOktaDirectorySource(idpConfig)) {
        return this.discoverOktaGroups(idpConfig);
      }
      const claim = idpConfig.oidcGroupsClaim || 'groups';
      return {
        syncMode: 'jit_claims_only',
        groups: [],
        warning: `Generic OIDC does not expose a standard directory listing API; group memberships are synchronized live from the '${claim}' claim during OIDC SSO login.`,
        actionRequired: null,
        serviceAccountEmail: null,
      };
    }

    if (provider === 'gcp_cloud_identity') {
      const customerId = this.resolveGcpCustomerId(idpConfig);
      if (!customerId) {
        return {
          syncMode: 'jit_claims_only',
          groups: [],
          warning:
            'Google Cloud Identity Customer ID (e.g. C0xxxxxxx) is not configured. Directory group discovery is inactive.',
          actionRequired: buildCloudIdentityActionRequired(saEmail),
          serviceAccountEmail: saEmail,
        };
      }

      let token: string;
      try {
        token = await this.getGoogleCloudIdentityToken();
      } catch (err) {
        const msg = `Unable to obtain Cloud Identity OAuth2 token from GCE metadata server (${err instanceof Error ? err.message : 'unavailable'}).`;
        return {
          syncMode: 'jit_claims_only',
          groups: [],
          warning: msg,
          actionRequired: buildCloudIdentityActionRequired(saEmail),
          serviceAccountEmail: saEmail,
          readFailed: true,
          readError: msg,
        };
      }

      const discovered: DiscoveredIdpGroup[] = [];
      let pageToken = '';
      try {
        for (let page = 0; page < MAX_DISCOVER_PAGES; page += 1) {
          const url = new URL(`${CLOUD_IDENTITY_BASE_URL}/groups`);
          url.searchParams.set('parent', `customers/${customerId}`);
          url.searchParams.set('view', 'BASIC');
          url.searchParams.set('pageSize', String(CLOUD_IDENTITY_PAGE_SIZE));
          if (pageToken) {
            url.searchParams.set('pageToken', pageToken);
          }

          const res = await this.fetchWithRetry(url.toString(), {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
          });
          if (res.status === 401 || res.status === 403) {
            const msg = `Cloud Identity Groups API returned HTTP ${res.status} (insufficient Workspace Groups Reader role).`;
            return {
              syncMode: 'jit_claims_only',
              groups: [],
              warning: msg,
              actionRequired: buildCloudIdentityActionRequired(saEmail),
              serviceAccountEmail: saEmail,
              readFailed: true,
              readError: msg,
            };
          }
          if (!res.ok) {
            const msg = `Cloud Identity Groups API returned HTTP ${res.status}.`;
            return {
              syncMode: 'jit_claims_only',
              groups: [],
              warning: msg,
              actionRequired: buildCloudIdentityActionRequired(saEmail),
              serviceAccountEmail: saEmail,
              readFailed: true,
              readError: msg,
            };
          }

          const body = (await res.json()) as {
            groups?: CloudIdentityGroupDoc[];
            nextPageToken?: string;
          };
          for (const g of body.groups ?? []) {
            const groupId = g.groupKey?.id?.trim() || g.name?.trim() || '';
            if (!groupId) continue;
            discovered.push({
              groupId,
              displayName: g.displayName?.trim() || groupId,
              resourceName: g.name?.trim() || undefined,
              provider: 'gcp_cloud_identity',
            });
          }

          pageToken = body.nextPageToken?.trim() || '';
          if (!pageToken) break;
        }
      } catch (err) {
        const msg = `Cloud Identity Groups API request failed: ${err instanceof Error ? err.message : 'network error'}.`;
        return {
          syncMode: 'jit_claims_only',
          groups: [],
          warning: msg,
          actionRequired: buildCloudIdentityActionRequired(saEmail),
          serviceAccountEmail: saEmail,
          readFailed: true,
          readError: msg,
        };
      }

      if (discovered.length === 0) {
        return {
          syncMode: 'jit_claims_only',
          groups: [],
          warning:
            `Cloud Identity Groups API returned 0 visible groups for customer '${customerId}' ` +
            `(Google returns an empty list when the service account lacks the Workspace Groups Reader role or no groups exist yet).`,
          actionRequired: buildCloudIdentityActionRequired(saEmail),
          serviceAccountEmail: saEmail,
          readFailed: false,
          readError: null,
        };
      }

      return {
        syncMode: 'directory_api_live',
        groups: discovered,
        warning: null,
        actionRequired: null,
        serviceAccountEmail: saEmail,
        readFailed: false,
        readError: null,
      };
    }

    // Microsoft Entra ID Graph API
    const tokenResult = await this.getEntraGraphToken(idpConfig);
    if (!tokenResult.ok) {
      return {
        syncMode: 'jit_claims_only',
        groups: [],
        warning: tokenResult.warning,
        actionRequired: tokenResult.actionRequired,
        serviceAccountEmail: null,
        readFailed: tokenResult.readFailed,
        readError: tokenResult.readFailed ? tokenResult.warning : null,
      };
    }

    const discovered: DiscoveredIdpGroup[] = [];
    let nextUrl = `${GRAPH_BASE_URL}/groups?$select=id,displayName,mail&$top=100`;
    try {
      for (let page = 0; page < MAX_DISCOVER_PAGES && nextUrl; page += 1) {
        if (!nextUrl.startsWith(`${GRAPH_BASE_URL}/`)) {
          break;
        }
        const res = await this.fetchWithRetry(nextUrl, {
          method: 'GET',
          headers: { Authorization: `Bearer ${tokenResult.token}` },
        });
        if (res.status === 401 || res.status === 403) {
          const msg = `Microsoft Graph /groups returned HTTP ${res.status} (missing application permissions).`;
          return {
            syncMode: 'jit_claims_only',
            groups: [],
            warning: msg,
            actionRequired: buildEntraActionRequired(),
            serviceAccountEmail: null,
            readFailed: true,
            readError: msg,
          };
        }
        if (!res.ok) {
          const msg = `Microsoft Graph /groups returned HTTP ${res.status}.`;
          return {
            syncMode: 'jit_claims_only',
            groups: [],
            warning: msg,
            actionRequired: buildEntraActionRequired(),
            serviceAccountEmail: null,
            readFailed: true,
            readError: msg,
          };
        }

        const body = (await res.json()) as {
          value?: GraphGroupDoc[];
          '@odata.nextLink'?: string;
        };
        for (const g of body.value ?? []) {
          const groupId = g.id?.trim() || '';
          if (!groupId) continue;
          discovered.push({
            groupId,
            displayName: g.displayName?.trim() || g.mail?.trim() || groupId,
            provider: 'entra_id',
          });
        }
        nextUrl = body['@odata.nextLink']?.trim() || '';
      }
    } catch (err) {
      const msg = `Microsoft Graph group discovery failed: ${err instanceof Error ? err.message : 'network error'}.`;
      return {
        syncMode: 'jit_claims_only',
        groups: [],
        warning: msg,
        actionRequired: buildEntraActionRequired(),
        serviceAccountEmail: null,
        readFailed: true,
        readError: msg,
      };
    }

    return {
      syncMode: 'directory_api_live',
      groups: discovered,
      warning: null,
      actionRequired: null,
      serviceAccountEmail: null,
      readFailed: false,
      readError: null,
    };
  }

  /**
   * Fetches all directory users & their active/disabled employment status for
   * `platform_managed` mode (where IdP syncs user roster + offboarding lifecycle
   * while roles and team assignments are managed inside the platform — zero
   * group mappings required).
   */
  public async fetchAllDirectoryUsers(
    idpConfig: IdpDirectoryConfig,
    mappings?: IdpGroupMapping[],
  ): Promise<IdpMappedMembershipsResult> {
    const provider = idpConfig.activeProvider;
    const saEmail =
      provider === 'gcp_cloud_identity'
        ? await this.getControlPlaneServiceAccountEmail()
        : null;

    if (provider === 'standalone_local' || provider === 'self_serve') {
      return {
        syncMode: 'standalone_local',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: true,
        truncated: false,
        warning: null,
        actionRequired: null,
        serviceAccountEmail: null,
      };
    }

    if (provider === 'saml_sso') {
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning:
          'SAML 2.0 does not expose a directory user-listing API; users are provisioned live (JIT) on SAML SSO sign-in or via SCIM 2.0.',
        actionRequired: null,
        serviceAccountEmail: null,
      };
    }

    if (provider === 'generic_oidc') {
      if (isOktaDirectorySource(idpConfig)) {
        return this.fetchAllOktaDirectoryUsers(idpConfig);
      }
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning:
          'Generic OIDC does not expose a standard directory user-listing API; users are provisioned live (JIT) on OIDC SSO sign-in while roles and team assignments remain platform-managed.',
        actionRequired: null,
        serviceAccountEmail: null,
      };
    }

    if (provider === 'entra_id') {
      return this.fetchAllEntraDirectoryUsers(idpConfig);
    }

    return this.fetchAllGoogleDirectoryUsers(idpConfig, mappings ?? [], saEmail);
  }

  private async fetchAllEntraDirectoryUsers(
    idpConfig: IdpDirectoryConfig,
  ): Promise<IdpMappedMembershipsResult> {
    const tokenResult = await this.getEntraGraphToken(idpConfig);
    if (!tokenResult.ok) {
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning: tokenResult.warning,
        actionRequired: tokenResult.actionRequired,
        serviceAccountEmail: null,
        readFailed: tokenResult.readFailed,
        readError: tokenResult.readFailed ? tokenResult.warning : null,
      };
    }

    const memberByEmail = new Map<string, IdpDirectoryMember>();
    let nextUrl = `${GRAPH_BASE_URL}/users?$select=id,displayName,mail,userPrincipalName,accountEnabled&$top=${ENTRA_PAGE_SIZE}`;

    try {
      for (let page = 0; page < MAX_MEMBERSHIP_PAGES && nextUrl; page += 1) {
        if (!nextUrl.startsWith(`${GRAPH_BASE_URL}/`)) {
          break;
        }
        const res = await this.fetchWithRetry(nextUrl, {
          method: 'GET',
          headers: { Authorization: `Bearer ${tokenResult.token}` },
        });
        if (res.status === 401 || res.status === 403) {
          const msg = `Microsoft Graph /users returned HTTP ${res.status} (missing Application permission User.Read.All).`;
          return {
            syncMode: 'jit_claims_only',
            groupsDiscovered: 0,
            members: [],
            allMappedGroupsSucceeded: false,
            truncated: false,
            warning: msg,
            actionRequired: buildEntraActionRequired(),
            serviceAccountEmail: null,
            readFailed: true,
            readError: msg,
          };
        }
        if (!res.ok) {
          const msg = `Microsoft Graph /users returned HTTP ${res.status}.`;
          return {
            syncMode: 'jit_claims_only',
            groupsDiscovered: 0,
            members: [],
            allMappedGroupsSucceeded: false,
            truncated: false,
            warning: msg,
            actionRequired: buildEntraActionRequired(),
            serviceAccountEmail: null,
            readFailed: true,
            readError: msg,
          };
        }

        const body = (await res.json()) as {
          value?: GraphUserDoc[];
          '@odata.nextLink'?: string;
        };
        for (const u of body.value ?? []) {
          const email = (u.mail || u.userPrincipalName || '').trim().toLowerCase();
          if (!email || !email.includes('@')) continue;
          const enabled = u.accountEnabled !== false;
          const existing = memberByEmail.get(email);
          if (existing) {
            existing.accountEnabled = existing.accountEnabled && enabled;
          } else {
            memberByEmail.set(email, {
              email,
              displayName: u.displayName?.trim() || deriveDisplayNameFromEmail(email),
              idpSubject: u.id?.trim() || `entra:${email}`,
              accountEnabled: enabled,
              groupIds: [],
            });
          }
        }

        nextUrl = body['@odata.nextLink']?.trim() || '';
      }
    } catch (err) {
      const msg = `Microsoft Graph /users directory sync failed: ${err instanceof Error ? err.message : 'network error'}.`;
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning: msg,
        actionRequired: buildEntraActionRequired(),
        serviceAccountEmail: null,
        readFailed: true,
        readError: msg,
      };
    }

    const truncated = Boolean(nextUrl);
    return {
      syncMode: 'directory_api_live',
      groupsDiscovered: 0,
      members: Array.from(memberByEmail.values()),
      allMappedGroupsSucceeded: true,
      truncated,
      warning: truncated
        ? `Microsoft Entra ID /users exceeded the ${MAX_MEMBERSHIP_PAGES * ENTRA_PAGE_SIZE}-user pagination cap; auto-offboarding paused for safety.`
        : null,
      actionRequired: null,
      serviceAccountEmail: null,
      readFailed: false,
      readError: null,
    };
  }

  private async fetchAllGoogleDirectoryUsers(
    idpConfig: IdpConfig,
    mappings: IdpGroupMapping[],
    saEmail: string | null,
  ): Promise<IdpMappedMembershipsResult> {
    const customerId = this.resolveGcpCustomerId(idpConfig);
    if (!customerId) {
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning:
          'Google Cloud Identity Customer ID (e.g. C0xxxxxxx) is not configured. Directory user sync is inactive.',
        actionRequired: buildCloudIdentityActionRequired(saEmail),
        serviceAccountEmail: saEmail,
      };
    }

    // Primary path: Google Workspace Admin SDK Directory API (returns ALL active, suspended & archived users)
    let adminFallbackReason: string | null = null;
    try {
      const adminToken = await this.getGoogleAdminDirectoryToken();
      const memberByEmail = new Map<string, IdpDirectoryMember>();
      let pageToken = '';
      let adminSucceeded = true;

      for (let page = 0; page < MAX_MEMBERSHIP_PAGES; page += 1) {
        const url = new URL(`${ADMIN_DIRECTORY_BASE_URL}/users`);
        url.searchParams.set('customer', customerId);
        url.searchParams.set('projection', 'basic');
        url.searchParams.set('maxResults', '500');
        if (pageToken) {
          url.searchParams.set('pageToken', pageToken);
        }

        const res = await this.fetchWithRetry(url.toString(), {
          method: 'GET',
          headers: { Authorization: `Bearer ${adminToken}` },
        });

        if (res.status === 401 || res.status === 403 || res.status === 404) {
          adminSucceeded = false;
          adminFallbackReason = `HTTP ${res.status}`;
          break;
        }
        if (!res.ok) {
          adminSucceeded = false;
          adminFallbackReason = `HTTP ${res.status}`;
          break;
        }

        const body = (await res.json()) as {
          users?: AdminDirectoryUserDoc[];
          nextPageToken?: string;
        };
        for (const u of body.users ?? []) {
          const email = u.primaryEmail?.trim().toLowerCase() ?? '';
          if (!email || !email.includes('@')) continue;
          const accountEnabled = !(u.suspended === true || u.archived === true);
          const displayName =
            u.name?.fullName?.trim() ||
            [u.name?.givenName, u.name?.familyName].filter(Boolean).join(' ').trim() ||
            deriveDisplayNameFromEmail(email);
          const idpSubject = u.id?.trim() || `gcp:${email}`;
          const existing = memberByEmail.get(email);
          if (existing) {
            existing.accountEnabled = existing.accountEnabled && accountEnabled;
          } else {
            memberByEmail.set(email, {
              email,
              displayName,
              idpSubject,
              accountEnabled,
              groupIds: [],
            });
          }
        }

        pageToken = body.nextPageToken?.trim() || '';
        if (!pageToken) break;
      }

      if (adminSucceeded) {
        const truncated = Boolean(pageToken);
        return {
          syncMode: 'directory_api_live',
          groupsDiscovered: 0,
          members: Array.from(memberByEmail.values()),
          allMappedGroupsSucceeded: true,
          truncated,
          warning: truncated
            ? `Google Workspace Admin SDK /users exceeded the ${MAX_MEMBERSHIP_PAGES * 500}-user pagination cap; auto-offboarding paused for safety.`
            : null,
          actionRequired: null,
          serviceAccountEmail: saEmail,
        };
      }
    } catch (err) {
      adminFallbackReason = err instanceof Error ? err.message : 'token/network error';
    }

    // Graceful Fallback: Cloud Identity Groups API (using configured mappings or all discovered groups)
    const adminGuidanceNote =
      `Google Admin SDK Directory API (admin.directory.user.readonly) was unavailable (${adminFallbackReason ?? 'forbidden'}); ` +
      `fell back to Cloud Identity Groups API. Granting User Management Reader / admin.directory.user.readonly enables direct all-user sync without groups.`;

    const providerMappings = mappings.filter((m) => m.idpProvider === 'gcp_cloud_identity');
    let fallbackMappings: IdpGroupMapping[] = providerMappings;

    if (fallbackMappings.length === 0) {
      const discovered = await this.discoverGroups(idpConfig);
      if (discovered.syncMode !== 'directory_api_live' || discovered.groups.length === 0) {
        const combined = [adminGuidanceNote, discovered.warning].filter(Boolean).join(' ');
        return {
          syncMode: 'jit_claims_only',
          groupsDiscovered: 0,
          members: [],
          allMappedGroupsSucceeded: false,
          truncated: false,
          warning: combined,
          actionRequired: discovered.actionRequired ?? buildCloudIdentityActionRequired(saEmail),
          serviceAccountEmail: saEmail,
          readFailed: true,
          readError: discovered.readError || discovered.warning || adminGuidanceNote,
        };
      }
      fallbackMappings = discovered.groups.map((g, idx) => ({
        mappingId: `discovered-user-sync-${idx + 1}`,
        idpProvider: 'gcp_cloud_identity',
        idpGroupId: g.resourceName || g.groupId,
        idpGroupName: g.displayName || g.groupId,
        orgId: '',
        buId: '',
        teamId: '',
        assignedRole: 'developer',
        priority: 100,
      }));
    }

    const groupResult = await this.fetchGoogleCloudIdentityMemberships(
      idpConfig,
      fallbackMappings,
      saEmail,
    );
    const combinedWarning = [adminGuidanceNote, groupResult.warning]
      .filter((w): w is string => Boolean(w && w.trim().length > 0))
      .join(' ');
    return {
      ...groupResult,
      warning: combinedWarning || null,
    };
  }

  public async fetchMappedMemberships(
    idpConfig: IdpDirectoryConfig,
    mappings: IdpGroupMapping[],
  ): Promise<IdpMappedMembershipsResult> {
    const provider = idpConfig.activeProvider;
    const saEmail =
      provider === 'gcp_cloud_identity'
        ? await this.getControlPlaneServiceAccountEmail()
        : null;

    if (provider === 'standalone_local' || provider === 'self_serve') {
      return {
        syncMode: 'standalone_local',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: true,
        truncated: false,
        warning: null,
        actionRequired: null,
        serviceAccountEmail: null,
      };
    }

    if (provider === 'saml_sso') {
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning:
          'SAML 2.0 relies on live JIT assertion group claims during SSO login or SCIM 2.0 provisioning; local offboarding enforcement still runs.',
        actionRequired: null,
        serviceAccountEmail: null,
      };
    }

    if (provider === 'generic_oidc') {
      if (isOktaDirectorySource(idpConfig)) {
        const oktaMappings = mappings.filter((m) => m.idpProvider === 'generic_oidc');
        if (oktaMappings.length === 0) {
          const probe = await this.discoverOktaGroups(idpConfig);
          return {
            syncMode: 'jit_claims_only',
            groupsDiscovered: probe.groups.length,
            members: [],
            allMappedGroupsSucceeded: false,
            truncated: false,
            warning:
              probe.warning ??
              `Connected to Okta directory (${probe.groups.length} groups discovered), but no group-to-team mappings are configured yet.`,
            actionRequired: probe.actionRequired,
            serviceAccountEmail: null,
            readFailed: probe.readFailed ?? false,
            readError: probe.readFailed ? (probe.readError ?? probe.warning) : null,
          };
        }
        return this.fetchOktaMappedMemberships(idpConfig, oktaMappings);
      }
      const claim = idpConfig.oidcGroupsClaim || 'groups';
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning: `Generic OIDC relies on live JIT group claims ('${claim}') during SSO login; local offboarding enforcement still runs.`,
        actionRequired: null,
        serviceAccountEmail: null,
      };
    }

    const providerMappings = mappings.filter((m) => m.idpProvider === provider);
    if (providerMappings.length === 0) {
      const probe = await this.discoverGroups(idpConfig);
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: probe.groups.length,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning:
          probe.warning ??
          `Connected to ${provider} directory (${probe.groups.length} groups discovered), but no group-to-team mappings are configured yet.`,
        actionRequired: probe.actionRequired,
        serviceAccountEmail: probe.serviceAccountEmail,
        readFailed: probe.readFailed ?? false,
        readError: probe.readFailed ? (probe.readError ?? probe.warning) : null,
      };
    }

    if (provider === 'gcp_cloud_identity') {
      return this.fetchGoogleCloudIdentityMemberships(idpConfig, providerMappings, saEmail);
    }

    return this.fetchEntraGraphMemberships(idpConfig, providerMappings);
  }

  private async fetchGoogleCloudIdentityMemberships(
    idpConfig: IdpConfig,
    providerMappings: IdpGroupMapping[],
    saEmail: string | null,
  ): Promise<IdpMappedMembershipsResult> {
    const customerId = this.resolveGcpCustomerId(idpConfig);
    if (!customerId) {
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning:
          'Google Cloud Identity Customer ID (e.g. C0xxxxxxx) is not configured. Falling back to local enforcement.',
        actionRequired: buildCloudIdentityActionRequired(saEmail),
        serviceAccountEmail: saEmail,
      };
    }

    let token: string;
    try {
      token = await this.getGoogleCloudIdentityToken();
    } catch (err) {
      const msg = `Cloud Identity OAuth2 token unavailable (${err instanceof Error ? err.message : 'metadata unreachable'}).`;
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning: msg,
        actionRequired: buildCloudIdentityActionRequired(saEmail),
        serviceAccountEmail: saEmail,
        readFailed: true,
        readError: msg,
      };
    }

    const memberByEmail = new Map<string, IdpDirectoryMember>();
    const groupWarnings: string[] = [];
    const missingGroups: MissingIdpGroup[] = [];
    const groupMemberCounts: Record<string, number> = {};
    const skippedNestedGroupSet = new Set<string>();
    let groupsDiscovered = 0;
    let failedGroups = 0;
    let truncated = false;

    try {
      for (const mapping of providerMappings) {
        const groupName = mapping.idpGroupName?.trim() || mapping.idpGroupId;
        let groupResourceName = mapping.idpGroupId.trim();
        if (!groupResourceName.startsWith('groups/')) {
          const lookupUrl = `${CLOUD_IDENTITY_BASE_URL}/groups:lookup?groupKey.id=${encodeURIComponent(groupResourceName)}`;
          const lookupRes = await this.fetchWithRetry(lookupUrl, {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
          });
          if (lookupRes.status === 401 || lookupRes.status === 403) {
            const msg = `Cloud Identity groups:lookup returned HTTP ${lookupRes.status} (missing Groups Reader role).`;
            return {
              syncMode: 'jit_claims_only',
              groupsDiscovered: 0,
              members: [],
              allMappedGroupsSucceeded: false,
              truncated: false,
              warning: msg,
              actionRequired: buildCloudIdentityActionRequired(saEmail),
              serviceAccountEmail: saEmail,
              readFailed: true,
              readError: msg,
            };
          }
          if (lookupRes.status === 404) {
            missingGroups.push({ groupId: mapping.idpGroupId, groupName, status: 404 });
            groupWarnings.push(
              `Group ${formatGroupDisplayLabel(mapping.idpGroupId, groupName)} returned HTTP 404 (not found or deleted).`,
            );
            continue;
          }
          if (!lookupRes.ok) {
            failedGroups += 1;
            groupWarnings.push(
              `Group '${mapping.idpGroupId}' could not be resolved (HTTP ${lookupRes.status}).`,
            );
            continue;
          }
          const lookupDoc = (await lookupRes.json()) as { name?: string };
          if (!lookupDoc.name) {
            failedGroups += 1;
            groupWarnings.push(`Group '${mapping.idpGroupId}' lookup returned no resource name.`);
            continue;
          }
          groupResourceName = lookupDoc.name.trim();
        }

        let pageToken = '';
        let groupListed = false;
        let useDirectFallback = false;
        let groupFailed = false;
        let groupMissing = false;
        const groupSeenEmails = new Set<string>();

        for (let page = 0; page < MAX_MEMBERSHIP_PAGES; page += 1) {
          // Prefer transitive memberships to support nested Google Groups; gracefully fall back to direct list.
          const listUrl = useDirectFallback
            ? new URL(`${CLOUD_IDENTITY_BASE_URL}/${groupResourceName}/memberships`)
            : new URL(`${CLOUD_IDENTITY_BASE_URL}/${groupResourceName}/memberships:searchTransitiveMemberships`);
          if (useDirectFallback) {
            listUrl.searchParams.set('view', 'FULL');
          }
          listUrl.searchParams.set('pageSize', String(CLOUD_IDENTITY_PAGE_SIZE));
          if (pageToken) {
            listUrl.searchParams.set('pageToken', pageToken);
          }

          const listRes = await this.fetchWithRetry(listUrl.toString(), {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
          });
          // Non-Enterprise Google Workspace / Cloud Identity editions return HTTP 403 for
          // searchTransitiveMemberships; fall back to the direct memberships list (same as 400/404/501).
          if (
            !listRes.ok &&
            !useDirectFallback &&
            page === 0 &&
            (listRes.status === 400 ||
              listRes.status === 403 ||
              listRes.status === 404 ||
              listRes.status === 501)
          ) {
            useDirectFallback = true;
            page -= 1;
            continue;
          }
          if (listRes.status === 401 || listRes.status === 403) {
            const msg = `Cloud Identity memberships list returned HTTP ${listRes.status} (missing Groups Reader role).`;
            return {
              syncMode: 'jit_claims_only',
              groupsDiscovered: 0,
              members: [],
              allMappedGroupsSucceeded: false,
              truncated: false,
              warning: msg,
              actionRequired: buildCloudIdentityActionRequired(saEmail),
              serviceAccountEmail: saEmail,
              readFailed: true,
              readError: msg,
            };
          }
          if (listRes.status === 404) {
            groupMissing = true;
            missingGroups.push({ groupId: mapping.idpGroupId, groupName, status: 404 });
            groupWarnings.push(
              `Group ${formatGroupDisplayLabel(mapping.idpGroupId, groupName)} returned HTTP 404 (not found or deleted).`,
            );
            break;
          }
          if (!listRes.ok) {
            groupFailed = true;
            groupWarnings.push(
              `Memberships list for '${mapping.idpGroupId}' returned HTTP ${listRes.status}.`,
            );
            break;
          }
          groupListed = true;

          const body = (await listRes.json()) as {
            memberships?: CloudIdentityMembershipDoc[];
            nextPageToken?: string;
          };
          for (const m of body.memberships ?? []) {
            // searchTransitiveMemberships omits `type` and identifies nested groups via `member: "groups/..."`.
            const memberResource = (m.member ?? '').trim().toLowerCase();
            if (
              (m.type && m.type.toUpperCase() === 'GROUP') ||
              memberResource.startsWith('groups/')
            ) {
              const nestedEmail = extractCloudIdentityMemberEmail(m);
              if (nestedEmail) {
                skippedNestedGroupSet.add(nestedEmail);
              } else if (memberResource.startsWith('groups/')) {
                skippedNestedGroupSet.add(memberResource);
              }
              continue;
            }
            const email = extractCloudIdentityMemberEmail(m);
            if (!email || !email.includes('@')) continue;
            groupSeenEmails.add(email);

            const existing = memberByEmail.get(email);
            const groupTags = [mapping.idpGroupId, groupResourceName];
            if (existing) {
              for (const tag of groupTags) {
                if (!existing.groupIds.includes(tag)) {
                  existing.groupIds.push(tag);
                }
              }
            } else {
              memberByEmail.set(email, {
                email,
                displayName: m.displayName?.trim() || deriveDisplayNameFromEmail(email),
                idpSubject: m.name?.trim() || m.member?.trim() || `gcp:${email}`,
                accountEnabled: true,
                groupIds: Array.from(new Set(groupTags)),
              });
            }
          }

          pageToken = body.nextPageToken?.trim() || '';
          if (!pageToken) break;
        }
        if (!groupFailed && !groupMissing && pageToken) {
          truncated = true;
          groupWarnings.push(
            `Group '${mapping.idpGroupId}' exceeded the ${MAX_MEMBERSHIP_PAGES * CLOUD_IDENTITY_PAGE_SIZE}-member pagination cap; auto-offboarding paused for safety.`,
          );
        }
        if (groupFailed) {
          failedGroups += 1;
        } else if (!groupMissing && groupListed) {
          groupsDiscovered += 1;
          groupMemberCounts[mapping.idpGroupId] = groupSeenEmails.size;
        }
      }
    } catch (err) {
      const msg = `Cloud Identity directory sync request failed: ${err instanceof Error ? err.message : 'network error'}.`;
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning: msg,
        actionRequired: buildCloudIdentityActionRequired(saEmail),
        serviceAccountEmail: saEmail,
        readFailed: true,
        readError: msg,
      };
    }

    const skippedNestedGroups = Array.from(skippedNestedGroupSet);

    if (groupsDiscovered === 0) {
      if (missingGroups.length > 0 && failedGroups === 0) {
        return {
          syncMode: 'directory_api_live',
          groupsDiscovered: 0,
          members: [],
          allMappedGroupsSucceeded: true,
          truncated,
          warning: groupWarnings.length > 0 ? groupWarnings.join(' ') : null,
          actionRequired: null,
          serviceAccountEmail: saEmail,
          missingGroups,
          failedGroupsCount: 0,
          groupMemberCounts,
          skippedNestedGroups,
          readFailed: false,
          readError: null,
        };
      }
      const msg =
        groupWarnings.join(' ') ||
        'None of the configured Google Cloud Identity groups could be queried.';
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated,
        warning: msg,
        actionRequired: buildCloudIdentityActionRequired(saEmail),
        serviceAccountEmail: saEmail,
        missingGroups,
        failedGroupsCount: failedGroups,
        groupMemberCounts,
        skippedNestedGroups,
        readFailed: true,
        readError: msg,
      };
    }

    // ACC-02: Optional Admin SDK Directory check to flag suspended Workspace accounts as accountEnabled=false
    if (memberByEmail.size > 0) {
      const suspendedCheck = await this.fetchGoogleSuspendedUserEmails(customerId);
      if (suspendedCheck.ok) {
        for (const member of memberByEmail.values()) {
          if (suspendedCheck.suspendedEmails.has(member.email.toLowerCase())) {
            member.accountEnabled = false;
          }
        }
      } else if (suspendedCheck.warning) {
        groupWarnings.push(suspendedCheck.warning);
      }
    }

    return {
      syncMode: 'directory_api_live',
      groupsDiscovered,
      members: Array.from(memberByEmail.values()),
      allMappedGroupsSucceeded:
        failedGroups === 0 && groupsDiscovered + missingGroups.length === providerMappings.length,
      truncated,
      warning: groupWarnings.length > 0 ? groupWarnings.join(' ') : null,
      actionRequired: null,
      serviceAccountEmail: saEmail,
      missingGroups,
      failedGroupsCount: failedGroups,
      groupMemberCounts,
      skippedNestedGroups,
      readFailed: false,
      readError: null,
    };
  }

  private async fetchEntraGraphMemberships(
    idpConfig: IdpDirectoryConfig,
    providerMappings: IdpGroupMapping[],
  ): Promise<IdpMappedMembershipsResult> {
    const tokenResult = await this.getEntraGraphToken(idpConfig);
    if (!tokenResult.ok) {
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning: tokenResult.warning,
        actionRequired: tokenResult.actionRequired,
        serviceAccountEmail: null,
        readFailed: tokenResult.readFailed,
        readError: tokenResult.readFailed ? tokenResult.warning : null,
      };
    }

    const memberByEmail = new Map<string, IdpDirectoryMember>();
    const groupWarnings: string[] = [];
    const missingGroups: MissingIdpGroup[] = [];
    const groupMemberCounts: Record<string, number> = {};
    let groupsDiscovered = 0;
    let failedGroups = 0;
    let truncated = false;

    try {
      for (const mapping of providerMappings) {
        const groupName = mapping.idpGroupName?.trim() || mapping.idpGroupId;
        let nextUrl =
          `${GRAPH_BASE_URL}/groups/${encodeURIComponent(mapping.idpGroupId)}` +
          `/transitiveMembers/microsoft.graph.user?$select=id,displayName,mail,userPrincipalName,accountEnabled&$top=${ENTRA_PAGE_SIZE}`;
        let groupListed = false;
        let groupFailed = false;
        let groupMissing = false;
        const groupSeenEmails = new Set<string>();

        for (let page = 0; page < MAX_MEMBERSHIP_PAGES && nextUrl; page += 1) {
          if (!nextUrl.startsWith(`${GRAPH_BASE_URL}/`)) {
            break;
          }
          const res = await this.fetchWithRetry(nextUrl, {
            method: 'GET',
            headers: { Authorization: `Bearer ${tokenResult.token}` },
          });
          if (res.status === 401 || res.status === 403) {
            const msg = `Microsoft Graph transitiveMembers returned HTTP ${res.status} (missing GroupMember.Read.All / User.Read.All).`;
            return {
              syncMode: 'jit_claims_only',
              groupsDiscovered: 0,
              members: [],
              allMappedGroupsSucceeded: false,
              truncated: false,
              warning: msg,
              actionRequired: buildEntraActionRequired(),
              serviceAccountEmail: null,
              readFailed: true,
              readError: msg,
            };
          }
          if (res.status === 404) {
            groupMissing = true;
            missingGroups.push({ groupId: mapping.idpGroupId, groupName, status: 404 });
            groupWarnings.push(
              `Entra group ${formatGroupDisplayLabel(mapping.idpGroupId, groupName)} returned HTTP 404 (not found or deleted).`,
            );
            break;
          }
          if (!res.ok) {
            groupFailed = true;
            groupWarnings.push(
              `Entra group '${mapping.idpGroupId}' returned HTTP ${res.status}.`,
            );
            break;
          }
          groupListed = true;

          const body = (await res.json()) as {
            value?: GraphUserDoc[];
            '@odata.nextLink'?: string;
          };
          for (const u of body.value ?? []) {
            const email = (u.mail || u.userPrincipalName || '').trim().toLowerCase();
            if (!email || !email.includes('@')) continue;
            groupSeenEmails.add(email);
            const enabled = u.accountEnabled !== false;
            const existing = memberByEmail.get(email);
            if (existing) {
              existing.accountEnabled = existing.accountEnabled && enabled;
              if (!existing.groupIds.includes(mapping.idpGroupId)) {
                existing.groupIds.push(mapping.idpGroupId);
              }
            } else {
              memberByEmail.set(email, {
                email,
                displayName: u.displayName?.trim() || deriveDisplayNameFromEmail(email),
                idpSubject: u.id?.trim() || `entra:${email}`,
                accountEnabled: enabled,
                groupIds: [mapping.idpGroupId],
              });
            }
          }

          nextUrl = body['@odata.nextLink']?.trim() || '';
        }

        if (!groupFailed && !groupMissing && nextUrl) {
          truncated = true;
          groupWarnings.push(
            `Entra group '${mapping.idpGroupId}' exceeded the ${MAX_MEMBERSHIP_PAGES * ENTRA_PAGE_SIZE}-member pagination cap; auto-offboarding paused for safety.`,
          );
        }
        if (groupFailed) {
          failedGroups += 1;
        } else if (!groupMissing && groupListed) {
          groupsDiscovered += 1;
          groupMemberCounts[mapping.idpGroupId] = groupSeenEmails.size;
        }
      }
    } catch (err) {
      const msg = `Microsoft Graph directory sync failed: ${err instanceof Error ? err.message : 'network error'}.`;
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning: msg,
        actionRequired: buildEntraActionRequired(),
        serviceAccountEmail: null,
        readFailed: true,
        readError: msg,
      };
    }

    if (groupsDiscovered === 0) {
      if (missingGroups.length > 0 && failedGroups === 0) {
        return {
          syncMode: 'directory_api_live',
          groupsDiscovered: 0,
          members: [],
          allMappedGroupsSucceeded: true,
          truncated,
          warning: groupWarnings.length > 0 ? groupWarnings.join(' ') : null,
          actionRequired: null,
          serviceAccountEmail: null,
          missingGroups,
          failedGroupsCount: 0,
          groupMemberCounts,
          readFailed: false,
          readError: null,
        };
      }
      const msg =
        groupWarnings.join(' ') ||
        'None of the configured Microsoft Entra ID groups could be queried.';
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated,
        warning: msg,
        actionRequired: buildEntraActionRequired(),
        serviceAccountEmail: null,
        missingGroups,
        failedGroupsCount: failedGroups,
        groupMemberCounts,
        readFailed: true,
        readError: msg,
      };
    }

    return {
      syncMode: 'directory_api_live',
      groupsDiscovered,
      members: Array.from(memberByEmail.values()),
      allMappedGroupsSucceeded:
        failedGroups === 0 && groupsDiscovered + missingGroups.length === providerMappings.length,
      truncated,
      warning: groupWarnings.length > 0 ? groupWarnings.join(' ') : null,
      actionRequired: null,
      serviceAccountEmail: null,
      missingGroups,
      failedGroupsCount: failedGroups,
      groupMemberCounts,
      readFailed: false,
      readError: null,
    };
  }

  /**
   * Queries Google Cloud Identity `searchDirectGroups` for an IAP or OIDC user's real group memberships
   * on first sign-in so users are immediately provisioned into their mapped BU/Team/Role.
   */
  public async lookupUserGroups(
    idpConfig: IdpConfig,
    email: string,
  ): Promise<IdpUserGroupsResult> {
    if (idpConfig.activeProvider !== 'gcp_cloud_identity') {
      return {
        syncMode:
          idpConfig.activeProvider === 'standalone_local' ||
          idpConfig.activeProvider === 'self_serve'
            ? 'standalone_local'
            : 'jit_claims_only',
        groups: [],
        warning: null,
      };
    }

    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail || !normalizedEmail.includes('@')) {
      return { syncMode: 'jit_claims_only', groups: [], warning: null };
    }

    let token: string;
    try {
      token = await this.getGoogleCloudIdentityToken();
    } catch (err) {
      return {
        syncMode: 'jit_claims_only',
        groups: [],
        warning: err instanceof Error ? err.message : 'metadata token unavailable',
      };
    }

    // Safely escape backslashes and single quotes for Cloud Identity CEL query syntax
    const escapedEmail = normalizedEmail.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const queryExpr = `member_key_id=='${escapedEmail}'`;
    const groups = new Set<string>();
    let pageToken = '';

    try {
      for (let page = 0; page < MAX_DISCOVER_PAGES; page += 1) {
        const url = new URL(
          `${CLOUD_IDENTITY_BASE_URL}/groups/-/memberships:searchDirectGroups`,
        );
        url.searchParams.set('query', queryExpr);
        url.searchParams.set('pageSize', '100');
        if (pageToken) {
          url.searchParams.set('pageToken', pageToken);
        }

        const res = await this.fetchImpl(url.toString(), {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(API_TIMEOUT_MS),
        });
        if (!res.ok) {
          return {
            syncMode: 'jit_claims_only',
            groups: [],
            warning: `Cloud Identity searchDirectGroups returned HTTP ${res.status}`,
          };
        }

        const body = (await res.json()) as {
          memberships?: CloudIdentitySearchGroupDoc[];
          nextPageToken?: string;
        };
        for (const item of body.memberships ?? []) {
          if (item.groupKey?.id) groups.add(item.groupKey.id.trim());
          if (item.group) groups.add(item.group.trim());
        }

        pageToken = body.nextPageToken?.trim() || '';
        if (!pageToken) break;
      }
    } catch (err) {
      return {
        syncMode: 'jit_claims_only',
        groups: [],
        warning: err instanceof Error ? err.message : 'network error',
      };
    }

    return {
      syncMode: 'directory_api_live',
      groups: Array.from(groups),
      warning: null,
    };
  }
}
