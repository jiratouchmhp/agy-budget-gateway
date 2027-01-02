import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import {
  DEFAULT_BUDGET_THRESHOLDS,
  DEFAULT_DOWNGRADE_MAP,
  isSafeHttpsIssuerUrl,
  type BudgetPolicy,
  type IdpConfig,
  type IdpGroupMapping,
  type IdpProvider,
  type IdpSourceConfig,
  type IdpSyncCandidateConfig,
  type IdpSyncMode,
  type IdpSyncPerSourceResult,
  type IdpSyncPlannedAction,
  type IdpSyncResult,
  type StagedIdpGroupMappingInput,
  type Team,
  type User,
  type UserIdentityLink,
  type UserTeamMembership,
} from '@agy/shared';
import { isExternalIdpProvider, isStandaloneIdpProvider, type AppConfig } from '../config.js';
import { loadStarterBootstrapConfig } from '../db/bootstrap.js';
import type { ControlPlaneRepository } from '../db/repository.js';
import type { BudgetEngine } from './budgetEngine.js';
import {
  IDP_AUTO_SYNC_LOCK_JOB,
  IDP_AUTO_SYNC_LOCK_TTL_SECONDS,
} from './idpAutoSyncScheduler.js';
import { IdpDirectorySyncService, type MissingIdpGroup } from './idpDirectorySync.js';
import type { LiteLlmClient } from './litellmClient.js';
import { resolveInheritedAllowanceForScope } from './memberAllowanceSync.js';
import {
  ROLE_PRIVILEGE_RANK,
  doesIncomingSourceSupersedeAuthoritative,
  evaluateCrossSourceOffboarding,
  idpSourceToConfig,
  isEmailDomainAllowedForSource,
  isExplicitPlatformManagedMode,
  resolveCanonicalUserForSource,
  resolveEffectiveRoleManagementMode,
  resolveMultiSourceMembershipChange,
  type CanonicalUserResolutionResult,
} from './multiIdpUserResolver.js';
import { offboardUserLifecycle } from './offboardingLifecycle.js';
import { assertSafePublicHttpsUrlWithDns, safeFetchPublicHttps } from './ssrfGuard.js';

export type { IdpSyncPlannedAction, MissingIdpGroup };

export interface SuddenlyEmptyIdpGroup {
  groupId: string;
  groupName: string;
  previousMemberCount: number;
}

export const MAX_AUTO_OFFBOARD_PER_RUN = 50;

export interface DetailedIdpSyncResult extends IdpSyncResult {
  plannedActions: IdpSyncPlannedAction[];
  /** Mapped groups that returned HTTP 404 (not found or deleted in the IdP). */
  missingGroups?: MissingIdpGroup[];
  /** Previously populated mapped groups that suddenly returned 0 members in this run. */
  suddenlyEmptyGroups?: SuddenlyEmptyIdpGroup[];
  /** Nested group identifiers skipped so they are not imported as user accounts. */
  skippedNestedGroups?: string[];
  /** True when at least one enabled directory-syncable source failed to read its directory. */
  directoryReadFailed?: boolean;
  /** Concise error summary when `directoryReadFailed === true`. */
  directoryReadError?: string | null;
  /** True when execution was skipped because another directory sync already holds the distributed lock. */
  skippedDueToLock?: boolean;
}

export interface RunDirectorySyncOptions {
  dryRun?: boolean;
  forceOffboard?: boolean;
  sourceId?: string | null;
  syncAllSources?: boolean;
  /** Internal flag indicating the caller already holds `IDP_AUTO_SYNC_LOCK_JOB`. */
  lockAlreadyHeld?: boolean;
  /** Candidate configuration preview — strictly honored ONLY when `dryRun === true`. */
  candidateConfig?: Partial<IdpConfig> & Partial<IdpSyncCandidateConfig>;
  /** Candidate group mappings preview — strictly honored ONLY when `dryRun === true`. */
  candidateMappings?: Array<IdpGroupMapping | StagedIdpGroupMappingInput>;
}

const MAX_PLANNED_ACTIONS = 100;

export interface ResolvedGroupMappings {
  primary: IdpGroupMapping | null;
  secondaries: IdpGroupMapping[];
  hasAmbiguousTie: boolean;
}

export interface VerifiedOidcClaims {
  provider: IdpProvider;
  sourceId?: string | null;
  subject: string;
  email: string | null;
  /** True only when the provider token explicitly asserted a verified `email` claim. */
  emailVerified?: boolean;
  /** Lowercased `payload.email` strictly (never `preferred_username` or `upn`) when `emailVerified` is true. */
  verifiedEmail?: string | null;
  /** True only when a JWKS-verified `gcp_cloud_identity` token has `email_verified === true` and an allowlisted SA `payload.email`. */
  isAllowlistedServiceAccount?: boolean;
  displayName: string | null;
  groups: string[];
  verifiedByJwks: boolean;
}

const ALLOWED_OIDC_ASYMMETRIC_ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'ES256',
  'ES384',
  'ES512',
  'PS256',
];
export const MAX_JWKS_CACHE_ENTRIES = 128;

interface OidcVerificationCandidate {
  provider: IdpProvider;
  sourceId: string | null;
  issuer: string;
  acceptedIssuers: string[];
  audience: string;
  groupsClaim: string;
  gcpDomain: string;
  entraTenantId?: string;
  allowedDomains: string[];
  isPrimaryOrConfigFallback: boolean;
}

function normalizeIssuerForComparison(raw: string): string {
  return raw.trim().replace(/\/+$/, '').toLowerCase();
}

/**
 * Safely decodes an unverified JWT payload ONLY to read its `iss` claim for selecting candidate
 * enabled OIDC sources. Signature, issuer, audience, and expiry are always strictly verified
 * cryptographically via `jose.jwtVerify`.
 */
