import type {
  AccountLinkingPolicy,
  CrossSourceOffboardPolicy,
  IdpConfig,
  IdpProvider,
  IdpRoleManagementMode,
  IdpSourceConfig,
  MultiIdpConflictPolicy,
  UnmappedUserPolicy,
  UpdateUserInput,
  User,
  UserIdentityLink,
  UserRole,
} from '@agy/shared';
import { isExternalIdpProvider, isStandaloneIdpProvider } from '../config.js';
import type { ControlPlaneRepository } from '../db/repository.js';

/**
 * Deterministic privilege ordering used by `highest_privilege` conflict resolution
 * and SEC-01 privileged account takeover protection.
 */
export const ROLE_PRIVILEGE_RANK: Record<UserRole, number> = {
  developer: 1,
  finops_viewer: 2,
  security_auditor: 3,
  team_manager: 4,
  bu_admin: 5,
  org_admin: 6,
};

const PRIVILEGED_ADMIN_ROLES = new Set<UserRole>([
  'org_admin',
  'bu_admin',
  'security_auditor',
  'finops_viewer',
]);

function isSyntheticIdpSubject(
  subject: string,
  provider: IdpProvider,
  email?: string,
): boolean {
  const trimmed = subject.trim().toLowerCase();
  if (!trimmed) return true;
  const providerLower = provider.toLowerCase();
  if (
    trimmed.startsWith('local:') ||
    trimmed.startsWith('standalone_local:') ||
    trimmed.startsWith('self_serve:') ||
    trimmed.startsWith('scim:') ||
    trimmed.startsWith('jwt:') ||
    trimmed.startsWith('gcp:') ||
    trimmed.startsWith('entra:') ||
    trimmed.startsWith('okta:') ||
    trimmed.startsWith('bootstrap:') ||
    trimmed.startsWith('seed:') ||
    trimmed.startsWith(`${providerLower}:bootstrap:`) ||
    trimmed.startsWith(`${providerLower}:onboarding:`)
  ) {
    return true;
  }
  if (email && trimmed === `${providerLower}:${email.trim().toLowerCase()}`) {
    return true;
  }
  return false;
}

/**
 * Converts a specific `IdpSourceConfig` into an `IdpConfig` view compatible with
 * `IdpDirectorySyncService` and `IdpAdapter` without leaking credentials or settings
 * from other configured sources.
 */
export function idpSourceToConfig(source: IdpSourceConfig, baseConfig: IdpConfig): IdpConfig {
  const samlCert = source.samlCertificatePem ?? source.samlCertPem ?? null;
  return {
    activeProvider: source.provider,
    entraTenantId: source.entraTenantId,
    entraClientId: source.entraClientId,
    entraIssuerUrl: source.entraIssuerUrl,
    gcpClientId: source.gcpClientId,
    gcpDomain: source.gcpDomain,
    gcpCustomerId: source.gcpCustomerId,
    oidcIssuerUrl: source.oidcIssuerUrl,
    oidcClientId: source.oidcClientId,
    oidcGroupsClaim: source.oidcGroupsClaim?.trim() || baseConfig.oidcGroupsClaim || 'groups',
    oidcScopes: source.oidcScopes,
    oidcAcrValues: source.oidcAcrValues,
    oidcCitizenIdClaim: source.oidcCitizenIdClaim,
    samlEntityId: source.samlEntityId ?? null,
    samlSsoUrl: source.samlSsoUrl ?? null,
    samlCertificatePem: samlCert,
    samlCertPem: samlCert,
    samlMetadataUrl: source.samlMetadataUrl ?? null,
    samlAllowIdpInitiated: Boolean(source.samlAllowIdpInitiated),
    unmappedUserPolicy: source.unmappedUserPolicy,
    roleManagementMode:
      source.roleManagementMode ?? baseConfig.roleManagementMode ?? 'platform_managed',
    defaultTeamId: source.defaultTeamId,
    allowLocalSelfRegistration: source.allowLocalSelfRegistration,
    bootstrapAdminRetired: baseConfig.bootstrapAdminRetired,
    localAuthEnabled:
      typeof baseConfig.localAuthEnabled === 'boolean'
        ? baseConfig.localAuthEnabled
        : !baseConfig.bootstrapAdminRetired,
    autoRedirectSso: Boolean(baseConfig.autoRedirectSso),
    requireAdminMfa: Boolean(baseConfig.requireAdminMfa),
    syncIntervalMinutes: source.syncIntervalMinutes,
    lastSyncAt: source.lastSyncAt,
    lastSyncFailedAt: source.lastSyncFailedAt ?? null,
    lastSyncError: source.lastSyncError ?? null,
    lastVerifiedSsoAt: source.lastVerifiedSsoAt ?? baseConfig.lastVerifiedSsoAt ?? null,
    lastVerifiedAdminSsoAt:
      source.lastVerifiedAdminSsoAt ?? baseConfig.lastVerifiedAdminSsoAt ?? null,
    lastVerifiedAdminSsoEmail:
      source.lastVerifiedAdminSsoEmail ?? baseConfig.lastVerifiedAdminSsoEmail ?? null,
    lastSyncMode: source.lastSyncMode,
    lastSyncGroupsDiscovered: source.lastSyncGroupsDiscovered,
    lastOffboardSkippedReason: source.lastOffboardSkippedReason,
    lastLiveTestAt: source.lastLiveTestAt,
    lastLiveTestStatus: source.lastLiveTestStatus,
    lastLiveTestSummary: source.lastLiveTestSummary,
    accountLinkingPolicy: baseConfig.accountLinkingPolicy ?? 'verified_email',
    multiIdpConflictPolicy: baseConfig.multiIdpConflictPolicy ?? 'source_priority',
    crossSourceOffboardPolicy: baseConfig.crossSourceOffboardPolicy ?? 'primary_authoritative',
    autoOffboardEnabled: source.autoOffboardEnabled,
    updatedAt: source.updatedAt,
  };
}

