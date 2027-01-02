import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  DEFAULT_DOWNGRADE_MAP,
  DeploymentProfileSchema,
  MODEL_LIMIT_BOUNDS,
  OnboardingCompleteInputSchema,
  OnboardingSaveBillingInputSchema,
  OnboardingSaveIdpInputSchema,
  OnboardingSaveRoleMappingsInputSchema,
  OnboardingSaveUsersInputSchema,
  OnboardingTestBillingInputSchema,
  OnboardingTestIdpInputSchema,
  ROLE_PERMISSIONS_MATRIX,
  SAFE_MODEL_ARMOR_RESOURCE_REGEX,
  TenantConfigImportInputSchema,
  hasModelRoutingChanges,
  type BudgetPolicy,
  type IdpConfig,
  type OnboardingHierarchySummary,
  type OnboardingStatusResponse,
  type OnboardingTestBillingResponse,
  type OnboardingTestIdpResponse,
  type OpsSettings,
  type Team,
  type TenantConfigExport,
  type TenantConfigImportResult,
  type User,
} from '@agy/shared';
import {
  isExternalIdpProvider,
  isStandaloneIdpProvider,
  resolveEffectiveExtensionPublisherId,
} from '../config.js';
import { resolveModelLimits } from '../db/repository.js';
import {
  decryptWebhookUrl,
  encryptWebhookUrl,
  isEncryptedWebhookUrl,
} from '../services/alertDispatcher.js';
import { runIdpLiveConnectionTest } from '../services/idpLiveTest.js';
import {
  assertSafeModelApiBaseWithDns,
  classifyModelBoundaries,
  resolveDeploymentGcpProjectId,
  validateAndNormalizeExtraHeaders,
} from '../services/modelOnboardingService.js';
import { markExplicitRoleManagementMode } from '../services/multiIdpUserResolver.js';
import {
  buildSessionCookieHeader,
  createSessionToken,
  hashPasswordAsync,
} from '../services/sessionAuth.js';
import { assertSafePublicHttpsUrlWithDns } from '../services/ssrfGuard.js';
import { compareSemver } from './broker.js';
import { resolveServedClientVersion } from './setup.js';
import { validateLocalPasswordStrength } from '../services/totp.js';
import {
  getAuthenticatedUser,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  type AppServices,
} from './context.js';
import { evaluateAuthPostureReadiness, validateIdpConfigPostureSafety } from './identity.js';
import {
  buildOpsCapabilities,
  buildOpsSettingsAuditDiff,
  isLocalAuthEnabledForDeployment,
} from './models.js';

/** Security-sensitive ops_settings fields ignored on import unless `applySecuritySettings=true`. */
const OPS_SECURITY_SETTING_FIELDS = [
  'modelArmorMode',
  'failClosedOnRedisError',
  'allowPrivateVpcEndpoints',
  'allowedPrivateEndpointHosts',
  'allowPhase1StaticKeys',
  'allowOrgAdminSelfApproval',
  'enforceAntigravityClientOnly',
  'zeroExposureBrokerEnabled',
  'allowPipeToShellInstallers',
] as const;

/** Security-sensitive idp_config fields ignored on import unless `applySecuritySettings=true`. */
const IDP_SECURITY_SETTING_FIELDS = [
  'localAuthEnabled',
  'bootstrapAdminRetired',
  'requireAdminMfa',
  'allowLocalSelfRegistration',
  'unmappedUserPolicy',
  'roleManagementMode',
  'samlAllowIdpInitiated',
] as const;

function sanitizeIdpAuditValue(key: string, value: unknown): unknown {
  if (typeof value !== 'string') return value;
  if (/(secret|token|password|apikey|api_key|certificate|cert|pem|private|webhook)/i.test(key)) {
    const trimmed = value.trim();
    if (!trimmed) return '';
    return '[REDACTED]';
  }
  return value;
}

function buildIdpConfigAuditDiff(
  before: IdpConfig,
  after: IdpConfig,
): { changedFields: string[]; before: Record<string, unknown>; after: Record<string, unknown> } {
  const beforeRec = before as unknown as Record<string, unknown>;
  const afterRec = after as unknown as Record<string, unknown>;
  const keys = Array.from(new Set([...Object.keys(beforeRec), ...Object.keys(afterRec)]))
    .filter((k) => k !== 'updatedAt' && k !== 'updatedBy')
    .sort();
  const changedFields: string[] = [];
  const beforeDiff: Record<string, unknown> = {};
  const afterDiff: Record<string, unknown> = {};
  for (const key of keys) {
    const prev = beforeRec[key] === undefined ? null : beforeRec[key];
    const next = afterRec[key] === undefined ? null : afterRec[key];
    if (JSON.stringify(prev) === JSON.stringify(next)) continue;
    changedFields.push(key);
    beforeDiff[key] = sanitizeIdpAuditValue(key, prev);
    afterDiff[key] = sanitizeIdpAuditValue(key, next);
  }
  return { changedFields, before: beforeDiff, after: afterDiff };
}

interface UnlinkedLocalRevocationPlan {
  revokedDevices: Array<{ deviceId: string; userId: string }>;
  revokedKeys: Array<{ keyId: string; keyHash: string; userId: string }>;
  revokedPatsCount: number;
  revokedEnrollmentsCount: number;
}

/**
 * Revokes DB-backed credentials (sessions, enrolled devices, Phase 1/2 virtual keys, admin PATs,
 * and pending enrollments) for all unlinked local users. Safe to call inside a transaction;
 * pair with `flushUnlinkedLocalRevocations` after commit for Redis and LiteLLM deletions.
 */
async function revokeUnlinkedLocalUserCredentialsDb(
  services: AppServices,
  reason: string,
): Promise<UnlinkedLocalRevocationPlan> {
  const revokedAt = new Date().toISOString();
  const unlinked = await services.repo.listUnlinkedLocalUsersAndDevices(10_000);
  const unlinkedIds = new Set(unlinked.unlinkedLocalUserIds);

  await services.repo.bumpSessionVersionForUnlinkedLocalUsers();
  const revokedDevices = await services.repo.revokeEnrolledDevicesForUnlinkedLocalUsers(
    reason,
    revokedAt,
  );

  let revokedPatsCount = 0;
  let revokedEnrollmentsCount = 0;
  for (const userId of unlinkedIds) {
    revokedPatsCount += await services.repo.revokeAllAdminApiTokensForUser(userId).catch(() => 0);
    const inv = await services.repo
      .invalidatePendingEnrollmentsForUser(userId)
      .catch(() => ({ enrollmentsInvalidated: 0, ssoCodesInvalidated: 0 }));
    revokedEnrollmentsCount += inv.enrollmentsInvalidated + inv.ssoCodesInvalidated;
  }

  const revokedKeys: Array<{ keyId: string; keyHash: string; userId: string }> = [];
  if (unlinkedIds.size > 0) {
    const activeKeys = await services.repo.listIssuedKeys({ activeOnly: true });
    for (const key of activeKeys) {
      if (!unlinkedIds.has(key.userId)) continue;
      if (key.authPhase !== 'phase1_portal' && key.authPhase !== 'phase2_broker') continue;
      const updated = await services.repo.revokeIssuedKey(key.keyId, reason, revokedAt);
      if (updated) {
        revokedKeys.push({
          keyId: key.keyId,
          keyHash: key.litellmKeyHash,
          userId: key.userId,
        });
      }
    }
  }

  return { revokedDevices, revokedKeys, revokedPatsCount, revokedEnrollmentsCount };
}

/**
 * Post-commit Redis & LiteLLM revocation flush with durable `revocation_outbox` fallback on error.
 */
async function flushUnlinkedLocalRevocations(
  services: AppServices,
  plan: UnlinkedLocalRevocationPlan,
  reason: string,
): Promise<void> {
  for (const dev of plan.revokedDevices) {
    try {
      if (services.budgetEngine.mode === 'redis' && !services.budgetEngine.redisConnected) {
        throw new Error('Redis is not connected');
      }
      await services.budgetEngine.revokeDeviceInRedis(dev.deviceId, undefined, {
        throwOnError: true,
      });
    } catch (err) {
      await services.repo
        .enqueueRevocationOutbox({
          kind: 'redis_revoke_device',
          targetId: dev.deviceId,
          payload: { deviceId: dev.deviceId, userId: dev.userId, reason },
          lastError: err instanceof Error ? err.message : String(err),
        })
        .catch(() => {});
    }
  }
  for (const key of plan.revokedKeys) {
    try {
      await services.litellmClient.deleteKey(key.keyHash);
    } catch (err) {
      await services.repo
        .enqueueRevocationOutbox({
          kind: 'litellm_delete_key',
          targetId: key.keyHash,
          payload: { keyId: key.keyId, keyHash: key.keyHash, userId: key.userId, reason },
          lastError: err instanceof Error ? err.message : String(err),
        })
        .catch(() => {});
    }
  }
  if (plan.revokedDevices.length > 0 || plan.revokedKeys.length > 0) {
    await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});
  }
}

const OnboardingSaveIdpExtendedSchema = OnboardingSaveIdpInputSchema.extend({
  deploymentProfile: DeploymentProfileSchema.optional(),
});

const OnboardingCompleteExtendedSchema = OnboardingCompleteInputSchema.extend({
  deploymentProfile: DeploymentProfileSchema.optional(),
  oidcScopes: z.string().trim().max(512).optional(),
  oidcAcrValues: z.string().trim().max(256).optional(),
  oidcCitizenIdClaim: z.string().trim().max(64).optional(),
});

function assertOrgAdmin(req: FastifyRequest, reply: FastifyReply): boolean {
  const authUser = getAuthenticatedUser(req);
  if (authUser && authUser.role !== 'org_admin') {
    reply.code(403).send({
      error: `Onboarding administration requires 'org_admin' role (current role: '${authUser.role}')`,
      code: 'FORBIDDEN_ROLE',
    });
    return false;
  }
  return true;
}

/** A file can hold many models, so the reason for a wrong limit starts with the ID of the model. */
function explainModelLimit({ path, message }: z.core.$ZodIssue, body: object): string | null {
  const [, section, index, field] = path;
  if (section !== 'models' || !(String(field) in MODEL_LIMIT_BOUNDS)) return null;
  const { config } = body as { config: { models: Array<{ modelId?: string }> } };
  const { modelId } = config.models[Number(index)];
  return modelId ? `${modelId}: ${message}` : message;
}

async function buildHierarchySummary(services: AppServices): Promise<OnboardingHierarchySummary> {
  const [orgs, bus, teams, users, policies] = await Promise.all([
    services.repo.listOrganizations(),
    services.repo.listBusinessUnits(),
    services.repo.listTeams(),
    services.repo.listUsers(),
    services.repo.listBudgetPolicies(),
  ]);

  const policyMap = new Map<string, BudgetPolicy>();
  for (const p of policies) {
    policyMap.set(`${p.scopeType}:${p.scopeId}`, p);
  }
  const buNameById = new Map(bus.map((b) => [b.buId, b.name]));
  const primaryOrg = orgs[0] ?? null;

  const activeUserCount = users.filter((u) => u.status === 'active').length;
  const offboardedUserCount = users.filter((u) => u.status === 'offboarded').length;

  return {
    organization: primaryOrg
      ? {
          orgId: primaryOrg.orgId,
          name: primaryOrg.name,
          costCenter: primaryOrg.costCenter,
          monthlyUsdLimit: policyMap.get(`org:${primaryOrg.orgId}`)?.monthlyUsdLimit ?? 0,
        }
      : null,
    businessUnits: bus.map((b) => ({
      buId: b.buId,
      name: b.name,
      costCenter: b.costCenter,
      monthlyUsdLimit: policyMap.get(`bu:${b.buId}`)?.monthlyUsdLimit ?? 0,
    })),
    teams: teams.map((t) => ({
      teamId: t.teamId,
      buId: t.buId,
      buName: buNameById.get(t.buId) ?? t.buId,
      name: t.name,
      managerEmail: t.managerEmail,
      monthlyUsdLimit: policyMap.get(`team:${t.teamId}`)?.monthlyUsdLimit ?? 0,
    })),
    userCount: users.length,
    activeUserCount,
    offboardedUserCount,
    // Keep status payload O(1) bounded for 1,000+ user orgs; Step 4 uses paginated GET /api/v1/users
    users: users.slice(0, 50),
  };
}

