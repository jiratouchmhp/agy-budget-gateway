import type {
  DiscoveredIdpGroup,
  IdpConfig,
  IdpGroupMapping,
  IdpSyncMode,
} from '@agy/shared';
import type { AppConfig } from '../config.js';
import type { FetchImpl } from './litellmClient.js';

const CLOUD_IDENTITY_BASE_URL = 'https://cloudidentity.googleapis.com/v1';
const CLOUD_IDENTITY_SCOPE =
  'https://www.googleapis.com/auth/cloud-identity.groups.readonly';
const ADMIN_DIRECTORY_BASE_URL = 'https://admin.googleapis.com/admin/directory/v1';
const ADMIN_DIRECTORY_USER_READONLY_SCOPE =
  'https://www.googleapis.com/auth/admin.directory.user.readonly';
const GRAPH_BASE_URL = 'https://graph.microsoft.com/v1.0';
const GCE_METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const GCE_METADATA_EMAIL_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email';

const METADATA_TIMEOUT_MS = 2_500;
const API_TIMEOUT_MS = 10_000;
const TOKEN_CACHE_TTL_MS = 45 * 60 * 1000;
const MAX_DISCOVER_PAGES = 10;
const MAX_MEMBERSHIP_PAGES = 100;

export interface IdpDirectorySyncOptions {
  fetchImpl?: FetchImpl;
  metadataTokenFetcher?: (scope?: string) => Promise<string>;
  saEmailFetcher?: () => Promise<string | null>;
  now?: () => number;
}

export interface IdpGroupDiscoverResult {
  syncMode: IdpSyncMode;
  groups: DiscoveredIdpGroup[];
  warning: string | null;
  actionRequired: string | null;
  serviceAccountEmail: string | null;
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

  private saEmailResolved = false;
  private cachedSaEmail: string | null = null;
  private cachedGcpToken: { token: string; expiresAtMs: number } | null = null;
  private cachedGcpAdminDirToken: { token: string; expiresAtMs: number } | null = null;
  private readonly cachedEntraTokens = new Map<
    string,
    { token: string; expiresAtMs: number }
  >();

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