/**
 * Persists when an administrator explicitly selected `roleManagementMode` via API
 * routes into `idp_config` / `idp_sources` so `platform_managed` is always honored across
 * restarts, Cloud Run instances, and standalone `idpSyncJob` runs even when legacy group
 * mappings exist.
 */
export async function markExplicitRoleManagementMode(
  repo: ControlPlaneRepository,
  mode: IdpRoleManagementMode | undefined,
  sourceId?: string | null,
): Promise<void> {
  if (!mode) return;
  await repo.setExplicitRoleManagementMode(mode, sourceId ?? null);
}

export async function isExplicitPlatformManagedMode(
  repo: ControlPlaneRepository,
  sourceId?: string | null,
): Promise<boolean> {
  return repo.getExplicitRoleManagementMode(sourceId ?? null);
}

/**
 * Resolves the effective role management mode (`platform_managed` vs `idp_group_mapped`)
 * while preserving 100% compatibility with existing group-mapped configurations that have
 * explicit group mappings + `unmappedUserPolicy='deny'` and never explicitly opted into
 * `platform_managed`.
 */
export function resolveEffectiveRoleManagementMode(params: {
  configuredMode: IdpRoleManagementMode | undefined;
  sourceMappingsCount: number;
  unmappedUserPolicy: UnmappedUserPolicy;
  explicitlyPlatformManaged?: boolean;
}): IdpRoleManagementMode {
  const mode = params.configuredMode ?? 'platform_managed';
  if (mode === 'idp_group_mapped') {
    return 'idp_group_mapped';
  }
  if (
    !params.explicitlyPlatformManaged &&
    params.sourceMappingsCount > 0 &&
    params.unmappedUserPolicy === 'deny'
  ) {
    return 'idp_group_mapped';
  }
  return 'platform_managed';
}

/**
 * Enforces per-source `allowedDomains` (case-insensitive exact domain match) when configured.
 * Falls back to `gcpDomain` when `allowedDomains` is empty and the source is Google Cloud Identity
 * (or provider is unspecified).
 */
export function isEmailDomainAllowedForSource(
  email: string,
  source: Pick<IdpSourceConfig, 'allowedDomains' | 'gcpDomain'> & { provider?: IdpProvider },
): boolean {
  const normalizedEmail = email.trim().toLowerCase();
  const atIdx = normalizedEmail.lastIndexOf('@');
  if (atIdx <= 0 || atIdx === normalizedEmail.length - 1) {
    return false;
  }
  const emailDomain = normalizedEmail.slice(atIdx + 1);

  const allowed = (source.allowedDomains ?? [])
    .map((d) => d.trim().toLowerCase().replace(/^@+/, ''))
    .filter((d) => d.length > 0);
  if (allowed.length > 0) {
    return allowed.includes(emailDomain);
  }

  const gcpDomain = (source.gcpDomain ?? '').trim().toLowerCase().replace(/^@+/, '');
  if (gcpDomain && (!source.provider || source.provider === 'gcp_cloud_identity')) {
    return emailDomain === gcpDomain;
  }

  return true;
}

export type CanonicalUserResolutionOutcome =
  | 'found_by_identity'
  | 'linked_by_email'
  | 'create_new'
  | 'conflict';

export interface ResolveCanonicalUserParams {
  repo: ControlPlaneRepository;
  source: Pick<
    IdpSourceConfig,
    'sourceId' | 'name' | 'provider' | 'priority' | 'isPrimary' | 'allowedDomains' | 'gcpDomain'
  >;
  idpSubject: string;
  email: string;
  emailVerified: boolean;
  citizenIdHash?: string | null;
  accountLinkingPolicy: AccountLinkingPolicy;
  sources?: IdpSourceConfig[];
}

export interface CanonicalUserResolutionResult {
  outcome: CanonicalUserResolutionOutcome;
  user: User | null;
  existingUser: User | null;
  identity: UserIdentityLink | null;
  reason: string;
}

function resolveAuthoritativeSourceForUser(
  user: User,
  userIdentities: UserIdentityLink[],
  allSources: IdpSourceConfig[],
): IdpSourceConfig | null {
  if (user.authoritativeSourceId) {
    const direct = allSources.find((s) => s.sourceId === user.authoritativeSourceId);
    if (direct) return direct;
  }
  const authoritativeIdentity = userIdentities.find(
    (id) => id.isAuthoritative && id.status === 'active' && Boolean(id.sourceId),
  );
  if (authoritativeIdentity?.sourceId) {
    const byIdentity = allSources.find((s) => s.sourceId === authoritativeIdentity.sourceId);
    if (byIdentity) return byIdentity;
  }
  return null;
}