function peekUnverifiedJwtIssuer(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    const parsed = JSON.parse(json) as Record<string, unknown>;
    return typeof parsed.iss === 'string' && parsed.iss.trim() ? parsed.iss.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Extracts normalized group identifiers from an OIDC ID token or `/userinfo` payload
 * using the configured claim name (default: `'groups'`).
 */
export function extractGroupsFromClaims(
  payload: Record<string, unknown>,
  claimName = 'groups',
): string[] {
  const key = claimName.trim() || 'groups';
  const raw = payload[key];
  if (Array.isArray(raw)) {
    return raw
      .map((item) => String(item).trim())
      .filter((item) => item.length > 0);
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw
      .split(/[,\s]+/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  return [];
}

function synthesizeFallbackPrimarySource(idpConfig: IdpConfig): IdpSourceConfig {
  const providerNameMap: Record<IdpProvider, string> = {
    gcp_cloud_identity: 'Google Cloud Identity',
    entra_id: 'Microsoft Entra ID',
    generic_oidc: 'Generic OIDC SSO',
    saml_sso: 'SAML 2.0 SSO',
    standalone_local: 'Standalone Local',
    self_serve: 'Self-Serve Auth',
  };
  return {
    sourceId: 'idp-primary',
    name: providerNameMap[idpConfig.activeProvider] ?? 'Primary Identity Provider',
    provider: idpConfig.activeProvider,
    enabled: true,
    isPrimary: true,
    priority: 10,
    allowedDomains: [],
    entraTenantId: idpConfig.entraTenantId,
    entraClientId: idpConfig.entraClientId,
    entraIssuerUrl: idpConfig.entraIssuerUrl,
    gcpClientId: idpConfig.gcpClientId,
    gcpDomain: idpConfig.gcpDomain,
    gcpCustomerId: idpConfig.gcpCustomerId,
    oidcIssuerUrl: idpConfig.oidcIssuerUrl,
    oidcClientId: idpConfig.oidcClientId,
    oidcGroupsClaim: idpConfig.oidcGroupsClaim || 'groups',
    oidcScopes: idpConfig.oidcScopes ?? '',
    oidcAcrValues: idpConfig.oidcAcrValues ?? '',
    oidcCitizenIdClaim: idpConfig.oidcCitizenIdClaim ?? '',
    samlEntityId: idpConfig.samlEntityId ?? null,
    samlSsoUrl: idpConfig.samlSsoUrl ?? null,
    samlCertificatePem: idpConfig.samlCertificatePem ?? idpConfig.samlCertPem ?? null,
    samlCertPem: idpConfig.samlCertificatePem ?? idpConfig.samlCertPem ?? null,
    samlMetadataUrl: idpConfig.samlMetadataUrl ?? null,
    samlAllowIdpInitiated: Boolean(idpConfig.samlAllowIdpInitiated),
    allowLocalSelfRegistration: idpConfig.allowLocalSelfRegistration,
    unmappedUserPolicy: idpConfig.unmappedUserPolicy,
    roleManagementMode: idpConfig.roleManagementMode ?? 'platform_managed',
    defaultTeamId: idpConfig.defaultTeamId,
    syncIntervalMinutes: idpConfig.syncIntervalMinutes,
    autoOffboardEnabled: idpConfig.autoOffboardEnabled,
    lastVerifiedSsoAt: idpConfig.lastVerifiedSsoAt ?? null,
    lastVerifiedAdminSsoAt: idpConfig.lastVerifiedAdminSsoAt ?? null,
    lastVerifiedAdminSsoEmail: idpConfig.lastVerifiedAdminSsoEmail ?? null,
    lastLiveTestAt: idpConfig.lastLiveTestAt ?? null,
    lastLiveTestStatus: idpConfig.lastLiveTestStatus ?? null,
    lastLiveTestSummary: idpConfig.lastLiveTestSummary ?? null,
    lastSyncAt: idpConfig.lastSyncAt,
    lastSyncMode: idpConfig.lastSyncMode ?? null,
    lastSyncGroupsDiscovered: idpConfig.lastSyncGroupsDiscovered ?? null,
    lastOffboardSkippedReason: idpConfig.lastOffboardSkippedReason ?? null,
    lastSyncFailedAt: idpConfig.lastSyncFailedAt ?? null,
    lastSyncError: idpConfig.lastSyncError ?? null,
    createdAt: idpConfig.updatedAt,
    updatedAt: idpConfig.updatedAt,
  };
}

function normalizeCandidateMappings(
  rawMappings: Array<IdpGroupMapping | StagedIdpGroupMappingInput>,
  defaultProvider: IdpProvider,
  defaultSourceId: string,
  teamById: Map<string, Team>,
): IdpGroupMapping[] {
  return rawMappings.map((item, idx) => {
    const team = teamById.get(item.teamId);
    return {
      mappingId: item.mappingId?.trim() || `candidate-mapping-${idx + 1}`,
      sourceId: item.sourceId !== undefined ? item.sourceId : defaultSourceId,
      idpProvider: item.idpProvider ?? defaultProvider,
      idpGroupId: item.idpGroupId.trim(),
      idpGroupName: item.idpGroupName?.trim() || item.idpGroupId.trim(),
      orgId: item.orgId ?? team?.orgId ?? 'org-enterprise',
      buId: item.buId ?? team?.buId ?? '',
      teamId: item.teamId,
      assignedRole: item.assignedRole ?? 'developer',
      priority: item.priority ?? 100,
    };
  });
}

function applyCandidateConfigToSourceAndPolicy(
  baseSource: IdpSourceConfig,
  baseConfig: IdpConfig,
  candidate: (Partial<IdpConfig> & Partial<IdpSyncCandidateConfig>) | undefined,
): { source: IdpSourceConfig; idpConfig: IdpConfig } {
  if (!candidate) {
    return { source: baseSource, idpConfig: baseConfig };
  }
  const nextProvider = candidate.provider ?? candidate.activeProvider ?? baseSource.provider;
  const source: IdpSourceConfig = {
    ...baseSource,
    name: candidate.name ?? baseSource.name,
    provider: nextProvider,
    enabled: candidate.enabled ?? baseSource.enabled,
    isPrimary: candidate.isPrimary ?? baseSource.isPrimary,
    priority: candidate.priority ?? baseSource.priority,
    allowedDomains: candidate.allowedDomains ?? baseSource.allowedDomains,
    entraTenantId: candidate.entraTenantId ?? baseSource.entraTenantId,
    entraClientId: candidate.entraClientId ?? baseSource.entraClientId,
    entraIssuerUrl: candidate.entraIssuerUrl ?? baseSource.entraIssuerUrl,
    gcpClientId: candidate.gcpClientId ?? baseSource.gcpClientId,
    gcpDomain: candidate.gcpDomain ?? baseSource.gcpDomain,
    gcpCustomerId: candidate.gcpCustomerId ?? baseSource.gcpCustomerId,
    oidcIssuerUrl: candidate.oidcIssuerUrl ?? baseSource.oidcIssuerUrl,
    oidcClientId: candidate.oidcClientId ?? baseSource.oidcClientId,
    oidcGroupsClaim: candidate.oidcGroupsClaim ?? baseSource.oidcGroupsClaim,
    oidcScopes: candidate.oidcScopes ?? baseSource.oidcScopes,
    oidcAcrValues: candidate.oidcAcrValues ?? baseSource.oidcAcrValues,
    oidcCitizenIdClaim: candidate.oidcCitizenIdClaim ?? baseSource.oidcCitizenIdClaim,
    allowLocalSelfRegistration:
      candidate.allowLocalSelfRegistration ?? baseSource.allowLocalSelfRegistration,
    unmappedUserPolicy: candidate.unmappedUserPolicy ?? baseSource.unmappedUserPolicy,
    roleManagementMode:
      candidate.roleManagementMode ??
      baseSource.roleManagementMode ??
      baseConfig.roleManagementMode ??
      'platform_managed',
    defaultTeamId:
      candidate.defaultTeamId !== undefined ? candidate.defaultTeamId : baseSource.defaultTeamId,
    syncIntervalMinutes: candidate.syncIntervalMinutes ?? baseSource.syncIntervalMinutes,
    autoOffboardEnabled: candidate.autoOffboardEnabled ?? baseSource.autoOffboardEnabled,
  };
  const idpConfig: IdpConfig = {
    ...baseConfig,
    roleManagementMode:
      candidate.roleManagementMode ?? baseConfig.roleManagementMode ?? 'platform_managed',
    accountLinkingPolicy: candidate.accountLinkingPolicy ?? baseConfig.accountLinkingPolicy,
    multiIdpConflictPolicy: candidate.multiIdpConflictPolicy ?? baseConfig.multiIdpConflictPolicy,
    crossSourceOffboardPolicy:
      candidate.crossSourceOffboardPolicy ?? baseConfig.crossSourceOffboardPolicy,
  };
  return { source, idpConfig };
}

function upsertIdentityInCache(
  identitiesByUserId: Map<string, UserIdentityLink[]>,
  saved: UserIdentityLink,
): void {
  const list = identitiesByUserId.get(saved.userId) ?? [];
  const nextList = list.map((item) => {
    if (saved.isAuthoritative && item.identityId !== saved.identityId && item.isAuthoritative) {
      return { ...item, isAuthoritative: false };
    }
    return item;
  });
  const idx = nextList.findIndex(
    (item) =>
      item.identityId === saved.identityId ||
      (item.idpProvider === saved.idpProvider && item.idpSubject === saved.idpSubject),
  );
  if (idx >= 0) {
    nextList[idx] = saved;
  } else {
    nextList.push(saved);
  }
  identitiesByUserId.set(saved.userId, nextList);
}

function providerSubjectKey(provider: IdpProvider, subject: string): string {
  return `${provider}\0${subject.trim()}`;
}

/**
 * Matches a Google Cloud Identity group resource name (`groups/<id>`), excluding membership
 * resource names (`groups/<id>/memberships/<membershipId>`) stored as `idpSubject` for real users.
 */
function isCloudIdentityGroupResource(raw: string): boolean {
  const normalized = raw.trim().toLowerCase();
  return normalized.startsWith('groups/') && !normalized.includes('/memberships/');
}

function formatGroupList(
  items: ReadonlyArray<{ groupId: string; groupName: string; suffix?: string }>,
  maxShow = 5,
): string {
  const shown = items.slice(0, maxShow).map((g) => {
    const id = g.groupId.trim();
    const name = g.groupName.trim();
    const base = !name || name === id ? `'${id}'` : `'${name}' (${id})`;
    return g.suffix ? `${base} ${g.suffix}` : base;
  });
  const remaining = items.length - shown.length;
  return remaining > 0 ? `${shown.join(', ')} and ${remaining} more` : shown.join(', ');
}

function areGroupListsEqual(a: readonly string[], b: readonly string[]): boolean {
  const normA = Array.from(new Set(a.map((g) => g.trim()).filter(Boolean))).sort();
  const normB = Array.from(new Set(b.map((g) => g.trim()).filter(Boolean))).sort();
  if (normA.length !== normB.length) return false;
  for (let i = 0; i < normA.length; i += 1) {
    if (normA[i] !== normB[i]) return false;
  }
  return true;
}

function userBelongsToAnyGroup(
  user: User,
  activeSourceIdentities: readonly UserIdentityLink[],
  groupIdSetLower: ReadonlySet<string>,
  sourceMappings: readonly IdpGroupMapping[],
): boolean {
  if (groupIdSetLower.size === 0) return false;
  let sawAnyRecordedGroup = false;
  for (const ui of activeSourceIdentities) {
    if (ui.lastGroups.length > 0) {
      sawAnyRecordedGroup = true;
      for (const g of ui.lastGroups) {
        if (groupIdSetLower.has(g.trim().toLowerCase())) {
          return true;
        }
      }
    }
  }
  if (!sawAnyRecordedGroup) {
    return sourceMappings.some(
      (m) => m.teamId === user.teamId && groupIdSetLower.has(m.idpGroupId.trim().toLowerCase()),
    );
  }
  return false;
}

function doIdpSecondaryMembershipsMatch(params: {
  orgId: string;
  primaryTeamId: string;
  currentMemberships: readonly UserTeamMembership[];
  desiredSecondaries: ReadonlyArray<{
    buId: string;
    teamId: string;
    scopeRole?: User['role'] | null;
    idpMappingId?: string | null;
  }>;
}): boolean {
  const { orgId, primaryTeamId, currentMemberships, desiredSecondaries } = params;
  const desiredByTeam = new Map<
    string,
    { buId: string; teamId: string; scopeRole?: User['role'] | null; idpMappingId?: string | null }
  >();
  for (const d of desiredSecondaries) {
    if (d.teamId && d.teamId !== primaryTeamId) {
      desiredByTeam.set(d.teamId, d);
    }
  }
  const currentIdpSecondaries = currentMemberships.filter(
    (m) => m.membershipType === 'secondary' && m.source === 'idp_group',
  );
  if (currentIdpSecondaries.length !== desiredByTeam.size) return false;
  for (const m of currentIdpSecondaries) {
    const d = desiredByTeam.get(m.teamId);
    if (!d) return false;
    if (
      m.orgId !== orgId ||
      m.buId !== d.buId ||
      (m.scopeRole ?? null) !== (d.scopeRole ?? null) ||
      (m.idpMappingId ?? null) !== (d.idpMappingId ?? null)
    ) {
      return false;
    }
  }
  for (const teamId of desiredByTeam.keys()) {
    if (
      currentMemberships.some(
        (m) => m.teamId === teamId && m.membershipType === 'secondary' && m.source !== 'idp_group',
      )
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Pluggable Enterprise Identity Provider Adapter
 * (Google Cloud Identity, Microsoft Entra ID, Generic OIDC, and Standalone Local).
 * - When `OIDC_ENFORCE=true`: performs full cryptographic JWKS verification using `jose`,
 *   enforces `https://` non-private/non-metadata discovery URLs (SSRF guard), ignores client
 *   provider overrides, and validates `email_verified` + hosted domain (`hd`) for Google tokens.
 * - In local/dev mode (`OIDC_ENFORCE=false`): cleanly validates structured demo tokens and
 *   decodes unsigned/dev JWT payloads for zero-SaaS local testing.
 */
export class IdpAdapter {
  private readonly jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
  private syncInFlight = false;

  constructor(
    private readonly config: AppConfig,
    private readonly repo?: ControlPlaneRepository,
  ) {}

  private async resolveJwksUri(
    issuerUrl: string,
    allowConfigJwksOverride = true,
  ): Promise<string> {
    const skipDns = this.config.nodeEnv === 'test';
    if (allowConfigJwksOverride && this.config.oidcJwksUri) {
      const overrideCheck = await assertSafePublicHttpsUrlWithDns(this.config.oidcJwksUri, {
        skipDnsLookup: skipDns,
        label: 'OIDC_JWKS_URI',
      });
      if (!overrideCheck.ok) {
        throw new Error(`Configured OIDC_JWKS_URI rejected: ${overrideCheck.error}`);
      }
      return this.config.oidcJwksUri;
    }
    const issuerCheck = await assertSafePublicHttpsUrlWithDns(issuerUrl, {
      skipDnsLookup: skipDns,
      label: 'OIDC issuer URL',
    });
    if (!issuerCheck.ok) {
      throw new Error(`Unsafe OIDC issuer URL rejected: ${issuerCheck.error}`);
    }
    const cleanIssuer = issuerUrl.replace(/\/+$/, '');
    const discoveryUrl = `${cleanIssuer}/.well-known/openid-configuration`;
    const res = await safeFetchPublicHttps(
      discoveryUrl,
      { method: 'GET' },
      {
        timeoutMs: 5_000,
        maxBytes: 512 * 1024,
        label: 'OIDC discovery URL',
      },
    );
    if (!res.ok) {
      throw new Error(`OIDC discovery failed at ${discoveryUrl} (${res.status})`);
    }
    const doc = (await res.json()) as { issuer?: string; jwks_uri?: string };
    if (
      doc.issuer &&
      normalizeIssuerForComparison(doc.issuer) !== normalizeIssuerForComparison(issuerUrl)
    ) {
      throw new Error(
        `OIDC discovery document issuer '${doc.issuer}' does not match configured issuer '${issuerUrl}'`,
      );
    }
    if (!doc.jwks_uri) {
      throw new Error(`OIDC discovery document missing jwks_uri at ${discoveryUrl}`);
    }
    const jwksCheck = await assertSafePublicHttpsUrlWithDns(doc.jwks_uri, {
      skipDnsLookup: skipDns,
      label: 'OIDC discovery jwks_uri',
    });
    if (!jwksCheck.ok) {
      throw new Error(`Unsafe jwks_uri rejected in OIDC discovery document: ${jwksCheck.error}`);
    }
    return doc.jwks_uri;
  }

  private async getJwks(
    issuerUrl: string,
    allowConfigJwksOverride = true,
  ): Promise<ReturnType<typeof createRemoteJWKSet>> {
    const cacheKey = `${allowConfigJwksOverride && this.config.oidcJwksUri ? 'override:' : ''}${issuerUrl}`;
    const cached = this.jwksCache.get(cacheKey);
    if (cached) {
      // LRU refresh on hit
      this.jwksCache.delete(cacheKey);
      this.jwksCache.set(cacheKey, cached);
      return cached;
    }
    const jwksUri = await this.resolveJwksUri(issuerUrl, allowConfigJwksOverride);
    const jwks = createRemoteJWKSet(new URL(jwksUri), {
      [customFetch]: (url, opts) =>
        safeFetchPublicHttps(
          url,
          {
            method: opts.method ?? 'GET',
            headers: opts.headers,
            signal: opts.signal,
          },
          {
            timeoutMs: 5_000,
            maxBytes: 1024 * 1024,
            label: 'OIDC JWKS URL',
          },
        ),
    });
    while (this.jwksCache.size >= MAX_JWKS_CACHE_ENTRIES) {
      const oldestKey = this.jwksCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.jwksCache.delete(oldestKey);
    }
    this.jwksCache.set(cacheKey, jwks);
    return jwks;
  }

  private buildOidcVerificationCandidates(
    idpConfig: IdpConfig,
    sources: readonly IdpSourceConfig[],
  ): OidcVerificationCandidate[] {
    const candidates: OidcVerificationCandidate[] = [];
    const seen = new Set<string>();
    const pushCandidate = (c: OidcVerificationCandidate) => {
      if (!c.issuer.trim() || !c.audience.trim()) return;
      const key = `${c.provider}:${normalizeIssuerForComparison(c.issuer)}:${c.audience.trim()}`;
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push(c);
    };

    const sortedEnabledSources = sources
      .filter(
        (s) =>
          s.enabled &&
          (s.provider === 'gcp_cloud_identity' ||
            s.provider === 'entra_id' ||
            s.provider === 'generic_oidc'),
      )
      .sort((a, b) => {
        if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
        if (a.priority !== b.priority) return a.priority - b.priority;
        return a.createdAt.localeCompare(b.createdAt);
      });

    for (const s of sortedEnabledSources) {
      const groupsClaim = s.oidcGroupsClaim?.trim() || idpConfig.oidcGroupsClaim || 'groups';
      if (s.provider === 'gcp_cloud_identity') {
        const audience = (s.gcpClientId || (s.isPrimary ? this.config.oidcClientId : '')).trim();
        pushCandidate({
          provider: 'gcp_cloud_identity',
          sourceId: s.sourceId,
          issuer: 'https://accounts.google.com',
          acceptedIssuers: ['https://accounts.google.com', 'accounts.google.com'],
          audience,
          groupsClaim,
          gcpDomain: (s.gcpDomain || (s.isPrimary ? this.config.oidcGcpDomain : '')).trim(),
          allowedDomains: s.allowedDomains ?? [],
          isPrimaryOrConfigFallback: s.isPrimary,
        });
      } else if (s.provider === 'entra_id') {
        const issuer = (
          s.entraIssuerUrl.trim() ||
          (s.entraTenantId.trim()
            ? `https://login.microsoftonline.com/${encodeURIComponent(s.entraTenantId.trim())}/v2.0`
            : '') ||
          (s.isPrimary ? this.config.oidcIssuerUrl : '')
        ).trim();
        const audience = (s.entraClientId || (s.isPrimary ? this.config.oidcClientId : '')).trim();
        pushCandidate({
          provider: 'entra_id',
          sourceId: s.sourceId,
          issuer,
          acceptedIssuers: issuer ? [issuer] : [],
          audience,
          groupsClaim,
          gcpDomain: '',
          entraTenantId: s.entraTenantId.trim(),
          allowedDomains: s.allowedDomains ?? [],
          isPrimaryOrConfigFallback: s.isPrimary,
        });
      } else if (s.provider === 'generic_oidc') {
        const issuer = (s.oidcIssuerUrl || (s.isPrimary ? this.config.oidcIssuerUrl : '')).trim();
        const audience = (s.oidcClientId || (s.isPrimary ? this.config.oidcClientId : '')).trim();
        pushCandidate({
          provider: 'generic_oidc',
          sourceId: s.sourceId,
          issuer,
          acceptedIssuers: issuer ? [issuer] : [],
          audience,
          groupsClaim,
          gcpDomain: '',
          allowedDomains: s.allowedDomains ?? [],
          isPrimaryOrConfigFallback: s.isPrimary,
        });
      }
    }

    // Legacy / single-config fallback is ONLY emitted when `idp_sources` is empty.
    // When `sources.length > 0`, a disabled primary source must never fall back to global idpConfig.
    if (sources.length > 0) {
      return candidates;
    }
    const fallbackProvider = idpConfig.activeProvider;
    const fallbackGroupsClaim = idpConfig.oidcGroupsClaim || 'groups';
    if (fallbackProvider === 'gcp_cloud_identity') {
      pushCandidate({
        provider: 'gcp_cloud_identity',
        sourceId: null,
        issuer: 'https://accounts.google.com',
        acceptedIssuers: ['https://accounts.google.com', 'accounts.google.com'],
        audience: (idpConfig.gcpClientId || this.config.oidcClientId).trim(),
        groupsClaim: fallbackGroupsClaim,
        gcpDomain: (this.config.oidcGcpDomain || idpConfig.gcpDomain || '').trim(),
        allowedDomains: [],
        isPrimaryOrConfigFallback: true,
      });
    } else if (fallbackProvider === 'generic_oidc') {
      const issuer = (idpConfig.oidcIssuerUrl || this.config.oidcIssuerUrl).trim();
      pushCandidate({
        provider: 'generic_oidc',
        sourceId: null,
        issuer,
        acceptedIssuers: issuer ? [issuer] : [],
        audience: (idpConfig.oidcClientId || this.config.oidcClientId).trim(),
        groupsClaim: fallbackGroupsClaim,
        gcpDomain: '',
        allowedDomains: [],
        isPrimaryOrConfigFallback: true,
      });
    } else if (fallbackProvider === 'entra_id') {
      const issuer = (
        idpConfig.entraIssuerUrl.trim() ||
        (idpConfig.entraTenantId.trim()
          ? `https://login.microsoftonline.com/${encodeURIComponent(idpConfig.entraTenantId.trim())}/v2.0`
          : '') ||
        this.config.oidcIssuerUrl
      ).trim();
      pushCandidate({
        provider: 'entra_id',
        sourceId: null,
        issuer,
        acceptedIssuers: issuer ? [issuer] : [],
        audience: (idpConfig.entraClientId || this.config.oidcClientId).trim(),
        groupsClaim: fallbackGroupsClaim,
        gcpDomain: '',
        entraTenantId: idpConfig.entraTenantId.trim(),
        allowedDomains: [],
        isPrimaryOrConfigFallback: true,
      });
    }

    return candidates;
  }

  public async verifyOidcToken(
    token: string,
    idpConfig: IdpConfig,
    overrideProvider?: IdpProvider,
    sources?: readonly IdpSourceConfig[],
  ): Promise<VerifiedOidcClaims> {
    // Enforce full cryptographic JWKS verification whenever OIDC_ENFORCE=true OR running in any
    // non-dev_open authentication mode (blocks unsigned/dev-oidc bearer tokens on pilot deploys).
    const requireCryptoVerify = this.config.oidcEnforce || this.config.authMode !== 'dev_open';

    // In enforced mode, never trust client-supplied provider overrides
    const provider = requireCryptoVerify
      ? idpConfig.activeProvider
      : (overrideProvider ?? idpConfig.activeProvider);
    const trimmed = token.trim();
    if (!trimmed) {
      throw new Error('Empty OIDC token');
    }

    const groupsClaim = idpConfig.oidcGroupsClaim || 'groups';

    if (requireCryptoVerify) {
      const resolvedSources =
        sources !== undefined
          ? sources
          : this.repo
            ? await this.repo.listIdpSources()
            : [];
      const allCandidates = this.buildOidcVerificationCandidates(idpConfig, resolvedSources);
      if (allCandidates.length === 0) {
        throw new Error('No enabled OIDC identity provider source is configured');
      }

      // Safely peek unverified JWT `iss` ONLY to select matching candidate enabled OIDC sources.
      const unverifiedIss = peekUnverifiedJwtIssuer(trimmed);
      let candidatesToTry = allCandidates;
      if (unverifiedIss) {
        const normalizedUnverifiedIss = normalizeIssuerForComparison(unverifiedIss);
        const matchingCandidates = allCandidates.filter((c) =>
          c.acceptedIssuers.some(
            (accepted) => normalizeIssuerForComparison(accepted) === normalizedUnverifiedIss,
          ),
        );
        if (matchingCandidates.length === 0) {
          throw new Error(
            `OIDC token issuer '${unverifiedIss}' does not match any enabled identity provider source`,
          );
        }
        candidatesToTry = matchingCandidates;
      } else if (trimmed.split('.').length !== 3) {
        throw new Error('Malformed OIDC JWT');
      }

      let lastErr: unknown = null;
      for (const candidate of candidatesToTry) {
        try {
          const jwks = await this.getJwks(
            candidate.issuer,
            candidate.isPrimaryOrConfigFallback,
          );
          const { payload } = await jwtVerify(trimmed, jwks, {
            issuer:
              candidate.acceptedIssuers.length === 1
                ? candidate.acceptedIssuers[0]
                : candidate.acceptedIssuers,
            audience: candidate.audience,
            algorithms: ALLOWED_OIDC_ASYMMETRIC_ALGORITHMS,
          });

          if (Array.isArray(payload.aud) && payload.aud.length > 1) {
            const azp = typeof payload.azp === 'string' ? payload.azp.trim() : '';
            if (!azp || azp !== candidate.audience) {
              throw new Error('OIDC token azp claim does not match configured client audience');
            }
          }

          const subject = String(payload.oid ?? payload.sub ?? '');
          if (!subject) {
            throw new Error('OIDC token missing subject/oid claim');
          }
          const strictEmailRaw = typeof payload.email === 'string' ? payload.email.trim() : '';
          const strictNormalizedEmail = strictEmailRaw ? strictEmailRaw.toLowerCase() : null;
          const emailVerified = payload.email_verified === true;
          const emailRaw =
            payload.email ?? payload.preferred_username ?? payload.upn ?? null;
          const normalizedEmail = emailRaw ? String(emailRaw).trim().toLowerCase() : null;
          const verifiedByJwks = true;
          const isAllowlistedServiceAccount =
            candidate.provider === 'gcp_cloud_identity' &&
            verifiedByJwks &&
            emailVerified &&
            strictNormalizedEmail !== null &&
            (Boolean(this.config.oidcServiceAccountRoles?.[strictNormalizedEmail]) ||
              this.config.oidcAllowedServiceAccounts.includes(strictNormalizedEmail));

          if (candidate.provider === 'gcp_cloud_identity') {
            if (!emailVerified) {
              throw new Error('Google OIDC token email is not verified');
            }
            const requiredDomain = candidate.gcpDomain.trim().toLowerCase();
            if (requiredDomain && !isAllowlistedServiceAccount) {
              const tokenHd = typeof payload.hd === 'string' ? payload.hd.trim().toLowerCase() : '';
              if (tokenHd !== requiredDomain) {
                throw new Error(
                  `Google OIDC token hosted domain '${tokenHd || '<none>'}' does not match required domain '${requiredDomain}'`,
                );
              }
            }
          } else if (candidate.provider === 'entra_id') {
            if (payload.email_verified === false) {
              throw new Error('Microsoft Entra ID OIDC token email is marked unverified');
            }
          } else if (candidate.provider === 'generic_oidc') {
            if (payload.email_verified === false) {
              throw new Error('Generic OIDC token email is marked unverified');
            }
          }

          if (
            normalizedEmail &&
            !isAllowlistedServiceAccount &&
            candidate.allowedDomains.length > 0 &&
            !isEmailDomainAllowedForSource(normalizedEmail, {
              allowedDomains: candidate.allowedDomains,
              gcpDomain: candidate.gcpDomain,
              provider: candidate.provider,
            })
          ) {
            throw new Error(
              `OIDC token email domain for '${normalizedEmail}' is not allowed for this identity source`,
            );
          }

          if (candidate.provider === 'entra_id') {
            const configuredTenantId = (candidate.entraTenantId ?? '').trim().toLowerCase();
            if (
              configuredTenantId &&
              !['common', 'organizations', 'consumers'].includes(configuredTenantId)
            ) {
              const tokenTid =
                typeof payload.tid === 'string' ? payload.tid.trim().toLowerCase() : '';
              if (!tokenTid || tokenTid !== configuredTenantId) {
                throw new Error(
                  `Microsoft Entra ID OIDC token tenant ID '${tokenTid || '<missing>'}' does not match configured tenant '${configuredTenantId}'`,
                );
              }
            }
          }

          const groups = extractGroupsFromClaims(
            payload as Record<string, unknown>,
            candidate.groupsClaim,
          );
          return {
            provider: candidate.provider,
            sourceId: candidate.sourceId,
            subject,
            email: normalizedEmail,
            emailVerified,
            verifiedEmail: emailVerified ? strictNormalizedEmail : null,
            isAllowlistedServiceAccount,
            displayName: payload.name ? String(payload.name) : null,
            groups,
            verifiedByJwks,
          };
        } catch (err) {
          lastErr = err;
        }
      }

      throw lastErr instanceof Error ? lastErr : new Error('OIDC token verification failed');
    }

    // Local / Dev token validation:
    // 1) Structured demo tokens: "dev-oidc:<email-or-id>", "entra-demo:<email>", "gcp-demo:<email>"
    const demoMatch = /^(dev-oidc|entra-demo|gcp-demo|oidc-demo):(.+)$/i.exec(trimmed);
    if (demoMatch) {
      const prefix = demoMatch[1].toLowerCase();
      const target = demoMatch[2].trim();
      const resolvedProvider: IdpProvider =
        prefix === 'gcp-demo'
          ? 'gcp_cloud_identity'
          : prefix === 'entra-demo'
            ? 'entra_id'
            : prefix === 'oidc-demo'
              ? 'generic_oidc'
              : provider;
      const isEmail = target.includes('@');
      return {
        provider: resolvedProvider,
        subject: isEmail ? `demo-sub:${target.toLowerCase()}` : target,
        email: isEmail ? target.toLowerCase() : null,
        emailVerified: false,
        verifiedEmail: null,
        isAllowlistedServiceAccount: false,
        displayName: null,
        groups: [],
        verifiedByJwks: false,
      };
    }

    // 2) Standard 3-part JWT decoded in local mode (checks JSON payload & optional exp)
    const parts = trimmed.split('.');
    if (parts.length === 3) {
      try {
        const json = Buffer.from(parts[1], 'base64url').toString('utf8');
        const payload = JSON.parse(json) as Record<string, unknown>;
        if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now()) {
          throw new Error('OIDC token is expired');
        }
        const subject = String(payload.oid ?? payload.sub ?? '');
        const emailRaw =
          payload.email ?? payload.preferred_username ?? payload.upn ?? null;
        if (!subject && !emailRaw) {
          throw new Error('JWT payload missing sub/oid/email claim');
        }
        const groups = extractGroupsFromClaims(payload, groupsClaim);
        return {
          provider,
          subject: subject || `jwt:${String(emailRaw)}`,
          email: emailRaw ? String(emailRaw).toLowerCase() : null,
          emailVerified: false,
          verifiedEmail: null,
          isAllowlistedServiceAccount: false,
          displayName: payload.name ? String(payload.name) : null,
          groups,
          verifiedByJwks: false,
        };
      } catch (err) {
        if (err instanceof Error && err.message.includes('expired')) {
          throw err;
        }
        throw new Error('Malformed OIDC JWT payload');
      }
    }

    throw new Error(
      'Invalid OIDC token format. Provide a valid JWT or dev token (e.g. dev-oidc:developer@company.example).',
    );
  }

  /**
   * Deterministically resolves matching IdP group mappings for a user's IdP groups,
   * optionally scoped to a specific `sourceId`.
   *
   * Sort order:
   * 1. `priority ASC` (lowest integer priority wins)
   * 2. `ROLE_PRIVILEGE_RANK[assignedRole] DESC` (higher privilege breaks equal-priority ties)
   * 3. `mappingId ASC` (stable deterministic final tie-breaker)
   *
   * Returns `{ primary, secondaries, hasAmbiguousTie }` where `secondaries` contains all
   * additional distinct-team mappings (excluding `primary.teamId`) and `hasAmbiguousTie` flags
   * when 2+ distinct teams share the exact top priority.
   */
  public resolveMappingForGroups(
    provider: IdpProvider,
    groups: string[],
    mappings: IdpGroupMapping[],
    sourceId?: string | null,
  ): ResolvedGroupMappings {
    if (groups.length === 0) {
      return { primary: null, secondaries: [], hasAmbiguousTie: false };
    }
    const normalized = new Set(groups.map((g) => g.toLowerCase()));
    const matches = mappings
      .filter((m) => {
        if (m.idpProvider !== provider) return false;
        if (sourceId && m.sourceId && m.sourceId !== sourceId) return false;
        // Prefer immutable idpGroupId whenever present; only fall back to mutable idpGroupName
        // when idpGroupId is empty.
        const groupId = m.idpGroupId.trim().toLowerCase();
        if (groupId) {
          return normalized.has(groupId);
        }
        const groupName = m.idpGroupName.trim().toLowerCase();
        return Boolean(groupName && normalized.has(groupName));
      })
      .sort((a, b) => {
        if (a.priority !== b.priority) return a.priority - b.priority;
        const rankDiff =
          (ROLE_PRIVILEGE_RANK[b.assignedRole] ?? 0) -
          (ROLE_PRIVILEGE_RANK[a.assignedRole] ?? 0);
        if (rankDiff !== 0) return rankDiff;
        return a.mappingId.localeCompare(b.mappingId);
      });

    const primary = matches[0] ?? null;
    if (!primary) {
      return { primary: null, secondaries: [], hasAmbiguousTie: false };
    }

    const seenTeamIds = new Set<string>([primary.teamId]);
    const secondaries: IdpGroupMapping[] = [];
    let hasAmbiguousTie = false;
    for (let i = 1; i < matches.length; i += 1) {
      const m = matches[i];
      if (m.priority === primary.priority && m.teamId !== primary.teamId) {
        hasAmbiguousTie = true;
      }
      if (!seenTeamIds.has(m.teamId)) {
        seenTeamIds.add(m.teamId);
        secondaries.push(m);
      }
    }
    return { primary, secondaries, hasAmbiguousTie };
  }

  private getDefaultUserPolicySpec(config: AppConfig): {
    monthlyUsdLimit: number;
    dailyUsdLimit: number | null;
    alertPct1: number;
    alertPct2: number;
    downgradePct: number;
    hardStopPct: number;
  } {
    try {
      const starter = loadStarterBootstrapConfig(config);
      return starter.defaultUserPolicy;
    } catch {
      return {
        monthlyUsdLimit: 100,
        dailyUsdLimit: 25,
        alertPct1: DEFAULT_BUDGET_THRESHOLDS.alertPct1,
        alertPct2: DEFAULT_BUDGET_THRESHOLDS.alertPct2,
        downgradePct: DEFAULT_BUDGET_THRESHOLDS.downgradePct,
        hardStopPct: DEFAULT_BUDGET_THRESHOLDS.hardStopPct,
      };
    }
  }

  private async revokeUserVirtualKeys(
    repo: ControlPlaneRepository,
    litellmClient: LiteLlmClient,
    userId: string,
    email: string,
    reason: string,
    syncedAt: string,
  ): Promise<number> {
    let keysRevoked = 0;
    const revoked = await repo.revokeAllUserKeys(userId, reason, syncedAt);
    for (const key of revoked) {
      try {
        await litellmClient.deleteKey(key.litellmKeyHash);
        keysRevoked += 1;
      } catch (err) {
        console.error(
          `[IdpAdapter] Failed to delete LiteLLM key ${key.keyId} for ${email} during directory sync:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    return keysRevoked;
  }

  private async revokeUserDevicesAndRedis(
    repo: ControlPlaneRepository,
    budgetEngine: BudgetEngine | undefined,
    user: User,
    reason: string,
    syncedAt: string,
  ): Promise<number> {
    const revokedDevices = await repo.revokeAllDevicesForUser(user.userId, reason, syncedAt);
    if (budgetEngine) {
      await budgetEngine.revokeUserInRedis(
        user.userId,
        revokedDevices.map((d) => d.deviceId),
      );
      await budgetEngine.syncUserIdentityToRedis(user);
    }
    return revokedDevices.length;
  }

  private async recordSystemAuditEvent(
    repo: ControlPlaneRepository,
    entry: {
      action: string;
      targetType: string;
      targetId: string;
      summary: string;
      before?: unknown;
      after?: unknown;
    },
  ): Promise<void> {
    try {
      const serialize = (val: unknown): string | null => {
        if (val === undefined || val === null) return null;
        try {
          const s = JSON.stringify(val);
          return s.length > 8192 ? `${s.slice(0, 8192)}...` : s;
        } catch {
          return null;
        }
      };
      await repo.recordAdminAuditEvent({
        actorEmail: 'idp-directory-sync@system',
        actorRole: 'org_admin',
        action: entry.action,
        targetType: entry.targetType,
        targetId: entry.targetId,
        summary: entry.summary,
        beforeJson: serialize(entry.before),
        afterJson: serialize(entry.after),
      });
    } catch (err) {
      console.warn(
        '[IdpAdapter] Non-fatal audit write error:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * Reconciles a single `IdpSourceConfig` against the canonical `users` and `user_identities`
   * tables using deterministic Multi-IdP account linking, conflict resolution, and cross-source
   * offboarding policies.
   */
  private async reconcileSingleSource(params: {
    repo: ControlPlaneRepository;
    litellmClient: LiteLlmClient;
    budgetEngine?: BudgetEngine;
    effectiveConfig: AppConfig;
    dirSync: IdpDirectorySyncService;
    baseSource: IdpSourceConfig;
    hasPersistedSource: boolean;
    allSources: IdpSourceConfig[];
    baseIdpConfig: IdpConfig;
    options?: RunDirectorySyncOptions;
    syncedAt: string;
    skipFinalRedisSync?: boolean;
  }): Promise<{
    result: DetailedIdpSyncResult;
    perSourceResult: IdpSyncPerSourceResult;
  }> {
    const {
      repo,
      litellmClient,
      budgetEngine,
      effectiveConfig,
      dirSync,
      baseSource,
      hasPersistedSource,
      allSources,
      baseIdpConfig,
      options,
      syncedAt,
      skipFinalRedisSync,
    } = params;

    const dryRun = options?.dryRun === true;
    const forceOffboard = options?.forceOffboard === true;
    // Candidate overrides are STRICTLY ignored unless dryRun === true
    const effectiveCandidateConfig = dryRun ? options?.candidateConfig : undefined;
    const effectiveCandidateMappings = dryRun ? options?.candidateMappings : undefined;

    const { source: effectiveSource, idpConfig: effectivePolicyConfig } =
      applyCandidateConfigToSourceAndPolicy(baseSource, baseIdpConfig, effectiveCandidateConfig);
    const sourceIdpConfig = {
      ...idpSourceToConfig(effectiveSource, effectivePolicyConfig),
      lastSyncFailedAt: effectiveSource.lastSyncFailedAt ?? null,
      lastSyncError: effectiveSource.lastSyncError ?? null,
      clientSecretRef: effectiveSource.clientSecretRef ?? null,
      isPrimary: effectiveSource.isPrimary,
    };
    const activeProvider = effectiveSource.provider;

    const [opsSettings, users, persistedMappings, allUserIdentities, teams] = await Promise.all([
      repo.getOpsSettings(),
      repo.listUsers(),
      effectiveCandidateMappings !== undefined
        ? Promise.resolve<IdpGroupMapping[]>([])
        : repo.listIdpGroupMappings(),
      repo.listUserIdentities(),
      repo.listTeams(),
    ]);

    const teamById = new Map(teams.map((t) => [t.teamId, t]));
    const allMappings: IdpGroupMapping[] =
      effectiveCandidateMappings !== undefined
        ? normalizeCandidateMappings(
            effectiveCandidateMappings,
            activeProvider,
            effectiveSource.sourceId,
            teamById,
          )
        : persistedMappings;

    const effectiveAllSources: IdpSourceConfig[] = hasPersistedSource
      ? allSources.map((s) => (s.sourceId === effectiveSource.sourceId ? effectiveSource : s))
      : [effectiveSource];
    const sourceById = new Map(effectiveAllSources.map((s) => [s.sourceId, s]));

    const sourcesWithSameProvider = effectiveAllSources.filter(
      (s) => s.provider === activeProvider,
    );
    const isSoleOrPrimaryForProvider =
      effectiveSource.isPrimary || sourcesWithSameProvider.length <= 1;

    const sourceMappings = allMappings.filter((m) => {
      if (m.sourceId) {
        return m.sourceId === effectiveSource.sourceId && m.idpProvider === activeProvider;
      }
      return m.idpProvider === activeProvider && isSoleOrPrimaryForProvider;
    });

    const identitiesByUserId = new Map<string, UserIdentityLink[]>();
    const identityByProviderSubject = new Map<string, UserIdentityLink>();
    for (const ui of allUserIdentities) {
      const list = identitiesByUserId.get(ui.userId) ?? [];
      list.push(ui);
      identitiesByUserId.set(ui.userId, list);
      if (ui.idpSubject.trim()) {
        identityByProviderSubject.set(providerSubjectKey(ui.idpProvider, ui.idpSubject), ui);
      }
    }

    const userById = new Map<string, User>();
    const userByEmail = new Map<string, User>();
    const userByProviderSubject = new Map<string, User>();
    const upsertUserInCache = (u: User): void => {
      userById.set(u.userId, u);
      const emailKey = u.email.trim().toLowerCase();
      if (emailKey) userByEmail.set(emailKey, u);
      if (u.idpSubject.trim()) {
        userByProviderSubject.set(providerSubjectKey(u.idpProvider, u.idpSubject), u);
      }
    };
    for (const u of users) {
      upsertUserInCache(u);
    }

    const recordIdentityInCache = (saved: UserIdentityLink): void => {
      upsertIdentityInCache(identitiesByUserId, saved);
      for (const item of identitiesByUserId.get(saved.userId) ?? []) {
        if (item.idpSubject.trim()) {
          identityByProviderSubject.set(providerSubjectKey(item.idpProvider, item.idpSubject), item);
        }
      }
    };

    // Read-only in-memory view over the freshly loaded users & user_identities snapshots so
    // canonical user resolution executes in 0 DB round-trips per directory member.
    const cachedResolveRepo = {
      getUserIdentityByProviderSubject: async (provider: IdpProvider, subject: string) =>
        identityByProviderSubject.get(providerSubjectKey(provider, subject)) ?? null,
      getUser: async (userId: string) => userById.get(userId) ?? null,
      getUserByIdpSubject: async (provider: IdpProvider, subject: string) =>
        userByProviderSubject.get(providerSubjectKey(provider, subject)) ?? null,
      getUserByEmail: async (email: string) =>
        userByEmail.get(email.trim().toLowerCase()) ?? null,
      getUserByCitizenIdHash: async (hash: string) => repo.getUserByCitizenIdHash(hash),
      listUserIdentities: async (userId?: string) =>
        userId ? [...(identitiesByUserId.get(userId) ?? [])] : [...allUserIdentities],
      listIdpSources: async () => [...effectiveAllSources],
    } as unknown as ControlPlaneRepository;

    const bootstrapAdminEmail = effectiveConfig.bootstrapAdminEmail.trim().toLowerCase();
    const fallbackPolicy = this.getDefaultUserPolicySpec(effectiveConfig);
    const defaultPolicy = {
      ...fallbackPolicy,
      monthlyUsdLimit: opsSettings.defaultUserMonthlyUsdLimit ?? fallbackPolicy.monthlyUsdLimit,
      dailyUsdLimit:
        opsSettings.defaultUserDailyUsdLimit !== undefined
          ? opsSettings.defaultUserDailyUsdLimit
          : fallbackPolicy.dailyUsdLimit,
    };

    const accountLinkingPolicy = effectivePolicyConfig.accountLinkingPolicy ?? 'verified_email';
    const conflictPolicy = effectivePolicyConfig.multiIdpConflictPolicy ?? 'source_priority';
    const crossSourceOffboardPolicy =
      effectivePolicyConfig.crossSourceOffboardPolicy ?? 'primary_authoritative';

    const configuredRoleMode =
      effectiveSource.roleManagementMode ??
      effectivePolicyConfig.roleManagementMode ??
      'platform_managed';
    const explicitlyPlatformManaged =
      effectiveCandidateConfig?.roleManagementMode === 'platform_managed' ||
      (await isExplicitPlatformManagedMode(repo, effectiveSource.sourceId));
    const roleManagementMode = resolveEffectiveRoleManagementMode({
      configuredMode: configuredRoleMode,
      sourceMappingsCount: sourceMappings.length,
      unmappedUserPolicy: effectiveSource.unmappedUserPolicy,
      explicitlyPlatformManaged,
    });

    const defaultTeam =
      (effectiveSource.defaultTeamId && teamById.get(effectiveSource.defaultTeamId)?.active
        ? teamById.get(effectiveSource.defaultTeamId)
        : undefined) ??
      (effectivePolicyConfig.defaultTeamId &&
      teamById.get(effectivePolicyConfig.defaultTeamId)?.active
        ? teamById.get(effectivePolicyConfig.defaultTeamId)
        : undefined) ??
      teams.find((t) => t.active) ??
      teams[0] ??
      null;

    const liveResult =
      roleManagementMode === 'platform_managed'
        ? await dirSync.fetchAllDirectoryUsers(sourceIdpConfig, sourceMappings)
        : await dirSync.fetchMappedMemberships(sourceIdpConfig, sourceMappings);

    let usersCreated = 0;
    let usersUpdated = 0;
    let usersOffboarded = 0;
    let keysRevoked = 0;
    let identitiesLinked = 0;
    let secondaryIdentitiesUnlinked = 0;
    let conflictsFlagged = 0;
    let multiGroupMatches = 0;
    let priorityTieWarnings = 0;
    let plannedCreates = 0;
    let plannedUpdates = 0;
    let plannedOffboards = 0;
    let offboardSkippedReason: string | null = null;
    const processedUserIds = new Set<string>();
    const pendingDisabledOffboards: Array<{
      user: User;
      plannedReason: string;
      revokeReason: string;
      identityStatus: 'disabled_in_idp' | 'unlinked';
    }> = [];
    const plannedActions: IdpSyncPlannedAction[] = [];
    const pushPlannedAction = (action: IdpSyncPlannedAction) => {
      if (plannedActions.length < MAX_PLANNED_ACTIONS) {
        plannedActions.push({
          ...action,
          sourceId: action.sourceId ?? effectiveSource.sourceId,
          sourceName: action.sourceName ?? effectiveSource.name,
        });
      }
    };

    // Track remaining active org_admins so sync never offboards or demotes the final org_admin
    const activeOrgAdminIds = new Set(
      users.filter((u) => u.status === 'active' && u.role === 'org_admin').map((u) => u.userId),
    );
    const canSafelyOffboardUser = (userId: string): boolean => {
      if (!activeOrgAdminIds.has(userId)) return true;
      return activeOrgAdminIds.size > 1;
    };

    const findMatchingSourceIdentities = (userId: string): UserIdentityLink[] => {
      const list = identitiesByUserId.get(userId) ?? [];
      return list.filter((ui) => {
        if (ui.status !== 'active') return false;
        if (ui.idpProvider !== activeProvider) return false;
        if (ui.sourceId) return ui.sourceId === effectiveSource.sourceId;
        return isSoleOrPrimaryForProvider;
      });
    };

    const markSourceIdentitiesStatus = async (
      userId: string,
      status: 'unlinked' | 'disabled_in_idp',
    ): Promise<void> => {
      const matching = findMatchingSourceIdentities(userId);
      for (const ui of matching) {
        const updated = await repo.updateUserIdentityStatus(ui.identityId, {
          status,
          isAuthoritative: false,
          lastGroups: [],
          lastSeenAt: syncedAt,
        });
        if (updated) {
          recordIdentityInCache(updated);
        }
      }
    };

    const directoryReadFailed = liveResult.readFailed === true;
    const directoryReadError = directoryReadFailed
      ? (
          liveResult.readError?.trim() ||
          liveResult.warning?.trim() ||
          'Directory could not be read.'
        ).slice(0, 500)
      : null;
    const missingGroups: MissingIdpGroup[] = liveResult.missingGroups ?? [];
    const missingGroupIdSet = new Set(missingGroups.map((g) => g.groupId.trim().toLowerCase()));
    const skippedNestedGroups: string[] = liveResult.skippedNestedGroups ?? [];
    const skippedNestedGroupEmails = new Set(
      skippedNestedGroups
        .map((entry) => entry.trim().toLowerCase())
        .filter((entry) => entry.includes('@')),
    );
    const suddenlyEmptyGroups: SuddenlyEmptyIdpGroup[] = [];
    const extraWarnings: string[] = [];
    const bulkSyncTimestampUserIds: string[] = [];

    if (liveResult.syncMode === 'directory_api_live') {
      if (skippedNestedGroups.length > 0) {
        const matchingExistingGroupUsers = users.filter((u) => {
          const emailLower = u.email.trim().toLowerCase();
          return (
            skippedNestedGroupEmails.has(emailLower) ||
            isCloudIdentityGroupResource(u.idpSubject)
          );
        });
        if (matchingExistingGroupUsers.length > 0) {
          const sample = matchingExistingGroupUsers
            .slice(0, 5)
            .map((u) => u.email)
            .join(', ');
          const note =
            `Skipped ${skippedNestedGroups.length} nested group entry/entries; ` +
            `${matchingExistingGroupUsers.length} existing user record(s) matching group addresses ` +
            `(${sample}${matchingExistingGroupUsers.length > 5 ? ', ...' : ''}) were left unchanged for admin review.`;
          console.warn(`[IdpAdapter] ${note}`);
          extraWarnings.push(note);
        }
      }

      const hasDomainFilter =
        roleManagementMode === 'platform_managed' &&
        ((effectiveSource.allowedDomains?.length ?? 0) > 0 ||
          (activeProvider === 'gcp_cloud_identity' &&
            Boolean(effectiveSource.gcpDomain?.trim())));
      const effectiveMembers = hasDomainFilter
        ? liveResult.members.filter((m) =>
            isEmailDomainAllowedForSource(m.email, effectiveSource),
          )
        : liveResult.members;

      const discoveredByEmail = new Map<string, (typeof liveResult.members)[number]>();
      const disabledMembers: Array<(typeof liveResult.members)[number]> = [];
      const enabledMembers: Array<(typeof liveResult.members)[number]> = [];
      for (const member of effectiveMembers) {
        discoveredByEmail.set(member.email.toLowerCase(), member);
        if (member.accountEnabled) {
          enabledMembers.push(member);
        } else {
          disabledMembers.push(member);
        }
      }

      // Resolve all members against the in-memory snapshot (0 DB calls) so we can identify
      // disabled and absent leavers accurately and offboard them FIRST before syncing active users.
      const resolvedDisabledMembers: Array<{
        member: (typeof liveResult.members)[number];
        emailLower: string;
        resolution: CanonicalUserResolutionResult;
      }> = [];
      for (const member of disabledMembers) {
        const emailLower = member.email.toLowerCase();
        const resolution = await resolveCanonicalUserForSource({
          repo: cachedResolveRepo,
          source: effectiveSource,
          idpSubject: member.idpSubject,
          email: emailLower,
          emailVerified: true,
          accountLinkingPolicy,
          sources: effectiveAllSources,
        });
        resolvedDisabledMembers.push({ member, emailLower, resolution });
      }

      const resolvedEnabledMembers: Array<{
        member: (typeof liveResult.members)[number];
        emailLower: string;
        resolution: CanonicalUserResolutionResult;
        resolvedMappings: ResolvedGroupMappings | null;
      }> = [];
      const matchedEnabledUserIds = new Set<string>();
      for (const member of enabledMembers) {
        const emailLower = member.email.toLowerCase();
        const resolution = await resolveCanonicalUserForSource({
          repo: cachedResolveRepo,
          source: effectiveSource,
          idpSubject: member.idpSubject,
          email: emailLower,
          emailVerified: true,
          accountLinkingPolicy,
          sources: effectiveAllSources,
        });
        const resolvedMappings =
          roleManagementMode === 'platform_managed'
            ? null
            : this.resolveMappingForGroups(
                activeProvider,
                member.groupIds,
                sourceMappings,
                effectiveSource.sourceId,
              );
        if (
          resolution.user &&
          (roleManagementMode === 'platform_managed' || resolvedMappings?.primary !== null)
        ) {
          matchedEnabledUserIds.add(resolution.user.userId);
        }
        resolvedEnabledMembers.push({ member, emailLower, resolution, resolvedMappings });
      }

      // 1. Process disabled accounts and absent leavers FIRST (before touching unchanged active users)
      // so a timeout or cancellation during a large directory sync can never leave leavers active.
      for (const { emailLower, resolution } of resolvedDisabledMembers) {
        const existing = resolution.user;
        if (!existing) continue;
        processedUserIds.add(existing.userId);
        const userIdLinks = identitiesByUserId.get(existing.userId) ?? [];
        const offboardEval = evaluateCrossSourceOffboarding({
          user: existing,
          absentSource: effectiveSource,
          allUserIdentities: userIdLinks,
          allSources: effectiveAllSources,
          crossSourceOffboardPolicy,
          explicitlyDisabledInIdp: true,
        });

        if (offboardEval.decision === 'preserve_admin_status') {
          pushPlannedAction({
            email: existing.email,
            action: 'skip_admin_suspended',
            fromTeam: existing.teamId,
            toTeam: existing.teamId,
            fromRole: existing.role,
            toRole: existing.role,
            reason: 'admin_suspension_preserved',
          });
          if (!dryRun) {
            await markSourceIdentitiesStatus(existing.userId, 'disabled_in_idp');
            bulkSyncTimestampUserIds.push(existing.userId);
          }
        } else if (offboardEval.decision === 'unlink_secondary_only') {
          secondaryIdentitiesUnlinked += 1;
          pushPlannedAction({
            email: existing.email,
            action: 'unlink_secondary_identity',
            fromTeam: existing.teamId,
            toTeam: existing.teamId,
            fromRole: existing.role,
            toRole: existing.role,
            reason: offboardEval.reason,
          });
          if (!dryRun) {
            await markSourceIdentitiesStatus(existing.userId, 'disabled_in_idp');
            const needsPromote = Boolean(
              offboardEval.promotedAuthoritativeSourceId &&
                offboardEval.promotedAuthoritativeSourceId !== existing.authoritativeSourceId,
            );
            if (offboardEval.promotedAuthoritativeIdentityId) {
              const promotedId = await repo.updateUserIdentityStatus(
                offboardEval.promotedAuthoritativeIdentityId,
                { isAuthoritative: true },
              );
              if (promotedId) recordIdentityInCache(promotedId);
            }
            if (needsPromote && offboardEval.promotedAuthoritativeSourceId) {
              const updated = await repo.updateUser(existing.userId, {
                authoritativeSourceId: offboardEval.promotedAuthoritativeSourceId,
                lastIdpSyncAt: syncedAt,
              });
              if (updated) upsertUserInCache(updated);
            } else {
              bulkSyncTimestampUserIds.push(existing.userId);
            }
          }
        } else if (
          existing.status !== 'offboarded' &&
          emailLower !== bootstrapAdminEmail &&
          sourceIdpConfig.autoOffboardEnabled &&
          canSafelyOffboardUser(existing.userId)
        ) {
          // Defer committing disabled-user offboards until the combined circuit-breaker check below
          // so a misconfigured directory attribute cannot mass-offboard the entire org.
          pendingDisabledOffboards.push({
            user: existing,
            plannedReason: 'idp_account_disabled',
            revokeReason: 'idp_sync_account_disabled',
            identityStatus: 'disabled_in_idp',
          });
        } else if (!dryRun) {
          await markSourceIdentitiesStatus(existing.userId, 'disabled_in_idp');
          bulkSyncTimestampUserIds.push(existing.userId);
          if (existing.status === 'offboarded' && sourceIdpConfig.autoOffboardEnabled) {
            keysRevoked += await this.revokeUserVirtualKeys(
              repo,
              litellmClient,
              existing.userId,
              existing.email,
              'idp_sync_account_disabled',
              syncedAt,
            );
            await this.revokeUserDevicesAndRedis(
              repo,
              budgetEngine,
              existing,
              'idp_sync_account_disabled',
              syncedAt,
            );
          }
        }
      }

      // Safety gates:
      // - Directory-reported disabled users ALWAYS proceed to the combined circuit-breaker check
      //   even if another mapped group failed, returned 404, or truncated.
      // - Absent-user offboarding pauses on transient group/directory API error, truncation,
      //   empty directory, or previously-populated mapped group(s) suddenly returning 0 members.
      // - When a mapped group returns HTTP 404 (not found or deleted), absent-user offboarding
      //   is skipped ONLY for members of that missing group (unless `forceOffboard === true`),
      //   and the missing group is named clearly in the warning / offboardSkippedReason / Inbox.
      // - Combined circuit breaker (disabled + absent) pauses when >25% (>=5 active), >50 users
      //   in a single run (`MAX_AUTO_OFFBOARD_PER_RUN`), or 100% wipeout (>=2 active).
      const shouldEvaluateAbsentOffboarding =
        sourceIdpConfig.autoOffboardEnabled &&
        !isStandaloneIdpProvider(activeProvider) &&
        (roleManagementMode === 'platform_managed' ? true : liveResult.groupsDiscovered > 0);

      const activeSourceUsers = users.filter((u) => {
        if (u.status !== 'active') return false;
        const userIds = identitiesByUserId.get(u.userId) ?? [];
        if (userIds.length > 0) {
          return userIds.some(
            (ui) =>
              ui.status === 'active' &&
              ui.idpProvider === activeProvider &&
              (ui.sourceId === effectiveSource.sourceId ||
                (ui.sourceId === null && isSoleOrPrimaryForProvider)),
          );
        }
        if (isStandaloneIdpProvider(u.idpProvider)) return false;
        return u.idpProvider === activeProvider && isSoleOrPrimaryForProvider;
      });

      const previousMemberCountByGroupLower = new Map<string, number>();
      if (roleManagementMode !== 'platform_managed' && liveResult.groupMemberCounts) {
        for (const u of activeSourceUsers) {
          const seenGroupsForUser = new Set<string>();
          for (const ui of findMatchingSourceIdentities(u.userId)) {
            for (const g of ui.lastGroups) {
              const key = g.trim().toLowerCase();
              if (key) seenGroupsForUser.add(key);
            }
          }
          for (const key of seenGroupsForUser) {
            previousMemberCountByGroupLower.set(
              key,
              (previousMemberCountByGroupLower.get(key) ?? 0) + 1,
            );
          }
        }

        const checkedEmptyGroupIds = new Set<string>();
        for (const mapping of sourceMappings) {
          const key = mapping.idpGroupId.trim().toLowerCase();
          if (!key || checkedEmptyGroupIds.has(key) || missingGroupIdSet.has(key)) continue;
          checkedEmptyGroupIds.add(key);
          if (!Object.prototype.hasOwnProperty.call(liveResult.groupMemberCounts, mapping.idpGroupId)) {
            continue;
          }
          const currentCount = liveResult.groupMemberCounts[mapping.idpGroupId] ?? 0;
          const previousMemberCount = previousMemberCountByGroupLower.get(key) ?? 0;
          if (previousMemberCount >= 2 && currentCount === 0) {
            suddenlyEmptyGroups.push({
              groupId: mapping.idpGroupId,
              groupName: mapping.idpGroupName?.trim() || mapping.idpGroupId,
              previousMemberCount,
            });
          }
        }
      }

      const toUnlinkOnly: Array<{
        user: User;
        promotedAuthoritativeSourceId: string | null;
        promotedAuthoritativeIdentityId: string | null;
        reason: string;
      }> = [];
      const combinedOffboards: Array<{
        user: User;
        plannedReason: string;
        revokeReason: string;
        identityStatus: 'disabled_in_idp' | 'unlinked';
      }> = [...pendingDisabledOffboards];
      const offboardCandidateIds = new Set(combinedOffboards.map((c) => c.user.userId));

      const hasTransientGroupFailure =
        !liveResult.allMappedGroupsSucceeded || (liveResult.failedGroupsCount ?? 0) > 0;
      const missingGroupLabel =
        missingGroups.length > 0 ? formatGroupList(missingGroups) : '';
      const absentSkipReasons: string[] = [];

      if (shouldEvaluateAbsentOffboarding) {
        if (hasTransientGroupFailure) {
          absentSkipReasons.push(
            roleManagementMode === 'platform_managed'
              ? 'Auto-offboarding of missing users paused because the directory API returned an API error during sync.'
              : 'Auto-offboarding of users missing from mapped groups paused because one or more mapped groups returned an API error during sync.',
          );
          if (missingGroups.length > 0 && !forceOffboard) {
            absentSkipReasons.push(
              `Mapped group(s) returned HTTP 404 (not found or deleted): ${missingGroupLabel}.`,
            );
          }
        } else if (liveResult.truncated) {
          absentSkipReasons.push(
            roleManagementMode === 'platform_managed'
              ? 'Auto-offboarding of missing users paused because directory pagination hit the safety cap (truncated result).'
              : 'Auto-offboarding of users missing from mapped groups paused because group membership pagination hit the safety cap (truncated result).',
          );
        } else if (
          effectiveMembers.length === 0 &&
          activeSourceUsers.length > 0 &&
          !forceOffboard
        ) {
          absentSkipReasons.push(
            `Safety empty-directory guard paused auto-offboarding: ${roleManagementMode === 'platform_managed' ? 'directory' : 'mapped groups'} returned 0 users ` +
              `while ${activeSourceUsers.length} active synced user(s) exist. Verify directory API permissions or pass forceOffboard=true.`,
          );
        } else {
          const rawAbsentUsers = activeSourceUsers.filter((user) => {
            if (processedUserIds.has(user.userId)) return false;
            if (matchedEnabledUserIds.has(user.userId)) return false;
            const emailLower = user.email.toLowerCase();
            if (emailLower === bootstrapAdminEmail) return false;
            if (discoveredByEmail.has(emailLower)) return false;
            if (skippedNestedGroupEmails.has(emailLower)) return false;
            if (isCloudIdentityGroupResource(user.idpSubject)) return false;
            return true;
          });

          const suddenlyEmptyGroupIdSet = new Set(
            suddenlyEmptyGroups.map((g) => g.groupId.trim().toLowerCase()),
          );
          const emptiedGroupAffectsAbsent =
            suddenlyEmptyGroups.length > 0 &&
            !forceOffboard &&
            rawAbsentUsers.some((user) =>
              userBelongsToAnyGroup(
                user,
                findMatchingSourceIdentities(user.userId),
                suddenlyEmptyGroupIdSet,
                sourceMappings,
              ),
            );

          if (emptiedGroupAffectsAbsent) {
            const emptyLabel = formatGroupList(
              suddenlyEmptyGroups.map((g) => ({
                groupId: g.groupId,
                groupName: g.groupName,
                suffix: `(previously ${g.previousMemberCount})`,
              })),
            );
            absentSkipReasons.push(
              `Safety guard paused auto-offboarding: mapped group(s) suddenly returned 0 members: ${emptyLabel}. ` +
                `Review the directory or pass forceOffboard=true.`,
            );
          } else {
            let skippedDueToMissingGroupsCount = 0;
            const absentUsers =
              missingGroupIdSet.size > 0 && !forceOffboard
                ? rawAbsentUsers.filter((user) => {
                    const inMissingGroup = userBelongsToAnyGroup(
                      user,
                      findMatchingSourceIdentities(user.userId),
                      missingGroupIdSet,
                      sourceMappings,
                    );
                    if (inMissingGroup) {
                      skippedDueToMissingGroupsCount += 1;
                      return false;
                    }
                    return true;
                  })
                : rawAbsentUsers;

            if (missingGroups.length > 0 && !forceOffboard) {
              absentSkipReasons.push(
                skippedDueToMissingGroupsCount > 0
                  ? `Auto-offboarding paused for ${skippedDueToMissingGroupsCount} user(s) because mapped group(s) returned HTTP 404 (not found or deleted): ${missingGroupLabel}.`
                  : `Mapped group(s) returned HTTP 404 (not found or deleted) and were skipped: ${missingGroupLabel}.`,
              );
            }

            const plannedAbsentReason =
              roleManagementMode === 'platform_managed'
                ? 'removed_from_idp_directory'
                : 'removed_from_mapped_groups';
            const revokeAbsentReason =
              roleManagementMode === 'platform_managed'
                ? 'idp_user_removed_from_directory'
                : 'idp_sync_removed_from_mapped_groups';

            for (const user of absentUsers) {
              const evalRes = evaluateCrossSourceOffboarding({
                user,
                absentSource: effectiveSource,
                allUserIdentities: identitiesByUserId.get(user.userId) ?? [],
                allSources: effectiveAllSources,
                crossSourceOffboardPolicy,
                explicitlyDisabledInIdp: false,
              });
              if (evalRes.decision === 'preserve_admin_status') {
                continue;
              }
              if (evalRes.decision === 'unlink_secondary_only') {
                toUnlinkOnly.push({
                  user,
                  promotedAuthoritativeSourceId: evalRes.promotedAuthoritativeSourceId,
                  promotedAuthoritativeIdentityId: evalRes.promotedAuthoritativeIdentityId,
                  reason: evalRes.reason,
                });
              } else if (
                canSafelyOffboardUser(user.userId) &&
                !offboardCandidateIds.has(user.userId)
              ) {
                offboardCandidateIds.add(user.userId);
                combinedOffboards.push({
                  user,
                  plannedReason: plannedAbsentReason,
                  revokeReason: revokeAbsentReason,
                  identityStatus: 'unlinked',
                });
              }
            }
          }
        }
      } else if (sourceIdpConfig.autoOffboardEnabled && missingGroups.length > 0 && !forceOffboard) {
        absentSkipReasons.push(
          `Mapped group(s) returned HTTP 404 (not found or deleted) and were skipped: ${missingGroupLabel}.`,
        );
      }

      if (combinedOffboards.length > 0 || toUnlinkOnly.length > 0) {
        const offboardRatio =
          activeSourceUsers.length > 0
            ? combinedOffboards.length / activeSourceUsers.length
            : 0;
        const tripsRatioBreaker = activeSourceUsers.length >= 5 && offboardRatio > 0.25;
        const tripsCountCapBreaker = combinedOffboards.length > MAX_AUTO_OFFBOARD_PER_RUN;
        const tripsFullWipeoutBreaker =
          activeSourceUsers.length >= 2 && combinedOffboards.length >= activeSourceUsers.length;

        if (!forceOffboard && (tripsRatioBreaker || tripsCountCapBreaker || tripsFullWipeoutBreaker)) {
          if (tripsFullWipeoutBreaker && !tripsRatioBreaker) {
            absentSkipReasons.push(
              `Safety circuit breaker paused auto-offboarding: all ${combinedOffboards.length} of ` +
                `${activeSourceUsers.length} active users (100%) would be offboarded at once. ` +
                `Inspect directory configuration or pass forceOffboard=true.`,
            );
          } else if (tripsRatioBreaker) {
            absentSkipReasons.push(
              `Safety circuit breaker paused auto-offboarding: ${combinedOffboards.length} of ` +
                `${activeSourceUsers.length} active users (${Math.round(offboardRatio * 100)}%) would be offboarded ` +
                `from ${roleManagementMode === 'platform_managed' ? 'the directory' : 'mapped groups'} ` +
                `(>25% threshold${tripsCountCapBreaker ? ` and >${MAX_AUTO_OFFBOARD_PER_RUN}-user safety cap` : ''}). ` +
                `Inspect directory configuration or pass forceOffboard=true.`,
            );
          } else {
            absentSkipReasons.push(
              `Safety circuit breaker paused auto-offboarding: ${combinedOffboards.length} of ` +
                `${activeSourceUsers.length} active users would be offboarded in one run ` +
                `(exceeds the ${MAX_AUTO_OFFBOARD_PER_RUN}-user safety cap). ` +
                `Inspect directory configuration or pass forceOffboard=true.`,
            );
          }
        } else {
          for (const item of toUnlinkOnly) {
            const { user } = item;
            secondaryIdentitiesUnlinked += 1;
            pushPlannedAction({
              email: user.email,
              action: 'unlink_secondary_identity',
              fromTeam: user.teamId,
              toTeam: user.teamId,
              fromRole: user.role,
              toRole: user.role,
              reason: item.reason,
            });
            if (!dryRun) {
              await markSourceIdentitiesStatus(user.userId, 'unlinked');
              const needsPromote = Boolean(
                item.promotedAuthoritativeSourceId &&
                  item.promotedAuthoritativeSourceId !== user.authoritativeSourceId,
              );
              if (item.promotedAuthoritativeIdentityId) {
                const promotedId = await repo.updateUserIdentityStatus(
                  item.promotedAuthoritativeIdentityId,
                  { isAuthoritative: true },
                );
                if (promotedId) recordIdentityInCache(promotedId);
              }
              if (needsPromote && item.promotedAuthoritativeSourceId) {
                const updated = await repo.updateUser(user.userId, {
                  authoritativeSourceId: item.promotedAuthoritativeSourceId,
                  lastIdpSyncAt: syncedAt,
                });
                if (updated) upsertUserInCache(updated);
              } else {
                bulkSyncTimestampUserIds.push(user.userId);
              }
            }
            processedUserIds.add(user.userId);
          }

          for (const item of combinedOffboards) {
            const { user } = item;
            if (!canSafelyOffboardUser(user.userId)) continue;
            plannedOffboards += 1;
            plannedUpdates += 1;
            pushPlannedAction({
              email: user.email,
              action: 'offboard',
              fromTeam: user.teamId,
              toTeam: null,
              fromRole: user.role,
              toRole: null,
              reason: item.plannedReason,
            });
            if (!dryRun) {
              const lifecycle = await offboardUserLifecycle({
                repo,
                budgetEngine,
                litellmClient,
                user,
                targetStatus: 'offboarded',
                statusSource: 'idp',
                reason: item.revokeReason,
                nowIso: syncedAt,
                extraUserPatch: { lastIdpSyncAt: syncedAt },
              });
              await markSourceIdentitiesStatus(user.userId, item.identityStatus);
              activeOrgAdminIds.delete(user.userId);
              upsertUserInCache({ ...user, status: 'offboarded', statusSource: 'idp' });
              keysRevoked += lifecycle.revokedKeysCount;
              await this.recordSystemAuditEvent(repo, {
                action: 'user.idp_offboarded',
                targetType: 'user',
                targetId: user.userId,
                summary: `Auto-offboarded '${user.email}' (${item.revokeReason} in '${effectiveSource.name}'; revoked ${lifecycle.revokedKeysCount} key(s), ${lifecycle.revokedDevicesCount} device(s), ${lifecycle.revokedAdminTokensCount} PAT(s), canceled ${lifecycle.canceledTopupRequestsCount} pending top-up(s))`,
                before: {
                  status: user.status,
                  statusSource: user.statusSource ?? 'idp',
                },
                after: {
                  email: user.email,
                  reason: item.revokeReason,
                  offboardedAt: lifecycle.offboardedAt,
                  sourceId: effectiveSource.sourceId,
                  sourceName: effectiveSource.name,
                  keysRevoked: lifecycle.revokedKeysCount,
                  devicesRevoked: lifecycle.revokedDevicesCount,
                  revokedAdminTokensCount: lifecycle.revokedAdminTokensCount,
                  canceledTopupRequestsCount: lifecycle.canceledTopupRequestsCount,
                },
              });
              usersOffboarded += 1;
              usersUpdated += 1;
            }
            processedUserIds.add(user.userId);
          }
        }
      }

      if (absentSkipReasons.length > 0) {
        offboardSkippedReason = absentSkipReasons.join(' ');
      }

      // 2. Bulk-load existing user budget policies and secondary memberships once, then reconcile
      // active directory members, skipping redundant DB writes whenever nothing changed.
      const userPolicyById = new Map<string, BudgetPolicy>();
      const existingMembershipsByUser = new Map<string, UserTeamMembership[]>();
      if (!dryRun && resolvedEnabledMembers.length > 0 && users.length > 0) {
        const allUserIds = users.map((u) => u.userId);
        const [policies, membershipsMap] = await Promise.all([
          repo.listBudgetPoliciesByScopeIds('user', allUserIds),
          roleManagementMode !== 'platform_managed'
            ? repo.listMembershipsForUsers(allUserIds)
            : Promise.resolve(new Map<string, UserTeamMembership[]>()),
        ]);
        for (const p of policies) {
          userPolicyById.set(p.scopeId, p);
        }
        for (const [uid, list] of membershipsMap.entries()) {
          existingMembershipsByUser.set(uid, list);
        }
      }

      let anyUserCreatedInPhaseB = false;
      for (const entry of resolvedEnabledMembers) {
        const { member, emailLower, resolvedMappings } = entry;
        const resolution =
          anyUserCreatedInPhaseB &&
          (entry.resolution.outcome === 'create_new' || entry.resolution.outcome === 'conflict')
            ? await resolveCanonicalUserForSource({
                repo: cachedResolveRepo,
                source: effectiveSource,
                idpSubject: member.idpSubject,
                email: emailLower,
                emailVerified: true,
                accountLinkingPolicy,
                sources: effectiveAllSources,
              })
            : entry.resolution;

        if (roleManagementMode === 'platform_managed') {
          if (resolution.outcome === 'conflict') {
            conflictsFlagged += 1;
            const conflictDetail =
              `Source "${effectiveSource.name}" could not link "${emailLower}" (${resolution.reason})`;
            const truncatedDetail = conflictDetail.slice(0, 500);
            pushPlannedAction({
              email: emailLower,
              action: 'conflict_flagged',
              fromTeam: resolution.existingUser?.teamId ?? null,
              toTeam: resolution.existingUser?.teamId ?? defaultTeam?.teamId ?? null,
              fromRole: resolution.existingUser?.role ?? null,
              toRole: resolution.existingUser?.role ?? 'developer',
              reason: resolution.reason,
            });
            if (!dryRun && resolution.existingUser) {
              const latestExisting =
                userById.get(resolution.existingUser.userId) ?? resolution.existingUser;
              if (
                !latestExisting.identityConflict ||
                (latestExisting.identityConflictDetail ?? null) !== truncatedDetail
              ) {
                const updated = await repo.updateUser(latestExisting.userId, {
                  identityConflict: true,
                  identityConflictDetail: truncatedDetail,
                  lastIdpSyncAt: syncedAt,
                });
                if (updated) upsertUserInCache(updated);
              } else {
                bulkSyncTimestampUserIds.push(latestExisting.userId);
              }
            }
            continue;
          }

          if (resolution.outcome === 'create_new') {
            if (!defaultTeam) {
              continue;
            }
            plannedCreates += 1;
            pushPlannedAction({
              email: emailLower,
              action: 'create',
              fromTeam: null,
              toTeam: defaultTeam.teamId,
              fromRole: null,
              toRole: 'developer',
              reason: 'idp_directory_user_sync',
            });
            if (!dryRun) {
              const created = await repo.createUser({
                email: emailLower,
                displayName: member.displayName,
                orgId: defaultTeam.orgId,
                buId: defaultTeam.buId,
                teamId: defaultTeam.teamId,
                role: 'developer',
                status: 'active',
                statusSource: 'idp',
                idpProvider: activeProvider,
                idpSubject: member.idpSubject,
                authoritativeSourceId: effectiveSource.sourceId,
                identityConflict: false,
                identityConflictDetail: null,
                lastIdpSyncAt: syncedAt,
              });
              upsertUserInCache(created);
              anyUserCreatedInPhaseB = true;
              const savedIdentity = await repo.upsertUserIdentity({
                userId: created.userId,
                sourceId: effectiveSource.sourceId,
                idpProvider: activeProvider,
                idpSubject: member.idpSubject,
                externalEmail: emailLower,
                emailVerified: true,
                isAuthoritative: true,
                status: 'active',
                lastGroups: member.groupIds,
                lastSeenAt: syncedAt,
              });
              recordIdentityInCache(savedIdentity);
              const inherited = await resolveInheritedAllowanceForScope(repo, {
                orgId: created.orgId,
                buId: created.buId,
                teamId: created.teamId,
              });
              const policy = await repo.upsertBudgetPolicy('user', created.userId, {
                monthlyUsdLimit: inherited.monthlyUncapped ? 0 : inherited.monthlyUsdLimit,
                monthlyUncapped: inherited.monthlyUncapped,
                dailyUsdLimit: inherited.dailyUsdLimit,
                allowanceSource: 'inherited',
                alertPct1: defaultPolicy.alertPct1,
                alertPct2: defaultPolicy.alertPct2,
                downgradePct: defaultPolicy.downgradePct,
                hardStopPct: defaultPolicy.hardStopPct,
                downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
                updatedBy: 'idp-directory-sync',
              });
              userPolicyById.set(created.userId, policy);
              if (budgetEngine) {
                await budgetEngine.syncPolicyToRedis(policy);
                await budgetEngine.syncUserIdentityToRedis(created);
              }
              usersCreated += 1;
              processedUserIds.add(created.userId);
            }
            continue;
          }

          // Existing canonical user in platform_managed mode:
          // NEVER overwrite existing.role, existing.buId, or existing.teamId!
          const existing = userById.get(resolution.user!.userId) ?? resolution.user!;
          const existingSubjectIdentity =
            identityByProviderSubject.get(providerSubjectKey(activeProvider, member.idpSubject)) ??
            null;
          const isNewIdentityLink =
            resolution.outcome === 'linked_by_email' ||
            !resolution.identity ||
            resolution.identity.status !== 'active';

          const authoritativeSource = existing.authoritativeSourceId
            ? (sourceById.get(existing.authoritativeSourceId) ?? null)
            : null;
          const incomingIsAuthoritative =
            !existing.authoritativeSourceId ||
            authoritativeSource === null ||
            effectiveSource.sourceId === existing.authoritativeSourceId ||
            doesIncomingSourceSupersedeAuthoritative(effectiveSource, authoritativeSource);
          const nextAuthoritativeSourceId = incomingIsAuthoritative
            ? effectiveSource.sourceId
            : (existing.authoritativeSourceId ?? effectiveSource.sourceId);

          const isAdminSuspended =
            existing.status === 'suspended' && existing.statusSource === 'admin';
          const isAdminOffboarded =
            existing.status === 'offboarded' && existing.statusSource === 'admin';
          const disabledInOtherSource = (identitiesByUserId.get(existing.userId) ?? []).some(
            (id) =>
              id.status === 'disabled_in_idp' &&
              id.sourceId !== null &&
              id.sourceId !== effectiveSource.sourceId,
          );
          const canReactivate =
            incomingIsAuthoritative &&
            !disabledInOtherSource &&
            (existing.status === 'offboarded' || existing.status === 'suspended') &&
            (existing.statusSource ?? 'idp') === 'idp';
          const nextStatus: User['status'] = canReactivate ? 'active' : existing.status;
          const nextStatusSource =
            isAdminSuspended || isAdminOffboarded
              ? ('admin' as const)
              : canReactivate
                ? ('idp' as const)
                : existing.statusSource;
          const statusReactivated = canReactivate && nextStatus === 'active';

          const nextDisplayName =
            incomingIsAuthoritative && member.displayName
              ? member.displayName
              : existing.displayName;
          const hasFieldChange =
            nextDisplayName !== existing.displayName || nextStatus !== existing.status;

          if (isNewIdentityLink) {
            identitiesLinked += 1;
          }

          if (isAdminSuspended || isAdminOffboarded) {
            pushPlannedAction({
              email: existing.email,
              action: 'skip_admin_suspended',
              fromTeam: existing.teamId,
              toTeam: existing.teamId,
              fromRole: existing.role,
              toRole: existing.role,
              reason: 'admin_suspension_preserved',
            });
          } else if (statusReactivated) {
            pushPlannedAction({
              email: existing.email,
              action: 'reactivate',
              fromTeam: existing.teamId,
              toTeam: existing.teamId,
              fromRole: existing.role,
              toRole: existing.role,
              reason: 'idp_member_reactivated',
            });
          } else if (isNewIdentityLink && !hasFieldChange) {
            pushPlannedAction({
              email: existing.email,
              action: 'link_identity',
              fromTeam: existing.teamId,
              toTeam: existing.teamId,
              fromRole: existing.role,
              toRole: existing.role,
              reason: resolution.reason,
            });
          } else if (hasFieldChange) {
            pushPlannedAction({
              email: existing.email,
              action: 'update',
              fromTeam: existing.teamId,
              toTeam: existing.teamId,
              fromRole: existing.role,
              toRole: existing.role,
              reason: 'idp_directory_user_sync',
            });
          }

          if (hasFieldChange) {
            plannedUpdates += 1;
          }

          if (!dryRun) {
            const migratingFromLocal =
              isStandaloneIdpProvider(existing.idpProvider) &&
              isExternalIdpProvider(activeProvider);
            const effectiveNextAuthSourceId = migratingFromLocal
              ? effectiveSource.sourceId
              : nextAuthoritativeSourceId;
            const userRowNeedsUpdate =
              hasFieldChange ||
              migratingFromLocal ||
              (nextStatusSource ?? existing.statusSource) !== existing.statusSource ||
              (effectiveNextAuthSourceId ?? null) !== (existing.authoritativeSourceId ?? null);

            let updated = existing;
            if (userRowNeedsUpdate) {
              updated =
                (await repo.updateUser(existing.userId, {
                  displayName: nextDisplayName,
                  status: nextStatus,
                  ...(nextStatusSource ? { statusSource: nextStatusSource } : {}),
                  ...(migratingFromLocal
                    ? { idpProvider: activeProvider, idpSubject: member.idpSubject }
                    : {}),
                  authoritativeSourceId: effectiveNextAuthSourceId,
                  lastIdpSyncAt: syncedAt,
                })) ?? {
                  ...existing,
                  displayName: nextDisplayName,
                  status: nextStatus,
                  ...(nextStatusSource ? { statusSource: nextStatusSource } : {}),
                  ...(migratingFromLocal
                    ? { idpProvider: activeProvider, idpSubject: member.idpSubject }
                    : {}),
                  authoritativeSourceId: effectiveNextAuthSourceId,
                };
              upsertUserInCache(updated);
            } else {
              bulkSyncTimestampUserIds.push(existing.userId);
            }

            const desiredIsAuthoritative = migratingFromLocal || incomingIsAuthoritative;
            const hasDuplicateAuthoritative =
              desiredIsAuthoritative &&
              existingSubjectIdentity !== null &&
              (identitiesByUserId.get(existing.userId) ?? []).some(
                (id) => id.identityId !== existingSubjectIdentity.identityId && id.isAuthoritative,
              );
            const identityRowNeedsUpsert =
              !existingSubjectIdentity ||
              existingSubjectIdentity.userId !== existing.userId ||
              (existingSubjectIdentity.sourceId ?? null) !== effectiveSource.sourceId ||
              existingSubjectIdentity.externalEmail.trim().toLowerCase() !== emailLower ||
              existingSubjectIdentity.emailVerified !== true ||
              existingSubjectIdentity.isAuthoritative !== desiredIsAuthoritative ||
              existingSubjectIdentity.status !== 'active' ||
              hasDuplicateAuthoritative ||
              !areGroupListsEqual(existingSubjectIdentity.lastGroups, member.groupIds);

            if (identityRowNeedsUpsert) {
              const savedIdentity = await repo.upsertUserIdentity({
                userId: existing.userId,
                sourceId: effectiveSource.sourceId,
                idpProvider: activeProvider,
                idpSubject: member.idpSubject,
                externalEmail: emailLower,
                emailVerified: true,
                isAuthoritative: desiredIsAuthoritative,
                status: 'active',
                lastGroups: member.groupIds,
                lastSeenAt: syncedAt,
              });
              recordIdentityInCache(savedIdentity);
            }

            if (existing.role === 'org_admin' && nextStatus === 'active') {
              activeOrgAdminIds.add(existing.userId);
            }
            if (!userPolicyById.has(existing.userId)) {
              const inherited = await resolveInheritedAllowanceForScope(repo, {
                orgId: updated.orgId,
                buId: updated.buId,
                teamId: updated.teamId,
              });
              const policy = await repo.upsertBudgetPolicy('user', existing.userId, {
                monthlyUsdLimit: inherited.monthlyUncapped ? 0 : inherited.monthlyUsdLimit,
                monthlyUncapped: inherited.monthlyUncapped,
                dailyUsdLimit: inherited.dailyUsdLimit,
                allowanceSource: 'inherited',
                alertPct1: defaultPolicy.alertPct1,
                alertPct2: defaultPolicy.alertPct2,
                downgradePct: defaultPolicy.downgradePct,
                hardStopPct: defaultPolicy.hardStopPct,
                downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
                updatedBy: 'idp-directory-sync',
              });
              userPolicyById.set(existing.userId, policy);
              if (budgetEngine) {
                await budgetEngine.syncPolicyToRedis(policy);
              }
            }
            if (statusReactivated) {
              if (budgetEngine) {
                await budgetEngine.syncUserIdentityToRedis(updated);
                await budgetEngine.restoreUserInRedis(updated.userId);
              }
              await this.recordSystemAuditEvent(repo, {
                action: 'user.idp_reactivated',
                targetType: 'user',
                targetId: existing.userId,
                summary: `Reactivated '${existing.email}' from '${existing.status}' via IdP directory sync ('${effectiveSource.name}')`,
                before: {
                  status: existing.status,
                  statusSource: existing.statusSource ?? 'idp',
                },
                after: {
                  email: existing.email,
                  status: 'active',
                  statusSource: 'idp',
                  sourceId: effectiveSource.sourceId,
                  sourceName: effectiveSource.name,
                },
              });
            }
            if (hasFieldChange) {
              usersUpdated += 1;
            }
          }
          processedUserIds.add(existing.userId);
          continue;
        }

        const effectiveResolvedMappings =
          resolvedMappings ??
          this.resolveMappingForGroups(
            activeProvider,
            member.groupIds,
            sourceMappings,
            effectiveSource.sourceId,
          );
        const bestMapping = effectiveResolvedMappings.primary;
        if (!bestMapping) {
          continue;
        }
        const secondaryMappings = effectiveResolvedMappings.secondaries;
        const secondaryTeamIds = secondaryMappings.map((m) => m.teamId);
        const matchedRuleCount = 1 + secondaryMappings.length;
        const hasAmbiguousTie = effectiveResolvedMappings.hasAmbiguousTie;
        if (secondaryMappings.length > 0) {
          multiGroupMatches += 1;
        }
        if (hasAmbiguousTie) {
          priorityTieWarnings += 1;
        }
        const multiGroupActionFields =
          matchedRuleCount > 1 || hasAmbiguousTie
            ? {
                matchedRuleCount,
                hasAmbiguousTie,
                ...(secondaryTeamIds.length > 0 ? { secondaryTeamIds } : {}),
              }
            : {};

        let targetTeam = teamById.get(bestMapping.teamId);
        if (!targetTeam) {
          const fetchedTeam = await repo.getTeam(bestMapping.teamId);
          if (fetchedTeam) {
            teamById.set(fetchedTeam.teamId, fetchedTeam);
            targetTeam = fetchedTeam;
          }
        }
        if (!targetTeam) {
          continue;
        }

        if (resolution.outcome === 'conflict') {
          conflictsFlagged += 1;
          const conflictDetail =
            `Source "${effectiveSource.name}" could not link "${emailLower}" ` +
            `(${resolution.reason}; proposed ${bestMapping.assignedRole}/${targetTeam.teamId})`;
          const truncatedDetail = conflictDetail.slice(0, 500);
          pushPlannedAction({
            email: emailLower,
            action: 'conflict_flagged',
            fromTeam: resolution.existingUser?.teamId ?? null,
            toTeam: targetTeam.teamId,
            fromRole: resolution.existingUser?.role ?? null,
            toRole: bestMapping.assignedRole,
            reason: resolution.reason,
            ...multiGroupActionFields,
          });
          if (!dryRun && resolution.existingUser) {
            const latestExisting =
              userById.get(resolution.existingUser.userId) ?? resolution.existingUser;
            if (
              !latestExisting.identityConflict ||
              (latestExisting.identityConflictDetail ?? null) !== truncatedDetail
            ) {
              const updated = await repo.updateUser(latestExisting.userId, {
                identityConflict: true,
                identityConflictDetail: truncatedDetail,
                lastIdpSyncAt: syncedAt,
              });
              if (updated) upsertUserInCache(updated);
            } else {
              bulkSyncTimestampUserIds.push(latestExisting.userId);
            }
          }
          continue;
        }

        if (resolution.outcome === 'create_new') {
          plannedCreates += 1;
          pushPlannedAction({
            email: emailLower,
            action: 'create',
            fromTeam: null,
            toTeam: targetTeam.teamId,
            fromRole: null,
            toRole: bestMapping.assignedRole,
            reason: `matched_group:${bestMapping.idpGroupId}`,
            ...multiGroupActionFields,
          });
          if (!dryRun) {
            const created = await repo.createUser({
              email: emailLower,
              displayName: member.displayName,
              orgId: targetTeam.orgId,
              buId: targetTeam.buId,
              teamId: targetTeam.teamId,
              role: bestMapping.assignedRole,
              status: 'active',
              statusSource: 'idp',
              idpProvider: activeProvider,
              idpSubject: member.idpSubject,
              authoritativeSourceId: effectiveSource.sourceId,
              identityConflict: false,
              identityConflictDetail: null,
              lastIdpSyncAt: syncedAt,
            });
            upsertUserInCache(created);
            anyUserCreatedInPhaseB = true;
            if (secondaryMappings.length > 0) {
              await repo.syncIdpGroupSecondaryMemberships(
                created.userId,
                created.orgId,
                secondaryMappings
                  .map((sm) => {
                    const st = teamById.get(sm.teamId);
                    return st
                      ? {
                          buId: st.buId,
                          teamId: st.teamId,
                          scopeRole: sm.assignedRole,
                          idpMappingId: sm.mappingId,
                        }
                      : null;
                  })
                  .filter((x): x is NonNullable<typeof x> => x !== null),
              );
              existingMembershipsByUser.set(
                created.userId,
                await repo.listUserMemberships(created.userId),
              );
            }
            const savedIdentity = await repo.upsertUserIdentity({
              userId: created.userId,
              sourceId: effectiveSource.sourceId,
              idpProvider: activeProvider,
              idpSubject: member.idpSubject,
              externalEmail: emailLower,
              emailVerified: true,
              isAuthoritative: true,
              status: 'active',
              lastGroups: member.groupIds,
              lastSeenAt: syncedAt,
            });
            recordIdentityInCache(savedIdentity);
            if (created.role === 'org_admin') {
              activeOrgAdminIds.add(created.userId);
            }
            const inherited = await resolveInheritedAllowanceForScope(repo, {
              orgId: created.orgId,
              buId: created.buId,
              teamId: created.teamId,
            });
            const policy = await repo.upsertBudgetPolicy('user', created.userId, {
              monthlyUsdLimit: inherited.monthlyUncapped ? 0 : inherited.monthlyUsdLimit,
              monthlyUncapped: inherited.monthlyUncapped,
              dailyUsdLimit: inherited.dailyUsdLimit,
              allowanceSource: 'inherited',
              alertPct1: defaultPolicy.alertPct1,
              alertPct2: defaultPolicy.alertPct2,
              downgradePct: defaultPolicy.downgradePct,
              hardStopPct: defaultPolicy.hardStopPct,
              downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
              updatedBy: 'idp-directory-sync',
            });
            userPolicyById.set(created.userId, policy);
            if (budgetEngine) {
              await budgetEngine.syncPolicyToRedis(policy);
              await budgetEngine.syncUserIdentityToRedis(created);
            }
            usersCreated += 1;
            processedUserIds.add(created.userId);
          }
          continue;
        }

        // Existing canonical user (`found_by_identity` or `linked_by_email`)
        const existing = userById.get(resolution.user!.userId) ?? resolution.user!;
        const existingSubjectIdentity =
          identityByProviderSubject.get(providerSubjectKey(activeProvider, member.idpSubject)) ??
          null;
        const isNewIdentityLink =
          resolution.outcome === 'linked_by_email' ||
          !resolution.identity ||
          resolution.identity.status !== 'active';

        const authoritativeSource = existing.authoritativeSourceId
          ? (sourceById.get(existing.authoritativeSourceId) ?? null)
          : null;
        const isLastOrgAdmin =
          existing.role === 'org_admin' &&
          activeOrgAdminIds.has(existing.userId) &&
          activeOrgAdminIds.size <= 1;

        const membershipRes = resolveMultiSourceMembershipChange({
          existingUser: existing,
          incomingSource: effectiveSource,
          incomingMapping: {
            teamId: targetTeam.teamId,
            buId: targetTeam.buId,
            role: bestMapping.assignedRole,
          },
          authoritativeSource,
          conflictPolicy,
          isLastOrgAdmin,
        });

        // ACC-01: Preserve admin-initiated suspensions durably — IdP sync MUST NEVER reactivate them.
        // Also never allow a non-authoritative secondary source to reactivate an offboarded user
        // whose primary/authoritative identity is disabled or offboarded.
        const isAdminSuspended =
          existing.status === 'suspended' && existing.statusSource === 'admin';
        const isAdminOffboarded =
          existing.status === 'offboarded' && existing.statusSource === 'admin';
        const disabledInOtherSource = (identitiesByUserId.get(existing.userId) ?? []).some(
          (id) =>
            id.status === 'disabled_in_idp' &&
            id.sourceId !== null &&
            id.sourceId !== effectiveSource.sourceId,
        );
        const canReactivate =
          !isAdminSuspended &&
          !isAdminOffboarded &&
          membershipRes.incomingIsAuthoritative &&
          !disabledInOtherSource &&
          (existing.status === 'suspended' || existing.status === 'offboarded') &&
          (existing.statusSource ?? 'idp') === 'idp';
        const nextStatus: User['status'] = canReactivate ? 'active' : existing.status;
        const nextStatusSource =
          isAdminSuspended || isAdminOffboarded
            ? ('admin' as const)
            : canReactivate
              ? ('idp' as const)
              : existing.statusSource;

        const nextDisplayName = membershipRes.incomingIsAuthoritative
          ? member.displayName || existing.displayName
          : existing.displayName;
        const nextBuId = membershipRes.nextBuId;
        const nextTeamId = membershipRes.nextTeamId;
        const nextRole = membershipRes.nextRole;
        const statusReactivated = canReactivate && nextStatus === 'active';

        const nextConflict = membershipRes.flagConflict
          ? true
          : membershipRes.clearConflict
            ? false
            : Boolean(existing.identityConflict);
        const nextConflictDetail = membershipRes.flagConflict
          ? membershipRes.conflictDetail
          : membershipRes.clearConflict
            ? null
            : (existing.identityConflictDetail ?? null);
        const truncatedConflictDetail = nextConflictDetail ? nextConflictDetail.slice(0, 500) : null;

        const hasFieldChange =
          nextDisplayName !== existing.displayName ||
          nextBuId !== existing.buId ||
          nextTeamId !== existing.teamId ||
          nextRole !== existing.role ||
          nextStatus !== existing.status;
        const conflictStateChanged =
          nextConflict !== Boolean(existing.identityConflict) ||
          truncatedConflictDetail !== (existing.identityConflictDetail ?? null);

        if (isNewIdentityLink) {
          identitiesLinked += 1;
        }

        if (isAdminSuspended || isAdminOffboarded) {
          pushPlannedAction({
            email: existing.email,
            action: 'skip_admin_suspended',
            fromTeam: existing.teamId,
            toTeam: nextTeamId,
            fromRole: existing.role,
            toRole: nextRole,
            reason: 'admin_suspension_preserved',
            ...multiGroupActionFields,
          });
        } else if (membershipRes.flagConflict) {
          conflictsFlagged += 1;
          pushPlannedAction({
            email: existing.email,
            action: 'conflict_flagged',
            fromTeam: existing.teamId,
            toTeam: targetTeam.teamId,
            fromRole: existing.role,
            toRole: bestMapping.assignedRole,
            reason: membershipRes.conflictDetail ?? membershipRes.reason,
            ...multiGroupActionFields,
          });
        } else if (isNewIdentityLink && !hasFieldChange) {
          pushPlannedAction({
            email: existing.email,
            action: 'link_identity',
            fromTeam: existing.teamId,
            toTeam: nextTeamId,
            fromRole: existing.role,
            toRole: nextRole,
            reason: resolution.reason,
            ...multiGroupActionFields,
          });
        } else if (hasFieldChange || hasAmbiguousTie || secondaryMappings.length > 0) {
          pushPlannedAction({
            email: existing.email,
            action: statusReactivated ? 'reactivate' : 'update',
            fromTeam: existing.teamId,
            toTeam: nextTeamId,
            fromRole: existing.role,
            toRole: nextRole,
            reason: statusReactivated
              ? 'idp_member_reactivated'
              : membershipRes.reason === 'highest_privilege_role_upgraded'
                ? 'highest_privilege_role_upgraded'
                : `matched_group:${bestMapping.idpGroupId}`,
            ...multiGroupActionFields,
          });
        }

        if (hasFieldChange || conflictStateChanged) {
          plannedUpdates += 1;
        }

        if (!dryRun) {
          const migratingFromLocal =
            isStandaloneIdpProvider(existing.idpProvider) &&
            isExternalIdpProvider(activeProvider);
          const effectiveNextAuthSourceId = migratingFromLocal
            ? effectiveSource.sourceId
            : membershipRes.nextAuthoritativeSourceId;
          const userRowNeedsUpdate =
            hasFieldChange ||
            conflictStateChanged ||
            migratingFromLocal ||
            (nextStatusSource ?? existing.statusSource) !== existing.statusSource ||
            (effectiveNextAuthSourceId ?? null) !== (existing.authoritativeSourceId ?? null);

          let updatedUser = existing;
          if (userRowNeedsUpdate) {
            updatedUser =
              (await repo.updateUser(existing.userId, {
                displayName: nextDisplayName,
                buId: nextBuId,
                teamId: nextTeamId,
                role: nextRole,
                status: nextStatus,
                ...(nextStatusSource ? { statusSource: nextStatusSource } : {}),
                ...(migratingFromLocal
                  ? { idpProvider: activeProvider, idpSubject: member.idpSubject }
                  : {}),
                authoritativeSourceId: effectiveNextAuthSourceId,
                identityConflict: nextConflict,
                identityConflictDetail: truncatedConflictDetail,
                lastIdpSyncAt: syncedAt,
              })) ?? {
                ...existing,
                displayName: nextDisplayName,
                buId: nextBuId,
                teamId: nextTeamId,
                role: nextRole,
                status: nextStatus,
                ...(nextStatusSource ? { statusSource: nextStatusSource } : {}),
                ...(migratingFromLocal
                  ? { idpProvider: activeProvider, idpSubject: member.idpSubject }
                  : {}),
              };
            upsertUserInCache(updatedUser);
          } else {
            bulkSyncTimestampUserIds.push(existing.userId);
          }

          const desiredIsAuthoritative = migratingFromLocal || membershipRes.incomingIsAuthoritative;
          const hasDuplicateAuthoritative =
            desiredIsAuthoritative &&
            existingSubjectIdentity !== null &&
            (identitiesByUserId.get(existing.userId) ?? []).some(
              (id) => id.identityId !== existingSubjectIdentity.identityId && id.isAuthoritative,
            );
          const identityRowNeedsUpsert =
            !existingSubjectIdentity ||
            existingSubjectIdentity.userId !== existing.userId ||
            (existingSubjectIdentity.sourceId ?? null) !== effectiveSource.sourceId ||
            existingSubjectIdentity.externalEmail.trim().toLowerCase() !== emailLower ||
            existingSubjectIdentity.emailVerified !== true ||
            existingSubjectIdentity.isAuthoritative !== desiredIsAuthoritative ||
            existingSubjectIdentity.status !== 'active' ||
            hasDuplicateAuthoritative ||
            !areGroupListsEqual(existingSubjectIdentity.lastGroups, member.groupIds);

          if (identityRowNeedsUpsert) {
            const savedIdentity = await repo.upsertUserIdentity({
              userId: existing.userId,
              sourceId: effectiveSource.sourceId,
              idpProvider: activeProvider,
              idpSubject: member.idpSubject,
              externalEmail: emailLower,
              emailVerified: true,
              isAuthoritative: desiredIsAuthoritative,
              status: 'active',
              lastGroups: member.groupIds,
              lastSeenAt: syncedAt,
            });
            recordIdentityInCache(savedIdentity);
          }

          // Sync deterministic IdP secondary team memberships only when the desired set changed
          if (membershipRes.incomingIsAuthoritative) {
            const desiredSecondaries = secondaryMappings
              .map((sm) => {
                const st = teamById.get(sm.teamId);
                return st
                  ? {
                      buId: st.buId,
                      teamId: st.teamId,
                      scopeRole: sm.assignedRole,
                      idpMappingId: sm.mappingId,
                    }
                  : null;
              })
              .filter((x): x is NonNullable<typeof x> => x !== null);
            const currentMems = existingMembershipsByUser.get(existing.userId) ?? [];
            if (
              !doIdpSecondaryMembershipsMatch({
                orgId: updatedUser.orgId,
                primaryTeamId: updatedUser.teamId,
                currentMemberships: currentMems,
                desiredSecondaries,
              })
            ) {
              await repo.syncIdpGroupSecondaryMemberships(
                existing.userId,
                updatedUser.orgId,
                desiredSecondaries,
              );
              existingMembershipsByUser.set(
                existing.userId,
                await repo.listUserMemberships(existing.userId),
              );
            }
          }

          if (nextRole === 'org_admin' && nextStatus === 'active') {
            activeOrgAdminIds.add(existing.userId);
          } else if (existing.role === 'org_admin' && nextRole !== 'org_admin') {
            activeOrgAdminIds.delete(existing.userId);
          }
          const existingUserPolicy = userPolicyById.get(existing.userId) ?? null;
          const teamChanged = nextTeamId !== existing.teamId || nextBuId !== existing.buId;
          if (
            !existingUserPolicy ||
            (teamChanged && existingUserPolicy.allowanceSource !== 'custom')
          ) {
            const inherited = await resolveInheritedAllowanceForScope(repo, {
              orgId: updatedUser.orgId,
              buId: updatedUser.buId,
              teamId: updatedUser.teamId,
            });
            const policy = await repo.upsertBudgetPolicy('user', existing.userId, {
              monthlyUsdLimit: inherited.monthlyUncapped ? 0 : inherited.monthlyUsdLimit,
              monthlyUncapped: inherited.monthlyUncapped,
              dailyUsdLimit: inherited.dailyUsdLimit,
              allowanceSource: 'inherited',
              ...(!existingUserPolicy
                ? {
                    alertPct1: defaultPolicy.alertPct1,
                    alertPct2: defaultPolicy.alertPct2,
                    downgradePct: defaultPolicy.downgradePct,
                    hardStopPct: defaultPolicy.hardStopPct,
                    downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
                  }
                : {}),
              updatedBy: 'idp-directory-sync',
            });
            userPolicyById.set(existing.userId, policy);
            if (budgetEngine) {
              await budgetEngine.syncPolicyToRedis(policy);
            }
          }
          if (statusReactivated) {
            if (budgetEngine) {
              await budgetEngine.syncUserIdentityToRedis(updatedUser);
              await budgetEngine.restoreUserInRedis(updatedUser.userId);
            }
            await this.recordSystemAuditEvent(repo, {
              action: 'user.idp_reactivated',
              targetType: 'user',
              targetId: existing.userId,
              summary: `Reactivated '${existing.email}' from '${existing.status}' via IdP directory sync ('${effectiveSource.name}')`,
              before: {
                status: existing.status,
                statusSource: existing.statusSource ?? 'idp',
              },
              after: {
                email: existing.email,
                status: 'active',
                statusSource: 'idp',
                sourceId: effectiveSource.sourceId,
                sourceName: effectiveSource.name,
              },
            });
          }
          if (hasFieldChange || conflictStateChanged) {
            usersUpdated += 1;
          }
        }
        processedUserIds.add(existing.userId);
      }
    }

    // 3. Local revocation & alignment enforcement for all remaining users
    for (const user of users) {
      if (processedUserIds.has(user.userId)) continue;

      if (user.status === 'offboarded' || user.status === 'suspended') {
        if (!dryRun && sourceIdpConfig.autoOffboardEnabled) {
          keysRevoked += await this.revokeUserVirtualKeys(
            repo,
            litellmClient,
            user.userId,
            user.email,
            `idp_sync_${user.status}`,
            syncedAt,
          );
          await this.revokeUserDevicesAndRedis(
            repo,
            budgetEngine,
            user,
            `idp_sync_${user.status}`,
            syncedAt,
          );
        }
        if (!dryRun) {
          bulkSyncTimestampUserIds.push(user.userId);
        }
        continue;
      }

      const isUserOwnedByThisSource =
        !user.authoritativeSourceId || user.authoritativeSourceId === effectiveSource.sourceId;
      const teamMapping =
        roleManagementMode !== 'platform_managed' && isUserOwnedByThisSource
          ? sourceMappings.find((m) => m.teamId === user.teamId)
          : undefined;
      if (teamMapping && teamMapping.buId !== user.buId) {
        plannedUpdates += 1;
        pushPlannedAction({
          email: user.email,
          action: 'update',
          fromTeam: user.teamId,
          toTeam: user.teamId,
          fromRole: user.role,
          toRole: user.role,
          reason: 'bu_alignment_with_team_mapping',
        });
        if (!dryRun) {
          await repo.updateUser(user.userId, {
            buId: teamMapping.buId,
            lastIdpSyncAt: syncedAt,
          });
          usersUpdated += 1;
        }
      } else if (!dryRun && !directoryReadFailed) {
        // No-op sync: queue for bulk SQL timestamp refresh without inflating usersUpdated counter (ACC-05).
        // Skip refreshing active users' last_idp_sync_at when the directory could not be read.
        bulkSyncTimestampUserIds.push(user.userId);
      }
    }

    if (!dryRun && bulkSyncTimestampUserIds.length > 0) {
      await repo.bulkUpdateUsersLastIdpSyncAt(bulkSyncTimestampUserIds, syncedAt);
    }

    if (!dryRun) {
      if (directoryReadFailed) {
        const nextFailedAt =
          baseSource.lastSyncFailedAt ??
          (baseSource.isPrimary ? baseIdpConfig.lastSyncFailedAt : null) ??
          syncedAt;
        if (hasPersistedSource) {
          await repo.updateIdpSource(effectiveSource.sourceId, {
            // Preserve lastSyncAt so UI & alerts reflect the last successful sync
            lastSyncMode: liveResult.syncMode,
            lastSyncGroupsDiscovered: baseSource.lastSyncGroupsDiscovered,
            lastOffboardSkippedReason: baseSource.lastOffboardSkippedReason,
            lastSyncFailedAt: nextFailedAt,
            lastSyncError: directoryReadError,
          });
        }
        if (effectiveSource.isPrimary || !hasPersistedSource) {
          await repo.updateIdpConfigSyncDiagnostics({
            lastSyncMode: liveResult.syncMode,
            lastSyncGroupsDiscovered:
              baseSource.lastSyncGroupsDiscovered ?? baseIdpConfig.lastSyncGroupsDiscovered ?? null,
            lastOffboardSkippedReason:
              baseSource.lastOffboardSkippedReason ?? baseIdpConfig.lastOffboardSkippedReason ?? null,
            lastSyncFailedAt: nextFailedAt,
            lastSyncError: directoryReadError,
          });
        }
      } else {
        if (hasPersistedSource) {
          await repo.updateIdpSource(effectiveSource.sourceId, {
            lastSyncAt: syncedAt,
            lastSyncMode: liveResult.syncMode,
            lastSyncGroupsDiscovered: liveResult.groupsDiscovered,
            lastOffboardSkippedReason: offboardSkippedReason,
            lastSyncFailedAt: null,
            lastSyncError: null,
          });
        }
        if (effectiveSource.isPrimary || !hasPersistedSource) {
          await repo.updateIdpConfigSyncDiagnostics({
            lastSyncMode: liveResult.syncMode,
            lastSyncGroupsDiscovered: liveResult.groupsDiscovered,
            lastOffboardSkippedReason: offboardSkippedReason,
            lastSyncAt: syncedAt,
            lastSyncFailedAt: null,
            lastSyncError: null,
          });
        }
      }
      if (budgetEngine && !skipFinalRedisSync) {
        await budgetEngine.syncAllUserIdentitiesToRedis();
      }
    }

    const warningParts = [liveResult.warning, ...extraWarnings, offboardSkippedReason].filter(
      (w): w is string => Boolean(w && w.trim().length > 0),
    );
    const warning = warningParts.length > 0 ? warningParts.join(' ') : null;

    const perSourceResult: IdpSyncPerSourceResult = {
      sourceId: effectiveSource.sourceId,
      sourceName: effectiveSource.name,
      provider: activeProvider,
      syncMode: liveResult.syncMode,
      groupsDiscovered: liveResult.groupsDiscovered,
      usersCreated: dryRun ? 0 : usersCreated,
      usersUpdated: dryRun ? 0 : usersUpdated,
      usersOffboarded: dryRun ? 0 : usersOffboarded,
      identitiesLinked,
      secondaryIdentitiesUnlinked,
      conflictsFlagged,
      multiGroupMatches,
      priorityTieWarnings,
      warning,
    };

    const result: DetailedIdpSyncResult = {
      provider: activeProvider,
      syncMode: liveResult.syncMode,
      roleManagementMode:
        effectiveSource.roleManagementMode ?? baseIdpConfig.roleManagementMode ?? 'platform_managed',
      syncedAt,
      groupsDiscovered: liveResult.groupsDiscovered,
      usersChecked: users.length + (dryRun ? plannedCreates : usersCreated),
      usersCreated: dryRun ? 0 : usersCreated,
      usersUpdated: dryRun ? 0 : usersUpdated,
      usersOffboarded: dryRun ? 0 : usersOffboarded,
      keysRevoked: dryRun ? 0 : keysRevoked,
      warning,
      actionRequired: liveResult.actionRequired,
      dryRun,
      truncated: liveResult.truncated,
      offboardSkippedReason,
      plannedCreates,
      plannedUpdates,
      plannedOffboards,
      sourceId: effectiveSource.sourceId,
      sourceName: effectiveSource.name,
      identitiesLinked,
      secondaryIdentitiesUnlinked,
      conflictsFlagged,
      multiGroupMatches,
      priorityTieWarnings,
      plannedActions,
      ...(missingGroups.length > 0 ? { missingGroups } : {}),
      ...(suddenlyEmptyGroups.length > 0 ? { suddenlyEmptyGroups } : {}),
      ...(skippedNestedGroups.length > 0 ? { skippedNestedGroups } : {}),
      directoryReadFailed,
      directoryReadError,
    };

    return { result, perSourceResult };
  }

  private async buildSkippedDueToLockResult(
    repo: ControlPlaneRepository,
  ): Promise<DetailedIdpSyncResult> {
    const idpConfig = await repo.getIdpConfig();
    const skippedMode: IdpSyncMode = isStandaloneIdpProvider(idpConfig.activeProvider)
      ? 'standalone_local'
      : idpConfig.lastSyncMode === 'directory_api_live'
        ? 'directory_api_live'
        : 'jit_claims_only';
    return {
      provider: idpConfig.activeProvider,
      syncMode: skippedMode,
      roleManagementMode: idpConfig.roleManagementMode ?? 'platform_managed',
      syncedAt: new Date().toISOString(),
      groupsDiscovered: idpConfig.lastSyncGroupsDiscovered ?? 0,
      usersChecked: 0,
      usersCreated: 0,
      usersUpdated: 0,
      usersOffboarded: 0,
      keysRevoked: 0,
      warning: 'Skipped directory sync because another sync run already holds the lock.',
      actionRequired: null,
      plannedActions: [],
      skippedDueToLock: true,
    };
  }

  private async withDirectorySyncLock(
    repo: ControlPlaneRepository,
    budgetEngine: BudgetEngine | undefined,
    options: RunDirectorySyncOptions | undefined,
    fn: () => Promise<DetailedIdpSyncResult>,
  ): Promise<DetailedIdpSyncResult> {
    if (options?.dryRun === true || options?.lockAlreadyHeld === true) {
      return fn();
    }
    if (this.syncInFlight) {
      return this.buildSkippedDueToLockResult(repo);
    }

    this.syncInFlight = true;
    let acquiredToken: string | null = null;
    try {
      if (budgetEngine) {
        const lock = await budgetEngine.acquireDistributedLock(
          IDP_AUTO_SYNC_LOCK_JOB,
          IDP_AUTO_SYNC_LOCK_TTL_SECONDS,
          { failClosed: true },
        );
        if (!lock.acquired) {
          return this.buildSkippedDueToLockResult(repo);
        }
        acquiredToken = lock.token;
      }
      return await fn();
    } finally {
      this.syncInFlight = false;
      if (budgetEngine && acquiredToken !== null) {
        await budgetEngine.releaseDistributedLock(IDP_AUTO_SYNC_LOCK_JOB, acquiredToken);
      }
    }
  }

  /**
   * Runs live IdP directory reconciliation (Google Cloud Identity Groups API or
   * Microsoft Entra ID Graph API when configured) and enforces key & device revocation for
   * offboarded, disabled, or removed users when `autoOffboardEnabled` is true.
   * Supports single-source targeting (`sourceId`), full multi-source reconciliation
   * (`syncAllSources: true`), and zero-mutation dry-run candidate previews.
   */
  public async runDirectorySync(
    repo: ControlPlaneRepository,
    litellmClient: LiteLlmClient,
    budgetEngine?: BudgetEngine,
    configOverride?: AppConfig,
    directorySyncService?: IdpDirectorySyncService,
    options?: RunDirectorySyncOptions,
  ): Promise<DetailedIdpSyncResult> {
    return this.withDirectorySyncLock(repo, budgetEngine, options, async () => {
      if (options?.syncAllSources === true && !options?.sourceId) {
        return this.runMultiSourceDirectorySync(
          repo,
          litellmClient,
          budgetEngine,
          configOverride,
          directorySyncService,
          { ...options, lockAlreadyHeld: true },
        );
      }

      const effectiveConfig = configOverride ?? this.config;
      const dirSync = directorySyncService ?? new IdpDirectorySyncService(effectiveConfig);
      const syncedAt = new Date().toISOString();
      const [baseIdpConfig, allSources] = await Promise.all([
        repo.getIdpConfig(),
        repo.listIdpSources(),
      ]);

      const requestedSourceId = options?.sourceId?.trim() || null;
      let baseSource: IdpSourceConfig;
      let hasPersistedSource = true;

      if (requestedSourceId) {
        const found = allSources.find((s) => s.sourceId === requestedSourceId);
        if (!found) {
          const err = new Error(`Identity provider source '${requestedSourceId}' not found`) as Error & {
            code?: string;
          };
          err.code = 'IDP_SOURCE_NOT_FOUND';
          throw err;
        }
        baseSource = found;
      } else if (allSources.length > 0) {
        baseSource = allSources.find((s) => s.isPrimary) ?? allSources[0];
      } else {
        baseSource = synthesizeFallbackPrimarySource(baseIdpConfig);
        hasPersistedSource = false;
      }

      const { result } = await this.reconcileSingleSource({
        repo,
        litellmClient,
        budgetEngine,
        effectiveConfig,
        dirSync,
        baseSource,
        hasPersistedSource,
        allSources,
        baseIdpConfig,
        options,
        syncedAt,
      });
      return result;
    });
  }

  /**
   * Reconciles all enabled `idp_sources` ordered by `priority ASC` (or a single `sourceId`
   * when specified), aggregating counts and `perSourceResults` into a unified
   * `DetailedIdpSyncResult`. When only 1 primary source exists, matches `runDirectorySync` 100%.
   */
  public async runMultiSourceDirectorySync(
    repo: ControlPlaneRepository,
    litellmClient: LiteLlmClient,
    budgetEngine?: BudgetEngine,
    configOverride?: AppConfig,
    directorySyncService?: IdpDirectorySyncService,
    options?: RunDirectorySyncOptions,
  ): Promise<DetailedIdpSyncResult> {
    if (options?.dryRun !== true && options?.lockAlreadyHeld !== true) {
      return this.withDirectorySyncLock(repo, budgetEngine, options, () =>
        this.runMultiSourceDirectorySync(
          repo,
          litellmClient,
          budgetEngine,
          configOverride,
          directorySyncService,
          { ...options, lockAlreadyHeld: true },
        ),
      );
    }
    const dryRun = options?.dryRun === true;
    const effectiveConfig = configOverride ?? this.config;
    const dirSync = directorySyncService ?? new IdpDirectorySyncService(effectiveConfig);
    const syncedAt = new Date().toISOString();

    const [baseIdpConfig, allSources] = await Promise.all([
      repo.getIdpConfig(),
      repo.listIdpSources(),
    ]);

    const requestedSourceId = options?.sourceId?.trim() || null;
    let targetSources: IdpSourceConfig[] = [];
    let hasPersistedSources = allSources.length > 0;

    if (requestedSourceId) {
      const found = allSources.find((s) => s.sourceId === requestedSourceId);
      if (!found) {
        const err = new Error(`Identity provider source '${requestedSourceId}' not found`) as Error & {
          code?: string;
        };
        err.code = 'IDP_SOURCE_NOT_FOUND';
        throw err;
      }
      targetSources = [found];
    } else if (allSources.length > 0) {
      const enabledSorted = allSources
        .filter((s) => s.enabled)
        .sort((a, b) => {
          if (a.priority !== b.priority) return a.priority - b.priority;
          if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
          return a.createdAt.localeCompare(b.createdAt);
        });
      targetSources =
        enabledSorted.length > 0
          ? enabledSorted
          : [allSources.find((s) => s.isPrimary) ?? allSources[0]];
    } else {
      targetSources = [synthesizeFallbackPrimarySource(baseIdpConfig)];
      hasPersistedSources = false;
    }

    if (targetSources.length === 1) {
      const { result, perSourceResult } = await this.reconcileSingleSource({
        repo,
        litellmClient,
        budgetEngine,
        effectiveConfig,
        dirSync,
        baseSource: targetSources[0],
        hasPersistedSource: hasPersistedSources,
        allSources,
        baseIdpConfig,
        options,
        syncedAt,
      });
      return {
        ...result,
        perSourceResults: [perSourceResult],
      };
    }

    const perSourceResults: IdpSyncPerSourceResult[] = [];
    const combinedPlannedActions: IdpSyncPlannedAction[] = [];
    const warnings: string[] = [];
    const actionRequiredList: string[] = [];
    const offboardSkippedReasons: string[] = [];
    const allMissingGroups: MissingIdpGroup[] = [];
    const allSuddenlyEmptyGroups: SuddenlyEmptyIdpGroup[] = [];
    const allSkippedNestedGroups = new Set<string>();
    const directoryReadErrors: string[] = [];

    let groupsDiscovered = 0;
    let usersCreated = 0;
    let usersUpdated = 0;
    let usersOffboarded = 0;
    let keysRevoked = 0;
    let identitiesLinked = 0;
    let secondaryIdentitiesUnlinked = 0;
    let conflictsFlagged = 0;
    let multiGroupMatches = 0;
    let priorityTieWarnings = 0;
    let plannedCreates = 0;
    let plannedUpdates = 0;
    let plannedOffboards = 0;
    let truncated = false;
    let hasLiveMode = false;
    let hasJitMode = false;

    for (const source of targetSources) {
      const { result, perSourceResult } = await this.reconcileSingleSource({
        repo,
        litellmClient,
        budgetEngine,
        effectiveConfig,
        dirSync,
        baseSource: source,
        hasPersistedSource: hasPersistedSources,
        allSources,
        baseIdpConfig,
        options: {
          dryRun,
          forceOffboard: options?.forceOffboard,
          sourceId: source.sourceId,
          // Candidate overrides only apply when targeting a single source
        },
        syncedAt,
        skipFinalRedisSync: true,
      });

      perSourceResults.push(perSourceResult);
      groupsDiscovered += result.groupsDiscovered;
      usersCreated += result.usersCreated;
      usersUpdated += result.usersUpdated;
      usersOffboarded += result.usersOffboarded;
      keysRevoked += result.keysRevoked;
      identitiesLinked += result.identitiesLinked ?? 0;
      secondaryIdentitiesUnlinked += result.secondaryIdentitiesUnlinked ?? 0;
      conflictsFlagged += result.conflictsFlagged ?? 0;
      multiGroupMatches += result.multiGroupMatches ?? 0;
      priorityTieWarnings += result.priorityTieWarnings ?? 0;
      plannedCreates += result.plannedCreates ?? 0;
      plannedUpdates += result.plannedUpdates ?? 0;
      plannedOffboards += result.plannedOffboards ?? 0;
      truncated = truncated || Boolean(result.truncated);

      if (result.syncMode === 'directory_api_live') hasLiveMode = true;
      else if (result.syncMode === 'jit_claims_only') hasJitMode = true;

      if (result.warning) {
        warnings.push(`[${source.name}] ${result.warning}`);
      }
      if (result.actionRequired && !actionRequiredList.includes(result.actionRequired)) {
        actionRequiredList.push(result.actionRequired);
      }
      if (result.offboardSkippedReason) {
        offboardSkippedReasons.push(`[${source.name}] ${result.offboardSkippedReason}`);
      }
      if (result.missingGroups?.length) {
        allMissingGroups.push(...result.missingGroups);
      }
      if (result.suddenlyEmptyGroups?.length) {
        allSuddenlyEmptyGroups.push(...result.suddenlyEmptyGroups);
      }
      if (result.skippedNestedGroups?.length) {
        for (const entry of result.skippedNestedGroups) {
          allSkippedNestedGroups.add(entry);
        }
      }
      if (result.directoryReadFailed) {
        directoryReadErrors.push(
          `[${source.name}] ${result.directoryReadError || result.warning || 'Directory could not be read.'}`,
        );
      }
      for (const action of result.plannedActions) {
        if (combinedPlannedActions.length < MAX_PLANNED_ACTIONS) {
          combinedPlannedActions.push(action);
        }
      }
    }

    if (!dryRun && budgetEngine) {
      await budgetEngine.syncAllUserIdentitiesToRedis();
    }

    const finalUsers = await repo.listUsers();
    const primarySource =
      targetSources.find((s) => s.isPrimary) ?? targetSources[0];
    const aggregateSyncMode: IdpSyncMode = hasLiveMode
      ? 'directory_api_live'
      : hasJitMode
        ? 'jit_claims_only'
        : 'standalone_local';

    return {
      provider: primarySource.provider,
      syncMode: aggregateSyncMode,
      roleManagementMode:
        primarySource.roleManagementMode ?? baseIdpConfig.roleManagementMode ?? 'platform_managed',
      syncedAt,
      groupsDiscovered,
      usersChecked: finalUsers.length + (dryRun ? plannedCreates : 0),
      usersCreated: dryRun ? 0 : usersCreated,
      usersUpdated: dryRun ? 0 : usersUpdated,
      usersOffboarded: dryRun ? 0 : usersOffboarded,
      keysRevoked: dryRun ? 0 : keysRevoked,
      warning: warnings.length > 0 ? warnings.join(' ') : null,
      actionRequired: actionRequiredList.length > 0 ? actionRequiredList.join(' ') : null,
      dryRun,
      truncated,
      offboardSkippedReason:
        offboardSkippedReasons.length > 0 ? offboardSkippedReasons.join(' ') : null,
      plannedCreates,
      plannedUpdates,
      plannedOffboards,
      sourceId: null,
      sourceName: null,
      identitiesLinked,
      secondaryIdentitiesUnlinked,
      conflictsFlagged,
      multiGroupMatches,
      priorityTieWarnings,
      perSourceResults,
      plannedActions: combinedPlannedActions,
      ...(allMissingGroups.length > 0 ? { missingGroups: allMissingGroups } : {}),
      ...(allSuddenlyEmptyGroups.length > 0 ? { suddenlyEmptyGroups: allSuddenlyEmptyGroups } : {}),
      ...(allSkippedNestedGroups.size > 0
        ? { skippedNestedGroups: Array.from(allSkippedNestedGroups) }
        : {}),
      directoryReadFailed: directoryReadErrors.length > 0,
      directoryReadError:
        directoryReadErrors.length > 0 ? directoryReadErrors.join(' ') : null,
    };
  }
}