        const res = await this.fetchImpl(url.toString(), {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(API_TIMEOUT_MS),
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
    idpConfig: IdpConfig,
  ): Promise<
    | { ok: true; token: string }
    | { ok: false; warning: string; actionRequired: string }
  > {
    const tenantId = idpConfig.entraTenantId.trim();
    const explicitConfigClientId =
      this.config.oidcClientId && this.config.oidcClientId !== 'agy-enterprise-control-plane'
        ? this.config.oidcClientId
        : '';
    const clientId = (idpConfig.entraClientId || explicitConfigClientId).trim();
    const clientSecret = this.config.oidcClientSecret.trim();

    if (!tenantId || !clientId || !clientSecret) {
      const missing: string[] = [];
      if (!tenantId) missing.push('entraTenantId');
      if (!clientId) missing.push('entraClientId');
      if (!clientSecret) missing.push('OIDC_CLIENT_SECRET');
      return {
        ok: false,
        warning: `Microsoft Graph directory sync unavailable: missing ${missing.join(', ')}. Falling back to JIT OIDC claims.`,
        actionRequired: buildEntraActionRequired(),
      };
    }

    const cacheKey = `${tenantId}:${clientId}`;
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
      const res = await this.fetchImpl(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      if (!res.ok) {
        return {
          ok: false,
          warning: `Microsoft Entra ID token request failed with HTTP ${res.status}. Falling back to JIT OIDC claims.`,
          actionRequired: buildEntraActionRequired(),
        };
      }
      const data = (await res.json()) as { access_token?: string; expires_in?: number };
      const token = data.access_token?.trim();
      if (!token) {
        return {
          ok: false,
          warning: 'Microsoft Entra ID token response omitted access_token. Falling back to JIT OIDC claims.',
          actionRequired: buildEntraActionRequired(),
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
      };
    }
  }

  private resolveGcpCustomerId(idpConfig: IdpConfig): string {
    return (idpConfig.gcpCustomerId || this.config.gcpDirectoryCustomerId || '').trim();
  }

  public async discoverGroups(idpConfig: IdpConfig): Promise<IdpGroupDiscoverResult> {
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
        return {
          syncMode: 'jit_claims_only',
          groups: [],
          warning: `Unable to obtain Cloud Identity OAuth2 token from GCE metadata server (${err instanceof Error ? err.message : 'unavailable'}).`,
          actionRequired: buildCloudIdentityActionRequired(saEmail),
          serviceAccountEmail: saEmail,
        };
      }

      const discovered: DiscoveredIdpGroup[] = [];
      let pageToken = '';
      try {
        for (let page = 0; page < MAX_DISCOVER_PAGES; page += 1) {
          const url = new URL(`${CLOUD_IDENTITY_BASE_URL}/groups`);
          url.searchParams.set('parent', `customers/${customerId}`);
          url.searchParams.set('view', 'BASIC');
          url.searchParams.set('pageSize', '100');
          if (pageToken) {
            url.searchParams.set('pageToken', pageToken);
          }

          const res = await this.fetchImpl(url.toString(), {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(API_TIMEOUT_MS),
          });
          if (res.status === 401 || res.status === 403) {
            return {
              syncMode: 'jit_claims_only',
              groups: [],
              warning: `Cloud Identity Groups API returned HTTP ${res.status} (insufficient Workspace Groups Reader role).`,
              actionRequired: buildCloudIdentityActionRequired(saEmail),
              serviceAccountEmail: saEmail,
            };
          }
          if (!res.ok) {
            return {
              syncMode: 'jit_claims_only',
              groups: [],
              warning: `Cloud Identity Groups API returned HTTP ${res.status}.`,
              actionRequired: buildCloudIdentityActionRequired(saEmail),
              serviceAccountEmail: saEmail,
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
        return {
          syncMode: 'jit_claims_only',
          groups: [],
          warning: `Cloud Identity Groups API request failed: ${err instanceof Error ? err.message : 'network error'}.`,
          actionRequired: buildCloudIdentityActionRequired(saEmail),
          serviceAccountEmail: saEmail,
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
        };
      }

      return {
        syncMode: 'directory_api_live',
        groups: discovered,
        warning: null,
        actionRequired: null,
        serviceAccountEmail: saEmail,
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
      };
    }

    const discovered: DiscoveredIdpGroup[] = [];
    let nextUrl = `${GRAPH_BASE_URL}/groups?$select=id,displayName,mail&$top=100`;
    try {
      for (let page = 0; page < MAX_DISCOVER_PAGES && nextUrl; page += 1) {
        if (!nextUrl.startsWith(`${GRAPH_BASE_URL}/`)) {
          break;
        }
        const res = await this.fetchImpl(nextUrl, {
          method: 'GET',
          headers: { Authorization: `Bearer ${tokenResult.token}` },
          signal: AbortSignal.timeout(API_TIMEOUT_MS),
        });
        if (res.status === 401 || res.status === 403) {
          return {
            syncMode: 'jit_claims_only',
            groups: [],
            warning: `Microsoft Graph /groups returned HTTP ${res.status} (missing application permissions).`,
            actionRequired: buildEntraActionRequired(),
            serviceAccountEmail: null,
          };
        }
        if (!res.ok) {
          return {
            syncMode: 'jit_claims_only',
            groups: [],
            warning: `Microsoft Graph /groups returned HTTP ${res.status}.`,
            actionRequired: buildEntraActionRequired(),
            serviceAccountEmail: null,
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
      return {
        syncMode: 'jit_claims_only',
        groups: [],
        warning: `Microsoft Graph group discovery failed: ${err instanceof Error ? err.message : 'network error'}.`,
        actionRequired: buildEntraActionRequired(),
        serviceAccountEmail: null,
      };
    }

    return {
      syncMode: 'directory_api_live',
      groups: discovered,
      warning: null,
      actionRequired: null,
      serviceAccountEmail: null,
    };
  }

  /**
   * Fetches all directory users & their active/disabled employment status for
   * `platform_managed` mode (where IdP syncs user roster + offboarding lifecycle
   * while roles and team assignments are managed inside the platform — zero
   * group mappings required).
   */
  public async fetchAllDirectoryUsers(
    idpConfig: IdpConfig,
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

    if (provider === 'generic_oidc') {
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
    idpConfig: IdpConfig,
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
      };
    }

    const memberByEmail = new Map<string, IdpDirectoryMember>();
    let nextUrl = `${GRAPH_BASE_URL}/users?$select=id,displayName,mail,userPrincipalName,accountEnabled&$top=100`;

    try {
      for (let page = 0; page < MAX_MEMBERSHIP_PAGES && nextUrl; page += 1) {
        if (!nextUrl.startsWith(`${GRAPH_BASE_URL}/`)) {
          break;
        }
        const res = await this.fetchImpl(nextUrl, {
          method: 'GET',
          headers: { Authorization: `Bearer ${tokenResult.token}` },
          signal: AbortSignal.timeout(API_TIMEOUT_MS),
        });
        if (res.status === 401 || res.status === 403) {
          return {
            syncMode: 'jit_claims_only',
            groupsDiscovered: 0,
            members: [],
            allMappedGroupsSucceeded: false,
            truncated: false,
            warning: `Microsoft Graph /users returned HTTP ${res.status} (missing Application permission User.Read.All).`,
            actionRequired: buildEntraActionRequired(),
            serviceAccountEmail: null,
          };
        }
        if (!res.ok) {
          return {
            syncMode: 'jit_claims_only',
            groupsDiscovered: 0,
            members: [],
            allMappedGroupsSucceeded: false,
            truncated: false,
            warning: `Microsoft Graph /users returned HTTP ${res.status}.`,
            actionRequired: buildEntraActionRequired(),
            serviceAccountEmail: null,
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
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning: `Microsoft Graph /users directory sync failed: ${err instanceof Error ? err.message : 'network error'}.`,
        actionRequired: buildEntraActionRequired(),
        serviceAccountEmail: null,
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
        ? `Microsoft Entra ID /users exceeded the ${MAX_MEMBERSHIP_PAGES * 100}-user pagination cap; auto-offboarding paused for safety.`
        : null,
      actionRequired: null,
      serviceAccountEmail: null,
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

        const res = await this.fetchImpl(url.toString(), {
          method: 'GET',
          headers: { Authorization: `Bearer ${adminToken}` },
          signal: AbortSignal.timeout(API_TIMEOUT_MS),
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
        return {
          syncMode: 'jit_claims_only',
          groupsDiscovered: 0,
          members: [],
          allMappedGroupsSucceeded: false,
          truncated: false,
          warning: [adminGuidanceNote, discovered.warning].filter(Boolean).join(' '),
          actionRequired: discovered.actionRequired ?? buildCloudIdentityActionRequired(saEmail),
          serviceAccountEmail: saEmail,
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
    idpConfig: IdpConfig,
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

    if (provider === 'generic_oidc') {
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
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning: `Cloud Identity OAuth2 token unavailable (${err instanceof Error ? err.message : 'metadata unreachable'}).`,
        actionRequired: buildCloudIdentityActionRequired(saEmail),
        serviceAccountEmail: saEmail,
      };
    }

    const memberByEmail = new Map<string, IdpDirectoryMember>();
    const groupWarnings: string[] = [];
    let groupsDiscovered = 0;
    let failedGroups = 0;
    let truncated = false;

    try {
      for (const mapping of providerMappings) {
        let groupResourceName = mapping.idpGroupId.trim();
        if (!groupResourceName.startsWith('groups/')) {
          const lookupUrl = `${CLOUD_IDENTITY_BASE_URL}/groups:lookup?groupKey.id=${encodeURIComponent(groupResourceName)}`;
          const lookupRes = await this.fetchImpl(lookupUrl, {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(API_TIMEOUT_MS),
          });
          if (lookupRes.status === 401 || lookupRes.status === 403) {
            return {
              syncMode: 'jit_claims_only',
              groupsDiscovered: 0,
              members: [],
              allMappedGroupsSucceeded: false,
              truncated: false,
              warning: `Cloud Identity groups:lookup returned HTTP ${lookupRes.status} (missing Groups Reader role).`,
              actionRequired: buildCloudIdentityActionRequired(saEmail),
              serviceAccountEmail: saEmail,
            };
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

        for (let page = 0; page < MAX_MEMBERSHIP_PAGES; page += 1) {
          // Prefer transitive memberships to support nested Google Groups; gracefully fall back to direct list.
          const listUrl = useDirectFallback
            ? new URL(`${CLOUD_IDENTITY_BASE_URL}/${groupResourceName}/memberships`)
            : new URL(`${CLOUD_IDENTITY_BASE_URL}/${groupResourceName}/memberships:searchTransitiveMemberships`);
          if (useDirectFallback) {
            listUrl.searchParams.set('view', 'FULL');
          }
          listUrl.searchParams.set('pageSize', '100');
          if (pageToken) {
            listUrl.searchParams.set('pageToken', pageToken);
          }

          const listRes = await this.fetchImpl(listUrl.toString(), {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(API_TIMEOUT_MS),
          });
          if (listRes.status === 401 || listRes.status === 403) {
            return {
              syncMode: 'jit_claims_only',
              groupsDiscovered: 0,
              members: [],
              allMappedGroupsSucceeded: false,
              truncated: false,
              warning: `Cloud Identity memberships list returned HTTP ${listRes.status} (missing Groups Reader role).`,
              actionRequired: buildCloudIdentityActionRequired(saEmail),
              serviceAccountEmail: saEmail,
            };
          }
          if (!listRes.ok && !useDirectFallback && page === 0 && (listRes.status === 400 || listRes.status === 404 || listRes.status === 501)) {
            useDirectFallback = true;
            page -= 1;
            continue;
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
            if (m.type && m.type.toUpperCase() === 'GROUP') continue;
            const email = extractCloudIdentityMemberEmail(m);
            if (!email || !email.includes('@')) continue;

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
        if (pageToken) {
          truncated = true;
          groupWarnings.push(
            `Group '${mapping.idpGroupId}' exceeded the ${MAX_MEMBERSHIP_PAGES * 100}-member pagination cap; auto-offboarding paused for safety.`,
          );
        }
        if (groupFailed) {
          failedGroups += 1;
        } else if (groupListed) {
          groupsDiscovered += 1;
        }
      }
    } catch (err) {
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning: `Cloud Identity directory sync request failed: ${err instanceof Error ? err.message : 'network error'}.`,
        actionRequired: buildCloudIdentityActionRequired(saEmail),
        serviceAccountEmail: saEmail,
      };
    }

    if (groupsDiscovered === 0) {
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated,
        warning:
          groupWarnings.join(' ') ||
          'None of the configured Google Cloud Identity groups could be queried.',
        actionRequired: buildCloudIdentityActionRequired(saEmail),
        serviceAccountEmail: saEmail,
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
      allMappedGroupsSucceeded: failedGroups === 0 && groupsDiscovered === providerMappings.length,
      truncated,
      warning: groupWarnings.length > 0 ? groupWarnings.join(' ') : null,
      actionRequired: null,
      serviceAccountEmail: saEmail,
    };
  }

  private async fetchEntraGraphMemberships(
    idpConfig: IdpConfig,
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
      };
    }

    const memberByEmail = new Map<string, IdpDirectoryMember>();
    const groupWarnings: string[] = [];
    let groupsDiscovered = 0;
    let failedGroups = 0;
    let truncated = false;

    try {
      for (const mapping of providerMappings) {
        let nextUrl =
          `${GRAPH_BASE_URL}/groups/${encodeURIComponent(mapping.idpGroupId)}` +
          `/transitiveMembers/microsoft.graph.user?$select=id,displayName,mail,userPrincipalName,accountEnabled&$top=100`;
        let groupListed = false;
        let groupFailed = false;

        for (let page = 0; page < MAX_MEMBERSHIP_PAGES && nextUrl; page += 1) {
          if (!nextUrl.startsWith(`${GRAPH_BASE_URL}/`)) {
            break;
          }
          const res = await this.fetchImpl(nextUrl, {
            method: 'GET',
            headers: { Authorization: `Bearer ${tokenResult.token}` },
            signal: AbortSignal.timeout(API_TIMEOUT_MS),
          });
          if (res.status === 401 || res.status === 403) {
            return {
              syncMode: 'jit_claims_only',
              groupsDiscovered: 0,
              members: [],
              allMappedGroupsSucceeded: false,
              truncated: false,
              warning: `Microsoft Graph transitiveMembers returned HTTP ${res.status} (missing GroupMember.Read.All / User.Read.All).`,
              actionRequired: buildEntraActionRequired(),
              serviceAccountEmail: null,
            };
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

        if (nextUrl) {
          truncated = true;
          groupWarnings.push(
            `Entra group '${mapping.idpGroupId}' exceeded the ${MAX_MEMBERSHIP_PAGES * 100}-member pagination cap; auto-offboarding paused for safety.`,
          );
        }
        if (groupFailed) {
          failedGroups += 1;
        } else if (groupListed) {
          groupsDiscovered += 1;
        }
      }
    } catch (err) {
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated: false,
        warning: `Microsoft Graph directory sync failed: ${err instanceof Error ? err.message : 'network error'}.`,
        actionRequired: buildEntraActionRequired(),
        serviceAccountEmail: null,
      };
    }

    if (groupsDiscovered === 0) {
      return {
        syncMode: 'jit_claims_only',
        groupsDiscovered: 0,
        members: [],
        allMappedGroupsSucceeded: false,
        truncated,
        warning:
          groupWarnings.join(' ') ||
          'None of the configured Microsoft Entra ID groups could be queried.',
        actionRequired: buildEntraActionRequired(),
        serviceAccountEmail: null,
      };
    }

    return {
      syncMode: 'directory_api_live',
      groupsDiscovered,
      members: Array.from(memberByEmail.values()),
      allMappedGroupsSucceeded: failedGroups === 0 && groupsDiscovered === providerMappings.length,
      truncated,
      warning: groupWarnings.length > 0 ? groupWarnings.join(' ') : null,
      actionRequired: null,
      serviceAccountEmail: null,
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