/**
 * Returns true when `user` is currently a local-only (`standalone_local` / `self_serve`)
 * account with no active external corporate IdP identity links.
 */
export function isUnlinkedLocalUser(
  user: Pick<User, 'idpProvider'>,
  existingIdentities: readonly UserIdentityLink[],
): boolean {
  if (!isStandaloneIdpProvider(user.idpProvider)) {
    return false;
  }
  return !existingIdentities.some(
    (id) => id.status === 'active' && isExternalIdpProvider(id.idpProvider),
  );
}

function canLinkPrivilegedUser(
  existingUser: User,
  incomingSource: ResolveCanonicalUserParams['source'],
  authoritativeSource: IdpSourceConfig | null,
): boolean {
  if (!PRIVILEGED_ADMIN_ROLES.has(existingUser.role)) {
    return true;
  }
  // Same authoritative source can always refresh / re-link its own privileged user
  if (
    existingUser.authoritativeSourceId &&
    existingUser.authoritativeSourceId === incomingSource.sourceId
  ) {
    return true;
  }
  // A Day-0 local/bootstrap privileged user with no external corporate IdP yet may be adopted
  // ONLY by the primary external corporate IdP source (`isPrimary === true`).
  if (
    isStandaloneIdpProvider(existingUser.idpProvider) &&
    (authoritativeSource === null || isStandaloneIdpProvider(authoritativeSource.provider)) &&
    isExternalIdpProvider(incomingSource.provider)
  ) {
    return incomingSource.isPrimary === true;
  }
  // Higher priority (strictly smaller integer) source is allowed to supersede lower-priority source
  if (authoritativeSource !== null && incomingSource.priority < authoritativeSource.priority) {
    return true;
  }
  // Primary corporate source may adopt an unassigned / bootstrap admin or equal-priority admin
  if (
    incomingSource.isPrimary &&
    (authoritativeSource === null || incomingSource.priority <= authoritativeSource.priority)
  ) {
    return true;
  }
  // SEC-01: Block untrusted secondary/partner sources from taking over org_admin / bu_admin accounts
  return false;
}

function userBelongsToDifferentSource(
  existingUser: User,
  existingIdentities: UserIdentityLink[],
  incomingSource: ResolveCanonicalUserParams['source'],
): boolean {
  const alreadyLinkedToIncomingSource = existingIdentities.some(
    (id) => id.sourceId === incomingSource.sourceId && id.status === 'active',
  );
  if (alreadyLinkedToIncomingSource) {
    return false;
  }
  if (
    existingUser.authoritativeSourceId &&
    existingUser.authoritativeSourceId !== incomingSource.sourceId
  ) {
    return true;
  }
  if (
    existingIdentities.some(
      (id) => id.sourceId !== null && id.sourceId !== incomingSource.sourceId,
    )
  ) {
    return true;
  }
  if (existingUser.idpProvider !== incomingSource.provider) {
    return true;
  }
  return false;
}

/**
 * Resolves an incoming external identity `(source, idpSubject, email, citizenIdHash)` to a single
 * canonical `users` record, enforcing `accountLinkingPolicy` (`strict_per_source` vs
 * `verified_email`), per-source `allowedDomains`, and SEC-01 admin takeover protection.
 */