export function registerOnboardingRoutes(app: FastifyInstance, services: AppServices): void {
  // Status: non-admins receive minimal { completed }; org_admin receives full wizard state
  app.get('/api/v1/onboarding/status', async (req) => {
    const onboardingState = await services.repo.getOnboardingState();
    const authUser = getAuthenticatedUser(req);
    if (authUser && authUser.role !== 'org_admin') {
      const minimal: OnboardingStatusResponse = {
        completed: onboardingState.completed,
      };
      return minimal;
    }

    const [idpConfig, mappings, hierarchySummary, opsSettings, capabilities] = await Promise.all([
      services.repo.getIdpConfig(),
      services.repo.listIdpGroupMappings(),
      buildHierarchySummary(services),
      services.repo.getOpsSettings(),
      buildOpsCapabilities(services),
    ]);

    const response: OnboardingStatusResponse = {
      completed: onboardingState.completed,
      onboardingState,
      idpConfig,
      mappings,
      hierarchySummary,
      opsSettings,
      capabilities,
      rolePermissionsMatrix: ROLE_PERMISSIONS_MATRIX,
    };
    return response;
  });

  // Step 1 Test: Delegates to runIdpLiveConnectionTest for full live check breakdown (100% backward-compatible with OnboardingTestIdpResponse)
  app.post('/api/v1/onboarding/test-idp', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;
    const input = parseOrReply(OnboardingTestIdpInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const liveResult = await runIdpLiveConnectionTest(input, services, req);

    // Under AUTH_MODE='gcp_identity' (without OIDC_ENFORCE), Cloud Run IAP handles Google browser
    // authentication at the edge. If OIDC discovery returned a valid public HTTPS jwks_uri,
    // treat direct JWKS fetch errors as a non-blocking warning so onboarding remains backward-compatible.
    if (
      services.config.authMode === 'gcp_identity' &&
      !services.config.oidcEnforce &&
      liveResult.provider === 'gcp_cloud_identity' &&
      Boolean(liveResult.jwksUri) &&
      liveResult.overallStatus === 'failed'
    ) {
      const otherCriticalFails = liveResult.checks.filter(
        (c) => c.id !== 'jwks_keys' && c.severity === 'critical' && c.status === 'fail',
      );
      if (otherCriticalFails.length === 0) {
        const adjustedChecks = liveResult.checks.map((c) =>
          c.id === 'jwks_keys' && c.status === 'fail'
            ? {
                ...c,
                severity: 'warning' as const,
                status: 'warn' as const,
                detail: `${c.detail} (Non-blocking under AUTH_MODE='gcp_identity': Cloud Run IAP handles Google browser authentication at the edge.)`,
              }
            : c,
        );
        const response: OnboardingTestIdpResponse = {
          ...liveResult,
          ok: true,
          overallStatus: 'warning',
          canApply: true,
          message: `Verified live OIDC discovery (${liveResult.issuer ?? 'https://accounts.google.com'}) and Cloud Run IAP compatibility.`,
          checks: adjustedChecks,
        };
        return response;
      }
    }

    const response: OnboardingTestIdpResponse = liveResult;
    return response;
  });

  // Step 1 Save: Identity Provider configuration -> advances to Step 2 (Org, Teams & Billing)
  app.post('/api/v1/onboarding/idp', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;
    const input = parseOrReply(OnboardingSaveIdpExtendedSchema, req.body, reply);
    if (!input) return;

    const samlCert =
      input.samlCertificatePem !== undefined ? input.samlCertificatePem : input.samlCertPem;
    const idpPatch = {
      activeProvider: input.activeProvider,
      entraTenantId: input.entraTenantId,
      entraClientId: input.entraClientId,
      entraIssuerUrl: input.entraIssuerUrl,
      gcpClientId: input.gcpClientId,
      gcpDomain: input.gcpDomain,
      gcpCustomerId: input.gcpCustomerId,
      oidcIssuerUrl: input.oidcIssuerUrl,
      oidcClientId: input.oidcClientId,
      oidcGroupsClaim: input.oidcGroupsClaim,
      oidcScopes: input.oidcScopes,
      oidcAcrValues: input.oidcAcrValues,
      oidcCitizenIdClaim: input.oidcCitizenIdClaim,
      ...(input.samlEntityId !== undefined ? { samlEntityId: input.samlEntityId } : {}),
      ...(input.samlSsoUrl !== undefined ? { samlSsoUrl: input.samlSsoUrl } : {}),
      ...(samlCert !== undefined ? { samlCertificatePem: samlCert } : {}),
      ...(input.samlMetadataUrl !== undefined ? { samlMetadataUrl: input.samlMetadataUrl } : {}),
      ...(input.samlAllowIdpInitiated !== undefined
        ? { samlAllowIdpInitiated: input.samlAllowIdpInitiated }
        : {}),
      allowLocalSelfRegistration: input.allowLocalSelfRegistration,
      unmappedUserPolicy: input.unmappedUserPolicy,
      ...(input.roleManagementMode !== undefined
        ? { roleManagementMode: input.roleManagementMode }
        : {}),
      defaultTeamId: input.defaultTeamId,
      syncIntervalMinutes: input.syncIntervalMinutes,
      autoOffboardEnabled: input.autoOffboardEnabled,
    };

    const beforeIdpConfig = await services.repo.getIdpConfig();
    const safetyCheck = await validateIdpConfigPostureSafety(
      services,
      req,
      beforeIdpConfig,
      idpPatch,
    );
    if (!safetyCheck.ok) {
      return reply.code(safetyCheck.statusCode).send({
        error: safetyCheck.error,
        code: safetyCheck.code,
        ...(safetyCheck.blockers ? { blockers: safetyCheck.blockers } : {}),
      });
    }

    const idpConfig = await services.repo.upsertIdpConfig(idpPatch);
    if (input.roleManagementMode !== undefined) {
      await markExplicitRoleManagementMode(services.repo, input.roleManagementMode);
    }

    let opsSettings: OpsSettings | undefined;
    let beforeDeploymentProfile: OpsSettings['deploymentProfile'] | undefined;
    let beforeAllowPhase1StaticKeys: boolean | undefined;
    if (input.deploymentProfile !== undefined) {
      const beforeOps = await services.repo.getOpsSettings();
      beforeDeploymentProfile = beforeOps.deploymentProfile;
      beforeAllowPhase1StaticKeys = beforeOps.allowPhase1StaticKeys;
      opsSettings = await services.repo.upsertOpsSettings({
        deploymentProfile: input.deploymentProfile,
        ...(input.deploymentProfile === 'government_citizen'
          ? { allowPhase1StaticKeys: false }
          : {}),
        updatedBy: resolveActorEmail(req, 'onboarding-wizard'),
      });
      await services.budgetEngine.syncOpsSettingsToRedis(opsSettings);
    }

    const prev = await services.repo.getOnboardingState();
    const onboardingState = await services.repo.upsertOnboardingState({
      currentStep: Math.max(prev.currentStep, 2),
      stepsCompleted: { ...prev.stepsCompleted, '1': true },
    });

    await recordAdminAudit(services, req, {
      action: 'onboarding.idp_save',
      targetType: 'idp_config',
      targetId: idpConfig.activeProvider,
      summary: `Saved onboarding identity provider settings (provider=${idpConfig.activeProvider}, roleMode=${idpConfig.roleManagementMode ?? 'platform_managed'}, autoOffboard=${idpConfig.autoOffboardEnabled}, unmapped=${idpConfig.unmappedUserPolicy})`,
      before: {
        activeProvider: beforeIdpConfig.activeProvider,
        entraTenantId: beforeIdpConfig.entraTenantId,
        entraClientId: beforeIdpConfig.entraClientId,
        gcpDomain: beforeIdpConfig.gcpDomain,
        gcpCustomerId: beforeIdpConfig.gcpCustomerId,
        oidcIssuerUrl: beforeIdpConfig.oidcIssuerUrl,
        oidcClientId: beforeIdpConfig.oidcClientId,
        oidcGroupsClaim: beforeIdpConfig.oidcGroupsClaim,
        samlEntityId: beforeIdpConfig.samlEntityId ?? null,
        samlSsoUrl: beforeIdpConfig.samlSsoUrl ?? null,
        hasSamlCertificate: Boolean(
          beforeIdpConfig.samlCertificatePem ?? beforeIdpConfig.samlCertPem,
        ),
        allowLocalSelfRegistration: beforeIdpConfig.allowLocalSelfRegistration,
        unmappedUserPolicy: beforeIdpConfig.unmappedUserPolicy,
        roleManagementMode: beforeIdpConfig.roleManagementMode ?? 'platform_managed',
        defaultTeamId: beforeIdpConfig.defaultTeamId,
        syncIntervalMinutes: beforeIdpConfig.syncIntervalMinutes,
        autoOffboardEnabled: beforeIdpConfig.autoOffboardEnabled,
        ...(opsSettings
          ? {
              deploymentProfile: beforeDeploymentProfile ?? 'enterprise',
              allowPhase1StaticKeys: beforeAllowPhase1StaticKeys ?? false,
            }
          : {}),
      },
      after: {
        activeProvider: idpConfig.activeProvider,
        entraTenantId: idpConfig.entraTenantId,
        entraClientId: idpConfig.entraClientId,
        gcpDomain: idpConfig.gcpDomain,
        gcpCustomerId: idpConfig.gcpCustomerId,
        oidcIssuerUrl: idpConfig.oidcIssuerUrl,
        oidcClientId: idpConfig.oidcClientId,
        oidcGroupsClaim: idpConfig.oidcGroupsClaim,
        samlEntityId: idpConfig.samlEntityId ?? null,
        samlSsoUrl: idpConfig.samlSsoUrl ?? null,
        hasSamlCertificate: Boolean(idpConfig.samlCertificatePem ?? idpConfig.samlCertPem),
        allowLocalSelfRegistration: idpConfig.allowLocalSelfRegistration,
        unmappedUserPolicy: idpConfig.unmappedUserPolicy,
        roleManagementMode: idpConfig.roleManagementMode ?? 'platform_managed',
        defaultTeamId: idpConfig.defaultTeamId,
        syncIntervalMinutes: idpConfig.syncIntervalMinutes,
        autoOffboardEnabled: idpConfig.autoOffboardEnabled,
        ...(opsSettings
          ? {
              deploymentProfile: opsSettings.deploymentProfile ?? 'enterprise',
              allowPhase1StaticKeys: opsSettings.allowPhase1StaticKeys,
            }
          : {}),
      },
    });

    return {
      idpConfig,
      onboardingState,
      ...(opsSettings ? { opsSettings } : {}),
    };
  });

  // Step 2 Test: Validate BigQuery Cloud Billing Export table read access
  app.post('/api/v1/onboarding/test-billing', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;
    const input = parseOrReply(OnboardingTestBillingInputSchema, req.body, reply);
    if (!input) return;

    const result: OnboardingTestBillingResponse = await services.bqTelemetry.testTableAccess(
      input.bqBillingExportTable,
    );
    return result;
  });

  // Step 2 Save: Org / BU / Team structure, newTeams, progressive 70/85/90/100% caps & Cloud Billing Export -> advances to Step 3
  app.post('/api/v1/onboarding/billing', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;
    const input = parseOrReply(OnboardingSaveBillingInputSchema, req.body, reply);
    if (!input) return;

    const authUser = getAuthenticatedUser(req);
    const updatedBy = resolveActorEmail(req, 'onboarding-wizard');

    const orgs = await services.repo.listOrganizations();
    const targetOrg =
      (input.orgId ? orgs.find((o) => o.orgId === input.orgId) : orgs[0]) ?? null;
    if (!targetOrg) {
      return reply.code(404).send({ error: 'Organization not found', code: 'ORG_NOT_FOUND' });
    }

    // Verify all referenced BUs, Teams, and newTeams' parent BUs exist before applying mutations
    const buOrgMap = new Map<string, string>();
    for (const buItem of input.businessUnits ?? []) {
      const bu = await services.repo.getBusinessUnit(buItem.buId);
      if (!bu) {
        return reply.code(404).send({
          error: `Business unit '${buItem.buId}' not found`,
          code: 'BU_NOT_FOUND',
        });
      }
      buOrgMap.set(bu.buId, bu.orgId);
    }
    for (const teamItem of input.teams ?? []) {
      const team = await services.repo.getTeam(teamItem.teamId);
      if (!team) {
        return reply.code(404).send({
          error: `Team '${teamItem.teamId}' not found`,
          code: 'TEAM_NOT_FOUND',
        });
      }
    }
    for (const newTeam of input.newTeams ?? []) {
      if (!buOrgMap.has(newTeam.buId)) {
        const bu = await services.repo.getBusinessUnit(newTeam.buId);
        if (!bu) {
          return reply.code(404).send({
            error: `Business unit '${newTeam.buId}' not found`,
            code: 'BU_NOT_FOUND',
          });
        }
        buOrgMap.set(bu.buId, bu.orgId);
      }
      if (newTeam.teamId) {
        const existingTeam = await services.repo.getTeam(newTeam.teamId);
        if (existingTeam) {
          return reply.code(409).send({
            error: `Team '${newTeam.teamId}' already exists`,
            code: 'TEAM_EXISTS',
          });
        }
      }
    }

    const policiesToSync: BudgetPolicy[] = [];
    const createdTeams: Team[] = [];
    const thresholdPatch = {
      ...(input.alertPct1 !== undefined ? { alertPct1: input.alertPct1 } : {}),
      ...(input.alertPct2 !== undefined ? { alertPct2: input.alertPct2 } : {}),
      ...(input.downgradePct !== undefined ? { downgradePct: input.downgradePct } : {}),
      ...(input.hardStopPct !== undefined ? { hardStopPct: input.hardStopPct } : {}),
    };
    const hasThresholdChanges = Object.keys(thresholdPatch).length > 0;

    let updatedOrg = targetOrg;
    let opsSettings = await services.repo.getOpsSettings();
    let opsUpdated = false;

    await services.repo.withTransaction(async () => {
      if (input.orgName !== undefined || input.orgCostCenter !== undefined) {
        updatedOrg =
          (await services.repo.updateOrganization(targetOrg.orgId, {
            name: input.orgName,
            costCenter: input.orgCostCenter,
          })) ?? targetOrg;
      }

      if (input.orgMonthlyUsdLimit !== undefined || hasThresholdChanges) {
        const existingOrgPolicy = await services.repo.getBudgetPolicy('org', targetOrg.orgId);
        const savedOrgPolicy = await services.repo.upsertBudgetPolicy('org', targetOrg.orgId, {
          monthlyUsdLimit: input.orgMonthlyUsdLimit ?? existingOrgPolicy?.monthlyUsdLimit ?? 5000,
          dailyUsdLimit: existingOrgPolicy?.dailyUsdLimit ?? null,
          ...thresholdPatch,
          downgradeMap: existingOrgPolicy?.downgradeMap ?? { ...DEFAULT_DOWNGRADE_MAP },
          updatedBy,
        });
        policiesToSync.push(savedOrgPolicy);
      }

      for (const buItem of input.businessUnits ?? []) {
        if (buItem.name !== undefined) {
          await services.repo.updateBusinessUnit(buItem.buId, { name: buItem.name });
        }
        const existingBuPolicy = await services.repo.getBudgetPolicy('bu', buItem.buId);
        const saved = await services.repo.upsertBudgetPolicy('bu', buItem.buId, {
          monthlyUsdLimit: buItem.monthlyUsdLimit,
          dailyUsdLimit: existingBuPolicy?.dailyUsdLimit ?? null,
          ...thresholdPatch,
          downgradeMap: existingBuPolicy?.downgradeMap ?? { ...DEFAULT_DOWNGRADE_MAP },
          updatedBy,
        });
        policiesToSync.push(saved);
      }

      for (const teamItem of input.teams ?? []) {
        if (teamItem.name !== undefined) {
          await services.repo.updateTeam(teamItem.teamId, { name: teamItem.name });
        }
        const existingTeamPolicy = await services.repo.getBudgetPolicy('team', teamItem.teamId);
        const saved = await services.repo.upsertBudgetPolicy('team', teamItem.teamId, {
          monthlyUsdLimit: teamItem.monthlyUsdLimit,
          dailyUsdLimit: existingTeamPolicy?.dailyUsdLimit ?? null,
          ...thresholdPatch,
          downgradeMap: existingTeamPolicy?.downgradeMap ?? { ...DEFAULT_DOWNGRADE_MAP },
          tpmLimit: existingTeamPolicy?.tpmLimit ?? null,
          rpmLimit: existingTeamPolicy?.rpmLimit ?? null,
          maxParallelRequests: existingTeamPolicy?.maxParallelRequests ?? null,
          updatedBy,
        });
        policiesToSync.push(saved);
      }

      const defaultManagerEmail =
        authUser?.email || services.config.bootstrapAdminEmail || 'admin@example.com';
      for (const newTeam of input.newTeams ?? []) {
        const orgId = buOrgMap.get(newTeam.buId) ?? targetOrg.orgId;
        const created = await services.repo.createTeam({
          teamId: newTeam.teamId,
          orgId,
          buId: newTeam.buId,
          name: newTeam.name,
          managerEmail: newTeam.managerEmail || defaultManagerEmail,
        });
        createdTeams.push(created);

        const saved = await services.repo.upsertBudgetPolicy('team', created.teamId, {
          monthlyUsdLimit: newTeam.monthlyUsdLimit,
          dailyUsdLimit: null,
          ...thresholdPatch,
          downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
          updatedBy,
        });
        policiesToSync.push(saved);
      }

      if (input.bqBillingExportTable !== undefined) {
        opsSettings = await services.repo.upsertOpsSettings({
          bqBillingExportTable: input.bqBillingExportTable,
          updatedBy,
        });
        opsUpdated = true;
      }
    });

    if (opsUpdated) {
      await services.budgetEngine.syncOpsSettingsToRedis(opsSettings);
    }

    for (const policy of policiesToSync) {
      await services.budgetEngine.syncPolicyToRedis(policy);
    }

    const prev = await services.repo.getOnboardingState();
    const onboardingState = await services.repo.upsertOnboardingState({
      currentStep: Math.max(prev.currentStep, 3),
      stepsCompleted: { ...prev.stepsCompleted, '2': true },
    });

    await recordAdminAudit(services, req, {
      action: 'onboarding.billing_save',
      targetType: 'org',
      targetId: updatedOrg.orgId,
      summary: `Saved onboarding Step 2 billing & ${policiesToSync.length} policy cap(s)`,
      after: { createdTeamsCount: createdTeams.length, syncedPoliciesCount: policiesToSync.length },
    });

    return {
      organization: updatedOrg,
      opsSettings,
      createdTeams,
      syncedPoliciesCount: policiesToSync.length,
      onboardingState,
    };
  });

  // Step 3 Save: Role & IdP Group Authorization Mappings + Unmapped User Policy -> advances to Step 4
  app.post('/api/v1/onboarding/role-mappings', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;
    const input = parseOrReply(OnboardingSaveRoleMappingsInputSchema, req.body, reply);
    if (!input) return;

    // Validate all referenced teams up front before modifying DB
    const teamById = new Map<string, { orgId: string; buId: string; teamId: string }>();
    for (const rule of input.mappings) {
      if (!teamById.has(rule.teamId)) {
        const team = await services.repo.getTeam(rule.teamId);
        if (!team) {
          return reply.code(404).send({
            error: `Team '${rule.teamId}' not found`,
            code: 'TEAM_NOT_FOUND',
          });
        }
        teamById.set(rule.teamId, { orgId: team.orgId, buId: team.buId, teamId: team.teamId });
      }
    }

    if (input.defaultTeamId) {
      const defTeam = await services.repo.getTeam(input.defaultTeamId);
      if (!defTeam) {
        return reply.code(404).send({
          error: `Default team '${input.defaultTeamId}' not found`,
          code: 'TEAM_NOT_FOUND',
        });
      }
    }

    const [beforeMappings, beforeIdpConfig] = await Promise.all([
      services.repo.listIdpGroupMappings(),
      services.repo.getIdpConfig(),
    ]);

    await services.repo.withTransaction(async () => {
      if (input.replaceExisting) {
        await services.repo.deleteAllIdpGroupMappings();
      }
      const existingMappings = await services.repo.listIdpGroupMappings();
      const existingByKey = new Map(
        existingMappings.map((m) => [`${m.idpProvider}:${m.idpGroupId.toLowerCase()}`, m]),
      );

      for (const rule of input.mappings) {
        const team = teamById.get(rule.teamId)!;
        const key = `${rule.idpProvider}:${rule.idpGroupId.toLowerCase()}`;
        const existing = existingByKey.get(key);
        if (existing) {
          await services.repo.updateIdpGroupMapping(existing.mappingId, {
            idpGroupName: rule.idpGroupName,
            buId: team.buId,
            teamId: team.teamId,
            assignedRole: rule.assignedRole,
            priority: rule.priority,
          });
        } else {
          const created = await services.repo.createIdpGroupMapping({
            idpProvider: rule.idpProvider,
            idpGroupId: rule.idpGroupId,
            idpGroupName: rule.idpGroupName,
            orgId: team.orgId,
            buId: team.buId,
            teamId: team.teamId,
            assignedRole: rule.assignedRole,
            priority: rule.priority,
          });
          existingByKey.set(key, created);
        }
      }
    });

    const nextRoleManagementMode =
      input.roleManagementMode !== undefined
        ? input.roleManagementMode
        : input.mappings.length > 0
          ? 'idp_group_mapped'
          : undefined;

    let idpConfig = await services.repo.getIdpConfig();
    if (
      input.unmappedUserPolicy !== undefined ||
      input.defaultTeamId !== undefined ||
      nextRoleManagementMode !== undefined
    ) {
      idpConfig = await services.repo.upsertIdpConfig({
        ...(input.unmappedUserPolicy !== undefined
          ? { unmappedUserPolicy: input.unmappedUserPolicy }
          : {}),
        ...(input.defaultTeamId !== undefined ? { defaultTeamId: input.defaultTeamId } : {}),
        ...(nextRoleManagementMode !== undefined
          ? { roleManagementMode: nextRoleManagementMode }
          : {}),
      });
    }

    const [mappings, prev] = await Promise.all([
      services.repo.listIdpGroupMappings(),
      services.repo.getOnboardingState(),
    ]);
    const onboardingState = await services.repo.upsertOnboardingState({
      currentStep: Math.max(prev.currentStep, 4),
      stepsCompleted: { ...prev.stepsCompleted, '3': true },
    });

    const summarizeMapping = (m: (typeof mappings)[number]) => ({
      idpProvider: m.idpProvider,
      idpGroupId: m.idpGroupId,
      idpGroupName: m.idpGroupName,
      teamId: m.teamId,
      assignedRole: m.assignedRole,
      priority: m.priority,
    });
    await recordAdminAudit(services, req, {
      action: 'onboarding.role_mappings_save',
      targetType: 'idp_config',
      targetId: idpConfig.activeProvider,
      summary: `Saved onboarding role mappings (${mappings.length} total, replaceExisting=${Boolean(input.replaceExisting)}, roleMode=${idpConfig.roleManagementMode ?? 'platform_managed'})`,
      before: {
        mappingsCount: beforeMappings.length,
        mappings: beforeMappings.map(summarizeMapping),
        unmappedUserPolicy: beforeIdpConfig.unmappedUserPolicy,
        defaultTeamId: beforeIdpConfig.defaultTeamId,
        roleManagementMode: beforeIdpConfig.roleManagementMode ?? 'platform_managed',
      },
      after: {
        replaceExisting: Boolean(input.replaceExisting),
        mappingsCount: mappings.length,
        mappings: mappings.map(summarizeMapping),
        unmappedUserPolicy: idpConfig.unmappedUserPolicy,
        defaultTeamId: idpConfig.defaultTeamId,
        roleManagementMode: idpConfig.roleManagementMode ?? 'platform_managed',
      },
    });

    return { mappings, idpConfig, onboardingState };
  });

  // Step 4 Live Sync: Run real IdP directory sync & return refreshed hierarchy summary for preview
  app.post('/api/v1/onboarding/sync-idp-users', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;

    const syncResult = await services.idpAdapter.runDirectorySync(
      services.repo,
      services.litellmClient,
      services.budgetEngine,
      services.config,
      services.idpDirectorySync,
    );

    const [hierarchySummary, prev] = await Promise.all([
      buildHierarchySummary(services),
      services.repo.getOnboardingState(),
    ]);

    const onboardingState = await services.repo.upsertOnboardingState({
      currentStep: 4,
      stepsCompleted: { ...prev.stepsCompleted, '4': true },
    });

    await recordAdminAudit(services, req, {
      action: 'onboarding.idp_sync',
      targetType: 'idp_config',
      targetId: syncResult.provider,
      summary: `Ran onboarding directory sync (${syncResult.syncMode}): created=${syncResult.usersCreated}, updated=${syncResult.usersUpdated}, offboarded=${syncResult.usersOffboarded}, keysRevoked=${syncResult.keysRevoked}`,
      after: {
        provider: syncResult.provider,
        syncMode: syncResult.syncMode,
        groupsDiscovered: syncResult.groupsDiscovered,
        usersCreated: syncResult.usersCreated,
        usersUpdated: syncResult.usersUpdated,
        usersOffboarded: syncResult.usersOffboarded,
        keysRevoked: syncResult.keysRevoked,
        offboardSkippedReason: syncResult.offboardSkippedReason ?? null,
      },
    });

    return {
      syncResult,
      hierarchySummary,
      onboardingState,
    };
  });

  // Step 4 Manual/Standalone Fallback: Bulk-add / update initial users & admins with personal budget caps
  app.post('/api/v1/onboarding/users', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;
    const input = parseOrReply(OnboardingSaveUsersInputSchema, req.body, reply);
    if (!input) return;

    const updatedBy = resolveActorEmail(req, 'onboarding-wizard');

    // Validate all teams exist before mutating
    const teamById = new Map<string, { orgId: string; buId: string; teamId: string }>();
    for (const item of input.users) {
      if (!teamById.has(item.teamId)) {
        const team = await services.repo.getTeam(item.teamId);
        if (!team) {
          return reply.code(404).send({
            error: `Team '${item.teamId}' not found`,
            code: 'TEAM_NOT_FOUND',
          });
        }
        teamById.set(item.teamId, { orgId: team.orgId, buId: team.buId, teamId: team.teamId });
      }
    }

    const idpConfig = await services.repo.getIdpConfig();
    const localAuthEnabled = isLocalAuthEnabledForDeployment(services.config, idpConfig);

    // Pre-validate local-auth posture, standalone provider policy, and password strength before mutating
    for (const item of input.users) {
      const existingCheck = await services.repo.getUserByEmail(item.email);
      const effectiveProvider = existingCheck?.idpProvider ?? idpConfig.activeProvider;
      const hasPassword = Boolean(item.tempPassword && item.tempPassword.trim().length > 0);

      if (!localAuthEnabled && (hasPassword || isStandaloneIdpProvider(effectiveProvider))) {
        return reply.code(403).send({
          error:
            'Platform password authentication is disabled. Provision corporate SSO accounts through your enterprise identity provider instead.',
          code: 'LOCAL_AUTH_DISABLED',
        });
      }
      if (hasPassword && !isStandaloneIdpProvider(effectiveProvider)) {
        return reply.code(400).send({
          error:
            'Local temporary passwords are only permitted for standalone_local or self_serve accounts. External IdP users authenticate via SSO.',
          code: 'PASSWORD_NOT_ALLOWED_FOR_IDP_USER',
        });
      }
      if (hasPassword && item.tempPassword) {
        const passwordError = validateLocalPasswordStrength(item.tempPassword);
        if (passwordError) {
          return reply.code(400).send({
            error: passwordError,
            code: 'WEAK_PASSWORD',
          });
        }
      }
    }

    const processedUsers: User[] = [];
    const reactivatedUserIds: string[] = [];
    const policiesToSync: BudgetPolicy[] = [];
    let createdCount = 0;
    let updatedCount = 0;

    class LastOrgAdminBatchError extends Error {
      constructor() {
        super('Cannot save onboarding users: at least one active org_admin must remain.');
        this.name = 'LastOrgAdminBatchError';
      }
    }

    try {
      await services.repo.withTransaction(async () => {
        // Guard against batch lockout removing the last active org_admin (API-49)
        const activeUsers = await services.repo.listUsers({ status: 'active' });
        const activeOrgAdminIds = new Set<string>(
          activeUsers.filter((u) => u.role === 'org_admin').map((u) => u.userId),
        );
        const simulatedIdByEmail = new Map<string, string>();
        for (const item of input.users) {
          const emailKey = item.email.trim().toLowerCase();
          let trackedId = simulatedIdByEmail.get(emailKey);
          if (!trackedId) {
            const existing = await services.repo.getUserByEmail(item.email);
            trackedId = existing ? existing.userId : `pending:${emailKey}`;
            simulatedIdByEmail.set(emailKey, trackedId);
          }
          if (item.role === 'org_admin') {
            activeOrgAdminIds.add(trackedId);
          } else {
            activeOrgAdminIds.delete(trackedId);
          }
        }
        if (activeOrgAdminIds.size === 0) {
          throw new LastOrgAdminBatchError();
        }

        for (const item of input.users) {
          const team = teamById.get(item.teamId)!;
          const existing = await services.repo.getUserByEmail(item.email);
          let user: User;

          if (!existing) {
            user = await services.repo.createUser({
              email: item.email,
              displayName: item.displayName,
              orgId: team.orgId,
              buId: team.buId,
              teamId: team.teamId,
              role: item.role,
              status: 'active',
              idpProvider: idpConfig.activeProvider,
              idpSubject: `${idpConfig.activeProvider}:onboarding:${item.email}`,
            });
            createdCount += 1;
          } else {
            user =
              (await services.repo.updateUser(existing.userId, {
                displayName: item.displayName,
                buId: team.buId,
                teamId: team.teamId,
                role: item.role,
                status: 'active',
              })) ?? existing;
            updatedCount += 1;
            if (existing.status !== 'active') reactivatedUserIds.push(existing.userId);
          }

          if (item.tempPassword) {
            await services.repo.setUserPasswordHash(
              user.userId,
              await hashPasswordAsync(item.tempPassword),
            );
          }

          // Preserve existing user downgradeMap, thresholds, and velocity caps on non-destructive re-runs
          const existingPolicy = await services.repo.getBudgetPolicy('user', user.userId);
          const policy = await services.repo.upsertBudgetPolicy('user', user.userId, {
            monthlyUsdLimit: item.monthlyUsdLimit,
            dailyUsdLimit: item.dailyUsdLimit,
            alertPct1: existingPolicy?.alertPct1,
            alertPct2: existingPolicy?.alertPct2,
            downgradePct: existingPolicy?.downgradePct,
            hardStopPct: existingPolicy?.hardStopPct,
            downgradeMap: existingPolicy?.downgradeMap ?? { ...DEFAULT_DOWNGRADE_MAP },
            tpmLimit: existingPolicy?.tpmLimit ?? null,
            rpmLimit: existingPolicy?.rpmLimit ?? null,
            maxParallelRequests: existingPolicy?.maxParallelRequests ?? null,
            updatedBy,
          });
          policiesToSync.push(policy);
          processedUsers.push(user);
        }
      });
    } catch (err) {
      if (err instanceof LastOrgAdminBatchError) {
        return reply.code(409).send({
          error: err.message,
          code: 'LAST_ORG_ADMIN_PROTECTED',
        });
      }
      throw err;
    }

    for (const policy of policiesToSync) {
      await services.budgetEngine.syncPolicyToRedis(policy);
    }
    for (const user of processedUsers) {
      await services.budgetEngine.syncUserIdentityToRedis(user);
    }
    for (const userId of reactivatedUserIds) {
      await services.budgetEngine.restoreUserInRedis(userId);
    }

    const prev = await services.repo.getOnboardingState();
    const onboardingState = await services.repo.upsertOnboardingState({
      currentStep: 4,
      stepsCompleted: { ...prev.stepsCompleted, '4': true },
    });

    await recordAdminAudit(services, req, {
      action: 'onboarding.users_save',
      targetType: 'users',
      targetId: `batch:${processedUsers.length}`,
      summary: `Saved ${processedUsers.length} user(s) in onboarding Step 4 (created=${createdCount}, updated=${updatedCount})`,
      after: { createdCount, updatedCount },
    });

    return {
      createdCount,
      updatedCount,
      users: processedUsers,
      onboardingState,
    };
  });

  // Mark Onboarding Complete (optionally rotates local admin password or retires bootstrap admin password)
  app.post('/api/v1/onboarding/complete', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;
    const input = parseOrReply(OnboardingCompleteExtendedSchema, req.body ?? {}, reply);
    if (!input) return;

    const authUser = getAuthenticatedUser(req);
    const beforeIdpConfig = await services.repo.getIdpConfig();
    let idpConfig = beforeIdpConfig;

    // ONB-07: Persist citizen OIDC claims & optional SAML 2.0 fields if supplied during Step 4 completion
    const samlCert =
      input.samlCertificatePem !== undefined ? input.samlCertificatePem : input.samlCertPem;
    if (
      input.oidcScopes !== undefined ||
      input.oidcAcrValues !== undefined ||
      input.oidcCitizenIdClaim !== undefined ||
      input.samlEntityId !== undefined ||
      input.samlSsoUrl !== undefined ||
      samlCert !== undefined ||
      input.samlMetadataUrl !== undefined ||
      input.samlAllowIdpInitiated !== undefined
    ) {
      idpConfig = await services.repo.upsertIdpConfig({
        ...(input.oidcScopes !== undefined ? { oidcScopes: input.oidcScopes } : {}),
        ...(input.oidcAcrValues !== undefined ? { oidcAcrValues: input.oidcAcrValues } : {}),
        ...(input.oidcCitizenIdClaim !== undefined
          ? { oidcCitizenIdClaim: input.oidcCitizenIdClaim }
          : {}),
        ...(input.samlEntityId !== undefined ? { samlEntityId: input.samlEntityId } : {}),
        ...(input.samlSsoUrl !== undefined ? { samlSsoUrl: input.samlSsoUrl } : {}),
        ...(samlCert !== undefined ? { samlCertificatePem: samlCert } : {}),
        ...(input.samlMetadataUrl !== undefined ? { samlMetadataUrl: input.samlMetadataUrl } : {}),
        ...(input.samlAllowIdpInitiated !== undefined
          ? { samlAllowIdpInitiated: input.samlAllowIdpInitiated }
          : {}),
      });
    }

    // ONB-01: Safe Bootstrap Retirement / IdP-Only Guard aligned with platform_managed AND
    // idp_group_mapped modes (supports both OIDC and SAML 2.0 via shared posture readiness evaluator).
    const wantsDisableLocalAuth =
      input.retireBootstrapAdmin === true || input.localAuthEnabled === false;
    if (wantsDisableLocalAuth) {
      const readiness = await evaluateAuthPostureReadiness(services, req);
      if (
        !isExternalIdpProvider(idpConfig.activeProvider) &&
        readiness.enabledExternalSourceCount === 0
      ) {
        return reply.code(409).send({
          error:
            'Cannot retire Platform Auth without an enabled external OIDC or SAML 2.0 identity provider.',
          code: 'SSO_ADMIN_UNVERIFIED',
          blockers: readiness.blockers,
        });
      }
      if (!readiness.canDisableLocalAuth) {
        const firstError = readiness.blockers.find((b) => (b.severity ?? 'error') === 'error');
        return reply.code(409).send({
          error:
            firstError?.message ??
            'Cannot retire bootstrap admin password until an org_admin completes a verified SSO login on an enabled external IdP.',
          code: 'SSO_ADMIN_UNVERIFIED',
          blockers: readiness.blockers,
        });
      }

      const revocationPlan = await revokeUnlinkedLocalUserCredentialsDb(
        services,
        'idp_only_cutover',
      );
      await flushUnlinkedLocalRevocations(services, revocationPlan, 'idp_only_cutover');
      idpConfig = await services.repo.upsertIdpConfig({
        bootstrapAdminRetired: true,
        localAuthEnabled: false,
        allowLocalSelfRegistration: false,
        ...(input.autoRedirectSso !== undefined && readiness.enabledExternalSourceCount === 1
          ? { autoRedirectSso: input.autoRedirectSso }
          : {}),
        ...(input.requireAdminMfa !== undefined
          ? { requireAdminMfa: input.requireAdminMfa }
          : {}),
      });
    } else if (input.requireAdminMfa !== undefined) {
      idpConfig = await services.repo.upsertIdpConfig({
        requireAdminMfa: input.requireAdminMfa,
      });
    }

    if (input.newAdminPassword) {
      const passwordError = validateLocalPasswordStrength(input.newAdminPassword);
      if (passwordError) {
        return reply.code(400).send({
          error: passwordError,
          code: 'WEAK_PASSWORD',
        });
      }
      const targetUser =
        authUser ??
        (services.config.bootstrapAdminEmail
          ? await services.repo.getUserByEmail(services.config.bootstrapAdminEmail)
          : null);
      if (targetUser) {
        await services.repo.setUserPasswordHash(
          targetUser.userId,
          await hashPasswordAsync(input.newAdminPassword),
        );
        await services.repo.setUserMustChangePassword(targetUser.userId, false);
        const nextSv = await services.repo.bumpUserSessionVersion(targetUser.userId);
        if (authUser && authUser.userId === targetUser.userId) {
          const rawProto = req.headers['x-forwarded-proto'];
          const proto = (Array.isArray(rawProto) ? rawProto[0] : rawProto)
            ?.split(',')[0]
            ?.trim();
          const secure =
            services.config.nodeEnv === 'production' ||
            proto === 'https' ||
            req.protocol === 'https';
          const rotatedToken = await createSessionToken(
            { ...targetUser, sessionVersion: nextSv },
            services.sessionSecret,
            { authMethod: req.authContext?.authMethod ?? 'password' },
          );
          reply.header('Set-Cookie', buildSessionCookieHeader(rotatedToken, { secure }));
        }
      }
    }

    const beforeOpsSettings = await services.repo.getOpsSettings();
    let opsSettings = beforeOpsSettings;
    const shouldUpdateOps =
      input.allowPhase1StaticKeys !== undefined ||
      input.deploymentProfile !== undefined ||
      (input.gatewayPublicHost && input.gatewayPublicHost.trim().length > 0);
    if (shouldUpdateOps) {
      opsSettings = await services.repo.upsertOpsSettings({
        ...(input.allowPhase1StaticKeys !== undefined
          ? { allowPhase1StaticKeys: input.allowPhase1StaticKeys }
          : {}),
        ...(input.deploymentProfile !== undefined
          ? { deploymentProfile: input.deploymentProfile }
          : {}),
        ...(input.deploymentProfile === 'government_citizen'
          ? { allowPhase1StaticKeys: false }
          : {}),
        ...(input.gatewayPublicHost ? { gatewayPublicHost: input.gatewayPublicHost.trim() } : {}),
        updatedBy: authUser?.email ?? 'org-admin',
      });
      await services.budgetEngine.syncOpsSettingsToRedis(opsSettings);
    }

    const prev = await services.repo.getOnboardingState();
    const onboardingState = await services.repo.upsertOnboardingState({
      completed: true,
      currentStep: 4,
      stepsCompleted: prev.stepsCompleted,
      completedBy: authUser?.email ?? 'org-admin',
      completedAt: new Date().toISOString(),
    });

    await recordAdminAudit(services, req, {
      action: 'onboarding.complete',
      targetType: 'onboarding',
      targetId: 'global',
      summary: `Completed onboarding wizard (provider=${idpConfig.activeProvider}, localAuthEnabled=${!idpConfig.bootstrapAdminRetired}, passwordRotated=${Boolean(input.newAdminPassword)})`,
      before: {
        completed: prev.completed,
        bootstrapAdminRetired: beforeIdpConfig.bootstrapAdminRetired,
        autoRedirectSso: Boolean(beforeIdpConfig.autoRedirectSso),
        requireAdminMfa: Boolean(beforeIdpConfig.requireAdminMfa),
        allowPhase1StaticKeys: beforeOpsSettings.allowPhase1StaticKeys,
        deploymentProfile: beforeOpsSettings.deploymentProfile ?? 'enterprise',
        gatewayPublicHost: beforeOpsSettings.gatewayPublicHost,
        hasSamlCertificate: Boolean(
          beforeIdpConfig.samlCertificatePem ?? beforeIdpConfig.samlCertPem,
        ),
      },
      after: {
        completed: true,
        bootstrapAdminRetired: idpConfig.bootstrapAdminRetired,
        autoRedirectSso: Boolean(idpConfig.autoRedirectSso),
        requireAdminMfa: Boolean(idpConfig.requireAdminMfa),
        allowPhase1StaticKeys: opsSettings.allowPhase1StaticKeys,
        deploymentProfile: opsSettings.deploymentProfile ?? 'enterprise',
        gatewayPublicHost: opsSettings.gatewayPublicHost,
        hasSamlCertificate: Boolean(idpConfig.samlCertificatePem ?? idpConfig.samlCertPem),
        passwordRotated: Boolean(input.newAdminPassword),
      },
    });
    return { onboardingState, idpConfig, opsSettings };
  });

  // Reset Onboarding so org_admin can re-open the wizard anytime from Ops & Guardrails
  app.post('/api/v1/onboarding/reset', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;
    const beforeState = await services.repo.getOnboardingState();
    const onboardingState = await services.repo.upsertOnboardingState({
      completed: false,
      currentStep: 1,
      stepsCompleted: {},
      completedBy: null,
      completedAt: null,
    });
    await recordAdminAudit(services, req, {
      action: 'onboarding.reset',
      targetType: 'onboarding',
      targetId: 'global',
      summary: 'Reset onboarding wizard state',
      before: {
        completed: beforeState.completed,
        currentStep: beforeState.currentStep,
      },
      after: {
        completed: false,
        currentStep: 1,
      },
    });
    return { onboardingState };
  });

  // -------------------------------------------------------------------------
  // Workstream 6C: Sanitized Tenant Config Export & Idempotent Dry-Run Import
  // -------------------------------------------------------------------------

  app.get('/api/v1/ops/export-config', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;

    const [orgs, bus, teams, policies, models, opsSettings, idpConfig, idpSources, mappings, partners] =
      await Promise.all([
        services.repo.listOrganizations(),
        services.repo.listBusinessUnits(),
        services.repo.listTeams(),
        services.repo.listBudgetPolicies(),
        services.repo.listModels(),
        services.repo.getOpsSettings(),
        services.repo.getIdpConfig(),
        services.repo.listIdpSources(),
        services.repo.listIdpGroupMappings(),
        services.repo.listPartnerConfigs(),
      ]);

    const exported: TenantConfigExport = {
      schemaVersion: '1.0',
      exportedAt: new Date().toISOString(),
      exportedBy: resolveActorEmail(req, 'org-admin'),
      organizations: orgs.map((o) => ({
        orgId: o.orgId,
        name: o.name,
        costCenter: o.costCenter,
        active: o.active,
      })),
      businessUnits: bus.map((b) => ({
        buId: b.buId,
        orgId: b.orgId,
        name: b.name,
        costCenter: b.costCenter,
        buAdminEmail: b.buAdminEmail,
        active: b.active,
      })),
      teams: teams.map((t) => ({
        teamId: t.teamId,
        buId: t.buId,
        orgId: t.orgId,
        name: t.name,
        managerEmail: t.managerEmail,
        litellmTeamId: t.litellmTeamId,
        active: t.active,
        expiresAt: t.expiresAt ?? null,
      })),
      budgetPolicies: policies
        .filter((p) => p.scopeType !== 'user')
        .map((p) => ({
          scopeType: p.scopeType,
          scopeId: p.scopeId,
          monthlyUsdLimit: p.monthlyUsdLimit,
          ...(p.monthlyUncapped !== undefined ? { monthlyUncapped: p.monthlyUncapped } : {}),
          dailyUsdLimit: p.dailyUsdLimit,
          alertPct1: p.alertPct1,
          alertPct2: p.alertPct2,
          downgradePct: p.downgradePct,
          hardStopPct: p.hardStopPct,
          downgradeMap: p.downgradeMap,
          resetTimezone: p.resetTimezone,
          tpmLimit: p.tpmLimit ?? null,
          rpmLimit: p.rpmLimit ?? null,
          maxParallelRequests: p.maxParallelRequests ?? null,
          allowedModelIds: p.allowedModelIds ?? null,
        })),
      models: models.map((m) => ({
        modelId: m.modelId,
        displayName: m.displayName,
        provider: m.provider,
        tier: m.tier,
        enabled: m.enabled,
        inputUsdPer1m: m.inputUsdPer1m,
        outputUsdPer1m: m.outputUsdPer1m,
        cachedInputUsdPer1m: m.cachedInputUsdPer1m,
        cacheWriteUsdPer1m: m.cacheWriteUsdPer1m ?? null,
        cacheWriteEffectiveAt: m.cacheWriteEffectiveAt ?? null,
        thinkingOutputUsdPer1m: m.thinkingOutputUsdPer1m,
        longContextThreshold: m.longContextThreshold,
        longContextMultiplier: m.longContextMultiplier,
        downgradeTargetModelId: m.downgradeTargetModelId,
        effortLevels: m.effortLevels ?? null,
        contextWindowTokens: m.contextWindowTokens ?? null,
        maxOutputTokens: m.maxOutputTokens ?? null,
        supportsImages: m.supportsImages ?? null,
        // Strictly export sanitized routing metadata only — NEVER export API keys or secret refs
        deploymentBackend: m.deploymentBackend ?? 'vertex_model_garden_maas',
        wireProtocol: m.wireProtocol ?? 'genai',
        upstreamModelId: m.upstreamModelId ?? null,
        vertexLocation: m.vertexLocation ?? null,
        egressBoundary: m.egressBoundary ?? 'in_perimeter_gcp',
        lifecycleStatus: m.lifecycleStatus ?? 'active',
      })),
      // Strictly omit webhook URLs (slackWebhookUrl / teamsWebhookUrl) from export
      opsSettings: {
        modelArmorMode: opsSettings.modelArmorMode,
        modelArmorTemplateId: opsSettings.modelArmorTemplateId,
        failClosedOnRedisError: opsSettings.failClosedOnRedisError,
        alertEmailRecipients: [...opsSettings.alertEmailRecipients],
        defaultResetTimezone: opsSettings.defaultResetTimezone,
        gatewayPublicHost: opsSettings.gatewayPublicHost,
        controlPlaneHost: opsSettings.controlPlaneHost,
        promptAuditRetentionDays: opsSettings.promptAuditRetentionDays,
        autoDowngradeEnabled: opsSettings.autoDowngradeEnabled,
        allowPhase1StaticKeys: opsSettings.allowPhase1StaticKeys,
        allowManagedVaultApiKeys: opsSettings.allowManagedVaultApiKeys ?? true,
        defaultUserMonthlyUsdLimit: opsSettings.defaultUserMonthlyUsdLimit,
        defaultUserDailyUsdLimit: opsSettings.defaultUserDailyUsdLimit,
        seatBenchmarkUsdPerUser: opsSettings.seatBenchmarkUsdPerUser,
        seatPriceConfirmed: opsSettings.seatPriceConfirmed ?? false,
        billingCycleStartDay: opsSettings.billingCycleStartDay ?? 1,
        cacheTargetPct: opsSettings.cacheTargetPct,
        runawayHourlyUsdThreshold: opsSettings.runawayHourlyUsdThreshold,
        runawayHourlyReqThreshold: opsSettings.runawayHourlyReqThreshold,
        bqBillingExportTable: opsSettings.bqBillingExportTable,
        bqAgyVertexDirectTable: opsSettings.bqAgyVertexDirectTable ?? null,
        bqAgyVertexAuditTable: opsSettings.bqAgyVertexAuditTable ?? null,
        deploymentProfile: opsSettings.deploymentProfile ?? 'enterprise',
        zeroExposureBrokerEnabled: opsSettings.zeroExposureBrokerEnabled ?? true,
        brokerAccessTokenTtlSeconds: opsSettings.brokerAccessTokenTtlSeconds ?? 900,
        brokerRefreshTokenTtlDays: opsSettings.brokerRefreshTokenTtlDays ?? 30,
        maxDevicesPerUser: opsSettings.maxDevicesPerUser ?? 2,
        enforceAntigravityClientOnly: opsSettings.enforceAntigravityClientOnly ?? false,
        requireCitizenIdDedup: opsSettings.requireCitizenIdDedup ?? false,
        distIdeExtensionEnabled: opsSettings.distIdeExtensionEnabled ?? true,
        distDesktopInstallerEnabled: opsSettings.distDesktopInstallerEnabled ?? true,
        distMdmKitsEnabled: opsSettings.distMdmKitsEnabled ?? true,
        distBrowserWorkspaceEnabled: opsSettings.distBrowserWorkspaceEnabled ?? false,
        distTerminalAgentEnabled: opsSettings.distTerminalAgentEnabled ?? false,
        allowPipeToShellInstallers: opsSettings.allowPipeToShellInstallers ?? false,
        copilotEnabled: opsSettings.copilotEnabled ?? true,
        copilotDefaultModelId: opsSettings.copilotDefaultModelId ?? null,
        copilotSmallTaskModelId:
          opsSettings.copilotSmallTaskModelId !== undefined
            ? opsSettings.copilotSmallTaskModelId
            : 'gemini-4-hydrogen',
        claudeCodeEnabled: opsSettings.claudeCodeEnabled ?? false,
        claudeCodeDefaultModelId: opsSettings.claudeCodeDefaultModelId ?? null,
        claudeCodeSmallTaskModelId: opsSettings.claudeCodeSmallTaskModelId ?? null,
        claudeCodeOpusModelId: opsSettings.claudeCodeOpusModelId ?? null,
        claudeCodeSonnetModelId: opsSettings.claudeCodeSonnetModelId ?? null,
        claudeCodeDisableNonessentialTraffic:
          opsSettings.claudeCodeDisableNonessentialTraffic ?? false,
        codexEnabled: opsSettings.codexEnabled ?? false,
        codexDefaultModelId: opsSettings.codexDefaultModelId ?? null,
        codexReasoningEffort: opsSettings.codexReasoningEffort ?? null,
        primaryDistributionChannel: opsSettings.primaryDistributionChannel ?? 'ide_extension',
        extensionPublisherId: resolveEffectiveExtensionPublisherId(
          opsSettings.extensionPublisherId,
          services.config,
        ),
        extensionMarketplaceUrl: opsSettings.extensionMarketplaceUrl ?? null,
        officialDownloadDomain: opsSettings.officialDownloadDomain ?? null,
        hostedCloudIdeUrl: opsSettings.hostedCloudIdeUrl ?? null,
        displayCurrency: opsSettings.displayCurrency ?? 'USD',
        exchangeRateToUsd: opsSettings.exchangeRateToUsd ?? 1,
      },
      // Strictly omit secrets & ephemeral sync timestamps from IdP export (preserve SAML & posture fields)
      idpConfig: {
        activeProvider: idpConfig.activeProvider,
        entraTenantId: idpConfig.entraTenantId,
        entraClientId: idpConfig.entraClientId,
        entraIssuerUrl: idpConfig.entraIssuerUrl,
        gcpClientId: idpConfig.gcpClientId,
        gcpDomain: idpConfig.gcpDomain,
        gcpCustomerId: idpConfig.gcpCustomerId,
        oidcIssuerUrl: idpConfig.oidcIssuerUrl,
        oidcClientId: idpConfig.oidcClientId,
        oidcGroupsClaim: idpConfig.oidcGroupsClaim,
        oidcScopes: idpConfig.oidcScopes ?? '',
        oidcAcrValues: idpConfig.oidcAcrValues ?? '',
        oidcCitizenIdClaim: idpConfig.oidcCitizenIdClaim ?? '',
        samlEntityId: idpConfig.samlEntityId ?? null,
        samlSsoUrl: idpConfig.samlSsoUrl ?? null,
        samlCertificatePem: idpConfig.samlCertificatePem ?? idpConfig.samlCertPem ?? null,
        samlMetadataUrl: idpConfig.samlMetadataUrl ?? null,
        samlAllowIdpInitiated: Boolean(idpConfig.samlAllowIdpInitiated),
        unmappedUserPolicy: idpConfig.unmappedUserPolicy,
        roleManagementMode: idpConfig.roleManagementMode ?? 'platform_managed',
        defaultTeamId: idpConfig.defaultTeamId,
        allowLocalSelfRegistration: idpConfig.allowLocalSelfRegistration,
        bootstrapAdminRetired: Boolean(idpConfig.bootstrapAdminRetired),
        autoRedirectSso: Boolean(idpConfig.autoRedirectSso),
        requireAdminMfa: Boolean(idpConfig.requireAdminMfa),
        accountLinkingPolicy: idpConfig.accountLinkingPolicy ?? 'verified_email',
        multiIdpConflictPolicy: idpConfig.multiIdpConflictPolicy ?? 'source_priority',
        crossSourceOffboardPolicy: idpConfig.crossSourceOffboardPolicy ?? 'primary_authoritative',
        syncIntervalMinutes: idpConfig.syncIntervalMinutes,
        autoOffboardEnabled: idpConfig.autoOffboardEnabled,
      },
      idpGroupMappings: mappings.map((m) => ({
        idpProvider: m.idpProvider,
        idpGroupId: m.idpGroupId,
        idpGroupName: m.idpGroupName,
        orgId: m.orgId,
        buId: m.buId,
        teamId: m.teamId,
        assignedRole: m.assignedRole,
        priority: m.priority,
      })),
      partnerConfigs: partners.map((p) => ({
        partnerId: p.partnerId,
        name: p.name,
        enabled: p.enabled,
        issuer: p.issuer,
        audience: p.audience,
        verificationMethod: p.verificationMethod,
        jwksUrl: p.jwksUrl,
        publicKeyPem: p.publicKeyPem,
        secretEnvVar: p.secretEnvVar,
        citizenIdClaim: p.citizenIdClaim,
        emailDomainFallback: p.emailDomainFallback,
        defaultTeamId: p.defaultTeamId,
        allowedTeamIds: [...(p.allowedTeamIds ?? [])],
        allowAutoProvision: p.allowAutoProvision,
        defaultMonthlyUsdLimit: p.defaultMonthlyUsdLimit,
        defaultDailyUsdLimit: p.defaultDailyUsdLimit,
        maxParallelRequests: p.maxParallelRequests,
      })),
    };

    const sanitizedIdpSources = idpSources.map((s) => ({
      sourceId: s.sourceId,
      name: s.name,
      provider: s.provider,
      enabled: s.enabled,
      isPrimary: s.isPrimary,
      priority: s.priority,
      allowedDomains: [...(s.allowedDomains ?? [])],
      entraTenantId: s.entraTenantId,
      entraClientId: s.entraClientId,
      entraIssuerUrl: s.entraIssuerUrl,
      gcpClientId: s.gcpClientId,
      gcpDomain: s.gcpDomain,
      gcpCustomerId: s.gcpCustomerId,
      oidcIssuerUrl: s.oidcIssuerUrl,
      oidcClientId: s.oidcClientId,
      oidcGroupsClaim: s.oidcGroupsClaim,
      oidcScopes: s.oidcScopes,
      oidcAcrValues: s.oidcAcrValues,
      oidcCitizenIdClaim: s.oidcCitizenIdClaim,
      samlEntityId: s.samlEntityId ?? null,
      samlSsoUrl: s.samlSsoUrl ?? null,
      samlCertificatePem: s.samlCertificatePem ?? s.samlCertPem ?? null,
      samlMetadataUrl: s.samlMetadataUrl ?? null,
      samlAllowIdpInitiated: Boolean(s.samlAllowIdpInitiated),
      scimEnabled: Boolean(s.scimEnabled),
      scimTokenConfigured: Boolean(s.scimTokenConfigured),
      allowLocalSelfRegistration: s.allowLocalSelfRegistration,
      unmappedUserPolicy: s.unmappedUserPolicy,
      roleManagementMode: s.roleManagementMode ?? 'platform_managed',
      defaultTeamId: s.defaultTeamId,
      syncIntervalMinutes: s.syncIntervalMinutes,
      autoOffboardEnabled: s.autoOffboardEnabled,
    }));

    const authPosture = {
      localAuthEnabled: !idpConfig.bootstrapAdminRetired,
      bootstrapAdminRetired: Boolean(idpConfig.bootstrapAdminRetired),
      autoRedirectSso: Boolean(idpConfig.autoRedirectSso),
      requireAdminMfa: Boolean(idpConfig.requireAdminMfa),
    };

    const alertChannels = {
      slackConfigured: Boolean(opsSettings.slackWebhookUrl),
      teamsConfigured: Boolean(opsSettings.teamsWebhookUrl),
      emailRecipientsCount: opsSettings.alertEmailRecipients.length,
    };

    await recordAdminAudit(services, req, {
      action: 'ops.config_export',
      targetType: 'tenant_config',
      targetId: exported.schemaVersion,
      summary: `Exported sanitized tenant config (${exported.organizations.length} org, ${exported.businessUnits.length} BUs, ${exported.teams.length} teams, ${exported.models.length} models, ${sanitizedIdpSources.length} IdP sources)`,
    });

    reply.header('Cache-Control', 'no-store');
    return {
      ...exported,
      idpSources: sanitizedIdpSources,
      authPosture,
      alertChannels,
    };
  });

  app.post<{ Querystring: { dryRun?: string; prune?: string; applySecuritySettings?: string } }>(
    '/api/v1/ops/import-config',
    async (req, reply) => {
      if (!assertOrgAdmin(req, reply)) return;

      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      const normalizedBody =
        'config' in rawBody && rawBody.config && typeof rawBody.config === 'object'
          ? rawBody
          : { config: rawBody };

      const input = parseOrReply(TenantConfigImportInputSchema, normalizedBody, reply, (issue) =>
        explainModelLimit(issue, normalizedBody),
      );
      if (!input) return;

      const queryDryRun = String(req.query?.dryRun ?? '').trim().toLowerCase() === 'true';
      const dryRun = queryDryRun || input.dryRun === true;
      const queryPrune = String(req.query?.prune ?? '').trim().toLowerCase() === 'true';
      const prune = queryPrune || rawBody.prune === true;
      const queryApplySecurity =
        String(req.query?.applySecuritySettings ?? '').trim().toLowerCase() === 'true';
      const applySecuritySettings = queryApplySecurity || rawBody.applySecuritySettings === true;
      const cfg = input.config;
      const actorEmail = resolveActorEmail(req, 'org-admin');
      const warnings: string[] = [];

      const [
        existingOrgs,
        existingBus,
        existingTeams,
        existingPolicies,
        existingModels,
        existingMappings,
        existingPartners,
      ] = await Promise.all([
        services.repo.listOrganizations(),
        services.repo.listBusinessUnits(),
        services.repo.listTeams(),
        services.repo.listBudgetPolicies(),
        services.repo.listModels(),
        services.repo.listIdpGroupMappings(),
        services.repo.listPartnerConfigs(),
      ]);

      const existingOrgMap = new Map(existingOrgs.map((o) => [o.orgId, o]));
      const existingBuMap = new Map(existingBus.map((b) => [b.buId, b]));
      const existingTeamMap = new Map(existingTeams.map((t) => [t.teamId, t]));
      const existingPolicyMap = new Map(
        existingPolicies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]),
      );
      const existingModelMap = new Map(existingModels.map((m) => [m.modelId, m]));
      const existingMappingMap = new Map(
        existingMappings.map((m) => [`${m.idpProvider}:${m.idpGroupId.toLowerCase()}`, m]),
      );
      const existingPartnerById = new Map(existingPartners.map((p) => [p.partnerId, p]));
      const existingPartnerByIssuer = new Map(existingPartners.map((p) => [p.issuer, p]));

      const diff: {
        creates: string[];
        updates: string[];
        pruned: string[];
      } = { creates: [], updates: [], pruned: [] };

      for (const o of cfg.organizations) {
        (existingOrgMap.has(o.orgId) ? diff.updates : diff.creates).push(`org:${o.orgId}`);
      }
      for (const b of cfg.businessUnits) {
        (existingBuMap.has(b.buId) ? diff.updates : diff.creates).push(`bu:${b.buId}`);
      }
      for (const t of cfg.teams) {
        (existingTeamMap.has(t.teamId) ? diff.updates : diff.creates).push(`team:${t.teamId}`);
      }
      for (const p of cfg.budgetPolicies) {
        const key = `${p.scopeType}:${p.scopeId}`;
        (existingPolicyMap.has(key) ? diff.updates : diff.creates).push(`policy:${key}`);
      }
      for (const m of cfg.models) {
        (existingModelMap.has(m.modelId) ? diff.updates : diff.creates).push(`model:${m.modelId}`);
      }
      if (cfg.opsSettings) {
        diff.updates.push('ops_settings:default');
        if (cfg.opsSettings.slackWebhookUrl || cfg.opsSettings.teamsWebhookUrl) {
          warnings.push(
            'Imported opsSettings contains webhook URLs; webhooks are intentionally omitted from standard exports.',
          );
        }
      }
      if (cfg.idpConfig) {
        diff.updates.push(`idp_config:${cfg.idpConfig.activeProvider ?? 'default'}`);
      }
      for (const m of cfg.idpGroupMappings ?? []) {
        const key = `${m.idpProvider}:${m.idpGroupId.toLowerCase()}`;
        (existingMappingMap.has(key) && !input.replaceIdpGroupMappings
          ? diff.updates
          : diff.creates
        ).push(`idp_mapping:${key}`);
      }
      for (const p of cfg.partnerConfigs ?? []) {
        const exists =
          (p.partnerId && existingPartnerById.has(p.partnerId)) ||
          existingPartnerByIssuer.has(p.issuer);
        (exists ? diff.updates : diff.creates).push(`partner:${p.partnerId ?? p.issuer}`);
      }

      // Wave 3: GitOps Pruning Mode (`?prune=true` or `body.prune === true`)
      // Safely deactivates non-last active BUs/Teams and non-downgrade-target Models omitted from manifest.
      const busToPrune: string[] = [];
      const teamsToPrune: string[] = [];
      const modelsToPrune: string[] = [];

      if (prune) {
        if (cfg.businessUnits.length > 0) {
          const manifestBuIds = new Set(cfg.businessUnits.map((b) => b.buId));
          let projectedActiveBus = cfg.businessUnits.filter((b) => b.active !== false).length;
          const omittedActiveBus = existingBus.filter(
            (b) => b.active && !manifestBuIds.has(b.buId),
          );
          projectedActiveBus += omittedActiveBus.length;
          for (const b of omittedActiveBus) {
            if (projectedActiveBus <= 1) {
              warnings.push(
                `Skipping prune for business unit '${b.buId}' because at least one active business unit must remain.`,
              );
              continue;
            }
            busToPrune.push(b.buId);
            diff.pruned.push(`bu:${b.buId}`);
            projectedActiveBus -= 1;
          }
        }

        if (cfg.teams.length > 0) {
          const manifestTeamIds = new Set(cfg.teams.map((t) => t.teamId));
          let projectedActiveTeams = cfg.teams.filter((t) => t.active !== false).length;
          const omittedActiveTeams = existingTeams.filter(
            (t) => t.active && !manifestTeamIds.has(t.teamId),
          );
          projectedActiveTeams += omittedActiveTeams.length;
          for (const t of omittedActiveTeams) {
            if (projectedActiveTeams <= 1) {
              warnings.push(
                `Skipping prune for team '${t.teamId}' because at least one active team must remain.`,
              );
              continue;
            }
            teamsToPrune.push(t.teamId);
            diff.pruned.push(`team:${t.teamId}`);
            projectedActiveTeams -= 1;
          }
        }

        if (cfg.models.length > 0) {
          const manifestModelIds = new Set(cfg.models.map((m) => m.modelId));
          const protectedDowngradeTargets = new Set<string>(Object.values(DEFAULT_DOWNGRADE_MAP));
          for (const m of cfg.models) {
            if (m.downgradeTargetModelId) {
              protectedDowngradeTargets.add(m.downgradeTargetModelId);
            }
          }
          for (const m of existingModels) {
            if (manifestModelIds.has(m.modelId) && m.downgradeTargetModelId) {
              protectedDowngradeTargets.add(m.downgradeTargetModelId);
            }
          }
          for (const p of existingPolicies) {
            for (const targetId of Object.values(p.downgradeMap ?? {})) {
              if (targetId) protectedDowngradeTargets.add(targetId);
            }
          }
          for (const p of cfg.budgetPolicies) {
            for (const targetId of Object.values(p.downgradeMap ?? {})) {
              if (targetId) protectedDowngradeTargets.add(targetId);
            }
          }

          let projectedEnabledModels = cfg.models.filter((m) => m.enabled !== false).length;
          const omittedEnabledModels = existingModels.filter(
            (m) => m.enabled && !manifestModelIds.has(m.modelId),
          );
          projectedEnabledModels += omittedEnabledModels.length;

          for (const m of omittedEnabledModels) {
            if (protectedDowngradeTargets.has(m.modelId)) {
              warnings.push(
                `Skipping prune for model '${m.modelId}' because it is referenced as a budget downgrade target.`,
              );
              continue;
            }
            if (projectedEnabledModels <= 1) {
              warnings.push(
                `Skipping prune for model '${m.modelId}' because at least one enabled model must remain.`,
              );
              continue;
            }
            modelsToPrune.push(m.modelId);
            diff.pruned.push(`model:${m.modelId}`);
            projectedEnabledModels -= 1;
          }
        }
      }

      const prunedCounts = {
        businessUnits: busToPrune.length,
        teams: teamsToPrune.length,
        models: modelsToPrune.length,
      };

    const summary: TenantConfigImportResult['summary'] = {
      organizationsUpserted: cfg.organizations.length,
      businessUnitsUpserted: cfg.businessUnits.length,
      teamsUpserted: cfg.teams.length,
      policiesUpserted: cfg.budgetPolicies.length,
      modelsUpserted: cfg.models.length,
      opsSettingsUpdated: Boolean(cfg.opsSettings),
      idpConfigUpdated: Boolean(cfg.idpConfig),
      idpGroupMappingsUpserted: (cfg.idpGroupMappings ?? []).length,
      partnerConfigsUpserted: (cfg.partnerConfigs ?? []).length,
    };

    const appliedAt = new Date().toISOString();
    const modelsRequiringVerification: string[] = [];

    for (const m of cfg.models) {
      const existingModel = existingModelMap.get(m.modelId);
      // A file can hold only one of the two limits, so check it against the saved one. A dry run
      // has to refuse what the import would refuse.
      resolveModelLimits(m.modelId, m, existingModel);
      if (!existingModel) {
        modelsRequiringVerification.push(m.modelId);
      } else {
        const routingChanged = hasModelRoutingChanges(existingModel, m);
        const existingIsDraft = (existingModel.lifecycleStatus ?? 'active') === 'draft';
        const attemptsUnverifiedActivation =
          (existingIsDraft &&
            (m.enabled === true || (m.lifecycleStatus !== undefined && m.lifecycleStatus !== 'draft'))) ||
          (!existingModel.enabled &&
            m.enabled === true &&
            existingModel.lastLiveTestStatus !== 'passed');
        if (routingChanged || attemptsUnverifiedActivation) {
          modelsRequiringVerification.push(m.modelId);
        }
      }
    }
    if (modelsRequiringVerification.length > 0) {
      warnings.push(
        `Model(s) saved in 'draft' (enabled=false) pending pre-flight verification: ${modelsRequiringVerification.join(', ')}.`,
      );
    }

      // Pin any imported full Model Armor template resource name to the deployment GCP project.
      if (cfg.opsSettings?.modelArmorTemplateId) {
        const tplMatch = SAFE_MODEL_ARMOR_RESOURCE_REGEX.exec(
          cfg.opsSettings.modelArmorTemplateId.trim(),
        );
        const deploymentProject = resolveDeploymentGcpProjectId(services);
        if (tplMatch && deploymentProject && tplMatch[1] !== deploymentProject) {
          return reply.code(400).send({
            code: 'INVALID_TEMPLATE_ID',
            error: `Model Armor template must belong to deployment project '${deploymentProject}'.`,
          });
        }
      }

      // DNS-validating SSRF guard on all external URLs carried inside import-config.
      // Always validate imported model `apiBase` against the EXISTING persisted VPC posture
      // (never the incoming `cfg.opsSettings.allowPrivateVpcEndpoints`) to prevent same-payload bypass.
      const currentOpsForImport = await services.repo.getOpsSettings();
      const currentIdpForImport = await services.repo.getIdpConfig();
      const effectiveAllowPrivateVpc = currentOpsForImport.allowPrivateVpcEndpoints ?? false;
      const effectiveAllowedPrivateHosts = currentOpsForImport.allowedPrivateEndpointHosts ?? [];
      const skipDnsForImport = services.config.nodeEnv === 'test';

      const ignoredSecurityFields: string[] = [];
      if (!applySecuritySettings && cfg.opsSettings) {
        const curOpsRec = currentOpsForImport as unknown as Record<string, unknown>;
        const inOpsRec = cfg.opsSettings as unknown as Record<string, unknown>;
        for (const field of OPS_SECURITY_SETTING_FIELDS) {
          if (inOpsRec[field] === undefined) continue;
          if (JSON.stringify(inOpsRec[field]) !== JSON.stringify(curOpsRec[field])) {
            ignoredSecurityFields.push(`opsSettings.${field}`);
          }
        }
      }
      if (!applySecuritySettings && cfg.idpConfig) {
        const curIdpRec = currentIdpForImport as unknown as Record<string, unknown>;
        const inIdpRec = cfg.idpConfig as unknown as Record<string, unknown>;
        for (const field of IDP_SECURITY_SETTING_FIELDS) {
          if (inIdpRec[field] === undefined) continue;
          if (JSON.stringify(inIdpRec[field]) !== JSON.stringify(curIdpRec[field])) {
            ignoredSecurityFields.push(`idpConfig.${field}`);
          }
        }
      }
      if (ignoredSecurityFields.length > 0) {
        warnings.push(
          `Ignored security-sensitive field(s) because applySecuritySettings=true was not passed: ${ignoredSecurityFields.join(', ')}.`,
        );
      }

      for (const m of cfg.models) {
        if (m.extraHeaders !== undefined) {
          try {
            validateAndNormalizeExtraHeaders(m.extraHeaders);
          } catch (err) {
            return reply.code(400).send({
              error: `Model '${m.modelId}': ${err instanceof Error ? err.message : 'Invalid custom extraHeaders.'}`,
              code: 'INVALID_EXTRA_HEADERS',
            });
          }
        }
        if (m.apiBase && m.apiBase.trim().length > 0) {
          const check = effectiveAllowPrivateVpc
            ? await assertSafeModelApiBaseWithDns(m.apiBase, {
                allowPrivateVpc: true,
                allowedPrivateHosts: effectiveAllowedPrivateHosts,
                skipDnsLookup: skipDnsForImport,
              })
            : await assertSafePublicHttpsUrlWithDns(m.apiBase, {
                skipDnsLookup: skipDnsForImport,
                label: `Model '${m.modelId}' apiBase`,
              });
          if (!check.ok) {
            return reply.code(400).send({
              error: check.error,
              code: 'UNSAFE_IMPORT_URL',
            });
          }
        }
      }

      const normalizeOptionalHttpsCandidate = (raw: string | null | undefined): string | null => {
        const trimmed = (raw ?? '').trim();
        if (!trimmed) return null;
        if (/^https?:\/\//i.test(trimmed)) return trimmed;
        return `https://${trimmed}`;
      };
      const isProd = services.config.nodeEnv === 'production';
      const publicUrlsToValidate: Array<{ label: string; url: string | null | undefined }> = [
        { label: 'opsSettings.slackWebhookUrl', url: cfg.opsSettings?.slackWebhookUrl },
        { label: 'opsSettings.teamsWebhookUrl', url: cfg.opsSettings?.teamsWebhookUrl },
        { label: 'opsSettings.extensionMarketplaceUrl', url: cfg.opsSettings?.extensionMarketplaceUrl },
        { label: 'opsSettings.hostedCloudIdeUrl', url: cfg.opsSettings?.hostedCloudIdeUrl },
        ...(isProd
          ? [
              {
                label: 'opsSettings.controlPlaneHost',
                url: normalizeOptionalHttpsCandidate(cfg.opsSettings?.controlPlaneHost),
              },
              {
                label: 'opsSettings.gatewayPublicHost',
                url: normalizeOptionalHttpsCandidate(cfg.opsSettings?.gatewayPublicHost),
              },
              {
                label: 'opsSettings.officialDownloadDomain',
                url: normalizeOptionalHttpsCandidate(cfg.opsSettings?.officialDownloadDomain),
              },
            ]
          : []),
        { label: 'idpConfig.entraIssuerUrl', url: cfg.idpConfig?.entraIssuerUrl },
        { label: 'idpConfig.oidcIssuerUrl', url: cfg.idpConfig?.oidcIssuerUrl },
        { label: 'idpConfig.samlSsoUrl', url: cfg.idpConfig?.samlSsoUrl },
        { label: 'idpConfig.samlMetadataUrl', url: cfg.idpConfig?.samlMetadataUrl },
        ...(cfg.partnerConfigs ?? []).flatMap((p) => {
          const items: Array<{ label: string; url: string | null | undefined }> = [
            { label: `partnerConfigs[${p.partnerId ?? p.name}].jwksUrl`, url: p.jwksUrl },
          ];
          if (p.issuer && /^https?:\/\//i.test(p.issuer.trim())) {
            items.push({
              label: `partnerConfigs[${p.partnerId ?? p.name}].issuer`,
              url: p.issuer,
            });
          }
          return items;
        }),
      ];
      for (const entry of publicUrlsToValidate) {
        const trimmed = entry.url?.trim();
        if (!trimmed) continue;
        const check = await assertSafePublicHttpsUrlWithDns(trimmed, {
          skipDnsLookup: skipDnsForImport,
          label: entry.label,
        });
        if (!check.ok) {
          return reply.code(400).send({
            error: check.error,
            code: 'UNSAFE_IMPORT_URL',
          });
        }
      }

      // Anti-lockout guard on tenant config import: NEVER allow config import to retire
      // Platform Auth without passing post-patch verified org_admin SSO checks, and NEVER allow
      // deconfiguring the last active external IdP while Platform Auth is already disabled.
      if (cfg.idpConfig) {
        if (
          applySecuritySettings &&
          services.config.authMode === 'gcp_identity' &&
          (cfg.idpConfig.localAuthEnabled === true || cfg.idpConfig.bootstrapAdminRetired === false)
        ) {
          return reply.code(400).send({
            error: 'Local password authentication cannot be enabled when AUTH_MODE=gcp_identity.',
            code: 'LOCAL_AUTH_FORBIDDEN_IN_GCP_IDENTITY',
          });
        }
        const effectiveIdpPatchForImport: typeof cfg.idpConfig = { ...cfg.idpConfig };
        if (!applySecuritySettings) {
          const rec = effectiveIdpPatchForImport as unknown as Record<string, unknown>;
          for (const field of IDP_SECURITY_SETTING_FIELDS) {
            delete rec[field];
          }
        }
        const safetyCheck = await validateIdpConfigPostureSafety(
          services,
          req,
          currentIdpForImport,
          effectiveIdpPatchForImport,
        );
        if (!safetyCheck.ok) {
          return reply.code(safetyCheck.statusCode).send({
            error: safetyCheck.error,
            code: safetyCheck.code,
            ...(safetyCheck.blockers ? { blockers: safetyCheck.blockers } : {}),
          });
        }
      }

      if (cfg.opsSettings && typeof cfg.opsSettings.minClientVersion === 'string' && cfg.opsSettings.minClientVersion.length > 0) {
        const currentOps = await services.repo.getOpsSettings();
        const servedVersion = await resolveServedClientVersion(services, currentOps);
        if (
          /^\d+\.\d+\.\d+$/.test(servedVersion) &&
          compareSemver(cfg.opsSettings.minClientVersion, servedVersion) > 0
        ) {
          return reply.code(400).send({
            code: 'MIN_VERSION_TOO_HIGH',
            error: `Your server hands out version ${servedVersion}. A higher minimum would stop everyone.`,
          });
        }
      }

      if (!dryRun) {
      const policiesToSync: BudgetPolicy[] = [];
      let revocationPlanOnImport: UnlinkedLocalRevocationPlan | null = null;
      let savedIdpConfig: IdpConfig | null = null;

      const updatedOpsSettings = await services.repo.withTransaction(async () => {
        let savedOpsSettings: OpsSettings | null = null;
        for (const o of cfg.organizations) {
          if (await services.repo.getOrganization(o.orgId)) {
            await services.repo.updateOrganization(o.orgId, {
              name: o.name,
              costCenter: o.costCenter ?? null,
              active: o.active,
            });
          } else {
            await services.repo.createOrganization({
              orgId: o.orgId,
              name: o.name,
              costCenter: o.costCenter ?? null,
            });
            if (o.active === false) {
              await services.repo.updateOrganization(o.orgId, { active: false });
            }
          }
        }

        for (const b of cfg.businessUnits) {
          if (await services.repo.getBusinessUnit(b.buId)) {
            await services.repo.updateBusinessUnit(b.buId, {
              name: b.name,
              costCenter: b.costCenter ?? null,
              buAdminEmail: b.buAdminEmail ?? null,
              active: b.active,
            });
          } else {
            await services.repo.createBusinessUnit({
              buId: b.buId,
              orgId: b.orgId,
              name: b.name,
              costCenter: b.costCenter ?? null,
              buAdminEmail: b.buAdminEmail ?? null,
            });
            if (b.active === false) {
              await services.repo.updateBusinessUnit(b.buId, { active: false });
            }
          }
        }

        for (const t of cfg.teams) {
          if (await services.repo.getTeam(t.teamId)) {
            await services.repo.updateTeam(t.teamId, {
              buId: t.buId,
              name: t.name,
              managerEmail: t.managerEmail,
              litellmTeamId: t.litellmTeamId ?? null,
              active: t.active,
              expiresAt: t.expiresAt ?? null,
            });
          } else {
            await services.repo.createTeam({
              teamId: t.teamId,
              orgId: t.orgId,
              buId: t.buId,
              name: t.name,
              managerEmail: t.managerEmail,
              litellmTeamId: t.litellmTeamId ?? null,
              expiresAt: t.expiresAt ?? null,
            });
            if (t.active === false) {
              await services.repo.updateTeam(t.teamId, { active: false });
            }
          }
        }

        for (const p of cfg.budgetPolicies) {
          const existing = await services.repo.getBudgetPolicy(p.scopeType, p.scopeId);
          const saved = await services.repo.upsertBudgetPolicy(p.scopeType, p.scopeId, {
            monthlyUsdLimit: p.monthlyUsdLimit,
            monthlyUncapped: p.monthlyUncapped,
            dailyUsdLimit: p.dailyUsdLimit,
            alertPct1: p.alertPct1,
            alertPct2: p.alertPct2,
            downgradePct: p.downgradePct,
            hardStopPct: p.hardStopPct,
            downgradeMap: p.downgradeMap ?? existing?.downgradeMap ?? { ...DEFAULT_DOWNGRADE_MAP },
            resetTimezone: p.resetTimezone ?? existing?.resetTimezone,
            tpmLimit: p.tpmLimit,
            rpmLimit: p.rpmLimit,
            maxParallelRequests: p.maxParallelRequests,
            allowedModelIds: p.allowedModelIds,
            updatedBy: actorEmail,
          });
          policiesToSync.push(saved);
        }

        for (const m of cfg.models) {
          const {
            inlineApiKey: _omitInlineApiKey,
            verificationToken: _omitVerificationToken,
            ...safeModelImport
          } = m;
          const existingModel = await services.repo.getModel(m.modelId);
          if (existingModel) {
            const routingChanged = hasModelRoutingChanges(existingModel, safeModelImport);
            const existingIsDraft = (existingModel.lifecycleStatus ?? 'active') === 'draft';
            const attemptsUnverifiedActivation =
              (existingIsDraft &&
                (safeModelImport.enabled === true ||
                  (safeModelImport.lifecycleStatus !== undefined &&
                    safeModelImport.lifecycleStatus !== 'draft'))) ||
              (!existingModel.enabled &&
                safeModelImport.enabled === true &&
                existingModel.lastLiveTestStatus !== 'passed');
            const forceDraft = routingChanged || attemptsUnverifiedActivation;
            const nextBackend =
              safeModelImport.deploymentBackend ??
              existingModel.deploymentBackend ??
              'vertex_model_garden_maas';
            const nextProvider = safeModelImport.provider ?? existingModel.provider;
            const boundaries = classifyModelBoundaries(nextBackend, nextProvider);
            const nextLifecycle = forceDraft
              ? 'draft'
              : (safeModelImport.lifecycleStatus ?? existingModel.lifecycleStatus ?? 'active');
            const nextEnabled = forceDraft ? false : safeModelImport.enabled;

            await services.repo.updateModel(m.modelId, {
              displayName: safeModelImport.displayName,
              provider: nextProvider,
              tier: safeModelImport.tier,
              enabled: nextEnabled,
              inputUsdPer1m: safeModelImport.inputUsdPer1m,
              outputUsdPer1m: safeModelImport.outputUsdPer1m,
              cachedInputUsdPer1m: safeModelImport.cachedInputUsdPer1m,
              ...(safeModelImport.cacheWriteUsdPer1m !== undefined
                ? { cacheWriteUsdPer1m: safeModelImport.cacheWriteUsdPer1m }
                : {}),
              ...(safeModelImport.cacheWriteEffectiveAt !== undefined
                ? { cacheWriteEffectiveAt: safeModelImport.cacheWriteEffectiveAt }
                : {}),
              thinkingOutputUsdPer1m: safeModelImport.thinkingOutputUsdPer1m,
              longContextThreshold: safeModelImport.longContextThreshold,
              longContextMultiplier: safeModelImport.longContextMultiplier,
              downgradeTargetModelId: safeModelImport.downgradeTargetModelId,
              ...(safeModelImport.effortLevels !== undefined
                ? { effortLevels: safeModelImport.effortLevels }
                : {}),
              contextWindowTokens: safeModelImport.contextWindowTokens,
              maxOutputTokens: safeModelImport.maxOutputTokens,
              supportsImages: safeModelImport.supportsImages,
              ...(safeModelImport.deploymentBackend !== undefined
                ? { deploymentBackend: safeModelImport.deploymentBackend }
                : {}),
              ...(safeModelImport.wireProtocol !== undefined
                ? { wireProtocol: safeModelImport.wireProtocol }
                : {}),
              ...(safeModelImport.upstreamModelId !== undefined
                ? { upstreamModelId: safeModelImport.upstreamModelId }
                : {}),
              ...(safeModelImport.vertexProject !== undefined
                ? { vertexProject: safeModelImport.vertexProject }
                : {}),
              ...(safeModelImport.vertexLocation !== undefined
                ? { vertexLocation: safeModelImport.vertexLocation }
                : {}),
              ...(safeModelImport.vertexEndpointId !== undefined
                ? { vertexEndpointId: safeModelImport.vertexEndpointId }
                : {}),
              ...(safeModelImport.apiBase !== undefined ? { apiBase: safeModelImport.apiBase } : {}),
              ...(safeModelImport.apiVersion !== undefined
                ? { apiVersion: safeModelImport.apiVersion }
                : {}),
              ...(safeModelImport.awsRegion !== undefined
                ? { awsRegion: safeModelImport.awsRegion }
                : {}),
              egressBoundary: boundaries.egressBoundary,
              billingReconciliation: boundaries.billingReconciliation,
              lifecycleStatus: nextLifecycle,
              ...(forceDraft
                ? {
                    lastLiveTestAt: null,
                    lastLiveTestStatus: null,
                    lastLiveTestLatencyMs: null,
                    lastLiveTestError: null,
                    lastLiveTestRemediation: null,
                  }
                : {}),
            });
          } else {
            // Hard pre-flight gate: newly imported models MUST start in 'draft' (enabled=false)
            // until an admin runs Through-Gateway verification & promotes them.
            const nextBackend = safeModelImport.deploymentBackend ?? 'vertex_model_garden_maas';
            const boundaries = classifyModelBoundaries(nextBackend, safeModelImport.provider);
            let validatedCredentialId = safeModelImport.credentialId ?? null;
            if (validatedCredentialId) {
              const existingCred = await services.repo.getProviderCredential(validatedCredentialId);
              if (!existingCred) {
                warnings.push(
                  `Cleared unknown credentialId '${validatedCredentialId}' on imported model '${m.modelId}'.`,
                );
                validatedCredentialId = null;
              }
            }
            await services.repo.createModel({
              ...safeModelImport,
              credentialId: validatedCredentialId,
              enabled: false,
              lifecycleStatus: 'draft',
              deploymentBackend: nextBackend,
              wireProtocol: safeModelImport.wireProtocol ?? boundaries.defaultWireProtocol,
              egressBoundary: boundaries.egressBoundary,
              billingReconciliation: boundaries.billingReconciliation,
              litellmModelId: null,
              lastLiveTestAt: null,
              lastLiveTestStatus: null,
              lastLiveTestLatencyMs: null,
              lastLiveTestError: null,
              lastLiveTestRemediation: null,
            });
          }
        }

        if (cfg.opsSettings) {
          const { expectedUpdatedAt: _ignoreExpected, ...rawOpsPatch } = cfg.opsSettings;
          const safeOpsPatch: Record<string, unknown> = { ...rawOpsPatch };
          if (!applySecuritySettings) {
            for (const field of OPS_SECURITY_SETTING_FIELDS) {
              delete safeOpsPatch[field];
            }
          }
          for (const field of ['slackWebhookUrl', 'teamsWebhookUrl'] as const) {
            const incoming = safeOpsPatch[field];
            if (incoming === undefined) continue;
            const trimmed = typeof incoming === 'string' ? incoming.trim() : '';
            if (!trimmed) {
              safeOpsPatch[field] = null;
              continue;
            }
            const curRaw = currentOpsForImport[field];
            const curPlain = decryptWebhookUrl(curRaw, services.config, services.sessionSecret);
            if (curPlain && trimmed === curPlain && isEncryptedWebhookUrl(curRaw)) {
              delete safeOpsPatch[field];
              continue;
            }
            safeOpsPatch[field] = encryptWebhookUrl(
              trimmed,
              services.config,
              services.sessionSecret,
            );
          }
          savedOpsSettings = await services.repo.upsertOpsSettings({
            ...(safeOpsPatch as Partial<typeof rawOpsPatch>),
            updatedBy: actorEmail,
          });
        }

        if (cfg.idpConfig) {
          const beforeImportIdp = await services.repo.getIdpConfig();
          const safeIdpPatch: Record<string, unknown> = { ...cfg.idpConfig };
          if (!applySecuritySettings) {
            for (const field of IDP_SECURITY_SETTING_FIELDS) {
              delete safeIdpPatch[field];
            }
          }
          const disablingOnImport =
            applySecuritySettings &&
            (safeIdpPatch.bootstrapAdminRetired === true ||
              safeIdpPatch.localAuthEnabled === false) &&
            !beforeImportIdp.bootstrapAdminRetired;
          savedIdpConfig = await services.repo.upsertIdpConfig({
            ...(safeIdpPatch as Partial<typeof cfg.idpConfig>),
            ...(disablingOnImport ? { allowLocalSelfRegistration: false } : {}),
          });
          if (disablingOnImport) {
            revocationPlanOnImport = await revokeUnlinkedLocalUserCredentialsDb(
              services,
              'idp_only_cutover',
            );
          }
        }

        if (input.replaceIdpGroupMappings) {
          await services.repo.deleteAllIdpGroupMappings();
        }
        const currentMappings = await services.repo.listIdpGroupMappings();
        const currentByKey = new Map(
          currentMappings.map((m) => [`${m.idpProvider}:${m.idpGroupId.toLowerCase()}`, m]),
        );
        for (const m of cfg.idpGroupMappings ?? []) {
          const key = `${m.idpProvider}:${m.idpGroupId.toLowerCase()}`;
          const existing = currentByKey.get(key);
          if (existing) {
            await services.repo.updateIdpGroupMapping(existing.mappingId, {
              idpGroupName: m.idpGroupName,
              buId: m.buId,
              teamId: m.teamId,
              assignedRole: m.assignedRole,
              priority: m.priority,
            });
          } else {
            const created = await services.repo.createIdpGroupMapping(m);
            currentByKey.set(key, created);
          }
        }

        for (const p of cfg.partnerConfigs ?? []) {
          const existing =
            (p.partnerId ? await services.repo.getPartnerConfig(p.partnerId) : null) ??
            (await services.repo.getPartnerConfigByIssuer(p.issuer));
          if (existing) {
            await services.repo.updatePartnerConfig(existing.partnerId, {
              name: p.name,
              enabled: p.enabled,
              issuer: p.issuer,
              audience: p.audience,
              verificationMethod: p.verificationMethod,
              jwksUrl: p.jwksUrl,
              publicKeyPem: p.publicKeyPem,
              secretEnvVar: p.secretEnvVar,
              citizenIdClaim: p.citizenIdClaim,
              emailDomainFallback: p.emailDomainFallback,
              defaultTeamId: p.defaultTeamId,
              allowedTeamIds: p.allowedTeamIds,
              allowAutoProvision: p.allowAutoProvision,
              defaultMonthlyUsdLimit: p.defaultMonthlyUsdLimit,
              defaultDailyUsdLimit: p.defaultDailyUsdLimit,
              maxParallelRequests: p.maxParallelRequests,
            });
          } else {
            await services.repo.createPartnerConfig(p);
          }
        }

        if (prune) {
          for (const teamId of teamsToPrune) {
            await services.repo.updateTeam(teamId, { active: false });
          }
          for (const buId of busToPrune) {
            await services.repo.updateBusinessUnit(buId, { active: false });
          }
          for (const modelId of modelsToPrune) {
            await services.repo.updateModel(modelId, { enabled: false });
          }
        }
        return savedOpsSettings;
      });

      if (revocationPlanOnImport) {
        await flushUnlinkedLocalRevocations(services, revocationPlanOnImport, 'idp_only_cutover');
      }
      for (const pol of policiesToSync) {
        await services.budgetEngine.syncPolicyToRedis(pol);
      }
      if (cfg.models.length > 0 || modelsToPrune.length > 0) {
        await services.budgetEngine.syncAllModelsToRedis();
      }
      if (updatedOpsSettings) {
        await services.budgetEngine.syncOpsSettingsToRedis(updatedOpsSettings);
      }

      const opsDiff = updatedOpsSettings
        ? buildOpsSettingsAuditDiff(
            {
              ...currentOpsForImport,
              slackWebhookUrl: decryptWebhookUrl(
                currentOpsForImport.slackWebhookUrl,
                services.config,
                services.sessionSecret,
              ),
              teamsWebhookUrl: decryptWebhookUrl(
                currentOpsForImport.teamsWebhookUrl,
                services.config,
                services.sessionSecret,
              ),
            },
            {
              ...updatedOpsSettings,
              slackWebhookUrl: decryptWebhookUrl(
                updatedOpsSettings.slackWebhookUrl,
                services.config,
                services.sessionSecret,
              ),
              teamsWebhookUrl: decryptWebhookUrl(
                updatedOpsSettings.teamsWebhookUrl,
                services.config,
                services.sessionSecret,
              ),
            },
          )
        : null;
      const idpDiff = savedIdpConfig
        ? buildIdpConfigAuditDiff(currentIdpForImport, savedIdpConfig)
        : null;

      await recordAdminAudit(services, req, {
        action: 'ops.config_import',
        targetType: 'tenant_config',
        targetId: cfg.schemaVersion,
        buId: null,
        summary: `Imported tenant config v${cfg.schemaVersion}: orgs=${summary.organizationsUpserted}, bus=${summary.businessUnitsUpserted}, teams=${summary.teamsUpserted}, policies=${summary.policiesUpserted}, models=${summary.modelsUpserted}${prune ? `, pruned=${diff.pruned.length}` : ''}${ignoredSecurityFields.length > 0 ? `, ignoredSecurity=${ignoredSecurityFields.length}` : ''}`,
        before: {
          ...(opsDiff && opsDiff.changedFields.length > 0 ? { opsSettings: opsDiff.before } : {}),
          ...(idpDiff && idpDiff.changedFields.length > 0 ? { idpConfig: idpDiff.before } : {}),
        },
        after: {
          summary,
          warnings,
          prune,
          pruned: diff.pruned,
          prunedCounts,
          applySecuritySettings,
          ignoredSecurityFields,
          ...(opsDiff && opsDiff.changedFields.length > 0
            ? { opsSettingsChanged: opsDiff.changedFields, opsSettings: opsDiff.after }
            : {}),
          ...(idpDiff && idpDiff.changedFields.length > 0
            ? { idpConfigChanged: idpDiff.changedFields, idpConfig: idpDiff.after }
            : {}),
        },
      });
    }

    const result: TenantConfigImportResult & {
      prune: boolean;
      pruned: string[];
      prunedCounts: { businessUnits: number; teams: number; models: number };
      diff: { creates: string[]; updates: string[]; pruned: string[] };
      requiresVerification: boolean;
      modelsRequiringVerification: string[];
    } = {
      dryRun,
      prune,
      appliedAt,
      summary,
      warnings,
      pruned: diff.pruned,
      prunedCounts,
      diff,
      requiresVerification: modelsRequiringVerification.length > 0,
      modelsRequiringVerification,
    };
    return result;
    },
  );
}
