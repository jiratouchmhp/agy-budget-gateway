import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  AdminKeysQuerySchema,
  CreateIdpGroupMappingInputSchema,
  CreateIdpSourceInputSchema,
  IdpSyncCandidateBodySchema,
  IdpTestConnectionInputSchema,
  ROLE_PERMISSIONS_MATRIX,
  ResolveIdentityConflictInputSchema,
  RevokeUserInputSchema,
  SEGREGATION_OF_DUTIES_RULES,
  UpdateAuthPostureInputSchema,
  UpdateIdpConfigInputSchema,
  UpdateIdpGroupMappingInputSchema,
  UpdateIdpSourceInputSchema,
  UpdateMultiIdpPoliciesInputSchema,
  type AdminKeyRecord,
  type AuthPosture,
  type AuthPostureBlocker,
  type AuthPostureReadinessResponse,
  type IdpConfig,
  type IdpSourceConfig,
  type PaginatedKeysResponse,
  type RevokeUserResponse,
  type RolesMatrixResponse,
  type UpdateIdpConfigInput,
  type User,
  type UserRole,
  type VerifiedAdminSsoSourceSummary,
} from '@agy/shared';
import {
  isExternalIdpProvider,
  isExternalIdpSourceConfigured,
  isStandaloneIdpProvider,
} from '../config.js';
import { providerSupportsAutoOffboarding } from '../services/idpAutoSyncScheduler.js';
import type { IdpDirectoryConfig } from '../services/idpDirectorySync.js';
import {
  buildIdpStatusSummary,
  runIdpLiveConnectionTest,
} from '../services/idpLiveTest.js';
import {
  idpSourceToConfig,
  isExplicitPlatformManagedMode,
  markExplicitRoleManagementMode,
  resolveEffectiveRoleManagementMode,
} from '../services/multiIdpUserResolver.js';
import { offboardUserLifecycle } from '../services/offboardingLifecycle.js';
import {
  getAuthenticatedUser,
  getIapIdentity,
  isOrgWideRole,
  isSameActorOrOwner,
  parseOrReply,
  recordAdminAudit,
  wouldLeaveZeroActiveOrgAdmins,
  type AppServices,
} from './context.js';
import {
  computeAuthPostureMode,
  isLocalAuthEnabledForDeployment,
  resolveEnabledSsoLoginProviders,
} from './models.js';
import { resolveScimBaseUrl } from './scim.js';

export async function evaluateAuthPostureReadiness(
  services: AppServices,
  req?: FastifyRequest,
  overrides?: {
    idpConfig?: IdpConfig;
    allSources?: IdpSourceConfig[];
  },
): Promise<AuthPostureReadinessResponse> {
  const [idpConfig, allSources, mappings, activeUsers, unlinkedSummary] = await Promise.all([
    overrides?.idpConfig ? Promise.resolve(overrides.idpConfig) : services.repo.getIdpConfig(),
    overrides?.allSources ? Promise.resolve(overrides.allSources) : services.repo.listIdpSources(),
    services.repo.listIdpGroupMappings(),
    services.repo.listUsers({ status: 'active' }),
    services.repo.listUnlinkedLocalUsersAndDevices(25),
  ]);

  const resolvedProviders = resolveEnabledSsoLoginProviders(
    idpConfig,
    allSources,
    services.config,
  );
  const enabledExternalSourceCount = resolvedProviders.length;
  const localAuthEnabled = isLocalAuthEnabledForDeployment(services.config, idpConfig);
  const currentPosture = computeAuthPostureMode({
    config: services.config,
    localAuthEnabled,
    enabledExternalSourceCount,
  });

  const sourceById = new Map<string, IdpSourceConfig>(allSources.map((s) => [s.sourceId, s]));
  const verifiedAdminSsoSources: VerifiedAdminSsoSourceSummary[] = [];
  const validVerifiedAdminSources: VerifiedAdminSsoSourceSummary[] = [];

  for (const providerSummary of resolvedProviders) {
    const persisted = sourceById.get(providerSummary.sourceId) ?? null;
    const verifiedAt =
      persisted?.lastVerifiedAdminSsoAt?.trim() ||
      (allSources.length === 0 ? idpConfig.lastVerifiedAdminSsoAt?.trim() || '' : '');
    if (!verifiedAt) continue;

    const verifiedEmail =
      persisted?.lastVerifiedAdminSsoEmail ??
      (allSources.length === 0 ? (idpConfig.lastVerifiedAdminSsoEmail ?? null) : null);

    const summaryItem: VerifiedAdminSsoSourceSummary = {
      sourceId: providerSummary.sourceId,
      name: providerSummary.name,
      provider: providerSummary.provider,
      verifiedAt,
      verifiedEmail,
    };
    verifiedAdminSsoSources.push(summaryItem);

    const sameProviderSources = allSources.filter((s) => s.provider === providerSummary.provider);
    const isSoleOrPrimary = Boolean(
      persisted ? persisted.isPrimary || sameProviderSources.length <= 1 : true,
    );
    const sourceMappings = mappings.filter((m) => {
      if (m.sourceId) {
        return m.sourceId === providerSummary.sourceId && m.idpProvider === providerSummary.provider;
      }
      return m.idpProvider === providerSummary.provider && isSoleOrPrimary;
    });
    const effectiveRoleMode = resolveEffectiveRoleManagementMode({
      configuredMode:
        persisted?.roleManagementMode ?? idpConfig.roleManagementMode ?? 'platform_managed',
      sourceMappingsCount: sourceMappings.length,
      unmappedUserPolicy: persisted?.unmappedUserPolicy ?? idpConfig.unmappedUserPolicy,
      explicitlyPlatformManaged: await isExplicitPlatformManagedMode(
        services.repo,
        persisted?.sourceId ?? null,
      ),
    });

    const hasOrgAdminMapping = sourceMappings.some((m) => m.assignedRole === 'org_admin');
    if (effectiveRoleMode === 'platform_managed' || hasOrgAdminMapping) {
      validVerifiedAdminSources.push(summaryItem);
    }
  }

  const iapIdentity = req ? getIapIdentity(req) : undefined;
  const hasActiveIapOrgAdmin =
    services.config.authMode === 'gcp_identity' &&
    activeUsers.some(
      (u: User) =>
        u.role === 'org_admin' &&
        u.status === 'active' &&
        (u.idpProvider === 'gcp_cloud_identity' ||
          u.idpSubject.startsWith('iap:') ||
          (iapIdentity !== undefined &&
            u.email.toLowerCase() === iapIdentity.email.toLowerCase())),
    );

  const blockers: AuthPostureBlocker[] = [];
  if (enabledExternalSourceCount === 0 && !hasActiveIapOrgAdmin) {
    blockers.push({
      code: 'NO_ENABLED_EXTERNAL_IDP',
      message:
        'Connect and enable at least one external OIDC or SAML 2.0 SSO provider before disabling platform sign-in.',
      severity: 'error',
    });
  }

  if (!hasActiveIapOrgAdmin) {
    if (verifiedAdminSsoSources.length === 0) {
      blockers.push({
        code: 'SSO_ADMIN_UNVERIFIED',
        message:
          'Complete an interactive SSO sign-in as an organization administrator on an enabled external SSO provider before disabling platform sign-in.',
        severity: 'error',
      });
    } else if (validVerifiedAdminSources.length === 0) {
      blockers.push({
        code: 'ORG_ADMIN_GROUP_MAPPING_REQUIRED',
        message:
          'Map at least one directory group to the Organization admin role on a verified SSO provider when using directory-managed roles.',
        severity: 'error',
      });
    }
  }

  if (unlinkedSummary.unlinkedLocalUsersCount > 0) {
    const userCount = unlinkedSummary.unlinkedLocalUsersCount;
    const deviceCount = unlinkedSummary.unlinkedLocalDeviceCount;
    blockers.push({
      code: 'UNLINKED_LOCAL_USERS_IMPACT',
      message: `${userCount} local-only ${userCount === 1 ? 'user' : 'users'} and ${deviceCount} active ${deviceCount === 1 ? 'device' : 'devices'} will be signed out immediately and must re-authenticate via corporate SSO.`,
      severity: 'warning',
    });
  }

  const canDisableLocalAuth = blockers.every((b) => (b.severity ?? 'error') !== 'error');

  return {
    currentPosture,
    localAuthEnabled,
    autoRedirectSso:
      Boolean(idpConfig.autoRedirectSso) && !localAuthEnabled && enabledExternalSourceCount === 1,
    requireAdminMfa: Boolean(idpConfig.requireAdminMfa),
    canDisableLocalAuth,
    blockers,
    verifiedAdminSsoSources,
    unlinkedLocalUsersCount: unlinkedSummary.unlinkedLocalUsersCount,
    unlinkedLocalUsersSample: unlinkedSummary.unlinkedLocalUsersSample,
    unlinkedLocalDeviceCount: unlinkedSummary.unlinkedLocalDeviceCount,
    breakGlassConfigured: services.config.allowBootstrapRecovery === true,
    enabledExternalSourceCount,
  };
}