export async function resolveCanonicalUserForSource(
  params: ResolveCanonicalUserParams,
): Promise<CanonicalUserResolutionResult> {
  const { repo, source, emailVerified, accountLinkingPolicy } = params;
  const trimmedSubject = params.idpSubject.trim();
  const normalizedEmail = params.email.trim().toLowerCase();
  const trimmedCitizenHash = params.citizenIdHash?.trim() || null;

  // 1. Primary lookup: immutable (provider, idpSubject) in user_identities
  if (trimmedSubject) {
    const existingIdentity = await repo.getUserIdentityByProviderSubject(
      source.provider,
      trimmedSubject,
    );
    if (existingIdentity) {
      const linkedUser = await repo.getUser(existingIdentity.userId);
      if (linkedUser) {
        const identityOwnedByOtherSource =
          existingIdentity.sourceId !== null && existingIdentity.sourceId !== source.sourceId;

        if (identityOwnedByOtherSource) {
          if (accountLinkingPolicy === 'strict_per_source') {
            return {
              outcome: 'conflict',
              user: null,
              existingUser: linkedUser,
              identity: existingIdentity,
              reason: 'strict_per_source_account_linking',
            };
          }
          if (
            !normalizedEmail ||
            existingIdentity.externalEmail.trim().toLowerCase() !== normalizedEmail
          ) {
            return {
              outcome: 'conflict',
              user: null,
              existingUser: linkedUser,
              identity: existingIdentity,
              reason: 'subject_collision_across_sources',
            };
          }
          if (emailVerified !== true) {
            return {
              outcome: 'conflict',
              user: null,
              existingUser: linkedUser,
              identity: existingIdentity,
              reason: 'email_not_verified',
            };
          }
          const [existingIdentities, allSources] = await Promise.all([
            repo.listUserIdentities(linkedUser.userId),
            params.sources ? Promise.resolve(params.sources) : repo.listIdpSources(),
          ]);
          const authoritativeSource = resolveAuthoritativeSourceForUser(
            linkedUser,
            existingIdentities,
            allSources,
          );
          if (!canLinkPrivilegedUser(linkedUser, source, authoritativeSource)) {
            return {
              outcome: 'conflict',
              user: null,
              existingUser: linkedUser,
              identity: existingIdentity,
              reason: 'privileged_account_link_denied',
            };
          }
        }

        return {
          outcome: 'found_by_identity',
          user: linkedUser,
          existingUser: linkedUser,
          identity: existingIdentity,
          reason: 'matched_user_identity',
        };
      }
    }

    // Fallback lookup on legacy users.(idp_provider, idp_subject)
    const userBySubject = await repo.getUserByIdpSubject(source.provider, trimmedSubject);
    if (userBySubject) {
      const legacyOwnedByOtherSource =
        userBySubject.authoritativeSourceId !== null &&
        userBySubject.authoritativeSourceId !== '' &&
        userBySubject.authoritativeSourceId !== source.sourceId;
      if (legacyOwnedByOtherSource) {
        if (accountLinkingPolicy === 'strict_per_source') {
          return {
            outcome: 'conflict',
            user: null,
            existingUser: userBySubject,
            identity: null,
            reason: 'strict_per_source_account_linking',
          };
        }
        if (
          !normalizedEmail ||
          userBySubject.email.trim().toLowerCase() !== normalizedEmail
        ) {
          return {
            outcome: 'conflict',
            user: null,
            existingUser: userBySubject,
            identity: null,
            reason: 'subject_collision_across_sources',
          };
        }
        if (emailVerified !== true) {
          return {
            outcome: 'conflict',
            user: null,
            existingUser: userBySubject,
            identity: null,
            reason: 'email_not_verified',
          };
        }
        const [existingIdentities, allSources] = await Promise.all([
          repo.listUserIdentities(userBySubject.userId),
          params.sources ? Promise.resolve(params.sources) : repo.listIdpSources(),
        ]);
        const authoritativeSource = resolveAuthoritativeSourceForUser(
          userBySubject,
          existingIdentities,
          allSources,
        );
        if (!canLinkPrivilegedUser(userBySubject, source, authoritativeSource)) {
          return {
            outcome: 'conflict',
            user: null,
            existingUser: userBySubject,
            identity: null,
            reason: 'privileged_account_link_denied',
          };
        }
      }
      return {
        outcome: 'found_by_identity',
        user: userBySubject,
        existingUser: userBySubject,
        identity: null,
        reason: 'matched_user_idp_subject',
      };
    }
  }

  // 2. Secondary lookup: citizenIdHash (if present) or normalized email
  let candidateUser: User | null = null;
  let matchedByCitizenHash = false;
  if (trimmedCitizenHash) {
    candidateUser = await repo.getUserByCitizenIdHash(trimmedCitizenHash);
    if (candidateUser) {
      matchedByCitizenHash = true;
    }
  }
  if (!candidateUser && normalizedEmail) {
    candidateUser = await repo.getUserByEmail(normalizedEmail);
  }

  if (candidateUser) {
    const existingIdentities = await repo.listUserIdentities(candidateUser.userId);
    const sameSourceIdentity =
      existingIdentities.find(
        (id) => id.sourceId === source.sourceId && id.idpProvider === source.provider,
      ) ?? null;

    // Prevent recycled-email account takeover: refuse email-based auto-linking into an offboarded
    // account or an existing user bound to a distinct non-synthetic idpSubject on the same source.
    if (!matchedByCitizenHash) {
      if (candidateUser.status === 'offboarded') {
        return {
          outcome: 'conflict',
          user: null,
          existingUser: candidateUser,
          identity: sameSourceIdentity,
          reason: 'offboarded_account_link_denied',
        };
      }
      if (trimmedSubject) {
        if (
          sameSourceIdentity &&
          sameSourceIdentity.idpSubject.trim() &&
          sameSourceIdentity.idpSubject.trim() !== trimmedSubject &&
          !isSyntheticIdpSubject(sameSourceIdentity.idpSubject, source.provider, normalizedEmail)
        ) {
          return {
            outcome: 'conflict',
            user: null,
            existingUser: candidateUser,
            identity: sameSourceIdentity,
            reason: 'subject_mismatch_for_email',
          };
        }
        const sameSourceLegacyOwner =
          candidateUser.idpProvider === source.provider &&
          (!candidateUser.authoritativeSourceId ||
            candidateUser.authoritativeSourceId === source.sourceId);
        if (
          sameSourceLegacyOwner &&
          candidateUser.idpSubject.trim() &&
          candidateUser.idpSubject.trim() !== trimmedSubject &&
          !isSyntheticIdpSubject(candidateUser.idpSubject, source.provider, normalizedEmail)
        ) {
          return {
            outcome: 'conflict',
            user: null,
            existingUser: candidateUser,
            identity: sameSourceIdentity,
            reason: 'subject_mismatch_for_email',
          };
        }
      }
    }

    // Day-0 -> Stage 2 Hybrid migration: ALWAYS allow linking an existing unlinked local-only
    // (`standalone_local` / `self_serve`) account to a verified corporate IdP source, even when
    // `accountLinkingPolicy === 'strict_per_source'`.
    const migratingLocalToCorporateIdp =
      isUnlinkedLocalUser(candidateUser, existingIdentities) &&
      isExternalIdpProvider(source.provider);

    if (migratingLocalToCorporateIdp) {
      if (!matchedByCitizenHash && emailVerified !== true) {
        return {
          outcome: 'conflict',
          user: null,
          existingUser: candidateUser,
          identity: sameSourceIdentity,
          reason: 'email_not_verified',
        };
      }
      if (normalizedEmail && !isEmailDomainAllowedForSource(normalizedEmail, source)) {
        return {
          outcome: 'conflict',
          user: null,
          existingUser: candidateUser,
          identity: sameSourceIdentity,
          reason: 'email_domain_not_allowed',
        };
      }
      const allSources = params.sources ?? (await repo.listIdpSources());
      const authoritativeSource = resolveAuthoritativeSourceForUser(
        candidateUser,
        existingIdentities,
        allSources,
      );
      if (!canLinkPrivilegedUser(candidateUser, source, authoritativeSource)) {
        return {
          outcome: 'conflict',
          user: null,
          existingUser: candidateUser,
          identity: sameSourceIdentity,
          reason: 'privileged_account_link_denied',
        };
      }
      return {
        outcome: 'linked_by_email',
        user: candidateUser,
        existingUser: candidateUser,
        identity: sameSourceIdentity,
        reason: 'local_to_corporate_idp_link',
      };
    }

    if (accountLinkingPolicy === 'strict_per_source') {
      if (userBelongsToDifferentSource(candidateUser, existingIdentities, source)) {
        return {
          outcome: 'conflict',
          user: null,
          existingUser: candidateUser,
          identity: sameSourceIdentity,
          reason: 'strict_per_source_account_linking',
        };
      }
      if (normalizedEmail && !isEmailDomainAllowedForSource(normalizedEmail, source)) {
        return {
          outcome: 'conflict',
          user: null,
          existingUser: candidateUser,
          identity: sameSourceIdentity,
          reason: 'email_domain_not_allowed',
        };
      }
      return {
        outcome: 'linked_by_email',
        user: candidateUser,
        existingUser: candidateUser,
        identity: sameSourceIdentity,
        reason: matchedByCitizenHash ? 'same_source_citizen_match' : 'same_source_email_match',
      };
    }

    // accountLinkingPolicy === 'verified_email'
    if (!matchedByCitizenHash && emailVerified !== true) {
      return {
        outcome: 'conflict',
        user: null,
        existingUser: candidateUser,
        identity: sameSourceIdentity,
        reason: 'email_not_verified',
      };
    }

    if (normalizedEmail && !isEmailDomainAllowedForSource(normalizedEmail, source)) {
      return {
        outcome: 'conflict',
        user: null,
        existingUser: candidateUser,
        identity: sameSourceIdentity,
        reason: 'email_domain_not_allowed',
      };
    }

    const allSources = params.sources ?? (await repo.listIdpSources());
    const authoritativeSource = resolveAuthoritativeSourceForUser(
      candidateUser,
      existingIdentities,
      allSources,
    );
    if (!canLinkPrivilegedUser(candidateUser, source, authoritativeSource)) {
      return {
        outcome: 'conflict',
        user: null,
        existingUser: candidateUser,
        identity: sameSourceIdentity,
        reason: 'privileged_account_link_denied',
      };
    }

    return {
      outcome: 'linked_by_email',
      user: candidateUser,
      existingUser: candidateUser,
      identity: sameSourceIdentity,
      reason: matchedByCitizenHash ? 'citizen_id_hash_link' : 'verified_email_link',
    };
  }

  // 3. No existing user found -> enforce per-source allowedDomains before creating new canonical user
  if (normalizedEmail && !isEmailDomainAllowedForSource(normalizedEmail, source)) {
    return {
      outcome: 'conflict',
      user: null,
      existingUser: null,
      identity: null,
      reason: 'email_domain_not_allowed',
    };
  }

  return {
    outcome: 'create_new',
    user: null,
    existingUser: null,
    identity: null,
    reason: 'no_existing_user',
  };
}

export interface LinkLocalUserToExternalIdpParams {
  repo: ControlPlaneRepository;
  user: User;
  source: Pick<IdpSourceConfig, 'sourceId' | 'provider'>;
  idpSubject: string;
  externalEmail: string;
  emailVerified?: boolean;
  isAuthoritative?: boolean;
  lastGroups?: string[];
  lastSeenAt?: string;
  extraUserPatch?: UpdateUserInput & { lastIdpSyncAt?: string };
}

export interface LinkLocalUserToExternalIdpResult {
  user: User;
  identity: UserIdentityLink;
  migratedFromLocal: boolean;
}

/**
 * Atomically links an existing user to an external IdP source inside a single DB transaction.
 * When the existing user is currently a `standalone_local` / `self_serve` account and `source`
 * is a corporate external IdP, atomically creates the authoritative `user_identities` row AND
 * upgrades `users.idp_provider`, `users.idp_subject`, and `users.authoritative_source_id` so the
 * user is immediately treated as an SSO user across all guards, posture checks, and offboarding.
 */
export async function linkLocalUserToExternalIdpSource(
  params: LinkLocalUserToExternalIdpParams,
): Promise<LinkLocalUserToExternalIdpResult> {
  const { repo, user, source } = params;
  const trimmedSubject = params.idpSubject.trim();
  const normalizedEmail = params.externalEmail.trim().toLowerCase();
  const seenAt = params.lastSeenAt ?? new Date().toISOString();
  const migratedFromLocal =
    isStandaloneIdpProvider(user.idpProvider) && isExternalIdpProvider(source.provider);

  return repo.withTransaction(async () => {
    const identity = await repo.upsertUserIdentity({
      userId: user.userId,
      sourceId: source.sourceId,
      idpProvider: source.provider,
      idpSubject: trimmedSubject,
      externalEmail: normalizedEmail,
      emailVerified: params.emailVerified ?? true,
      isAuthoritative: migratedFromLocal ? true : (params.isAuthoritative ?? false),
      status: 'active',
      lastGroups: params.lastGroups ?? [],
      lastSeenAt: seenAt,
    });

    if (migratedFromLocal) {
      const updated =
        (await repo.updateUser(user.userId, {
          ...params.extraUserPatch,
          idpProvider: source.provider,
          idpSubject: trimmedSubject,
          authoritativeSourceId: source.sourceId,
          lastIdpSyncAt: params.extraUserPatch?.lastIdpSyncAt ?? seenAt,
        })) ?? {
          ...user,
          ...params.extraUserPatch,
          idpProvider: source.provider,
          idpSubject: trimmedSubject,
          authoritativeSourceId: source.sourceId,
          lastIdpSyncAt: params.extraUserPatch?.lastIdpSyncAt ?? seenAt,
        };
      return { user: updated, identity, migratedFromLocal: true };
    }

    if (params.extraUserPatch) {
      const updated =
        (await repo.updateUser(user.userId, params.extraUserPatch)) ?? {
          ...user,
          ...params.extraUserPatch,
        };
      return { user: updated, identity, migratedFromLocal: false };
    }

    return { user, identity, migratedFromLocal: false };
  });
}