function normalizeOptionalTrimmed(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Simulates applying an `UpdateIdpConfigInput` patch onto `(beforeConfig, allSources)` and
 * validates both anti-lockout invariants BEFORE persisting:
 * 1. Prevents simultaneous routing/certificate mutation + disabling Platform Auth in one request
 *    (which would otherwise pass pre-patch readiness while wiping `lastVerifiedAdminSsoAt`).
 * 2. Prevents converting or deconfiguring the last active external IdP while Platform Auth is
 *    already disabled (`LAST_ACTIVE_IDP_REQUIRED`).
 */
export async function validateIdpConfigPostureSafety(
  services: AppServices,
  req: FastifyRequest,
  beforeConfig: IdpConfig,
  patch: UpdateIdpConfigInput,
): Promise<
  | { ok: true; readinessAfterPatch: AuthPostureReadinessResponse }
  | {
      ok: false;
      statusCode: 409;
      code: 'SSO_ADMIN_UNVERIFIED' | 'LAST_ACTIVE_IDP_REQUIRED';
      error: string;
      blockers?: AuthPostureBlocker[];
    }
> {
  const allSources = await services.repo.listIdpSources();
  const nextActiveProvider = patch.activeProvider ?? beforeConfig.activeProvider;
  const nextEntraTenantId = patch.entraTenantId ?? beforeConfig.entraTenantId;
  const nextEntraClientId = patch.entraClientId ?? beforeConfig.entraClientId;
  const nextEntraIssuerUrl = patch.entraIssuerUrl ?? beforeConfig.entraIssuerUrl;
  const nextGcpClientId = patch.gcpClientId ?? beforeConfig.gcpClientId;
  const nextGcpDomain = patch.gcpDomain ?? beforeConfig.gcpDomain;
  const nextGcpCustomerId = patch.gcpCustomerId ?? beforeConfig.gcpCustomerId;
  const nextOidcIssuerUrl = patch.oidcIssuerUrl ?? beforeConfig.oidcIssuerUrl;
  const nextOidcClientId = patch.oidcClientId ?? beforeConfig.oidcClientId;
  const nextSamlEntityId =
    patch.samlEntityId !== undefined
      ? normalizeOptionalTrimmed(patch.samlEntityId)
      : (beforeConfig.samlEntityId ?? null);
  const nextSamlSsoUrl =
    patch.samlSsoUrl !== undefined
      ? normalizeOptionalTrimmed(patch.samlSsoUrl)
      : (beforeConfig.samlSsoUrl ?? null);
  const nextSamlCertPem =
    patch.samlCertificatePem !== undefined
      ? normalizeOptionalTrimmed(patch.samlCertificatePem)
      : patch.samlCertPem !== undefined
        ? normalizeOptionalTrimmed(patch.samlCertPem)
        : (beforeConfig.samlCertificatePem ?? beforeConfig.samlCertPem ?? null);
  const nextSamlMetadataUrl =
    patch.samlMetadataUrl !== undefined
      ? normalizeOptionalTrimmed(patch.samlMetadataUrl)
      : (beforeConfig.samlMetadataUrl ?? null);

  const routingOrCertChanged =
    nextActiveProvider !== beforeConfig.activeProvider ||
    nextEntraTenantId !== beforeConfig.entraTenantId ||
    nextEntraClientId !== beforeConfig.entraClientId ||
    nextEntraIssuerUrl !== beforeConfig.entraIssuerUrl ||
    nextGcpClientId !== beforeConfig.gcpClientId ||
    nextOidcIssuerUrl !== beforeConfig.oidcIssuerUrl ||
    nextOidcClientId !== beforeConfig.oidcClientId ||
    nextSamlEntityId !== (beforeConfig.samlEntityId ?? null) ||
    nextSamlSsoUrl !== (beforeConfig.samlSsoUrl ?? null) ||
    nextSamlCertPem !== (beforeConfig.samlCertificatePem ?? beforeConfig.samlCertPem ?? null) ||
    nextSamlMetadataUrl !== (beforeConfig.samlMetadataUrl ?? null);

  const nextBootstrapAdminRetired =
    patch.localAuthEnabled !== undefined && patch.bootstrapAdminRetired !== undefined
      ? patch.localAuthEnabled === !patch.bootstrapAdminRetired
        ? patch.bootstrapAdminRetired
        : patch.bootstrapAdminRetired !== beforeConfig.bootstrapAdminRetired
          ? patch.bootstrapAdminRetired
          : !patch.localAuthEnabled
      : patch.localAuthEnabled !== undefined
        ? !patch.localAuthEnabled
        : (patch.bootstrapAdminRetired ?? beforeConfig.bootstrapAdminRetired);
  const beforeLocalAuthEnabled = isLocalAuthEnabledForDeployment(services.config, beforeConfig);
  const nextLocalAuthEnabled = isLocalAuthEnabledForDeployment(services.config, {
    bootstrapAdminRetired: nextBootstrapAdminRetired,
    localAuthEnabled: !nextBootstrapAdminRetired,
  });

  const candidateIdpConfig: IdpConfig = {
    ...beforeConfig,
    activeProvider: nextActiveProvider,
    entraTenantId: nextEntraTenantId,
    entraClientId: nextEntraClientId,
    entraIssuerUrl: nextEntraIssuerUrl,
    gcpClientId: nextGcpClientId,
    gcpDomain: nextGcpDomain,
    gcpCustomerId: nextGcpCustomerId,
    oidcIssuerUrl: nextOidcIssuerUrl,
    oidcClientId: nextOidcClientId,
    samlEntityId: nextSamlEntityId,
    samlSsoUrl: nextSamlSsoUrl,
    samlCertificatePem: nextSamlCertPem,
    samlCertPem: nextSamlCertPem,
    samlMetadataUrl: nextSamlMetadataUrl,
    roleManagementMode: patch.roleManagementMode ?? beforeConfig.roleManagementMode ?? 'platform_managed',
    unmappedUserPolicy: patch.unmappedUserPolicy ?? beforeConfig.unmappedUserPolicy,
    bootstrapAdminRetired: nextBootstrapAdminRetired,
    localAuthEnabled: !nextBootstrapAdminRetired,
    ...(routingOrCertChanged
      ? {
          lastVerifiedSsoAt: null,
          lastVerifiedAdminSsoAt: null,
          lastVerifiedAdminSsoEmail: null,
        }
      : {}),
  };

  const primaryIdx =
    allSources.findIndex((s) => s.isPrimary) >= 0
      ? allSources.findIndex((s) => s.isPrimary)
      : allSources.length > 0
        ? 0
        : -1;
  const candidateSources: IdpSourceConfig[] = allSources.map((src, idx) => {
    if (idx !== primaryIdx) return src;
    return {
      ...src,
      provider: nextActiveProvider,
      entraTenantId: nextEntraTenantId,
      entraClientId: nextEntraClientId,
      entraIssuerUrl: nextEntraIssuerUrl,
      gcpClientId: nextGcpClientId,
      gcpDomain: nextGcpDomain,
      gcpCustomerId: nextGcpCustomerId,
      oidcIssuerUrl: nextOidcIssuerUrl,
      oidcClientId: nextOidcClientId,
      samlEntityId: nextSamlEntityId,
      samlSsoUrl: nextSamlSsoUrl,
      samlCertificatePem: nextSamlCertPem,
      samlCertPem: nextSamlCertPem,
      samlMetadataUrl: nextSamlMetadataUrl,
      roleManagementMode:
        patch.roleManagementMode ?? src.roleManagementMode ?? beforeConfig.roleManagementMode ?? 'platform_managed',
      unmappedUserPolicy: patch.unmappedUserPolicy ?? src.unmappedUserPolicy,
      ...(routingOrCertChanged
        ? {
            lastVerifiedSsoAt: null,
            lastVerifiedAdminSsoAt: null,
            lastVerifiedAdminSsoEmail: null,
          }
        : {}),
    };
  });

  const readinessAfterPatch = await evaluateAuthPostureReadiness(services, req, {
    idpConfig: candidateIdpConfig,
    allSources: candidateSources,
  });

  const transitioningToIdpOnly = beforeLocalAuthEnabled && !nextLocalAuthEnabled;
  if (transitioningToIdpOnly && !readinessAfterPatch.canDisableLocalAuth) {
    const firstError = readinessAfterPatch.blockers.find((b) => (b.severity ?? 'error') === 'error');
    return {
      ok: false,
      statusCode: 409,
      code: 'SSO_ADMIN_UNVERIFIED',
      error:
        firstError?.message ??
        'Cannot disable platform sign-in until an organization administrator completes a verified SSO login on an enabled external SSO provider.',
      blockers: readinessAfterPatch.blockers,
    };
  }

  // While Platform Auth is already disabled (and not being re-enabled), forbid breaking/converting
  // the last enabled external IdP source via PUT /identity/config or config import.
  if (
    !beforeLocalAuthEnabled &&
    !nextLocalAuthEnabled &&
    beforeConfig.bootstrapAdminRetired &&
    readinessAfterPatch.enabledExternalSourceCount === 0
  ) {
    return {
      ok: false,
      statusCode: 409,
      code: 'LAST_ACTIVE_IDP_REQUIRED',
      error:
        'Cannot convert to local or deconfigure the last active external SSO provider while platform sign-in is disabled. Re-enable platform sign-in or configure another active external SSO provider first.',
      blockers: readinessAfterPatch.blockers,
    };
  }

  return { ok: true, readinessAfterPatch };
}

function enforceIdentityOrgAdmin(
  req: FastifyRequest,
  reply: FastifyReply,
  actionDesc: string,
  options?: { allowDirectorySyncSa?: boolean },
): { allowed: true; authUser: ReturnType<typeof getAuthenticatedUser> } | { allowed: false } {
  const authUser = getAuthenticatedUser(req);
  if (!authUser) {
    return { allowed: true, authUser };
  }
  if (authUser.role === 'org_admin') {
    return { allowed: true, authUser };
  }
  if (options?.allowDirectorySyncSa && (authUser.role as string) === 'directory_sync') {
    return { allowed: true, authUser };
  }
  reply.code(403).send({
    error: `Only organization administrators can ${actionDesc}`,
    code: 'FORBIDDEN_ROLE',
  });
  return { allowed: false };
}

export function registerIdentityRoutes(app: FastifyInstance, services: AppServices): void {
  // Canonical 3-Stage Sign-In Posture Readiness & Impact Preview (org_admin only)
  app.get('/api/v1/identity/auth-posture/readiness', async (req, reply) => {
    const auth = enforceIdentityOrgAdmin(req, reply, 'view authentication posture readiness');
    if (!auth.allowed) return;
    return evaluateAuthPostureReadiness(services, req);
  });

  // Canonical 3-Stage Sign-In Posture Controller (org_admin only, CSRF-protected)
  app.put('/api/v1/identity/auth-posture', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (authUser && authUser.role !== 'org_admin') {
      return reply.code(403).send({
        error: 'Only organization administrators can modify authentication posture',
        code: 'FORBIDDEN_ROLE',
      });
    }

    const input = parseOrReply(UpdateAuthPostureInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const [beforeConfig, readinessBefore] = await Promise.all([
      services.repo.getIdpConfig(),
      evaluateAuthPostureReadiness(services, req),
    ]);

    if (services.config.authMode === 'gcp_identity' && input.localAuthEnabled === true) {
      return reply.code(409).send({
        error: 'Local password sign-in cannot be enabled while Google Cloud IAP authentication is enforced.',
        code: 'IAP_ENFORCED',
      });
    }

    const targetLocalAuthEnabled =
      input.localAuthEnabled !== undefined
        ? input.localAuthEnabled
        : readinessBefore.localAuthEnabled;
    const disablingLocalAuth =
      readinessBefore.localAuthEnabled === true && targetLocalAuthEnabled === false;
    const enablingLocalAuth =
      readinessBefore.localAuthEnabled === false && targetLocalAuthEnabled === true;

    if (disablingLocalAuth && !readinessBefore.canDisableLocalAuth) {
      const firstError = readinessBefore.blockers.find((b) => (b.severity ?? 'error') === 'error');
      return reply.code(409).send({
        error:
          firstError?.message ??
          'Cannot disable platform sign-in until an organization administrator completes a verified SSO login on an enabled external SSO provider.',
        code: firstError?.code ?? 'SSO_ADMIN_UNVERIFIED',
        blockers: readinessBefore.blockers,
      });
    }

    const requestedAutoRedirect =
      input.autoRedirectSso !== undefined
        ? input.autoRedirectSso
        : enablingLocalAuth
          ? false
          : Boolean(beforeConfig.autoRedirectSso);

    if (requestedAutoRedirect === true) {
      if (targetLocalAuthEnabled || readinessBefore.enabledExternalSourceCount !== 1) {
        return reply.code(400).send({
          error:
            'Automatic SSO redirect requires SSO-only mode (platform sign-in disabled) with exactly one enabled external SSO provider.',
          code: 'AUTO_REDIRECT_REQUIRES_SINGLE_IDP',
        });
      }
    }

    let revokedLocalSessionsCount = 0;
    let revokedLocalDevicesCount = 0;
    if (disablingLocalAuth) {
      revokedLocalSessionsCount = await services.repo.bumpSessionVersionForUnlinkedLocalUsers();
      const revokedDevices = await services.repo.revokeEnrolledDevicesForUnlinkedLocalUsers(
        'idp_only_cutover',
      );
      revokedLocalDevicesCount = revokedDevices.length;
      for (const dev of revokedDevices) {
        await services.budgetEngine.revokeDeviceInRedis(dev.deviceId);
      }
    }

    const updated = await services.repo.upsertIdpConfig({
      ...(input.localAuthEnabled !== undefined
        ? {
            localAuthEnabled: input.localAuthEnabled,
            bootstrapAdminRetired: !input.localAuthEnabled,
          }
        : {}),
      ...(disablingLocalAuth ? { allowLocalSelfRegistration: false } : {}),
      ...(input.autoRedirectSso !== undefined || enablingLocalAuth
        ? { autoRedirectSso: enablingLocalAuth ? false : requestedAutoRedirect }
        : {}),
      ...(input.requireAdminMfa !== undefined
        ? { requireAdminMfa: input.requireAdminMfa }
        : {}),
    });

    const readinessAfter = await evaluateAuthPostureReadiness(services, req);

    await recordAdminAudit(services, req, {
      action: 'auth.posture_changed',
      targetType: 'idp_config',
      targetId: 'auth_posture',
      summary: `Updated sign-in posture from '${readinessBefore.currentPosture}' to '${readinessAfter.currentPosture}' (localAuthEnabled=${readinessAfter.localAuthEnabled}, autoRedirectSso=${readinessAfter.autoRedirectSso}, revokedLocalSessions=${revokedLocalSessionsCount}, revokedLocalDevices=${revokedLocalDevicesCount})`,
      before: {
        authPosture: readinessBefore.currentPosture,
        localAuthEnabled: readinessBefore.localAuthEnabled,
        autoRedirectSso: readinessBefore.autoRedirectSso,
        requireAdminMfa: Boolean(beforeConfig.requireAdminMfa),
      },
      after: {
        authPosture: readinessAfter.currentPosture,
        localAuthEnabled: readinessAfter.localAuthEnabled,
        autoRedirectSso: readinessAfter.autoRedirectSso,
        requireAdminMfa: Boolean(updated.requireAdminMfa),
        revokedLocalSessionsCount,
        revokedLocalDevicesCount,
      },
    });

    return {
      idpConfig: updated,
      readiness: readinessAfter,
      authPosture: readinessAfter.currentPosture,
      localAuthEnabled: readinessAfter.localAuthEnabled,
      autoRedirectSso: readinessAfter.autoRedirectSso,
      requireAdminMfa: Boolean(updated.requireAdminMfa),
      revokedLocalSessionsCount,
      revokedLocalDevicesCount,
    };
  });

  // Unified Multi-IdP Health, Status & Governance Summary (org_admin only)
  app.get('/api/v1/identity/status', async (req, reply) => {
    const auth = enforceIdentityOrgAdmin(req, reply, 'view identity provider status');
    if (!auth.allowed) return;
    const [summary, idpConfig, rawSources] = await Promise.all([
      buildIdpStatusSummary(services, req),
      services.repo.getIdpConfig(),
      services.repo.listIdpSources(),
    ]);
    const rawSourceById = new Map(rawSources.map((s) => [s.sourceId, s]));
    const supportsAutoOffboarding = providerSupportsAutoOffboarding(idpConfig, rawSources);
    return {
      ...summary,
      supportsAutoOffboarding,
      sources: summary.sources.map((item) => {
        const raw = rawSourceById.get(item.sourceId);
        return {
          ...item,
          lastSyncFailedAt: item.lastSyncFailedAt ?? null,
          lastSyncError: item.lastSyncError ?? null,
          supportsAutoOffboarding: raw
            ? providerSupportsAutoOffboarding(idpConfig, [raw])
            : rawSources.length === 0
              ? providerSupportsAutoOffboarding(idpConfig)
              : false,
        };
      }),
      directorySync: {
        ...summary.directorySync,
        lastSyncFailedAt: summary.directorySync.lastSyncFailedAt ?? null,
        lastSyncError: summary.directorySync.lastSyncError ?? null,
        supportsAutoOffboarding,
      },
    };
  });

  // Live Pre-Flight Connection Test (OIDC Discovery, JWKS, Credentials, Directory API, Lockout & User Preview)
  app.post('/api/v1/identity/test-connection', async (req, reply) => {
    const auth = enforceIdentityOrgAdmin(req, reply, 'run identity provider connection tests');
    if (!auth.allowed) return;
    const input = parseOrReply(IdpTestConnectionInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const result = await runIdpLiveConnectionTest(
      { ...input, persistStatus: false },
      services,
      req,
    );
    if (input.persistStatus === true) {
      await services.repo.recordIdpLiveTestResult({
        testedAt: result.testedAt,
        status: result.overallStatus,
        summary: result.message.slice(0, 500),
        sourceId: input.sourceId ?? null,
      });
    }
    return result;
  });

  // Multi-IdP Governance Policies (account linking, conflict precedence, cross-source offboarding)
  app.put('/api/v1/identity/policies', async (req, reply) => {
    const auth = enforceIdentityOrgAdmin(req, reply, 'modify multi-IdP governance policies');
    if (!auth.allowed) return;
    const input = parseOrReply(UpdateMultiIdpPoliciesInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const before = await services.repo.getIdpConfig();
    const updated = await services.repo.upsertIdpConfig({
      ...(input.accountLinkingPolicy !== undefined
        ? { accountLinkingPolicy: input.accountLinkingPolicy }
        : {}),
      ...(input.multiIdpConflictPolicy !== undefined
        ? { multiIdpConflictPolicy: input.multiIdpConflictPolicy }
        : {}),
      ...(input.crossSourceOffboardPolicy !== undefined
        ? { crossSourceOffboardPolicy: input.crossSourceOffboardPolicy }
        : {}),
    });

    await recordAdminAudit(services, req, {
      action: 'idp.policies_update',
      targetType: 'idp_config',
      targetId: 'default',
      summary: `Updated Multi-IdP governance policies (linking=${updated.accountLinkingPolicy}, conflict=${updated.multiIdpConflictPolicy}, offboard=${updated.crossSourceOffboardPolicy})`,
      before: {
        accountLinkingPolicy: before.accountLinkingPolicy ?? 'verified_email',
        multiIdpConflictPolicy: before.multiIdpConflictPolicy ?? 'source_priority',
        crossSourceOffboardPolicy: before.crossSourceOffboardPolicy ?? 'primary_authoritative',
      },
      after: {
        accountLinkingPolicy: updated.accountLinkingPolicy ?? 'verified_email',
        multiIdpConflictPolicy: updated.multiIdpConflictPolicy ?? 'source_priority',
        crossSourceOffboardPolicy: updated.crossSourceOffboardPolicy ?? 'primary_authoritative',
      },
    });
    return updated;
  });

  // Multi-IdP Source Registry CRUD (org_admin only)
  app.get('/api/v1/identity/sources', async (req, reply) => {
    const auth = enforceIdentityOrgAdmin(req, reply, 'list identity provider sources');
    if (!auth.allowed) return;
    const [idpConfig, rawSources] = await Promise.all([
      services.repo.getIdpConfig(),
      services.repo.listIdpSources(),
    ]);
    const sources = rawSources.map((source) => ({
      ...source,
      lastSyncFailedAt: source.lastSyncFailedAt ?? null,
      lastSyncError: source.lastSyncError ?? null,
      supportsAutoOffboarding: providerSupportsAutoOffboarding(idpConfig, [source]),
    }));
    return { sources };
  });

  app.post('/api/v1/identity/sources', async (req, reply) => {
    const auth = enforceIdentityOrgAdmin(req, reply, 'create identity provider sources');
    if (!auth.allowed) return;
    const input = parseOrReply(CreateIdpSourceInputSchema, req.body ?? {}, reply);
    if (!input) return;

    if (input.sourceId && (await services.repo.getIdpSource(input.sourceId))) {
      return reply.code(409).send({
        error: `Identity provider source '${input.sourceId}' already exists`,
        code: 'IDP_SOURCE_EXISTS',
      });
    }
    if (input.defaultTeamId) {
      const team = await services.repo.getTeam(input.defaultTeamId);
      if (!team) {
        return reply.code(404).send({
          error: `Default team '${input.defaultTeamId}' not found`,
          code: 'TEAM_NOT_FOUND',
        });
      }
    }

    const created = await services.repo.createIdpSource(input);
    if (input.roleManagementMode !== undefined) {
      await markExplicitRoleManagementMode(services.repo, input.roleManagementMode, created.sourceId);
    }
    const [postCreateConfig, postCreateSources] = await Promise.all([
      services.repo.getIdpConfig(),
      services.repo.listIdpSources(),
    ]);
    if (postCreateConfig.autoRedirectSso) {
      const enabledCount = resolveEnabledSsoLoginProviders(
        postCreateConfig,
        postCreateSources,
        services.config,
      ).length;
      if (enabledCount !== 1) {
        await services.repo.upsertIdpConfig({ autoRedirectSso: false });
      }
    }
    await recordAdminAudit(services, req, {
      action: 'idp.source_create',
      targetType: 'idp_source',
      targetId: created.sourceId,
      summary: `Created identity source '${created.name}' (provider=${created.provider}, roleMode=${created.roleManagementMode ?? 'platform_managed'}, priority=${created.priority}, primary=${created.isPrimary})`,
      after: {
        sourceId: created.sourceId,
        name: created.name,
        provider: created.provider,
        enabled: created.enabled,
        isPrimary: created.isPrimary,
        priority: created.priority,
        allowedDomains: created.allowedDomains,
        roleManagementMode: created.roleManagementMode ?? 'platform_managed',
        clientSecretRef: created.clientSecretRef ?? null,
        scimEnabled: Boolean(created.scimEnabled),
      },
    });
    return reply.code(201).send(created);
  });

  app.patch<{ Params: { sourceId: string } }>(
    '/api/v1/identity/sources/:sourceId',
    async (req, reply) => {
      const auth = enforceIdentityOrgAdmin(req, reply, 'update identity provider sources');
      if (!auth.allowed) return;
      const input = parseOrReply(UpdateIdpSourceInputSchema, req.body ?? {}, reply);
      if (!input) return;

      const existing = await services.repo.getIdpSource(req.params.sourceId);
      if (!existing) {
        return reply.code(404).send({
          error: `Identity provider source '${req.params.sourceId}' not found`,
          code: 'NOT_FOUND',
        });
      }

      // Anti-lockout guard: block disabling, converting to standalone_local, or breaking the last
      // enabled external IdP while Platform Auth is disabled (`localAuthEnabled === false`).
      const [currentIdpConfig, allSourcesBeforePatch] = await Promise.all([
        services.repo.getIdpConfig(),
        services.repo.listIdpSources(),
      ]);
      const localAuthEnabledNow = isLocalAuthEnabledForDeployment(
        services.config,
        currentIdpConfig,
      );
      if (!localAuthEnabledNow && isExternalIdpProvider(existing.provider) && existing.enabled) {
        const candidateSource: IdpSourceConfig = {
          ...existing,
          ...input,
          samlCertificatePem:
            input.samlCertificatePem !== undefined
              ? input.samlCertificatePem
              : input.samlCertPem !== undefined
                ? input.samlCertPem
                : existing.samlCertificatePem,
        };
        const isActiveConfiguredExternal = (src: IdpSourceConfig): boolean =>
          src.enabled &&
          isExternalIdpProvider(src.provider) &&
          (isExternalIdpSourceConfigured(src) ||
            resolveEnabledSsoLoginProviders(currentIdpConfig, [src], services.config).length > 0);

        const candidateStillActiveExternal = isActiveConfiguredExternal(candidateSource);
        if (!candidateStillActiveExternal) {
          const otherActiveExternal = allSourcesBeforePatch.filter(
            (s) => s.sourceId !== existing.sourceId && isActiveConfiguredExternal(s),
          );
          if (otherActiveExternal.length === 0) {
            return reply.code(409).send({
              error:
                'Cannot disable, convert to local, or deconfigure the last active external SSO provider while platform sign-in is disabled. Re-enable platform sign-in or configure another active external SSO provider first.',
              code: 'LAST_ACTIVE_IDP_REQUIRED',
            });
          }
        }
      }

      if (input.defaultTeamId) {
        const team = await services.repo.getTeam(input.defaultTeamId);
        if (!team) {
          return reply.code(404).send({
            error: `Default team '${input.defaultTeamId}' not found`,
            code: 'TEAM_NOT_FOUND',
          });
        }
      }

      const updated = await services.repo.updateIdpSource(req.params.sourceId, input);
      if (!updated) {
        return reply.code(404).send({ error: 'Identity provider source not found', code: 'NOT_FOUND' });
      }
      if (input.roleManagementMode !== undefined) {
        await markExplicitRoleManagementMode(services.repo, input.roleManagementMode, updated.sourceId);
      }
      if (currentIdpConfig.autoRedirectSso) {
        const latestSources = await services.repo.listIdpSources();
        const latestCfg = await services.repo.getIdpConfig();
        const enabledCount = resolveEnabledSsoLoginProviders(
          latestCfg,
          latestSources,
          services.config,
        ).length;
        if (enabledCount !== 1) {
          await services.repo.upsertIdpConfig({ autoRedirectSso: false });
        }
      }
      await recordAdminAudit(services, req, {
        action: 'idp.source_update',
        targetType: 'idp_source',
        targetId: updated.sourceId,
        summary: `Updated identity source '${updated.name}' (provider=${updated.provider}, roleMode=${updated.roleManagementMode ?? 'platform_managed'}, enabled=${updated.enabled}, primary=${updated.isPrimary}, priority=${updated.priority})`,
        before: {
          name: existing.name,
          provider: existing.provider,
          enabled: existing.enabled,
          isPrimary: existing.isPrimary,
          priority: existing.priority,
          allowedDomains: existing.allowedDomains,
          autoOffboardEnabled: existing.autoOffboardEnabled,
          unmappedUserPolicy: existing.unmappedUserPolicy,
          roleManagementMode: existing.roleManagementMode ?? 'platform_managed',
          clientSecretRef: existing.clientSecretRef ?? null,
          scimEnabled: Boolean(existing.scimEnabled),
        },
        after: {
          name: updated.name,
          provider: updated.provider,
          enabled: updated.enabled,
          isPrimary: updated.isPrimary,
          priority: updated.priority,
          allowedDomains: updated.allowedDomains,
          autoOffboardEnabled: updated.autoOffboardEnabled,
          unmappedUserPolicy: updated.unmappedUserPolicy,
          roleManagementMode: updated.roleManagementMode ?? 'platform_managed',
          clientSecretRef: updated.clientSecretRef ?? null,
          scimEnabled: Boolean(updated.scimEnabled),
        },
      });
      return updated;
    },
  );

  // Rotate / Generate Per-Source SCIM 2.0 Bearer Token (org_admin only; raw token returned ONCE)
  app.post<{ Params: { sourceId: string } }>(
    '/api/v1/identity/sources/:sourceId/scim-token',
    async (req, reply) => {
      const authUser = getAuthenticatedUser(req);
      if (authUser && authUser.role !== 'org_admin') {
        return reply.code(403).send({
          error: 'Only organization administrators can generate or rotate SCIM 2.0 bearer tokens',
          code: 'FORBIDDEN_ROLE',
        });
      }

      const source = await services.repo.getIdpSource(req.params.sourceId);
      if (!source) {
        return reply.code(404).send({
          error: `Identity provider source '${req.params.sourceId}' not found`,
          code: 'NOT_FOUND',
        });
      }

      const rawToken = `scim_agy_${crypto.randomBytes(32).toString('hex')}`;
      const tokenHash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
      const rotatedAt = new Date().toISOString();

      const updated = await services.repo.setIdpSourceScimTokenHash(source.sourceId, tokenHash);
      if (!updated) {
        return reply.code(404).send({
          error: `Identity provider source '${req.params.sourceId}' not found`,
          code: 'NOT_FOUND',
        });
      }

      const tokenPrefix = `${rawToken.slice(0, 15)}...`;
      await recordAdminAudit(services, req, {
        action: 'idp.scim_token_rotated',
        targetType: 'idp_source',
        targetId: source.sourceId,
        summary: `Rotated SCIM 2.0 bearer token for identity source '${source.name}' (${tokenPrefix})`,
        before: {
          scimEnabled: Boolean(source.scimEnabled),
          scimTokenConfigured: Boolean(source.scimTokenConfigured),
        },
        after: {
          sourceId: source.sourceId,
          scimEnabled: Boolean(updated.scimEnabled),
          scimTokenConfigured: true,
          tokenPrefix,
          rotatedAt,
        },
      });

      const opsSettings = await services.repo.getOpsSettings();
      reply.header('Cache-Control', 'no-store');
      return reply.code(201).send({
        sourceId: source.sourceId,
        scimToken: rawToken,
        token: rawToken,
        tokenPrefix,
        scimEnabled: Boolean(updated.scimEnabled),
        scimBaseUrl: resolveScimBaseUrl(opsSettings, services.config),
        rotatedAt,
      });
    },
  );

  app.delete<{ Params: { sourceId: string } }>(
    '/api/v1/identity/sources/:sourceId',
    async (req, reply) => {
      const auth = enforceIdentityOrgAdmin(req, reply, 'delete identity provider sources');
      if (!auth.allowed) return;
      const existing = await services.repo.getIdpSource(req.params.sourceId);
      if (!existing) {
        return reply.code(404).send({
          error: `Identity provider source '${req.params.sourceId}' not found`,
          code: 'NOT_FOUND',
        });
      }

      const [allSources, currentIdpConfig] = await Promise.all([
        services.repo.listIdpSources(),
        services.repo.getIdpConfig(),
      ]);
      const localAuthEnabledNow = isLocalAuthEnabledForDeployment(
        services.config,
        currentIdpConfig,
      );
      if (
        !localAuthEnabledNow &&
        existing.enabled &&
        isExternalIdpProvider(existing.provider) &&
        !(allSources.length <= 1 && services.config.authMode === 'gcp_identity' && !currentIdpConfig.bootstrapAdminRetired)
      ) {
        const remainingExternalActive = allSources.filter(
          (s) =>
            s.sourceId !== existing.sourceId &&
            s.enabled &&
            isExternalIdpProvider(s.provider) &&
            (isExternalIdpSourceConfigured(s) ||
              resolveEnabledSsoLoginProviders(currentIdpConfig, [s], services.config).length > 0),
        );
        if (remainingExternalActive.length === 0) {
          return reply.code(409).send({
            error:
              'Cannot delete the last enabled external SSO provider while platform sign-in is disabled. Re-enable platform sign-in or connect another external SSO provider first.',
            code: 'LAST_ACTIVE_IDP_REQUIRED',
          });
        }
      }

      if (allSources.length <= 1) {
        return reply.code(409).send({
          error: 'Cannot delete the final remaining identity provider source.',
          code: 'LAST_IDP_SOURCE_PROTECTED',
        });
      }

      let deleted = false;
      try {
        deleted = await services.repo.deleteIdpSource(req.params.sourceId);
      } catch (err) {
        if ((err as { code?: unknown })?.code === 'CANNOT_DELETE_LAST_IDP_SOURCE') {
          return reply.code(409).send({
            error: 'Cannot delete the final remaining identity provider source.',
            code: 'LAST_IDP_SOURCE_PROTECTED',
          });
        }
        throw err;
      }

      if (!deleted) {
        return reply.code(404).send({ error: 'Identity provider source not found', code: 'NOT_FOUND' });
      }
      if (currentIdpConfig.autoRedirectSso) {
        const [latestCfg, latestSources] = await Promise.all([
          services.repo.getIdpConfig(),
          services.repo.listIdpSources(),
        ]);
        const enabledExternalCount = latestSources.filter(
          (s) => s.enabled && isExternalIdpProvider(s.provider),
        ).length;
        const enabledSsoCount = resolveEnabledSsoLoginProviders(
          latestCfg,
          latestSources,
          services.config,
        ).length;
        if (enabledExternalCount !== 1 || enabledSsoCount !== 1) {
          await services.repo.upsertIdpConfig({ autoRedirectSso: false });
        }
      }
      await recordAdminAudit(services, req, {
        action: 'idp.source_delete',
        targetType: 'idp_source',
        targetId: req.params.sourceId,
        summary: `Deleted identity source '${existing.name}' (${existing.provider})`,
        before: {
          sourceId: existing.sourceId,
          name: existing.name,
          provider: existing.provider,
          isPrimary: existing.isPrimary,
          priority: existing.priority,
        },
      });
      return { deleted: true, sourceId: req.params.sourceId };
    },
  );

  app.get<{ Params: { sourceId: string } }>(
    '/api/v1/identity/sources/:sourceId/discover-groups',
    async (req, reply) => {
      const auth = enforceIdentityOrgAdmin(req, reply, 'discover identity provider groups');
      if (!auth.allowed) return;
      const source = await services.repo.getIdpSource(req.params.sourceId);
      if (!source) {
        return reply.code(404).send({
          error: `Identity provider source '${req.params.sourceId}' not found`,
          code: 'NOT_FOUND',
        });
      }
      const baseConfig = await services.repo.getIdpConfig();
      const sourceConfig: IdpDirectoryConfig = {
        ...idpSourceToConfig(source, baseConfig),
        clientSecretRef: source.clientSecretRef ?? null,
      };
      const result = await services.idpDirectorySync.discoverGroups(sourceConfig);
      return {
        sourceId: source.sourceId,
        sourceName: source.name,
        provider: source.provider,
        syncMode: result.syncMode,
        groups: result.groups,
        warning: result.warning,
        actionRequired: result.actionRequired,
        controlPlaneServiceAccountEmail: result.serviceAccountEmail,
      };
    },
  );

  app.post<{ Params: { sourceId: string } }>(
    '/api/v1/identity/sources/:sourceId/sync',
    async (req, reply) => {
      const auth = enforceIdentityOrgAdmin(req, reply, 'run identity provider directory sync');
      if (!auth.allowed) return;
      const source = await services.repo.getIdpSource(req.params.sourceId);
      if (!source) {
        return reply.code(404).send({
          error: `Identity provider source '${req.params.sourceId}' not found`,
          code: 'NOT_FOUND',
        });
      }

      const q = (req.query ?? {}) as Record<string, unknown>;
      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      const parsedBody = parseOrReply(IdpSyncCandidateBodySchema, rawBody, reply);
      if (!parsedBody) return;

      const dryRun =
        q.dryRun !== undefined
          ? String(q.dryRun).toLowerCase() === 'true'
          : parsedBody.dryRun === true;
      const forceOffboard =
        q.forceOffboard !== undefined
          ? String(q.forceOffboard).toLowerCase() === 'true'
          : parsedBody.forceOffboard === true;

      const allSources = await services.repo.listIdpSources();
      services.idpDirectorySync.registerSourceSecretRefs(allSources);

      const result = await services.idpAdapter.runDirectorySync(
        services.repo,
        services.litellmClient,
        services.budgetEngine,
        services.config,
        services.idpDirectorySync,
        {
          dryRun,
          forceOffboard,
          sourceId: source.sourceId,
          candidateConfig: dryRun ? parsedBody.candidateConfig : undefined,
          candidateMappings: dryRun ? parsedBody.candidateMappings : undefined,
        },
      );

      if (!dryRun) {
        await recordAdminAudit(services, req, {
          action: 'idp.sync',
          targetType: 'idp_source',
          targetId: source.sourceId,
          summary: `Directory sync for '${source.name}' (${result.syncMode}): created=${result.usersCreated}, updated=${result.usersUpdated}, offboarded=${result.usersOffboarded}, linked=${result.identitiesLinked ?? 0}, keysRevoked=${result.keysRevoked}`,
          after: {
            sourceId: source.sourceId,
            provider: result.provider,
            groupsDiscovered: result.groupsDiscovered,
            usersCreated: result.usersCreated,
            usersUpdated: result.usersUpdated,
            usersOffboarded: result.usersOffboarded,
            identitiesLinked: result.identitiesLinked ?? 0,
            secondaryIdentitiesUnlinked: result.secondaryIdentitiesUnlinked ?? 0,
            conflictsFlagged: result.conflictsFlagged ?? 0,
            keysRevoked: result.keysRevoked,
            truncated: result.truncated ?? false,
            offboardSkippedReason: result.offboardSkippedReason ?? null,
          },
        });
      }
      return result;
    },
  );

  // IdP Configuration (Entra ID / GCP Cloud Identity — org_admin only)
  app.get('/api/v1/identity/config', async (req, reply) => {
    const auth = enforceIdentityOrgAdmin(req, reply, 'view identity provider configuration');
    if (!auth.allowed) return;
    const [idpConfig, sources] = await Promise.all([
      services.repo.getIdpConfig(),
      services.repo.listIdpSources(),
    ]);
    return {
      ...idpConfig,
      lastSyncFailedAt: idpConfig.lastSyncFailedAt ?? null,
      lastSyncError: idpConfig.lastSyncError ?? null,
      supportsAutoOffboarding: providerSupportsAutoOffboarding(idpConfig, sources),
    };
  });

  app.put('/api/v1/identity/config', async (req, reply) => {
    const auth = enforceIdentityOrgAdmin(req, reply, 'update identity provider configuration');
    if (!auth.allowed) return;
    const input = parseOrReply(UpdateIdpConfigInputSchema, req.body, reply);
    if (!input) return;
    const before = await services.repo.getIdpConfig();

    const wantsDisableLocalAuth =
      (input.bootstrapAdminRetired === true || input.localAuthEnabled === false) &&
      !before.bootstrapAdminRetired;
    const wantsEnableLocalAuth =
      (input.bootstrapAdminRetired === false || input.localAuthEnabled === true) &&
      before.bootstrapAdminRetired;

    if (wantsEnableLocalAuth && services.config.authMode === 'gcp_identity') {
      return reply.code(409).send({
        error: 'Local password sign-in cannot be enabled while Google Cloud IAP authentication is enforced.',
        code: 'IAP_ENFORCED',
      });
    }

    // Strict Anti-Lockout Guard (shared with PUT /api/v1/identity/auth-posture):
    // Evaluates readiness against the POST-PATCH candidate config & sources so simultaneous
    // routing/certificate changes + disabling Platform Auth cannot bypass SSO verification,
    // and deconfiguring the last active external IdP while already in IdP-Only is blocked.
    const safetyCheck = await validateIdpConfigPostureSafety(services, req, before, input);
    if (!safetyCheck.ok) {
      return reply.code(safetyCheck.statusCode).send({
        error: safetyCheck.error,
        code: safetyCheck.code,
        ...(safetyCheck.blockers ? { blockers: safetyCheck.blockers } : {}),
      });
    }

    let revokedLocalSessionsCount = 0;
    let revokedLocalDevicesCount = 0;
    if (wantsDisableLocalAuth) {
      revokedLocalSessionsCount = await services.repo.bumpSessionVersionForUnlinkedLocalUsers();
      const revokedDevices = await services.repo.revokeEnrolledDevicesForUnlinkedLocalUsers(
        'idp_only_cutover',
      );
      revokedLocalDevicesCount = revokedDevices.length;
      for (const dev of revokedDevices) {
        await services.budgetEngine.revokeDeviceInRedis(dev.deviceId);
      }
    }

    if (input.autoRedirectSso === true) {
      const readiness = safetyCheck.readinessAfterPatch;
      const nextLocalAuthEnabled = wantsDisableLocalAuth
        ? false
        : wantsEnableLocalAuth
          ? true
          : readiness.localAuthEnabled;
      if (nextLocalAuthEnabled || readiness.enabledExternalSourceCount !== 1) {
        return reply.code(400).send({
          error:
            'Automatic SSO redirect requires SSO-only mode (platform sign-in disabled) with exactly one enabled external SSO provider.',
          code: 'AUTO_REDIRECT_REQUIRES_SINGLE_IDP',
        });
      }
    }

    const normalizedPatch = {
      ...input,
      ...(wantsDisableLocalAuth
        ? {
            bootstrapAdminRetired: true,
            localAuthEnabled: false,
            allowLocalSelfRegistration: false,
          }
        : {}),
      ...(wantsEnableLocalAuth
        ? {
            bootstrapAdminRetired: false,
            localAuthEnabled: true,
            autoRedirectSso: false,
          }
        : {}),
    };

    const updated = await services.repo.upsertIdpConfig(normalizedPatch);
    if (input.roleManagementMode !== undefined) {
      await markExplicitRoleManagementMode(services.repo, input.roleManagementMode);
    }
    await recordAdminAudit(services, req, {
      action: 'idp.config_update',
      targetType: 'idp_config',
      targetId: updated.activeProvider,
      summary: `Updated IdP configuration (provider=${updated.activeProvider}, roleMode=${updated.roleManagementMode ?? 'platform_managed'}, autoOffboard=${updated.autoOffboardEnabled}, localAuthEnabled=${!updated.bootstrapAdminRetired})`,
      before: {
        activeProvider: before.activeProvider,
        gcpDomain: before.gcpDomain,
        gcpCustomerId: before.gcpCustomerId,
        autoOffboardEnabled: before.autoOffboardEnabled,
        unmappedUserPolicy: before.unmappedUserPolicy,
        roleManagementMode: before.roleManagementMode ?? 'platform_managed',
        bootstrapAdminRetired: before.bootstrapAdminRetired,
      },
      after: {
        activeProvider: updated.activeProvider,
        gcpDomain: updated.gcpDomain,
        gcpCustomerId: updated.gcpCustomerId,
        autoOffboardEnabled: updated.autoOffboardEnabled,
        unmappedUserPolicy: updated.unmappedUserPolicy,
        roleManagementMode: updated.roleManagementMode ?? 'platform_managed',
        bootstrapAdminRetired: updated.bootstrapAdminRetired,
        ...(revokedLocalSessionsCount > 0 ? { revokedLocalSessionsCount } : {}),
        ...(revokedLocalDevicesCount > 0 ? { revokedLocalDevicesCount } : {}),
      },
    });
    return updated;
  });

  // Canonical 6-role RBAC Capability Matrix, Segregation of Duties & Live Scoped Counts
  app.get('/api/v1/roles/matrix', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    const allowedRoles: UserRole[] = [
      'org_admin',
      'bu_admin',
      'team_manager',
      'finops_viewer',
      'security_auditor',
    ];
    if (authUser && !allowedRoles.includes(authUser.role)) {
      return reply.code(403).send({
        error: 'Your role does not have permission to view the roles and permissions matrix.',
        code: 'FORBIDDEN_ROLE',
      });
    }

    const [idpConfig, idpSources, mappings, activeUsers, bus, teams] = await Promise.all([
      services.repo.getIdpConfig(),
      services.repo.listIdpSources(),
      services.repo.listIdpGroupMappings(),
      services.repo.listUsers({ status: 'active' }),
      services.repo.listBusinessUnits(),
      services.repo.listTeams(),
    ]);

    const currentUserRole: UserRole = authUser?.role ?? 'org_admin';
    let scopedActiveUsers = activeUsers;
    let scopeLabel = 'Full organization';
    if (authUser?.role === 'bu_admin') {
      scopedActiveUsers = activeUsers.filter((u) => u.buId === authUser.buId);
      const buName = bus.find((b) => b.buId === authUser.buId)?.name ?? authUser.buId;
      scopeLabel = `Business unit: ${buName}`;
    } else if (authUser?.role === 'team_manager') {
      scopedActiveUsers = activeUsers.filter((u) => u.teamId === authUser.teamId);
      const teamName = teams.find((t) => t.teamId === authUser.teamId)?.name ?? authUser.teamId;
      scopeLabel = `Team: ${teamName}`;
    }

    const hasEnabledExternalSource =
      idpSources.some((s) => s.enabled && !isStandaloneIdpProvider(s.provider)) ||
      (idpSources.length === 0 && !isStandaloneIdpProvider(idpConfig.activeProvider));

    const authPosture: AuthPosture =
      idpConfig.bootstrapAdminRetired || services.config.authMode === 'gcp_identity'
        ? 'idp_enforced'
        : hasEnabledExternalSource
          ? 'hybrid'
          : 'standalone_local';

    const activeCountByRole = new Map<UserRole, number>();
    for (const u of scopedActiveUsers) {
      activeCountByRole.set(u.role, (activeCountByRole.get(u.role) ?? 0) + 1);
    }
    const mappedGroupCountByRole = new Map<UserRole, number>();
    for (const m of mappings) {
      mappedGroupCountByRole.set(
        m.assignedRole,
        (mappedGroupCountByRole.get(m.assignedRole) ?? 0) + 1,
      );
    }

    const primarySource = idpSources.find((s) => s.isPrimary) ?? idpSources[0] ?? null;
    const syncIntervalMinutes = Math.max(
      1,
      Math.min(
        1440,
        Math.round(primarySource?.syncIntervalMinutes || idpConfig.syncIntervalMinutes || 15),
      ),
    );

    const response: RolesMatrixResponse & { supportsAutoOffboarding: boolean } = {
      authPosture,
      roleManagementMode:
        primarySource?.roleManagementMode ?? idpConfig.roleManagementMode ?? 'platform_managed',
      activeProvider: idpConfig.activeProvider,
      autoOffboardEnabled:
        primarySource?.autoOffboardEnabled ?? idpConfig.autoOffboardEnabled,
      supportsAutoOffboarding: providerSupportsAutoOffboarding(idpConfig, idpSources),
      syncIntervalMinutes,
      currentUserRole,
      scopeLabel,
      roles: ROLE_PERMISSIONS_MATRIX.map((entry) => ({
        ...entry,
        activeUserCount: activeCountByRole.get(entry.role) ?? 0,
        mappedGroupCount: mappedGroupCountByRole.get(entry.role) ?? 0,
      })),
      segregationOfDuties: SEGREGATION_OF_DUTIES_RULES,
    };
    return response;
  });

  // Group -> BU / Team / Role Mapping CRUD (org_admin only)
  app.get('/api/v1/identity/mappings', async (req, reply) => {
    const auth = enforceIdentityOrgAdmin(req, reply, 'list identity group mappings');
    if (!auth.allowed) return;
    const mappings = await services.repo.listIdpGroupMappings();
    return { mappings };
  });

  app.post('/api/v1/identity/mappings', async (req, reply) => {
    const auth = enforceIdentityOrgAdmin(req, reply, 'create identity group mappings');
    if (!auth.allowed) return;
    const input = parseOrReply(CreateIdpGroupMappingInputSchema, req.body, reply);
    if (!input) return;

    const team = await services.repo.getTeam(input.teamId);
    if (!team) {
      return reply.code(404).send({ error: `Team '${input.teamId}' not found`, code: 'TEAM_NOT_FOUND' });
    }
    if (input.sourceId) {
      const source = await services.repo.getIdpSource(input.sourceId);
      if (!source) {
        return reply.code(404).send({
          error: `Identity provider source '${input.sourceId}' not found`,
          code: 'IDP_SOURCE_NOT_FOUND',
        });
      }
    }
    const created = await services.repo.createIdpGroupMapping({
      ...input,
      orgId: team.orgId,
      buId: team.buId,
    });
    await recordAdminAudit(services, req, {
      action: 'idp.mapping_create',
      targetType: 'idp_mapping',
      targetId: created.mappingId,
      summary: `Mapped IdP group '${created.idpGroupName}' -> team '${team.name}' (${created.assignedRole})`,
      after: created,
    });
    return reply.code(201).send(created);
  });

  app.patch<{ Params: { id: string } }>('/api/v1/identity/mappings/:id', async (req, reply) => {
    const auth = enforceIdentityOrgAdmin(req, reply, 'update identity group mappings');
    if (!auth.allowed) return;
    const input = parseOrReply(UpdateIdpGroupMappingInputSchema, req.body, reply);
    if (!input) return;

    const existing = await services.repo.getIdpGroupMapping(req.params.id);
    if (!existing) {
      return reply.code(404).send({ error: 'Group mapping not found', code: 'NOT_FOUND' });
    }

    const patch = { ...input };
    if (patch.sourceId) {
      const source = await services.repo.getIdpSource(patch.sourceId);
      if (!source) {
        return reply.code(404).send({
          error: `Identity provider source '${patch.sourceId}' not found`,
          code: 'IDP_SOURCE_NOT_FOUND',
        });
      }
    }
    if (patch.teamId) {
      const targetTeam = await services.repo.getTeam(patch.teamId);
      if (!targetTeam) {
        return reply.code(404).send({ error: `Team '${patch.teamId}' not found`, code: 'TEAM_NOT_FOUND' });
      }
      patch.buId = targetTeam.buId;
    } else if (patch.buId) {
      const targetBu = await services.repo.getBusinessUnit(patch.buId);
      if (!targetBu) {
        return reply.code(404).send({ error: `Business unit '${patch.buId}' not found`, code: 'BU_NOT_FOUND' });
      }
      const currentTeam = await services.repo.getTeam(existing.teamId);
      if (currentTeam && currentTeam.buId !== targetBu.buId) {
        return reply.code(400).send({
          error: 'Selected business unit does not match the target team. Update the team assignment as well.',
          code: 'BU_TEAM_MISMATCH',
        });
      }
    }

    const updated = await services.repo.updateIdpGroupMapping(req.params.id, patch);
    if (!updated) {
      return reply.code(404).send({ error: 'Group mapping not found', code: 'NOT_FOUND' });
    }
    await recordAdminAudit(services, req, {
      action: 'idp.mapping_update',
      targetType: 'idp_mapping',
      targetId: updated.mappingId,
      summary: `Updated IdP mapping '${updated.idpGroupName}' (${updated.assignedRole})`,
      before: existing,
      after: updated,
    });
    return updated;
  });

  app.delete<{ Params: { id: string } }>('/api/v1/identity/mappings/:id', async (req, reply) => {
    const auth = enforceIdentityOrgAdmin(req, reply, 'delete identity group mappings');
    if (!auth.allowed) return;
    const existing = await services.repo.getIdpGroupMapping(req.params.id);
    const deleted = await services.repo.deleteIdpGroupMapping(req.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'Group mapping not found', code: 'NOT_FOUND' });
    }
    await recordAdminAudit(services, req, {
      action: 'idp.mapping_delete',
      targetType: 'idp_mapping',
      targetId: req.params.id,
      summary: `Deleted IdP mapping '${existing?.idpGroupName ?? req.params.id}'`,
      before: existing,
    });
    return { deleted: true, mappingId: req.params.id };
  });

  // Discover live IdP groups (Google Cloud Identity Groups API / Microsoft Entra Graph API / Okta — org_admin only)
  app.get('/api/v1/identity/discover-groups', async (req, reply) => {
    const auth = enforceIdentityOrgAdmin(req, reply, 'discover identity provider groups');
    if (!auth.allowed) return;
    const [idpConfig, sources] = await Promise.all([
      services.repo.getIdpConfig(),
      services.repo.listIdpSources(),
    ]);
    services.idpDirectorySync.registerSourceSecretRefs(sources);
    const primarySource =
      sources.find((s) => s.isPrimary) ??
      sources.find((s) => s.enabled && s.provider === idpConfig.activeProvider) ??
      null;
    const effectiveConfig: IdpDirectoryConfig = {
      ...idpConfig,
      clientSecretRef: primarySource?.clientSecretRef ?? null,
    };
    const result = await services.idpDirectorySync.discoverGroups(effectiveConfig);
    return {
      provider: idpConfig.activeProvider,
      syncMode: result.syncMode,
      groups: result.groups,
      warning: result.warning,
      actionRequired: result.actionRequired,
      controlPlaneServiceAccountEmail: result.serviceAccountEmail,
    };
  });

  // Directory Sync (multi-source by default when sourceId & candidate overrides are omitted; supports ?dryRun=true)
  app.post('/api/v1/identity/sync', async (req, reply) => {
    const auth = enforceIdentityOrgAdmin(req, reply, 'run identity directory sync', {
      allowDirectorySyncSa: true,
    });
    if (!auth.allowed) return;
    const q = (req.query ?? {}) as Record<string, unknown>;
    const rawBody =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    const parsedBody = parseOrReply(IdpSyncCandidateBodySchema, rawBody, reply);
    if (!parsedBody) return;

    const dryRun =
      q.dryRun !== undefined
        ? String(q.dryRun).toLowerCase() === 'true'
        : parsedBody.dryRun === true;
    const forceOffboard =
      q.forceOffboard !== undefined
        ? String(q.forceOffboard).toLowerCase() === 'true'
        : parsedBody.forceOffboard === true;

    const querySourceId =
      typeof q.sourceId === 'string' && q.sourceId.trim().length > 0 ? q.sourceId.trim() : null;
    const sourceId = querySourceId ?? parsedBody.sourceId ?? null;

    if (sourceId) {
      const targetSource = await services.repo.getIdpSource(sourceId);
      if (!targetSource) {
        return reply.code(404).send({
          error: `Identity provider source '${sourceId}' not found`,
          code: 'IDP_SOURCE_NOT_FOUND',
        });
      }
    }

    const hasCandidateOverrides =
      dryRun &&
      (parsedBody.candidateConfig !== undefined || parsedBody.candidateMappings !== undefined);
    const rawAllSources = q.allSources ?? rawBody.allSources;
    const explicitAllSources =
      rawAllSources !== undefined ? String(rawAllSources).toLowerCase() === 'true' : undefined;
    const useAllSources =
      sourceId !== null || hasCandidateOverrides ? false : (explicitAllSources ?? true);

    const allSourcesForSecrets = await services.repo.listIdpSources();
    services.idpDirectorySync.registerSourceSecretRefs(allSourcesForSecrets);

    const result = useAllSources
      ? await services.idpAdapter.runMultiSourceDirectorySync(
          services.repo,
          services.litellmClient,
          services.budgetEngine,
          services.config,
          services.idpDirectorySync,
          { dryRun, forceOffboard },
        )
      : await services.idpAdapter.runDirectorySync(
          services.repo,
          services.litellmClient,
          services.budgetEngine,
          services.config,
          services.idpDirectorySync,
          {
            dryRun,
            forceOffboard,
            sourceId,
            candidateConfig: dryRun ? parsedBody.candidateConfig : undefined,
            candidateMappings: dryRun ? parsedBody.candidateMappings : undefined,
          },
        );

    if (!dryRun) {
      await recordAdminAudit(services, req, {
        action: 'idp.sync',
        targetType: sourceId ? 'idp_source' : 'idp',
        targetId: sourceId ?? result.provider,
        summary: `Directory sync (${result.syncMode}): created=${result.usersCreated}, updated=${result.usersUpdated}, offboarded=${result.usersOffboarded}, linked=${result.identitiesLinked ?? 0}, keysRevoked=${result.keysRevoked}`,
        after: {
          sourceId: sourceId ?? null,
          allSources: useAllSources,
          groupsDiscovered: result.groupsDiscovered,
          usersCreated: result.usersCreated,
          usersUpdated: result.usersUpdated,
          usersOffboarded: result.usersOffboarded,
          identitiesLinked: result.identitiesLinked ?? 0,
          secondaryIdentitiesUnlinked: result.secondaryIdentitiesUnlinked ?? 0,
          conflictsFlagged: result.conflictsFlagged ?? 0,
          keysRevoked: result.keysRevoked,
          truncated: result.truncated ?? false,
          offboardSkippedReason: result.offboardSkippedReason ?? null,
        },
      });
    }
    return result;
  });

  // Multi-IdP User Identity Management (org_admin or strictly BU-scoped bu_admin)
  app.get<{ Params: { userId: string } }>(
    '/api/v1/identity/users/:userId/identities',
    async (req, reply) => {
      const authUser = getAuthenticatedUser(req);
      if (authUser && authUser.role !== 'org_admin' && authUser.role !== 'bu_admin') {
        return reply.code(403).send({
          error: 'Only organization or business unit administrators can inspect user identities',
          code: 'FORBIDDEN_ROLE',
        });
      }

      const user = await services.repo.getUser(req.params.userId);
      if (authUser?.role === 'bu_admin') {
        if (!user || user.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'User not found or outside your business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (isOrgWideRole(user.role)) {
          return reply.code(403).send({
            error: 'BU admins cannot inspect identities for org-wide accounts',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
      }
      if (!user) {
        return reply.code(404).send({ error: 'User not found', code: 'NOT_FOUND' });
      }

      const identities = await services.repo.listUserIdentities(user.userId);
      return {
        userId: user.userId,
        authoritativeSourceId: user.authoritativeSourceId ?? null,
        identityConflict: Boolean(user.identityConflict),
        identityConflictDetail: user.identityConflictDetail ?? null,
        identities,
      };
    },
  );

  app.post<{ Params: { userId: string; identityId: string } }>(
    '/api/v1/identity/users/:userId/unlink-identity/:identityId',
    async (req, reply) => {
      const auth = enforceIdentityOrgAdmin(req, reply, 'unlink user identities');
      if (!auth.allowed) return;
      const user = await services.repo.getUser(req.params.userId);
      if (!user) {
        return reply.code(404).send({ error: 'User not found', code: 'NOT_FOUND' });
      }

      const identities = await services.repo.listUserIdentities(user.userId);
      const target = identities.find((id) => id.identityId === req.params.identityId);
      if (!target) {
        return reply.code(404).send({ error: 'User identity link not found', code: 'NOT_FOUND' });
      }

      const activeIdentities = identities.filter((id) => id.status === 'active');
      if (target.status === 'active' && activeIdentities.length <= 1) {
        return reply.code(409).send({
          error: "Cannot unlink the user's only active external identity.",
          code: 'LAST_IDENTITY_PROTECTED',
        });
      }

      const unlinked = await services.repo.updateUserIdentityStatus(target.identityId, {
        status: 'unlinked',
        isAuthoritative: false,
      });

      const remainingActive = activeIdentities.filter((id) => id.identityId !== target.identityId);
      const removedAuthoritative =
        target.isAuthoritative ||
        (Boolean(target.sourceId) &&
          user.authoritativeSourceId === target.sourceId &&
          !remainingActive.some((id) => id.sourceId === target.sourceId));

      if (removedAuthoritative && remainingActive.length > 0) {
        const allSources = await services.repo.listIdpSources();
        const sourceById = new Map<string, IdpSourceConfig>(
          allSources.map((s) => [s.sourceId, s]),
        );
        const sortedRemaining = [...remainingActive].sort((a, b) => {
          const srcA = a.sourceId ? sourceById.get(a.sourceId) : undefined;
          const srcB = b.sourceId ? sourceById.get(b.sourceId) : undefined;
          const prioA = srcA?.priority ?? Number.MAX_SAFE_INTEGER;
          const prioB = srcB?.priority ?? Number.MAX_SAFE_INTEGER;
          if (prioA !== prioB) return prioA - prioB;
          if ((srcA?.isPrimary ? 1 : 0) !== (srcB?.isPrimary ? 1 : 0)) {
            return (srcB?.isPrimary ? 1 : 0) - (srcA?.isPrimary ? 1 : 0);
          }
          return a.createdAt.localeCompare(b.createdAt);
        });
        const winner = sortedRemaining[0];
        if (winner) {
          await services.repo.updateUserIdentityStatus(winner.identityId, {
            isAuthoritative: true,
          });
          const nextAuthoritativeSourceId =
            winner.sourceId ??
            allSources.find((s) => s.enabled && s.provider === winner.idpProvider)?.sourceId ??
            null;
          await services.repo.updateUser(user.userId, {
            authoritativeSourceId: nextAuthoritativeSourceId,
          });
        }
      }

      const refreshedUser = (await services.repo.getUser(user.userId)) ?? user;
      await services.budgetEngine.syncUserIdentityToRedis(refreshedUser);
      const updatedIdentities = await services.repo.listUserIdentities(user.userId);

      await recordAdminAudit(services, req, {
        action: 'user.identity_unlink',
        targetType: 'user',
        targetId: user.userId,
        summary: `Unlinked ${target.idpProvider} identity '${target.externalEmail}' from '${user.email}'`,
        before: {
          identityId: target.identityId,
          sourceId: target.sourceId,
          idpProvider: target.idpProvider,
          status: target.status,
          authoritativeSourceId: user.authoritativeSourceId ?? null,
        },
        after: {
          identityId: target.identityId,
          status: unlinked?.status ?? 'unlinked',
          authoritativeSourceId: refreshedUser.authoritativeSourceId ?? null,
        },
      });

      return {
        unlinked: true,
        identityId: target.identityId,
        userId: refreshedUser.userId,
        unlinkedIdentityId: target.identityId,
        authoritativeSourceId: refreshedUser.authoritativeSourceId ?? null,
        identityConflict: Boolean(refreshedUser.identityConflict),
        identityConflictDetail: refreshedUser.identityConflictDetail ?? null,
        identities: updatedIdentities,
      };
    },
  );

  app.post<{ Params: { userId: string } }>(
    '/api/v1/identity/users/:userId/resolve-conflict',
    async (req, reply) => {
      const auth = enforceIdentityOrgAdmin(req, reply, 'resolve user identity conflicts');
      if (!auth.allowed) return;
      const input = parseOrReply(ResolveIdentityConflictInputSchema, req.body ?? {}, reply);
      if (!input) return;

      const user = await services.repo.getUser(req.params.userId);
      if (!user) {
        return reply.code(404).send({ error: 'User not found', code: 'NOT_FOUND' });
      }

      const targetSource = await services.repo.getIdpSource(input.authoritativeSourceId);
      if (!targetSource) {
        return reply.code(404).send({
          error: `Identity provider source '${input.authoritativeSourceId}' not found`,
          code: 'IDP_SOURCE_NOT_FOUND',
        });
      }

      let nextTeamId = user.teamId;
      let nextBuId = user.buId;
      if (input.teamIdOverride) {
        const targetTeam = await services.repo.getTeam(input.teamIdOverride);
        if (!targetTeam) {
          return reply.code(404).send({
            error: `Team '${input.teamIdOverride}' not found`,
            code: 'TEAM_NOT_FOUND',
          });
        }
        nextTeamId = targetTeam.teamId;
        nextBuId = targetTeam.buId;
      }

      const nextRole = input.roleOverride ?? user.role;
      if (await wouldLeaveZeroActiveOrgAdmins(services, user.userId, nextRole, user.status)) {
        return reply.code(409).send({
          error: 'Cannot demote the last active organization administrator.',
          code: 'LAST_ORG_ADMIN_PROTECTED',
        });
      }

      const identities = await services.repo.listUserIdentities(user.userId);
      const matchingIdentity =
        identities.find(
          (id) => id.sourceId === targetSource.sourceId && id.status === 'active',
        ) ??
        identities.find((id) => id.sourceId === targetSource.sourceId) ??
        identities.find(
          (id) =>
            id.sourceId === null &&
            id.idpProvider === targetSource.provider &&
            id.status === 'active',
        ) ??
        null;
      if (matchingIdentity) {
        await services.repo.updateUserIdentityStatus(matchingIdentity.identityId, {
          isAuthoritative: true,
        });
      }

      const updatedUser =
        (await services.repo.updateUser(user.userId, {
          authoritativeSourceId: targetSource.sourceId,
          role: nextRole,
          teamId: nextTeamId,
          buId: nextBuId,
          identityConflict: false,
          identityConflictDetail: null,
        })) ?? user;

      await services.budgetEngine.syncUserIdentityToRedis(updatedUser);
      const updatedIdentities = await services.repo.listUserIdentities(user.userId);

      await recordAdminAudit(services, req, {
        action: 'user.identity_conflict_resolve',
        targetType: 'user',
        targetId: user.userId,
        summary: `Resolved identity conflict for '${user.email}' (authoritativeSource='${targetSource.name}', role=${updatedUser.role}, teamId=${updatedUser.teamId})`,
        before: {
          authoritativeSourceId: user.authoritativeSourceId ?? null,
          role: user.role,
          teamId: user.teamId,
          buId: user.buId,
          identityConflict: Boolean(user.identityConflict),
          identityConflictDetail: user.identityConflictDetail ?? null,
        },
        after: {
          authoritativeSourceId: updatedUser.authoritativeSourceId ?? null,
          role: updatedUser.role,
          teamId: updatedUser.teamId,
          buId: updatedUser.buId,
          identityConflict: false,
          note: input.note ?? null,
        },
      });

      return {
        user: updatedUser,
        userId: updatedUser.userId,
        authoritativeSourceId: updatedUser.authoritativeSourceId ?? null,
        identityConflict: false,
        identityConflictDetail: null,
        identities: updatedIdentities,
      };
    },
  );

  // Instant User Offboard & Revoke All Virtual Keys
  app.post<{ Params: { userId: string } }>(
    '/api/v1/identity/users/:userId/revoke',
    async (req, reply) => {
      const authUser = getAuthenticatedUser(req);
      if (authUser && authUser.role !== 'org_admin' && authUser.role !== 'bu_admin') {
        return reply.code(403).send({
          error: 'Only organization or business unit administrators can offboard or revoke users',
          code: 'FORBIDDEN_ROLE',
        });
      }

      const input = parseOrReply(RevokeUserInputSchema, req.body ?? {}, reply);
      if (!input) return;

      const user = await services.repo.getUser(req.params.userId);
      if (authUser?.role === 'bu_admin') {
        if (!user || user.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'User not found or outside your business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (isOrgWideRole(user.role)) {
          return reply.code(403).send({
            error: 'BU admins cannot offboard or suspend org-wide accounts',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
        if (user.role === 'bu_admin' && !isSameActorOrOwner(req, authUser, user.userId)) {
          return reply.code(403).send({
            error: 'BU admins cannot offboard or suspend peer BU administrators',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
      }
      if (!user) {
        return reply.code(404).send({ error: 'User not found', code: 'NOT_FOUND' });
      }

      if (authUser && isSameActorOrOwner(req, authUser, user.userId)) {
        return reply.code(409).send({
          error: 'Administrators cannot revoke or offboard their own account.',
          code: 'SELF_OFFBOARD_FORBIDDEN',
        });
      }

      const nextStatus = input.offboard ? 'offboarded' : 'suspended';
      if (
        await wouldLeaveZeroActiveOrgAdmins(services, user.userId, user.role, nextStatus)
      ) {
        return reply.code(409).send({
          error:
            'Cannot suspend or offboard the last active organization administrator.',
          code: 'LAST_ORG_ADMIN_PROTECTED',
        });
      }

      const lifecycle = await offboardUserLifecycle({
        repo: services.repo,
        budgetEngine: services.budgetEngine,
        litellmClient: services.litellmClient,
        user,
        targetStatus: nextStatus,
        statusSource: 'admin',
        reason: input.reason,
        logger: req.log,
      });
      const partialFailure = lifecycle.litellmDeleteErrors.length > 0;

      await recordAdminAudit(services, req, {
        action: input.offboard ? 'user.offboard' : 'user.suspend',
        targetType: 'user',
        targetId: user.userId,
        buId: user.buId,
        summary: partialFailure
          ? `${input.offboard ? 'Offboarded' : 'Suspended'} '${user.email}' and revoked ${lifecycle.revokedKeysCount} ${lifecycle.revokedKeysCount === 1 ? 'key' : 'keys'}, ${lifecycle.revokedDevicesCount} ${lifecycle.revokedDevicesCount === 1 ? 'device' : 'devices'}, ${lifecycle.revokedAdminTokensCount} PAT(s), and canceled ${lifecycle.canceledTopupRequestsCount} pending top-up(s) (${input.reason}; partial failure during gateway key deletion)`
          : `${input.offboard ? 'Offboarded' : 'Suspended'} '${user.email}' and revoked ${lifecycle.revokedKeysCount} ${lifecycle.revokedKeysCount === 1 ? 'key' : 'keys'}, ${lifecycle.revokedDevicesCount} ${lifecycle.revokedDevicesCount === 1 ? 'device' : 'devices'}, ${lifecycle.revokedAdminTokensCount} PAT(s), and canceled ${lifecycle.canceledTopupRequestsCount} pending top-up(s) (${input.reason})`,
        before: { status: user.status, statusSource: user.statusSource ?? 'idp' },
        after: {
          status: lifecycle.user.status,
          statusSource: 'admin',
          offboardedAt: lifecycle.offboardedAt,
          revokedKeysCount: lifecycle.revokedKeysCount,
          revokedDevicesCount: lifecycle.revokedDevicesCount,
          revokedAdminTokensCount: lifecycle.revokedAdminTokensCount,
          canceledTopupRequestsCount: lifecycle.canceledTopupRequestsCount,
          reason: input.reason,
          ...(partialFailure
            ? {
                partialFailure: true,
                litellmDeleteError: lifecycle.litellmDeleteErrors.join('; '),
              }
            : {}),
        },
      });

      const response: RevokeUserResponse = {
        userId: user.userId,
        email: user.email,
        status: lifecycle.user.status,
        revokedKeysCount: lifecycle.revokedKeysCount,
        revokedDevicesCount: lifecycle.revokedDevicesCount,
        revokedAdminTokensCount: lifecycle.revokedAdminTokensCount,
        canceledTopupRequestsCount: lifecycle.canceledTopupRequestsCount,
        offboardedAt: lifecycle.offboardedAt,
        revokedAt: lifecycle.revokedAt,
        reason: input.reason,
      };
      return response;
    },
  );

  // Org-Wide Virtual Key Inventory (role-scoped, searchable, paginated for 1,000+ users)
  app.get('/api/v1/keys', async (req, reply) => {
    const query = parseOrReply(AdminKeysQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    const authUser = getAuthenticatedUser(req);

    const [keys, users, bus, teams] = await Promise.all([
      services.repo.listIssuedKeys({ activeOnly: false }),
      services.repo.listUsers(),
      services.repo.listBusinessUnits(),
      services.repo.listTeams(),
    ]);

    const userById = new Map(users.map((u) => [u.userId, u]));
    const buById = new Map(bus.map((b) => [b.buId, b]));
    const teamById = new Map(teams.map((t) => [t.teamId, t]));
    const nowMs = Date.now();

    const scopedRecords: AdminKeyRecord[] = [];
    for (const k of keys) {
      const owner = userById.get(k.userId);
      if (!owner) continue;
      if (authUser?.role === 'bu_admin' && owner.buId !== authUser.buId) continue;
      if (authUser?.role === 'team_manager' && owner.teamId !== authUser.teamId) continue;

      const expMs = Date.parse(k.expiresAt);
      const isRevoked = Boolean(k.revokedAt);
      const isExpired = !isRevoked && Number.isFinite(expMs) && expMs <= nowMs;
      const daysRemaining =
        !isRevoked && Number.isFinite(expMs)
          ? Math.max(0, Math.ceil((expMs - nowMs) / 86_400_000))
          : null;
      const status: AdminKeyRecord['status'] = isRevoked
        ? 'revoked'
        : isExpired
          ? 'expired'
          : daysRemaining !== null && daysRemaining <= 7
            ? 'expiring_soon'
            : 'active';

      scopedRecords.push({
        keyId: k.keyId,
        userId: k.userId,
        userEmail: owner.email,
        userDisplayName: owner.displayName,
        userStatus: owner.status,
        buId: owner.buId,
        buName: buById.get(owner.buId)?.name ?? owner.buId,
        teamId: owner.teamId,
        teamName: teamById.get(owner.teamId)?.name ?? owner.teamId,
        keyPrefix: k.keyPrefix,
        keyAlias: k.keyAlias,
        authPhase: k.authPhase,
        status,
        daysRemaining,
        expiresAt: k.expiresAt,
        createdAt: k.createdAt,
        revokedAt: k.revokedAt,
        revokedReason: k.revokedReason,
      });
    }

    const summary = {
      activeCount: scopedRecords.filter(
        (r) => r.status === 'active' || r.status === 'expiring_soon',
      ).length,
      expiringWithin7dCount: scopedRecords.filter((r) => r.status === 'expiring_soon').length,
      phase1ActiveCount: scopedRecords.filter(
        (r) =>
          (r.status === 'active' || r.status === 'expiring_soon') &&
          r.authPhase === 'phase1_portal',
      ).length,
      phase2ActiveCount: scopedRecords.filter(
        (r) =>
          (r.status === 'active' || r.status === 'expiring_soon') &&
          r.authPhase === 'phase2_broker',
      ).length,
      revokedCount: scopedRecords.filter((r) => r.status === 'revoked').length,
    };

    let filtered = scopedRecords;
    if (query.status === 'active') {
      filtered = filtered.filter((r) => r.status === 'active' || r.status === 'expiring_soon');
    } else if (query.status !== 'all') {
      filtered = filtered.filter((r) => r.status === query.status);
    }
    if (query.authPhase !== 'all') {
      filtered = filtered.filter((r) => r.authPhase === query.authPhase);
    }
    if (query.buId) {
      filtered = filtered.filter((r) => r.buId === query.buId);
    }
    if (query.teamId) {
      filtered = filtered.filter((r) => r.teamId === query.teamId);
    }
    if (query.search) {
      const q = query.search.toLowerCase();
      filtered = filtered.filter(
        (r) =>
          r.userEmail.toLowerCase().includes(q) ||
          r.userDisplayName.toLowerCase().includes(q) ||
          r.keyAlias.toLowerCase().includes(q) ||
          r.keyPrefix.toLowerCase().includes(q) ||
          r.teamName.toLowerCase().includes(q),
      );
    }

    filtered.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / query.pageSize));
    const page = Math.min(query.page, totalPages);
    const start = (page - 1) * query.pageSize;
    const items = filtered.slice(start, start + query.pageSize);

    const response: PaginatedKeysResponse = {
      generatedAt: new Date().toISOString(),
      items,
      total,
      page,
      pageSize: query.pageSize,
      totalPages,
      summary,
    };
    return response;
  });

  // Single-key administrative revocation (immediately deletes from LiteLLM + records admin audit)
  app.delete<{ Params: { keyId: string }; Querystring: { reason?: string } }>(
    '/api/v1/keys/:keyId',
    async (req, reply) => {
      const target = await services.repo.getIssuedKeyById(req.params.keyId);
      if (!target) {
        return reply.code(404).send({ error: 'Virtual key not found', code: 'NOT_FOUND' });
      }
      const owner = await services.repo.getUser(target.userId);
      const authUser = getAuthenticatedUser(req);
      if (authUser?.role === 'bu_admin') {
        if (!owner) {
          return reply.code(403).send({
            error: 'Cannot verify key ownership; only organization administrators may revoke orphaned keys',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (owner.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only revoke keys for users in their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (owner.role === 'org_admin') {
          return reply.code(403).send({
            error: 'BU admins cannot revoke keys belonging to an organization administrator',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
      }
      if (authUser?.role === 'team_manager') {
        if (!owner) {
          return reply.code(403).send({
            error: 'Cannot verify key ownership; only organization administrators may revoke orphaned keys',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
        if (owner.teamId !== authUser.teamId) {
          return reply.code(403).send({
            error: 'Team managers can only revoke keys for users in their own team',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
        if (owner.role === 'org_admin' || owner.role === 'bu_admin') {
          return reply.code(403).send({
            error: 'Team managers cannot revoke keys belonging to an administrator',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
      }

      const reason =
        (req.query?.reason ?? '').trim().slice(0, 200) || 'admin_single_key_revocation';
      const revokedAt = new Date().toISOString();
      const updated = await services.repo.revokeIssuedKey(target.keyId, reason, revokedAt);
      await services.litellmClient.deleteKey(target.litellmKeyHash);

      await recordAdminAudit(services, req, {
        action: 'key.revoke',
        targetType: 'issued_key',
        targetId: target.keyId,
        summary: `Revoked ${target.authPhase} key '${target.keyAlias}' (${target.keyPrefix}) for ${owner?.email ?? target.userId}`,
        before: { keyPrefix: target.keyPrefix, authPhase: target.authPhase, expiresAt: target.expiresAt },
        after: { revokedAt, reason },
      });

      return {
        revoked: true,
        keyId: target.keyId,
        revokedAt: updated?.revokedAt ?? revokedAt,
        reason,
      };
    },
  );
}