export interface MultiSourceMembershipChangeParams {
  existingUser: User;
  incomingSource: Pick<IdpSourceConfig, 'sourceId' | 'name' | 'priority'> & {
    isPrimary?: boolean;
  };
  incomingMapping: {
    teamId: string;
    buId: string;
    role: UserRole;
  };
  authoritativeSource:
    | (Pick<IdpSourceConfig, 'sourceId' | 'name' | 'priority'> & { isPrimary?: boolean })
    | null;
  conflictPolicy: MultiIdpConflictPolicy;
  isLastOrgAdmin: boolean;
}

/**
 * Deterministic total ordering for source authority (prevents equal-priority ping-pong).
 * Lower `priority` wins; ties break by `isPrimary === true`, then lexicographical `sourceId ASC`.
 */
export function doesIncomingSourceSupersedeAuthoritative(
  incomingSource: Pick<IdpSourceConfig, 'sourceId' | 'priority'> & { isPrimary?: boolean },
  authoritativeSource: Pick<IdpSourceConfig, 'sourceId' | 'priority'> & { isPrimary?: boolean },
): boolean {
  if (incomingSource.sourceId === authoritativeSource.sourceId) {
    return true;
  }
  if (incomingSource.priority !== authoritativeSource.priority) {
    return incomingSource.priority < authoritativeSource.priority;
  }
  const incomingPrimary = incomingSource.isPrimary === true;
  const authPrimary = authoritativeSource.isPrimary === true;
  if (incomingPrimary !== authPrimary) {
    return incomingPrimary;
  }
  return incomingSource.sourceId.localeCompare(authoritativeSource.sourceId) < 0;
}

export interface MultiSourceMembershipChangeResolution {
  nextTeamId: string;
  nextBuId: string;
  nextRole: UserRole;
  nextAuthoritativeSourceId: string;
  incomingIsAuthoritative: boolean;
  flagConflict: boolean;
  clearConflict: boolean;
  conflictDetail: string | null;
  appliedChange: boolean;
  reason: string;
}

/**
 * Deterministically reconciles a proposed team/BU/role update from `incomingSource`
 * against an existing user's authoritative source under `multiIdpConflictPolicy`
 * (`source_priority` | `highest_privilege` | `manual_review`), always protecting the last `org_admin`.
 */
export function resolveMultiSourceMembershipChange(
  params: MultiSourceMembershipChangeParams,
): MultiSourceMembershipChangeResolution {
  const {
    existingUser,
    incomingSource,
    incomingMapping,
    authoritativeSource,
    conflictPolicy,
    isLastOrgAdmin,
  } = params;

  const protectLastOrgAdmin = (proposedRole: UserRole): UserRole => {
    if (existingUser.role === 'org_admin' && proposedRole !== 'org_admin' && isLastOrgAdmin) {
      return 'org_admin';
    }
    return proposedRole;
  };

  const incomingIsAuthoritative =
    !existingUser.authoritativeSourceId ||
    authoritativeSource === null ||
    incomingSource.sourceId === existingUser.authoritativeSourceId ||
    doesIncomingSourceSupersedeAuthoritative(incomingSource, authoritativeSource);

  if (incomingIsAuthoritative) {
    const nextRole = protectLastOrgAdmin(incomingMapping.role);
    const nextTeamId = incomingMapping.teamId;
    const nextBuId = incomingMapping.buId;
    const appliedChange =
      nextTeamId !== existingUser.teamId ||
      nextBuId !== existingUser.buId ||
      nextRole !== existingUser.role ||
      Boolean(existingUser.identityConflict);
    return {
      nextTeamId,
      nextBuId,
      nextRole,
      nextAuthoritativeSourceId: incomingSource.sourceId,
      incomingIsAuthoritative: true,
      flagConflict: false,
      clearConflict: true,
      conflictDetail: null,
      appliedChange,
      reason:
        incomingSource.sourceId === existingUser.authoritativeSourceId
          ? 'authoritative_source_update'
          : 'authoritative_source_assigned',
    };
  }

  // Incoming source is strictly lower priority than authoritativeSource
  const currentAuthoritativeSourceId =
    existingUser.authoritativeSourceId || authoritativeSource.sourceId;
  const proposesDifferentAssignment =
    incomingMapping.teamId !== existingUser.teamId || incomingMapping.role !== existingUser.role;

  if (!proposesDifferentAssignment) {
    return {
      nextTeamId: existingUser.teamId,
      nextBuId: existingUser.buId,
      nextRole: existingUser.role,
      nextAuthoritativeSourceId: currentAuthoritativeSourceId,
      incomingIsAuthoritative: false,
      flagConflict: false,
      clearConflict: false,
      conflictDetail: existingUser.identityConflictDetail ?? null,
      appliedChange: false,
      reason: 'secondary_source_consistent',
    };
  }

  if (conflictPolicy === 'highest_privilege') {
    const canUpgradeRole =
      ROLE_PRIVILEGE_RANK[incomingMapping.role] > ROLE_PRIVILEGE_RANK[existingUser.role];
    const nextRole = canUpgradeRole ? incomingMapping.role : existingUser.role;
    return {
      nextTeamId: existingUser.teamId,
      nextBuId: existingUser.buId,
      nextRole,
      nextAuthoritativeSourceId: currentAuthoritativeSourceId,
      incomingIsAuthoritative: false,
      flagConflict: false,
      clearConflict: false,
      conflictDetail: null,
      appliedChange: canUpgradeRole,
      reason: canUpgradeRole
        ? 'highest_privilege_role_upgraded'
        : 'highest_privilege_kept_existing',
    };
  }

  if (conflictPolicy === 'manual_review') {
    const conflictDetail =
      `Source "${incomingSource.name}" proposes ${incomingMapping.role}/${incomingMapping.teamId}, ` +
      `while authoritative source "${authoritativeSource.name}" assigns ${existingUser.role}/${existingUser.teamId}`;
    return {
      nextTeamId: existingUser.teamId,
      nextBuId: existingUser.buId,
      nextRole: existingUser.role,
      nextAuthoritativeSourceId: currentAuthoritativeSourceId,
      incomingIsAuthoritative: false,
      flagConflict: true,
      clearConflict: false,
      conflictDetail,
      appliedChange:
        !existingUser.identityConflict || existingUser.identityConflictDetail !== conflictDetail,
      reason: 'manual_review_conflict_flagged',
    };
  }

  // Default: 'source_priority' — preserve authoritative BU/Team/Role intact
  return {
    nextTeamId: existingUser.teamId,
    nextBuId: existingUser.buId,
    nextRole: existingUser.role,
    nextAuthoritativeSourceId: currentAuthoritativeSourceId,
    incomingIsAuthoritative: false,
    flagConflict: false,
    clearConflict: false,
    conflictDetail: null,
    appliedChange: false,
    reason: 'source_priority_preserved_authoritative',
  };
}

export interface EvaluateCrossSourceOffboardingParams {
  user: User;
  absentSource: Pick<IdpSourceConfig, 'sourceId' | 'name' | 'provider' | 'isPrimary' | 'priority'>;
  allUserIdentities: UserIdentityLink[];
  allSources: IdpSourceConfig[];
  crossSourceOffboardPolicy: CrossSourceOffboardPolicy;
  explicitlyDisabledInIdp: boolean;
}

export type CrossSourceOffboardDecision =
  | 'offboard_user'
  | 'unlink_secondary_only'
  | 'preserve_admin_status';

export interface CrossSourceOffboardEvaluation {
  decision: CrossSourceOffboardDecision;
  nextIdentityStatus: 'unlinked' | 'disabled_in_idp';
  promotedAuthoritativeSourceId: string | null;
  promotedAuthoritativeIdentityId: string | null;
  otherActiveIdentities: UserIdentityLink[];
  reason: string;
}

/**
 * Evaluates whether a user's absence or explicit disablement in `absentSource` should
 * offboard the canonical user + revoke keys/devices, unlink only that secondary identity,
 * or preserve an admin-initiated suspension (`statusSource === 'admin'`).
 */
export function evaluateCrossSourceOffboarding(
  params: EvaluateCrossSourceOffboardingParams,
): CrossSourceOffboardEvaluation {
  const {
    user,
    absentSource,
    allUserIdentities,
    allSources,
    crossSourceOffboardPolicy,
    explicitlyDisabledInIdp,
  } = params;

  const nextIdentityStatus: 'unlinked' | 'disabled_in_idp' = explicitlyDisabledInIdp
    ? 'disabled_in_idp'
    : 'unlinked';

  const enabledSourceById = new Map<string, IdpSourceConfig>();
  for (const s of allSources) {
    if (s.enabled) {
      enabledSourceById.set(s.sourceId, s);
    }
  }

  const otherActiveIdentities = allUserIdentities.filter((id) => {
    if (id.userId !== user.userId) return false;
    if (id.status !== 'active') return false;
    if (id.sourceId === absentSource.sourceId) return false;
    if (!id.sourceId) {
      if (id.idpProvider === absentSource.provider) return false;
      return allSources.some(
        (s) => s.enabled && s.sourceId !== absentSource.sourceId && s.provider === id.idpProvider,
      );
    }
    const matchedSource = enabledSourceById.get(id.sourceId);
    return Boolean(matchedSource && matchedSource.provider === id.idpProvider);
  });

  // ACC-01: Never touch status of an admin-suspended/offboarded account (active users with
  // statusSource='admin' MUST still be offboarded when terminated in their IdP).
  if (user.statusSource === 'admin' && user.status !== 'active') {
    return {
      decision: 'preserve_admin_status',
      nextIdentityStatus,
      promotedAuthoritativeSourceId: null,
      promotedAuthoritativeIdentityId: null,
      otherActiveIdentities,
      reason: 'admin_status_preserved',
    };
  }

  const pickPromotedAuthoritative = (): {
    sourceId: string | null;
    identityId: string | null;
  } => {
    if (otherActiveIdentities.length === 0) {
      return { sourceId: null, identityId: null };
    }
    const needsPromotion =
      !user.authoritativeSourceId || user.authoritativeSourceId === absentSource.sourceId;
    if (!needsPromotion) {
      return { sourceId: user.authoritativeSourceId ?? null, identityId: null };
    }
    const sorted = [...otherActiveIdentities].sort((a, b) => {
      const srcA = a.sourceId ? enabledSourceById.get(a.sourceId) : undefined;
      const srcB = b.sourceId ? enabledSourceById.get(b.sourceId) : undefined;
      const prioA = srcA?.priority ?? Number.MAX_SAFE_INTEGER;
      const prioB = srcB?.priority ?? Number.MAX_SAFE_INTEGER;
      if (prioA !== prioB) return prioA - prioB;
      if ((srcA?.isPrimary ? 1 : 0) !== (srcB?.isPrimary ? 1 : 0)) {
        return (srcB?.isPrimary ? 1 : 0) - (srcA?.isPrimary ? 1 : 0);
      }
      return a.createdAt.localeCompare(b.createdAt);
    });
    const winner = sorted[0];
    if (!winner) {
      return { sourceId: null, identityId: null };
    }
    const resolvedSourceId =
      winner.sourceId ??
      allSources.find(
        (s) => s.enabled && s.sourceId !== absentSource.sourceId && s.provider === winner.idpProvider,
      )?.sourceId ??
      null;
    return {
      sourceId: resolvedSourceId,
      identityId: winner.identityId,
    };
  };

  const isAbsentAuthoritativeOrPrimary =
    absentSource.sourceId === user.authoritativeSourceId || absentSource.isPrimary;

  // Explicit account disablement in authoritative/primary IdP (or sole IdP) -> immediate full offboard
  if (explicitlyDisabledInIdp) {
    if (isAbsentAuthoritativeOrPrimary || otherActiveIdentities.length === 0) {
      return {
        decision: 'offboard_user',
        nextIdentityStatus: 'disabled_in_idp',
        promotedAuthoritativeSourceId: null,
        promotedAuthoritativeIdentityId: null,
        otherActiveIdentities,
        reason: 'idp_account_disabled',
      };
    }
    const promoted = pickPromotedAuthoritative();
    return {
      decision: 'unlink_secondary_only',
      nextIdentityStatus: 'disabled_in_idp',
      promotedAuthoritativeSourceId: promoted.sourceId,
      promotedAuthoritativeIdentityId: promoted.identityId,
      otherActiveIdentities,
      reason: 'secondary_idp_account_disabled',
    };
  }

  // User removed from mapped groups in absentSource
  if (otherActiveIdentities.length > 0) {
    if (crossSourceOffboardPolicy === 'all_sources_absent') {
      const promoted = pickPromotedAuthoritative();
      return {
        decision: 'unlink_secondary_only',
        nextIdentityStatus: 'unlinked',
        promotedAuthoritativeSourceId: promoted.sourceId,
        promotedAuthoritativeIdentityId: promoted.identityId,
        otherActiveIdentities,
        reason: 'unlinked_from_source_active_elsewhere',
      };
    }

    // 'primary_authoritative'
    if (isAbsentAuthoritativeOrPrimary) {
      return {
        decision: 'offboard_user',
        nextIdentityStatus: 'unlinked',
        promotedAuthoritativeSourceId: null,
        promotedAuthoritativeIdentityId: null,
        otherActiveIdentities,
        reason: 'removed_from_authoritative_source',
      };
    }

    const promoted = pickPromotedAuthoritative();
    return {
      decision: 'unlink_secondary_only',
      nextIdentityStatus: 'unlinked',
      promotedAuthoritativeSourceId: promoted.sourceId,
      promotedAuthoritativeIdentityId: promoted.identityId,
      otherActiveIdentities,
      reason: 'removed_from_secondary_source',
    };
  }

  return {
    decision: 'offboard_user',
    nextIdentityStatus: 'unlinked',
    promotedAuthoritativeSourceId: null,
    promotedAuthoritativeIdentityId: null,
    otherActiveIdentities,
    reason: 'removed_from_all_sources',
  };
}
