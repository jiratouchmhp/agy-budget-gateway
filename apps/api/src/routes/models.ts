import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  CreateModelCatalogInputSchema,
  CreateProviderCredentialInputSchema,
  DirectPaygoMdmQuerySchema,
  ModelCandidateTestInputSchema,
  ModelLiveTestInputSchema,
  MtlsMdmQuerySchema,
  PromoteModelLifecycleInputSchema,
  RevokePhase1KeysInputSchema,
  RotateProviderCredentialInputSchema,
  TestProviderCredentialInputSchema,
  TestTelemetrySourceInputSchema,
  TestWebhookInputSchema,
  UpdateModelCatalogInputSchema,
  UpdateOpsSettingsInputSchema,
  UpdateProviderCredentialInputSchema,
  computeCostBreakdown,
  containsEnvInterpolation,
  isSafeHttpsIssuerUrl,
  resolveModelAlias,
  type BudgetDecision,
  type ComponentHealthCheck,
  type EnabledOidcSourceSummary,
  type ExpiringCredentialAlert,
  type IdpProvider,
  type ModelArmorVerdict,
  type ModelCatalogEntry,
  type ModelDeploymentBackend,
  type ModelLifecycleStatus,
  type ModelLiveTestResponse,
  type ModelRouteSyncStatus,
  type OpsCapabilities,
  type OpsHealthSummaryResponse,
  type ProviderCredentialStatus,
  type RevokePhase1KeysResponse,
  type TestTelemetrySourceResponse,
  type TestWebhookResponse,
  type User,
  type WorkstationOs,
} from '@agy/shared';
import { isStandaloneIdpProvider } from '../config.js';
import {
  describeAlertDelivery,
  getEmailTransport,
  sendTestEmail,
} from '../services/alertDispatcher.js';
import type { ExtendedGatewaySloSummary } from '../services/bigqueryTelemetry.js';
import type {
  LiteLlmDetailedModelInfo,
  LiteLlmRegisterModelPayload,
} from '../services/litellmClient.js';
import {
  describeScheduledChecks,
  getLastMaintenanceRun,
  type MaintenanceRun,
} from '../services/maintenance.js';
import {
  assertSafeModelApiBase,
  buildLiteLlmModelPayload,
  checkModelOnboardingReadiness,
  classifyModelBoundaries,
  computeCandidateSpecFingerprint,
  discoverModelGardenCatalog,
  maskApiKey,
  resolveDeploymentGcpProjectId,
  runModelCandidateLiveTest,
  testProviderCredentialLive,
  validateExternalSecretManagerRef,
  verifyModelVerificationToken,
} from '../services/modelOnboardingService.js';
import {
  getAuthenticatedUser,
  hasAgyConnectBinaries,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  resolvePublicEndpoints,
  type AppServices,
} from './context.js';
import { resolveOidcClientConfig, resolveOidcClientConfigForSource } from './oidcSso.js';
import { resolveScimBaseUrl } from './scim.js';

function getOidcProviderLabel(provider: IdpProvider): string {
  switch (provider) {
    case 'gcp_cloud_identity':
      return 'Google Workspace';
    case 'entra_id':
      return 'Microsoft Entra ID';
    case 'generic_oidc':
      return 'Corporate SSO';
    case 'saml_sso':
      return 'SAML 2.0 SSO';
    case 'standalone_local':
    case 'self_serve':
      return 'Standalone Local';
  }
}

function sanitizeRouteError(raw: string, candidateSecret?: string | null): string {
  let out = raw;
  if (candidateSecret && candidateSecret.trim().length >= 4) {
    const trimmed = candidateSecret.trim();
    out = out.split(trimmed).join('[REDACTED]');
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  return out
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED_KEY]')
    .replace(/AIza[A-Za-z0-9_-]{16,}/g, '[REDACTED_KEY]')
    .replace(/xai-[A-Za-z0-9_-]{8,}/g, '[REDACTED_KEY]');
}

function findDetailedModelMatch(
  model: ModelCatalogEntry,
  detailedModels: LiteLlmDetailedModelInfo[] | null,
): LiteLlmDetailedModelInfo | null {
  if (!detailedModels || detailedModels.length === 0) return null;
  if (model.litellmModelId) {
    const byId = detailedModels.find((d) => d.litellmModelId === model.litellmModelId);
    if (byId) return byId;
  }
  const canonical = resolveModelAlias(model.modelId);
  const nameMatches = detailedModels.filter(
    (d) => d.modelName === model.modelId || resolveModelAlias(d.modelName) === canonical,
  );
  if (nameMatches.length === 0) return null;
  return nameMatches.find((d) => d.isDbModel) ?? nameMatches[0];
}

async function ensureModelInPilotTeamAllowlists(
  services: AppServices,
  modelId: string,
  pilotTeamIds: string[],
  actorEmail: string,
): Promise<string[]> {
  const uniqueTeamIds = Array.from(new Set(pilotTeamIds.map((id) => id.trim()).filter(Boolean)));
  if (uniqueTeamIds.length === 0) return [];

  const allModels = await services.repo.listModels();
  const baseEnabledIds = allModels
    .filter((m) => m.enabled && (m.lifecycleStatus ?? 'active') !== 'pilot' && m.modelId !== modelId)
    .map((m) => m.modelId);

  const updatedTeams: string[] = [];
  for (const teamId of uniqueTeamIds) {
    const team = await services.repo.getTeam(teamId);
    if (!team) continue;
    const existingPolicy = await services.repo.getBudgetPolicy('team', teamId);
    const currentAllowed = existingPolicy?.allowedModelIds ?? null;
    if (currentAllowed && currentAllowed.includes(modelId)) {
      continue;
    }
    const nextAllowed =
      currentAllowed && currentAllowed.length > 0
        ? Array.from(new Set([...currentAllowed, modelId])).slice(0, 64)
        : Array.from(new Set([...baseEnabledIds, modelId])).slice(0, 64);

    const saved = await services.repo.upsertBudgetPolicy('team', teamId, {
      monthlyUsdLimit: existingPolicy?.monthlyUsdLimit ?? 1_000,
      monthlyUncapped: existingPolicy?.monthlyUncapped,
      dailyUsdLimit: existingPolicy?.dailyUsdLimit ?? null,
      alertPct1: existingPolicy?.alertPct1,
      alertPct2: existingPolicy?.alertPct2,
      downgradePct: existingPolicy?.downgradePct,
      hardStopPct: existingPolicy?.hardStopPct,
      downgradeMap: existingPolicy?.downgradeMap,
      tempTopupUsd: existingPolicy?.tempTopupUsd,
      tempTopupExpiresAt: existingPolicy?.tempTopupExpiresAt,
      activeTopupGrants: existingPolicy?.activeTopupGrants,
      resetTimezone: existingPolicy?.resetTimezone,
      tpmLimit: existingPolicy?.tpmLimit,
      rpmLimit: existingPolicy?.rpmLimit,
      maxParallelRequests: existingPolicy?.maxParallelRequests,
      allowedModelIds: nextAllowed,
      updatedBy: actorEmail,
    });
    await services.budgetEngine.syncPolicyToRedis(saved);
    updatedTeams.push(teamId);
  }
  return updatedTeams;
}

async function findDowngradeTargetReferences(
  services: AppServices,
  modelId: string,
): Promise<{ referencingModels: string[]; referencingPoliciesCount: number }> {
  const [allModels, allPolicies] = await Promise.all([
    services.repo.listModels(),
    services.repo.listBudgetPolicies(),
  ]);
  const referencingModels = allModels
    .filter(
      (m) => m.enabled && m.modelId !== modelId && m.downgradeTargetModelId === modelId,
    )
    .map((m) => m.modelId);
  const referencingPolicies = allPolicies.filter((p) =>
    Object.values(p.downgradeMap ?? {}).includes(modelId),
  );
  return {
    referencingModels,
    referencingPoliciesCount: referencingPolicies.length,
  };
}

export async function buildOpsCapabilities(services: AppServices): Promise<OpsCapabilities> {
  const [
    opsSettings,
    onboardingState,
    idpConfig,
    allIdpSources,
    controlPlaneServiceAccountEmail,
    activePhase1Keys,
    activeEnrolledDevices,
  ] = await Promise.all([
    services.repo.getOpsSettings(),
    services.repo.getOnboardingState(),
    services.repo.getIdpConfig(),
    services.repo.listIdpSources(),
    services.idpDirectorySync.getControlPlaneServiceAccountEmail(),
    services.repo.listIssuedKeys({ activeOnly: true, authPhase: 'phase1_portal' }),
    services.repo.listEnrolledDevices({ status: 'active', page: 1, pageSize: 1 }),
  ]);
  const billingExportConfigured = Boolean(
    (opsSettings.bqBillingExportTable || services.config.bqBillingExportTable || '').trim(),
  );
  const directVertexPaygConfigured = Boolean(
    (
      opsSettings.bqAgyVertexDirectTable ||
      services.config.bqAgyVertexDirectTable ||
      opsSettings.bqAgyVertexAuditTable ||
      services.config.bqAgyVertexAuditTable ||
      ''
    ).trim(),
  );
  const enabledOidcSources: EnabledOidcSourceSummary[] = [];
  for (const source of allIdpSources) {
    if (!source.enabled || isStandaloneIdpProvider(source.provider)) continue;
    const sourceOidcCfg = resolveOidcClientConfigForSource(source, idpConfig, services.config);
    if (
      sourceOidcCfg &&
      sourceOidcCfg.clientId.length > 0 &&
      sourceOidcCfg.issuer.length > 0 &&
      isSafeHttpsIssuerUrl(sourceOidcCfg.issuer)
    ) {
      enabledOidcSources.push({
        sourceId: source.sourceId,
        name: source.name,
        provider: source.provider,
        isPrimary: source.isPrimary,
        allowedDomains: source.allowedDomains,
      });
    }
  }
  const oidcCfg = resolveOidcClientConfig(idpConfig, services.config);
  const primaryOidcSsoReady = Boolean(
    oidcCfg &&
      oidcCfg.clientId.length > 0 &&
      oidcCfg.issuer.length > 0 &&
      isSafeHttpsIssuerUrl(oidcCfg.issuer),
  );
  const oidcSsoReady = primaryOidcSsoReady || enabledOidcSources.length > 0;
  const endpoints = resolvePublicEndpoints(opsSettings, services.config);
  const agyConnectBinariesAvailable = hasAgyConnectBinaries(services.config.clientDownloadsDir);
  return {
    authMode: services.config.authMode,
    seedMode: services.config.seedMode,
    enableGatewaySimulator: services.config.enableGatewaySimulator,
    liveGatewayConnected: services.litellmClient.isRemote,
    telemetrySource: services.bqTelemetry.isFinOpsEnabled ? 'bigquery' : 'sql',
    socViewerEnabled: services.bqTelemetry.isSocEnabled || !services.bqTelemetry.isFinOpsEnabled,
    billingExportConfigured,
    selfServeInviteRequired: services.config.selfServeInviteCode.length > 0,
    selfServeAllowedDomains: services.config.selfServeAllowedDomains,
    onboardingCompleted: onboardingState.completed,
    activeIdpProvider: idpConfig.activeProvider,
    oidcSsoReady,
    oidcProviderLabel: primaryOidcSsoReady
      ? getOidcProviderLabel(idpConfig.activeProvider)
      : enabledOidcSources.length > 0
        ? getOidcProviderLabel(enabledOidcSources[0].provider)
        : getOidcProviderLabel(idpConfig.activeProvider),
    unmappedUserPolicy: idpConfig.unmappedUserPolicy,
    roleManagementMode: idpConfig.roleManagementMode ?? 'platform_managed',
    allowLocalSelfRegistration: idpConfig.allowLocalSelfRegistration,
    bootstrapAdminRetired: idpConfig.bootstrapAdminRetired,
    controlPlaneServiceAccountEmail,
    gcpProjectId: resolveDeploymentGcpProjectId(services),
    directVertexPaygConfigured,
    billingModel: 'vertex_payg',
    allowPhase1StaticKeys: opsSettings.allowPhase1StaticKeys,
    allowManagedVaultApiKeys: opsSettings.allowManagedVaultApiKeys ?? true,
    mtlsEnabled: services.config.mtlsEnabled,
    activePhase1KeyCount: activePhase1Keys.length,
    activeEnrolledDeviceCount: activeEnrolledDevices.total,
    orgTimeZone: opsSettings.defaultResetTimezone || 'UTC',
    deploymentProfile: opsSettings.deploymentProfile ?? 'enterprise',
    zeroExposureBrokerEnabled: opsSettings.zeroExposureBrokerEnabled ?? true,
    brokerPublicUrl: endpoints.brokerPublicUrl,
    setupBaseUrl: endpoints.setupBaseUrl,
    maxDevicesPerUser: opsSettings.maxDevicesPerUser ?? 2,
    brokerAccessTokenTtlSeconds: opsSettings.brokerAccessTokenTtlSeconds ?? 900,
    agyConnectBinariesAvailable,
    distIdeExtensionEnabled: opsSettings.distIdeExtensionEnabled ?? true,
    distDesktopInstallerEnabled: opsSettings.distDesktopInstallerEnabled ?? true,
    distMdmKitsEnabled: opsSettings.distMdmKitsEnabled ?? true,
    distBrowserWorkspaceEnabled: opsSettings.distBrowserWorkspaceEnabled ?? false,
    allowPipeToShellInstallers: opsSettings.allowPipeToShellInstallers ?? false,
    primaryDistributionChannel: opsSettings.primaryDistributionChannel ?? 'ide_extension',
    extensionPublisherId: opsSettings.extensionPublisherId ?? 'gov-agy.agy-connect',
    extensionMarketplaceUrl: opsSettings.extensionMarketplaceUrl ?? null,
    officialDownloadDomain: opsSettings.officialDownloadDomain ?? null,
    hostedCloudIdeUrl: opsSettings.hostedCloudIdeUrl ?? null,
    displayCurrency: opsSettings.displayCurrency ?? 'USD',
    exchangeRateToUsd: opsSettings.exchangeRateToUsd ?? 1,
    billingCycleStartDay: opsSettings.billingCycleStartDay ?? 1,
    deployedPromptAuditRetentionDays: services.config.deployedPromptAuditRetentionDays,
    enabledOidcSources,
    emailTransport: getEmailTransport(),
    iapProtected: services.config.trustIapHeaders,
    scimBaseUrl: resolveScimBaseUrl(opsSettings, services.config),
  };
}

const MTLS_DEFAULT_PATHS: Record<
  WorkstationOs,
  { certPath: string; keyPath: string; caCertPath: string }
> = {
  macos: {
    certPath: '/Library/Application Support/Antigravity/certs/client.pem',
    keyPath: '/Library/Application Support/Antigravity/certs/client.key',
    caCertPath: '/Library/Application Support/Antigravity/certs/corp-ca.pem',
  },
  linux: {
    certPath: '/etc/antigravity/certs/client.pem',
    keyPath: '/etc/antigravity/certs/client.key',
    caCertPath: '/etc/antigravity/certs/corp-ca.pem',
  },
  windows: {
    certPath: 'C:\\ProgramData\\Antigravity\\certs\\client.pem',
    keyPath: 'C:\\ProgramData\\Antigravity\\certs\\client.key',
    caCertPath: 'C:\\ProgramData\\Antigravity\\certs\\corp-ca.pem',
  },
};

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
      return 'openai';
  }
}

/**
 * Whether the gateway's own Model Armor checks worked. Null when nothing was sent, or when the
 * source of these figures does not record the checks.
 */
export function didModelArmorWork(
  slo: Pick<
    ExtendedGatewaySloSummary,
    'successCount' | 'modelArmorChecksCount' | 'modelArmorFailuresCount'
  >,
): boolean | null {
  const { modelArmorChecksCount: checks, modelArmorFailuresCount: failures } = slo;
  if (checks === null || checks === undefined) return null;
  if ((failures ?? 0) > 0) return false;
  if (checks > 0) return true;
  return slo.successCount > 0 ? false : null;
}

function computePercentile(values: number[], percentile: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.floor((percentile / 100) * sorted.length)),
  );
  return Number(sorted[idx].toFixed(1));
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

const CREDENTIAL_EXPIRY_WINDOW_DAYS = 30;

async function scanExpiringProviderCredentials(services: AppServices): Promise<{
  expiringCredentials: ExpiringCredentialAlert[];
  expiredBoundToActiveModels: ExpiringCredentialAlert[];
  expiredCount: number;
  expiringSoonCount: number;
}> {
  const [credentials, models] = await Promise.all([
    services.repo.listProviderCredentials(),
    services.repo.listModels(),
  ]);

  const activeBoundCredentialIds = new Set<string>();
  for (const m of models) {
    if (m.enabled && (m.lifecycleStatus ?? 'active') !== 'draft' && m.credentialId) {
      activeBoundCredentialIds.add(m.credentialId);
    }
  }

  const nowMs = Date.now();
  const windowMs = CREDENTIAL_EXPIRY_WINDOW_DAYS * 86_400_000;
  const expiringCredentials: ExpiringCredentialAlert[] = [];
  const expiredBoundToActiveModels: ExpiringCredentialAlert[] = [];

  for (const cred of credentials) {
    if (cred.status === 'disabled' || !cred.expiresAt) continue;
    const expMs = Date.parse(cred.expiresAt);
    if (!Number.isFinite(expMs)) continue;
    const diffMs = expMs - nowMs;
    if (diffMs > windowMs) continue;

    const expired = diffMs <= 0;
    const daysRemaining = expired ? 0 : Math.max(0, Math.ceil(diffMs / 86_400_000));
    const entry: ExpiringCredentialAlert = {
      credentialId: cred.credentialId,
      displayName: cred.name,
      provider: cred.provider,
      expiresAt: cred.expiresAt,
      expired,
      daysRemaining,
    };
    expiringCredentials.push(entry);
    if (expired && activeBoundCredentialIds.has(cred.credentialId)) {
      expiredBoundToActiveModels.push(entry);
    }
  }

  expiringCredentials.sort(
    (a, b) =>
      Number(b.expired) - Number(a.expired) ||
      a.daysRemaining - b.daysRemaining ||
      a.displayName.localeCompare(b.displayName),
  );

  const expiredCount = expiringCredentials.filter((c) => c.expired).length;
  const expiringSoonCount = expiringCredentials.length - expiredCount;

  return {
    expiringCredentials,
    expiredBoundToActiveModels,
    expiredCount,
    expiringSoonCount,
  };
}

export function registerModelAndOpsRoutes(app: FastifyInstance, services: AppServices): void {
  // -------------------------------------------------------------------------
  // Model Garden Catalog, Onboarding Pre-Flight Gate & Pricing CRUD
  // -------------------------------------------------------------------------

  app.get('/api/v1/models', async (req) => {
    const authUser = getAuthenticatedUser(req);
    const [allModels, detailedModels, servedSet] = await Promise.all([
      services.repo.listModels(),
      services.litellmClient.isRemote
        ? services.litellmClient.listDetailedModels().catch(() => null)
        : Promise.resolve(null),
      services.litellmClient.isRemote
        ? services.litellmClient.listServedModels().catch(() => null)
        : Promise.resolve(null),
    ]);

    let models = allModels;
    if (authUser?.role === 'developer') {
      const [orgPolicy, buPolicy, teamPolicy, userPolicy] = await Promise.all([
        services.repo.getBudgetPolicy('org', authUser.orgId),
        services.repo.getBudgetPolicy('bu', authUser.buId),
        services.repo.getBudgetPolicy('team', authUser.teamId),
        services.repo.getBudgetPolicy('user', authUser.userId),
      ]);
      const effectiveAllowed = computeEffectiveAllowedModelSet([
        orgPolicy?.allowedModelIds,
        buPolicy?.allowedModelIds,
        teamPolicy?.allowedModelIds,
        userPolicy?.allowedModelIds,
      ]);
      models = allModels.filter((m) => {
        const lifecycle: ModelLifecycleStatus = m.lifecycleStatus ?? 'active';
        if (!m.enabled || lifecycle === 'draft') return false;
        if (lifecycle === 'pilot') {
          const pilotTeams = m.pilotTeamIds ?? [];
          if (pilotTeams.length > 0 && !pilotTeams.includes(authUser.teamId)) {
            return false;
          }
        }
        if (effectiveAllowed !== null && !effectiveAllowed.has(resolveModelAlias(m.modelId))) {
          return false;
        }
        return true;
      });
    }

    const gatewayReachable =
      services.litellmClient.isRemote && (detailedModels !== null || servedSet !== null);

    return {
      models: models.map((m) => {
        const lifecycle: ModelLifecycleStatus = m.lifecycleStatus ?? 'active';
        if (!gatewayReachable) {
          const routeSyncStatus: ModelRouteSyncStatus =
            lifecycle === 'draft' ? 'draft_not_routed' : 'offline';
          return {
            ...m,
            servedByGateway: undefined,
            routeSyncStatus,
          };
        }

        const matchedDetail = findDetailedModelMatch(m, detailedModels);
        const inServedSet = Boolean(
          servedSet && (servedSet.has(m.modelId) || servedSet.has(resolveModelAlias(m.modelId))),
        );
        const isServed = Boolean(matchedDetail || inServedSet);

        let routeSyncStatus: ModelRouteSyncStatus;
        if (lifecycle === 'draft' && !isServed) {
          routeSyncStatus = 'draft_not_routed';
        } else if (matchedDetail) {
          routeSyncStatus = matchedDetail.isDbModel ? 'synced' : 'config_yaml';
        } else if (inServedSet) {
          routeSyncStatus = m.litellmModelId ? 'synced' : 'config_yaml';
        } else {
          routeSyncStatus = 'drift_missing_in_gateway';
        }

        return {
          ...m,
          servedByGateway: isServed,
          routeSyncStatus,
        };
      }),
    };
  });

  app.get('/api/v1/models/onboarding-readiness', async () => {
    const [readiness, credScan] = await Promise.all([
      checkModelOnboardingReadiness(services),
      scanExpiringProviderCredentials(services),
    ]);

    if (credScan.expiringCredentials.length === 0) {
      return {
        ...readiness,
        expiringCredentials: [],
      };
    }

    const activeExpiredNames = credScan.expiredBoundToActiveModels
      .map((c) => `${c.displayName} (${c.provider})`)
      .join(', ');
    const expiringNames = credScan.expiringCredentials
      .map((c) =>
        c.expired
          ? `${c.displayName} (expired)`
          : `${c.displayName} (${c.daysRemaining}d remaining)`,
      )
      .join(', ');

    const checks = readiness.checks.map((check) => {
      if (check.id !== 'credential_vault') return check;
      if (credScan.expiredBoundToActiveModels.length > 0) {
        return {
          ...check,
          severity: 'warning' as const,
          status: 'warn' as const,
          detail: `${check.detail} DEGRADED: ${credScan.expiredBoundToActiveModels.length} expired credential(s) bound to active model(s): ${activeExpiredNames}.`,
          remediation:
            'Rotate expired provider credentials immediately in Model Garden -> Provider Credentials.',
        };
      }
      return {
        ...check,
        severity: 'warning' as const,
        status: 'warn' as const,
        detail: `${check.detail} ${credScan.expiringCredentials.length} provider credential(s) expired or expiring within ${CREDENTIAL_EXPIRY_WINDOW_DAYS} days: ${expiringNames}.`,
        remediation:
          'Plan rotation for expiring provider credentials in Model Garden -> Provider Credentials.',
      };
    });

    const overallStatus =
      readiness.overallStatus === 'blocked' ? 'blocked' : 'degraded';

    return {
      ...readiness,
      overallStatus,
      readyToOnboard: overallStatus !== 'blocked',
      checks,
      expiringCredentials: credScan.expiringCredentials,
    };
  });

  app.get<{
    Querystring: {
      projectId?: string;
      location?: string;
      publisher?: string;
      includeNonChat?: string;
    };
  }>('/api/v1/models/discover-model-garden', async (req) => {
    const projectId = req.query?.projectId?.trim() || undefined;
    const location = req.query?.location?.trim() || undefined;
    const rawPublisher = req.query?.publisher?.trim().toLowerCase() || '';
    const rawIncludeNonChat = req.query?.includeNonChat?.trim().toLowerCase() || '';
    const includeNonChat = rawIncludeNonChat === 'true' || rawIncludeNonChat === '1';

    const result = await discoverModelGardenCatalog(services, {
      projectId,
      location,
      includeNonChat,
    });

    if (rawPublisher && rawPublisher !== 'all') {
      const normalizedPub =
        rawPublisher === 'mistralai'
          ? 'mistral'
          : rawPublisher === 'deepseek-ai'
            ? 'deepseek'
            : rawPublisher;
      return {
        ...result,
        presets: result.presets.filter(
          (p) =>
            p.provider.toLowerCase() === normalizedPub ||
            p.upstreamModelId.toLowerCase().includes(`/${rawPublisher}/`),
        ),
      };
    }

    return result;
  });

  app.post('/api/v1/models/test-candidate', async (req, reply) => {
    const input = parseOrReply(ModelCandidateTestInputSchema, req.body, reply);
    if (!input) return;

    const rawBody =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : null;
    const rawQuery =
      req.query && typeof req.query === 'object' ? (req.query as Record<string, unknown>) : null;
    const explicitAllowExisting =
      rawBody?.allowExisting !== undefined
        ? rawBody.allowExisting === true || rawBody.allowExisting === 'true'
        : rawQuery?.allowExisting !== undefined
          ? rawQuery.allowExisting === true || rawQuery.allowExisting === 'true'
          : undefined;

    let allowExisting = explicitAllowExisting ?? false;
    if (explicitAllowExisting === undefined) {
      const existing = await services.repo.getModel(input.modelId);
      if (existing && (existing.lifecycleStatus ?? 'active') === 'draft') {
        allowExisting = true;
      }
    }

    return runModelCandidateLiveTest({ ...input, allowExisting }, services, req);
  });

  app.post('/api/v1/models', async (req, reply) => {
    const input = parseOrReply(CreateModelCatalogInputSchema, req.body, reply);
    if (!input) return;

    const [opsSettings, existing, boundCredential] = await Promise.all([
      services.repo.getOpsSettings(),
      services.repo.getModel(input.modelId),
      input.credentialId
        ? services.repo.getProviderCredential(input.credentialId)
        : Promise.resolve(null),
    ]);

    if (input.credentialId && !boundCredential) {
      return reply.code(400).send({
        error: `Bound provider credential '${input.credentialId}' was not found.`,
        code: 'CREDENTIAL_NOT_FOUND',
      });
    }
    if (boundCredential && boundCredential.status === 'disabled') {
      return reply.code(400).send({
        error: `Bound provider credential '${boundCredential.name}' is disabled.`,
        code: 'CREDENTIAL_DISABLED',
      });
    }

    const usesManagedVault =
      Boolean(input.inlineApiKey) || boundCredential?.storageMode === 'litellm_encrypted_vault';
    if (usesManagedVault && opsSettings.allowManagedVaultApiKeys === false) {
      return reply.code(403).send({
        error:
          'LiteLLM Encrypted Vault & inline API keys are disabled by enterprise policy (allowManagedVaultApiKeys=false). Use GCP Secret Manager (agy-ext-*) or keyless Vertex AI ADC instead.',
        code: 'MANAGED_VAULT_DISABLED',
      });
    }

    if (existing) {
      return reply
        .code(409)
        .send({ error: `Model '${input.modelId}' already exists`, code: 'MODEL_EXISTS' });
    }

    const deploymentBackend: ModelDeploymentBackend =
      input.deploymentBackend ?? 'vertex_model_garden_maas';
    const boundaries = classifyModelBoundaries(deploymentBackend, input.provider);
    const wireProtocol = input.wireProtocol ?? boundaries.defaultWireProtocol;
    const egressBoundary = boundaries.egressBoundary;
    const billingReconciliation = boundaries.billingReconciliation;
    const lifecycleStatus: ModelLifecycleStatus =
      input.lifecycleStatus ?? (input.enabled === false ? 'draft' : 'active');
    const effectiveEnabled = lifecycleStatus === 'draft' ? false : input.enabled;

    const effectiveApiBase = input.apiBase ?? boundCredential?.apiBase ?? null;
    const safeApiBase = assertSafeModelApiBase(effectiveApiBase);
    if (!safeApiBase.ok) {
      return reply.code(400).send({
        error: safeApiBase.error,
        code: 'INVALID_API_BASE',
      });
    }

    // HARD PRE-FLIGHT CHECK GATE
    const requiresPreFlightGate =
      (lifecycleStatus === 'pilot' || lifecycleStatus === 'active') &&
      (services.litellmClient.isRemote || input.enforcePreFlightCheck === true);

    let verifiedMeta: { testedAt: string; latencyMs: number } | null = null;
    if (requiresPreFlightGate) {
      if (!input.verificationToken) {
        return reply.code(412).send({
          error:
            'Pre-flight readiness & live verification status must be Completed before adding an active or pilot model.',
          code: 'PREFLIGHT_CHECK_INCOMPLETE',
        });
      }
      const expectedFingerprint = computeCandidateSpecFingerprint({
        modelId: input.modelId,
        provider: input.provider,
        deploymentBackend,
        wireProtocol,
        upstreamModelId: input.upstreamModelId ?? null,
        vertexProject: input.vertexProject ?? null,
        vertexLocation: input.vertexLocation ?? null,
        vertexEndpointId: input.vertexEndpointId ?? null,
        apiBase: input.apiBase ?? null,
        credentialId: input.credentialId ?? null,
      });
      const verified = verifyModelVerificationToken(
        services.sessionSecret,
        input.verificationToken,
        expectedFingerprint,
      );
      if (!verified.valid) {
        return reply.code(412).send({
          error: verified.reason,
          code: verified.code,
        });
      }
      verifiedMeta = { testedAt: verified.testedAt, latencyMs: verified.latencyMs };
    }

    if (
      egressBoundary === 'external_egress' &&
      input.enforcePreFlightCheck === true &&
      !input.complianceAcknowledged
    ) {
      return reply.code(400).send({
        error:
          'External egress models require explicit compliance acknowledgement (prompts leave the GCP VPC perimeter and spend uses gateway estimates).',
        code: 'COMPLIANCE_ACK_REQUIRED',
      });
    }

    // Dynamic LiteLLM OSS registration for live pilot/active models
    let registeredLitellmModelId: string | null = input.litellmModelId ?? null;
    if (
      (lifecycleStatus === 'pilot' || lifecycleStatus === 'active') &&
      services.litellmClient.isRemote
    ) {
      let payload: LiteLlmRegisterModelPayload;
      try {
        payload = buildLiteLlmModelPayload(
          {
            modelId: input.modelId,
            provider: input.provider,
            deploymentBackend,
            wireProtocol,
            upstreamModelId: input.upstreamModelId ?? null,
            vertexProject: input.vertexProject ?? null,
            vertexLocation: input.vertexLocation ?? null,
            vertexEndpointId: input.vertexEndpointId ?? null,
            apiBase: safeApiBase.normalized,
            inputUsdPer1m: input.inputUsdPer1m,
            outputUsdPer1m: input.outputUsdPer1m,
            cachedInputUsdPer1m: input.cachedInputUsdPer1m,
          },
          {
            defaultProjectId: resolveDeploymentGcpProjectId(services),
            resolvedApiKey: input.inlineApiKey ?? null,
            secretManagerRef:
              boundCredential?.storageMode === 'gcp_secret_manager'
                ? boundCredential.secretManagerRef
                : null,
            apiVersion: boundCredential?.apiVersion ?? null,
          },
        );
      } catch (err) {
        return reply.code(400).send({
          error: sanitizeRouteError(
            err instanceof Error ? err.message : 'Invalid LiteLLM model routing parameters.',
            input.inlineApiKey,
          ),
          code: 'INVALID_MODEL_ROUTE',
        });
      }

      const registered = await services.litellmClient.registerModel(payload);
      registeredLitellmModelId = registered.litellmModelId;
    }

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const {
      inlineApiKey: _redactedInlineApiKey,
      verificationToken: _verificationToken,
      enforcePreFlightCheck: _enforcePreFlightCheck,
      complianceAcknowledged: _complianceAcknowledged,
      ...safeModelFields
    } = input;

    let created: ModelCatalogEntry;
    const sanitizedFallbackModelIds =
      input.fallbackModelIds !== undefined
        ? input.fallbackModelIds === null
          ? null
          : Array.from(
              new Set(
                input.fallbackModelIds
                  .map((id) => id.trim())
                  .filter((id) => id.length > 0 && id !== input.modelId),
              ),
            )
        : undefined;
    try {
      created = await services.repo.createModel({
        ...safeModelFields,
        ...(sanitizedFallbackModelIds !== undefined
          ? { fallbackModelIds: sanitizedFallbackModelIds }
          : {}),
        enabled: effectiveEnabled,
        deploymentBackend,
        wireProtocol,
        egressBoundary,
        billingReconciliation,
        lifecycleStatus,
        litellmModelId: registeredLitellmModelId,
        complianceApprovedBy:
          egressBoundary === 'external_egress' && input.complianceAcknowledged
            ? (input.complianceApprovedBy ?? actorEmail)
            : (input.complianceApprovedBy ?? null),
        complianceApprovedAt:
          egressBoundary === 'external_egress' && input.complianceAcknowledged
            ? (input.complianceApprovedAt ?? new Date().toISOString())
            : (input.complianceApprovedAt ?? null),
        lastLiveTestAt: verifiedMeta
          ? (input.lastLiveTestAt ?? verifiedMeta.testedAt)
          : (input.lastLiveTestAt ?? null),
        lastLiveTestStatus: verifiedMeta
          ? (input.lastLiveTestStatus ?? 'passed')
          : (input.lastLiveTestStatus ?? null),
        lastLiveTestLatencyMs: verifiedMeta
          ? (input.lastLiveTestLatencyMs ?? verifiedMeta.latencyMs)
          : (input.lastLiveTestLatencyMs ?? null),
      });
    } catch (err) {
      if (registeredLitellmModelId && services.litellmClient.isRemote) {
        await services.litellmClient.deleteRegisteredModel(registeredLitellmModelId).catch(() => {});
      }
      throw err;
    }

    let pilotTeamsSynced: string[] = [];
    if (lifecycleStatus === 'pilot' && input.pilotTeamIds && input.pilotTeamIds.length > 0) {
      pilotTeamsSynced = await ensureModelInPilotTeamAllowlists(
        services,
        created.modelId,
        input.pilotTeamIds,
        actorEmail,
      );
    }

    await services.budgetEngine.syncModelToRedis(created);
    await recordAdminAudit(services, req, {
      action: 'model.create',
      targetType: 'model',
      targetId: created.modelId,
      summary:
        `Added model '${created.modelId}' (${created.provider}, ${created.lifecycleStatus ?? 'active'}, ${created.deploymentBackend ?? 'vertex_model_garden_maas'}, $${created.inputUsdPer1m}/$${created.outputUsdPer1m} per 1M)` +
        (pilotTeamsSynced.length > 0
          ? `; added to pilot team ${pilotTeamsSynced.length === 1 ? 'allowlist' : 'allowlists'}: ${pilotTeamsSynced.join(', ')}`
          : ''),
      after: {
        ...created,
        ...(pilotTeamsSynced.length > 0 ? { pilotTeamsSynced } : {}),
      },
    });
    return reply.code(201).send(created);
  });

  app.post<{ Params: { modelId: string } }>(
    '/api/v1/models/:modelId/sync-gateway',
    async (req, reply) => {
      const model = await services.repo.getModel(req.params.modelId);
      if (!model) {
        return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
      }

      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : null;
      const rawInlineApiKey =
        typeof rawBody?.inlineApiKey === 'string' && rawBody.inlineApiKey.trim().length > 0
          ? rawBody.inlineApiKey.trim()
          : null;

      if (rawInlineApiKey && (containsEnvInterpolation(rawInlineApiKey) || /[\r\n\0]/.test(rawInlineApiKey))) {
        return reply.code(400).send({
          error: 'inlineApiKey must not contain environment variable interpolation or control characters.',
          code: 'INVALID_API_KEY',
        });
      }

      const [opsSettings, boundCredential] = await Promise.all([
        services.repo.getOpsSettings(),
        model.credentialId
          ? services.repo.getProviderCredential(model.credentialId)
          : Promise.resolve(null),
      ]);

      const usesManagedVault =
        Boolean(rawInlineApiKey) || boundCredential?.storageMode === 'litellm_encrypted_vault';
      if (usesManagedVault && opsSettings.allowManagedVaultApiKeys === false) {
        return reply.code(403).send({
          error:
            'LiteLLM Encrypted Vault & inline API keys are disabled by enterprise policy (allowManagedVaultApiKeys=false).',
          code: 'MANAGED_VAULT_DISABLED',
        });
      }

      if (!services.litellmClient.isRemote) {
        await services.budgetEngine.syncModelToRedis(model);
        return {
          synced: false,
          model,
          litellmModelId: model.litellmModelId ?? null,
          routeSyncStatus: 'offline' as ModelRouteSyncStatus,
          message: 'LiteLLM OSS Gateway is not configured (local dev mode).',
        };
      }

      const deploymentBackend: ModelDeploymentBackend =
        model.deploymentBackend ?? 'vertex_model_garden_maas';
      const isExternalBackend =
        deploymentBackend === 'external_provider_key' ||
        deploymentBackend === 'openai_compatible_custom';

      if (
        isExternalBackend &&
        boundCredential?.storageMode === 'litellm_encrypted_vault' &&
        !rawInlineApiKey
      ) {
        return reply.code(400).send({
          error:
            'Drifted external models using LiteLLM Encrypted Vault require inlineApiKey to re-register (Control Plane DB never stores raw keys).',
          code: 'API_KEY_REQUIRED_FOR_SYNC',
        });
      }

      let payload: LiteLlmRegisterModelPayload;
      try {
        payload = buildLiteLlmModelPayload(
          {
            modelId: model.modelId,
            provider: model.provider,
            deploymentBackend,
            wireProtocol: model.wireProtocol,
            upstreamModelId: model.upstreamModelId ?? null,
            vertexProject: model.vertexProject ?? null,
            vertexLocation: model.vertexLocation ?? null,
            vertexEndpointId: model.vertexEndpointId ?? null,
            apiBase: model.apiBase ?? boundCredential?.apiBase ?? null,
            inputUsdPer1m: model.inputUsdPer1m,
            outputUsdPer1m: model.outputUsdPer1m,
            cachedInputUsdPer1m: model.cachedInputUsdPer1m,
          },
          {
            defaultProjectId: resolveDeploymentGcpProjectId(services),
            resolvedApiKey: rawInlineApiKey,
            secretManagerRef:
              boundCredential?.storageMode === 'gcp_secret_manager'
                ? boundCredential.secretManagerRef
                : null,
            apiVersion: boundCredential?.apiVersion ?? null,
          },
        );
      } catch (err) {
        return reply.code(400).send({
          error: sanitizeRouteError(
            err instanceof Error ? err.message : 'Invalid LiteLLM model routing parameters.',
            rawInlineApiKey,
          ),
          code: 'INVALID_MODEL_ROUTE',
        });
      }

      const registered = await services.litellmClient.registerModel(payload);
      const updated =
        (await services.repo.updateModel(model.modelId, {
          litellmModelId: registered.litellmModelId,
        })) ?? model;
      await services.budgetEngine.syncModelToRedis(updated);

      await recordAdminAudit(services, req, {
        action: 'model.sync_gateway',
        targetType: 'model',
        targetId: model.modelId,
        summary: `Reconciled drifted model '${model.modelId}' into LiteLLM OSS Gateway (litellmModelId=${registered.litellmModelId})`,
        before: { litellmModelId: model.litellmModelId ?? null },
        after: { litellmModelId: registered.litellmModelId, synced: registered.synced },
      });

      return {
        synced: registered.synced,
        model: updated,
        litellmModelId: registered.litellmModelId,
        routeSyncStatus: 'synced' as ModelRouteSyncStatus,
      };
    },
  );

  app.post<{ Params: { modelId: string } }>(
    '/api/v1/models/:modelId/promote',
    async (req, reply) => {
      const input = parseOrReply(PromoteModelLifecycleInputSchema, req.body, reply);
      if (!input) return;

      const before = await services.repo.getModel(req.params.modelId);
      if (!before) {
        return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
      }

      const [opsSettings, boundCredential] = await Promise.all([
        services.repo.getOpsSettings(),
        before.credentialId
          ? services.repo.getProviderCredential(before.credentialId)
          : Promise.resolve(null),
      ]);

      const prevLifecycle: ModelLifecycleStatus = before.lifecycleStatus ?? 'active';
      const nextLifecycle: ModelLifecycleStatus = input.lifecycleStatus;
      const deploymentBackend: ModelDeploymentBackend =
        before.deploymentBackend ?? 'vertex_model_garden_maas';
      const boundaries = classifyModelBoundaries(deploymentBackend, before.provider);
      const wireProtocol = before.wireProtocol ?? boundaries.defaultWireProtocol;
      const egressBoundary = before.egressBoundary ?? boundaries.egressBoundary;

      const isPromotingFromDraft =
        prevLifecycle === 'draft' && (nextLifecycle === 'pilot' || nextLifecycle === 'active');

      // Enforce Pre-Flight Verification Token on draft -> pilot/active promotions (and validate whenever provided)
      let verifiedMeta: { testedAt: string; latencyMs: number } | null = null;
      if (isPromotingFromDraft || Boolean(input.verificationToken)) {
        if (!input.verificationToken) {
          return reply.code(412).send({
            error:
              'Pre-flight readiness & live verification status must be Completed before promoting a draft model to pilot or active.',
            code: 'PREFLIGHT_CHECK_INCOMPLETE',
          });
        }
        const expectedFingerprint = computeCandidateSpecFingerprint({
          modelId: before.modelId,
          provider: before.provider,
          deploymentBackend,
          wireProtocol,
          upstreamModelId: before.upstreamModelId ?? null,
          vertexProject: before.vertexProject ?? null,
          vertexLocation: before.vertexLocation ?? null,
          vertexEndpointId: before.vertexEndpointId ?? null,
          apiBase: before.apiBase ?? null,
          credentialId: before.credentialId ?? null,
        });
        const verified = verifyModelVerificationToken(
          services.sessionSecret,
          input.verificationToken,
          expectedFingerprint,
        );
        if (!verified.valid) {
          return reply.code(412).send({
            error: verified.reason,
            code: verified.code,
          });
        }
        verifiedMeta = { testedAt: verified.testedAt, latencyMs: verified.latencyMs };
      }

      if (
        isPromotingFromDraft &&
        egressBoundary === 'external_egress' &&
        !before.complianceApprovedAt &&
        !input.complianceAcknowledged
      ) {
        return reply.code(400).send({
          error:
            'External egress models require compliance acknowledgement before promoting from draft.',
          code: 'COMPLIANCE_ACK_REQUIRED',
        });
      }

      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : null;
      const rawInlineApiKey =
        typeof rawBody?.inlineApiKey === 'string' && rawBody.inlineApiKey.trim().length > 0
          ? rawBody.inlineApiKey.trim()
          : null;
      if (
        rawInlineApiKey &&
        (containsEnvInterpolation(rawInlineApiKey) || /[\r\n\0]/.test(rawInlineApiKey))
      ) {
        return reply.code(400).send({
          error:
            'inlineApiKey must not contain environment variable interpolation or control characters.',
          code: 'INVALID_API_KEY',
        });
      }

      // Register dynamically in LiteLLM OSS if promoting to pilot/active and not yet routed
      let nextLitellmModelId: string | null = before.litellmModelId ?? null;
      if (
        (nextLifecycle === 'pilot' || nextLifecycle === 'active') &&
        services.litellmClient.isRemote &&
        !nextLitellmModelId
      ) {
        const servedSet = await services.litellmClient.listServedModels().catch(() => null);
        const alreadyServed = Boolean(
          servedSet &&
            (servedSet.has(before.modelId) || servedSet.has(resolveModelAlias(before.modelId))),
        );
        if (!alreadyServed) {
          if (
            (Boolean(rawInlineApiKey) ||
              boundCredential?.storageMode === 'litellm_encrypted_vault') &&
            opsSettings.allowManagedVaultApiKeys === false
          ) {
            return reply.code(403).send({
              error:
                'LiteLLM Encrypted Vault credentials are disabled by enterprise policy (allowManagedVaultApiKeys=false).',
              code: 'MANAGED_VAULT_DISABLED',
            });
          }

          let payload: LiteLlmRegisterModelPayload;
          try {
            payload = buildLiteLlmModelPayload(
              {
                modelId: before.modelId,
                provider: before.provider,
                deploymentBackend,
                wireProtocol,
                upstreamModelId: before.upstreamModelId ?? null,
                vertexProject: before.vertexProject ?? null,
                vertexLocation: before.vertexLocation ?? null,
                vertexEndpointId: before.vertexEndpointId ?? null,
                apiBase: before.apiBase ?? boundCredential?.apiBase ?? null,
                inputUsdPer1m: before.inputUsdPer1m,
                outputUsdPer1m: before.outputUsdPer1m,
                cachedInputUsdPer1m: before.cachedInputUsdPer1m,
              },
              {
                defaultProjectId: resolveDeploymentGcpProjectId(services),
                resolvedApiKey: rawInlineApiKey,
                secretManagerRef:
                  boundCredential?.storageMode === 'gcp_secret_manager'
                    ? boundCredential.secretManagerRef
                    : null,
                apiVersion: boundCredential?.apiVersion ?? null,
              },
            );
          } catch (err) {
            return reply.code(400).send({
              error: sanitizeRouteError(
                err instanceof Error ? err.message : 'Invalid LiteLLM model routing parameters.',
                rawInlineApiKey,
              ),
              code: 'INVALID_MODEL_ROUTE',
            });
          }

          const registered = await services.litellmClient.registerModel(payload);
          nextLitellmModelId = registered.litellmModelId;
        }
      }

      const actorEmail = resolveActorEmail(req, 'ops-admin');
      const nextEnabled =
        nextLifecycle === 'draft'
          ? false
          : nextLifecycle === 'pilot' || nextLifecycle === 'active'
            ? true
            : before.enabled;
      const nextPilotTeamIds =
        input.pilotTeamIds !== undefined
          ? input.pilotTeamIds
          : nextLifecycle === 'active'
            ? []
            : (before.pilotTeamIds ?? []);
      const nextDeprecationNotice =
        input.deprecationNotice !== undefined
          ? input.deprecationNotice
          : nextLifecycle === 'active' || nextLifecycle === 'pilot'
            ? null
            : (before.deprecationNotice ?? null);
      const nextReplacementModelId =
        input.replacementModelId !== undefined
          ? input.replacementModelId
          : nextLifecycle === 'active' || nextLifecycle === 'pilot'
            ? null
            : (before.replacementModelId ?? null);

      const updated = await services.repo.updateModel(before.modelId, {
        lifecycleStatus: nextLifecycle,
        enabled: nextEnabled,
        pilotTeamIds: nextPilotTeamIds,
        deprecationNotice: nextDeprecationNotice,
        replacementModelId: nextReplacementModelId,
        litellmModelId: nextLitellmModelId,
        ...(egressBoundary === 'external_egress' &&
        input.complianceAcknowledged &&
        !before.complianceApprovedAt
          ? {
              complianceApprovedBy: actorEmail,
              complianceApprovedAt: new Date().toISOString(),
            }
          : {}),
        ...(verifiedMeta
          ? {
              lastLiveTestAt: verifiedMeta.testedAt,
              lastLiveTestStatus: 'passed' as const,
              lastLiveTestLatencyMs: verifiedMeta.latencyMs,
            }
          : {}),
      });
      if (!updated) {
        return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
      }

      let pilotTeamsSynced: string[] = [];
      if (nextLifecycle === 'pilot' && nextPilotTeamIds.length > 0) {
        pilotTeamsSynced = await ensureModelInPilotTeamAllowlists(
          services,
          updated.modelId,
          nextPilotTeamIds,
          actorEmail,
        );
      }

      await services.budgetEngine.syncModelToRedis(updated);
      await recordAdminAudit(services, req, {
        action: 'model.promote',
        targetType: 'model',
        targetId: updated.modelId,
        summary:
          `Promoted model '${updated.modelId}' lifecycle from '${prevLifecycle}' to '${nextLifecycle}' (enabled=${updated.enabled})` +
          (pilotTeamsSynced.length > 0
            ? `; added to pilot team ${pilotTeamsSynced.length === 1 ? 'allowlist' : 'allowlists'}: ${pilotTeamsSynced.join(', ')}`
            : ''),
        before: {
          lifecycleStatus: prevLifecycle,
          enabled: before.enabled,
          pilotTeamIds: before.pilotTeamIds ?? [],
          litellmModelId: before.litellmModelId ?? null,
          deprecationNotice: before.deprecationNotice ?? null,
          replacementModelId: before.replacementModelId ?? null,
        },
        after: {
          lifecycleStatus: updated.lifecycleStatus ?? nextLifecycle,
          enabled: updated.enabled,
          pilotTeamIds: updated.pilotTeamIds ?? [],
          litellmModelId: updated.litellmModelId ?? null,
          deprecationNotice: updated.deprecationNotice ?? null,
          replacementModelId: updated.replacementModelId ?? null,
          ...(pilotTeamsSynced.length > 0 ? { pilotTeamsSynced } : {}),
        },
      });
      return updated;
    },
  );

  app.patch<{ Params: { modelId: string } }>('/api/v1/models/:modelId', async (req, reply) => {
    const input = parseOrReply(UpdateModelCatalogInputSchema, req.body, reply);
    if (!input) return;
    const before = await services.repo.getModel(req.params.modelId);
    if (!before) {
      return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
    }
    const q = (req.query ?? {}) as Record<string, unknown>;
    const force = String(q.force ?? 'false').toLowerCase() === 'true';

    if (input.credentialId) {
      const [opsSettings, boundCredential] = await Promise.all([
        services.repo.getOpsSettings(),
        services.repo.getProviderCredential(input.credentialId),
      ]);
      if (!boundCredential) {
        return reply.code(400).send({
          error: `Bound provider credential '${input.credentialId}' was not found.`,
          code: 'CREDENTIAL_NOT_FOUND',
        });
      }
      if (
        boundCredential.storageMode === 'litellm_encrypted_vault' &&
        opsSettings.allowManagedVaultApiKeys === false
      ) {
        return reply.code(403).send({
          error:
            'LiteLLM Encrypted Vault credentials are disabled by enterprise policy (allowManagedVaultApiKeys=false).',
          code: 'MANAGED_VAULT_DISABLED',
        });
      }
    }

    if (input.apiBase !== undefined) {
      const safeApiBase = assertSafeModelApiBase(input.apiBase);
      if (!safeApiBase.ok) {
        return reply.code(400).send({
          error: safeApiBase.error,
          code: 'INVALID_API_BASE',
        });
      }
    }

    // Guard against disabling a model that is actively configured as a 90% downgrade target
    if (input.enabled === false && before.enabled && !force) {
      const { referencingModels, referencingPoliciesCount } = await findDowngradeTargetReferences(
        services,
        req.params.modelId,
      );
      if (referencingModels.length > 0 || referencingPoliciesCount > 0) {
        return reply.code(409).send({
          error:
            `Cannot disable '${req.params.modelId}' because it is an active 90% auto-downgrade target` +
            (referencingModels.length > 0
              ? ` for ${referencingModels.length === 1 ? 'model' : 'models'}: ${referencingModels.join(', ')}`
              : ` in ${referencingPoliciesCount} budget policy downgrade ${referencingPoliciesCount === 1 ? 'map' : 'maps'}`) +
            '. Reassign downgrade targets first or pass ?force=true.',
          code: 'DOWNGRADE_TARGET_IN_USE',
          referencingModels,
          referencingPoliciesCount,
        });
      }
    }

    const sanitizedPatchFallbackModelIds =
      input.fallbackModelIds !== undefined
        ? input.fallbackModelIds === null
          ? null
          : Array.from(
              new Set(
                input.fallbackModelIds
                  .map((id) => id.trim())
                  .filter((id) => id.length > 0 && id !== req.params.modelId),
              ),
            )
        : undefined;

    const updated = await services.repo.updateModel(req.params.modelId, {
      ...input,
      ...(sanitizedPatchFallbackModelIds !== undefined
        ? { fallbackModelIds: sanitizedPatchFallbackModelIds }
        : {}),
    });
    if (!updated) {
      return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
    }
    await services.budgetEngine.syncModelToRedis(updated);

    // Best-effort propagation of pricing, routing & enabled changes to live LiteLLM DB route
    const needsLiteLlmSync =
      input.inputUsdPer1m !== undefined ||
      input.outputUsdPer1m !== undefined ||
      input.cachedInputUsdPer1m !== undefined ||
      input.upstreamModelId !== undefined ||
      input.vertexProject !== undefined ||
      input.vertexLocation !== undefined ||
      input.vertexEndpointId !== undefined ||
      input.apiBase !== undefined ||
      input.deploymentBackend !== undefined ||
      input.wireProtocol !== undefined ||
      input.credentialId !== undefined ||
      input.enabled !== undefined;

    if (services.litellmClient.isRemote && needsLiteLlmSync) {
      let targetLitellmModelId: string | null = updated.litellmModelId ?? null;
      try {
        if (!targetLitellmModelId) {
          const detailed = await services.litellmClient.listDetailedModels().catch(() => null);
          const matched = findDetailedModelMatch(updated, detailed);
          if (matched?.isDbModel && matched.litellmModelId) {
            targetLitellmModelId = matched.litellmModelId;
          }
        }
        if (targetLitellmModelId) {
          const boundCred = updated.credentialId
            ? await services.repo.getProviderCredential(updated.credentialId)
            : null;
          const payload = buildLiteLlmModelPayload(
            {
              modelId: updated.modelId,
              provider: updated.provider,
              deploymentBackend: updated.deploymentBackend ?? 'vertex_model_garden_maas',
              wireProtocol: updated.wireProtocol,
              upstreamModelId: updated.upstreamModelId ?? null,
              vertexProject: updated.vertexProject ?? null,
              vertexLocation: updated.vertexLocation ?? null,
              vertexEndpointId: updated.vertexEndpointId ?? null,
              apiBase: updated.apiBase ?? boundCred?.apiBase ?? null,
              inputUsdPer1m: updated.inputUsdPer1m,
              outputUsdPer1m: updated.outputUsdPer1m,
              cachedInputUsdPer1m: updated.cachedInputUsdPer1m,
            },
            {
              defaultProjectId: resolveDeploymentGcpProjectId(services),
              secretManagerRef:
                boundCred?.storageMode === 'gcp_secret_manager'
                  ? boundCred.secretManagerRef
                  : null,
              apiVersion: boundCred?.apiVersion ?? null,
            },
          );
          await services.litellmClient.updateRegisteredModel(targetLitellmModelId, {
            model_name: payload.model_name,
            litellm_params: payload.litellm_params,
            model_info: {
              ...(payload.model_info ?? {}),
              agy_enabled: updated.enabled,
            },
          });
        }
      } catch (err) {
        req.log.warn(
          {
            modelId: updated.modelId,
            litellmModelId: targetLitellmModelId,
            err: sanitizeRouteError(err instanceof Error ? err.message : String(err)),
          },
          'Non-fatal LiteLLM /model/update sync warning after model PATCH (DB and Redis updated)',
        );
      }
    }
    await recordAdminAudit(services, req, {
      action: 'model.update',
      targetType: 'model',
      targetId: updated.modelId,
      summary: `Updated model '${updated.modelId}' (enabled=${updated.enabled}, $${updated.inputUsdPer1m}/$${updated.outputUsdPer1m})`,
      before: {
        enabled: before.enabled,
        inputUsdPer1m: before.inputUsdPer1m,
        outputUsdPer1m: before.outputUsdPer1m,
        downgradeTargetModelId: before.downgradeTargetModelId,
        fallbackModelIds: before.fallbackModelIds ?? null,
      },
      after: {
        enabled: updated.enabled,
        inputUsdPer1m: updated.inputUsdPer1m,
        outputUsdPer1m: updated.outputUsdPer1m,
        downgradeTargetModelId: updated.downgradeTargetModelId,
        fallbackModelIds: updated.fallbackModelIds ?? null,
      },
    });
    return updated;
  });

  app.delete<{ Params: { modelId: string } }>('/api/v1/models/:modelId', async (req, reply) => {
    const before = await services.repo.getModel(req.params.modelId);
    if (!before) {
      return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
    }
    const q = (req.query ?? {}) as Record<string, unknown>;
    const force = String(q.force ?? 'false').toLowerCase() === 'true';

    // Guard against deleting a model actively referenced as a 90% auto-downgrade target
    if (!force) {
      const { referencingModels, referencingPoliciesCount } = await findDowngradeTargetReferences(
        services,
        req.params.modelId,
      );
      if (referencingModels.length > 0 || referencingPoliciesCount > 0) {
        return reply.code(409).send({
          error:
            `Cannot delete '${req.params.modelId}' because it is an active 90% auto-downgrade target` +
            (referencingModels.length > 0
              ? ` for ${referencingModels.length === 1 ? 'model' : 'models'}: ${referencingModels.join(', ')}`
              : ` in ${referencingPoliciesCount} budget policy downgrade ${referencingPoliciesCount === 1 ? 'map' : 'maps'}`) +
            '. Reassign downgrade targets first or pass ?force=true.',
          code: 'DOWNGRADE_TARGET_IN_USE',
          referencingModels,
          referencingPoliciesCount,
        });
      }
    }

    if (before.litellmModelId) {
      await services.litellmClient.deleteRegisteredModel(before.litellmModelId);
    }

    const deleted = await services.repo.deleteModel(req.params.modelId);
    if (!deleted) {
      return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
    }
    await services.budgetEngine.deleteModelFromRedis(req.params.modelId);
    await recordAdminAudit(services, req, {
      action: 'model.delete',
      targetType: 'model',
      targetId: req.params.modelId,
      summary: `Deleted model '${req.params.modelId}' from catalog`,
      before,
    });
    return { deleted: true, modelId: req.params.modelId };
  });

  app.post<{ Params: { modelId: string } }>(
    '/api/v1/models/:modelId/test',
    async (req, reply) => {
      const input = parseOrReply(ModelLiveTestInputSchema, req.body ?? {}, reply);
      if (!input) return;

      const model = await services.repo.getModel(req.params.modelId);
      if (!model) {
        return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
      }
      if (!model.enabled) {
        return reply.code(403).send({
          error: `Model '${model.modelId}' is disabled by enterprise policy.`,
          code: 'MODEL_DISABLED',
        });
      }

      const prompt = input.prompt ?? 'Reply with OK and your model name in one short sentence.';
      // Gemini 4 thinking models allocate thinkingTokens out of maxOutputTokens; default to 1024
      // so short live probes never exhaust the budget during reasoning and return empty text.
      const maxOutputTokens = input.maxOutputTokens ?? 1_024;

      // Resolve an active user from signed-in session/IAP or fall back to first active DB user
      const authUser = getAuthenticatedUser(req);
      let actorUser: User | null = null;
      if (authUser) {
        const byId = await services.repo.getUser(authUser.userId);
        if (byId && byId.status === 'active') {
          actorUser = byId;
        } else {
          const byEmail = await services.repo.getUserByEmail(authUser.email);
          if (byEmail && byEmail.status === 'active') {
            actorUser = byEmail;
          }
        }
      }
      if (!actorUser) {
        const activeUsers = await services.repo.listUsers({ status: 'active' });
        actorUser = activeUsers[0] ?? null;
      }
      if (!actorUser) {
        return reply.code(400).send({
          error: 'No active user available to execute live model test.',
          code: 'NO_ACTIVE_USER',
        });
      }

      // Remote Live Gateway Path: real Vertex AI LLM call via LiteLLM Enterprise Gateway
      if (services.litellmClient.isRemote) {
        const tempKey = await services.litellmClient.generateKey({
          user: actorUser,
          alias: `ops-model-test-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
          authPhase: 'phase2_broker',
          durationSeconds: 300,
        });

        try {
          const liveRes = await services.litellmClient.invokeModelProbe({
            modelId: model.modelId,
            apiKey: tempKey.apiKey,
            prompt,
            maxOutputTokens,
            clientSurface: 'ops-model-test',
            wireProtocol: model.wireProtocol ?? 'genai',
          });

          await services.repo
            .updateModel(model.modelId, {
              lastLiveTestAt: new Date().toISOString(),
              lastLiveTestStatus: liveRes.ok ? 'passed' : 'failed',
              lastLiveTestLatencyMs: liveRes.latencyMs,
            })
            .catch(() => {});

          const rawServed =
            liveRes.agyHeaders['X-AGY-Served-Model'] || liveRes.modelVersion || model.modelId;
          const servedModel = resolveModelAlias(rawServed);
          const headerAction = (liveRes.agyHeaders['X-AGY-Budget-Action'] ?? '').toLowerCase();
          let budgetAction: BudgetDecision = 'ALLOW';
          if (liveRes.httpStatus === 429 || headerAction === 'blocked' || headerAction === 'block') {
            budgetAction = 'BLOCK';
          } else if (
            headerAction === 'downgraded' ||
            headerAction === 'downgrade' ||
            (liveRes.ok && servedModel !== model.modelId)
          ) {
            budgetAction = 'DOWNGRADE';
          }

          const rawVerdict = (liveRes.agyHeaders['X-AGY-Model-Armor-Verdict'] ?? '').toUpperCase();
          const modelArmorVerdict: ModelArmorVerdict =
            rawVerdict === 'BLOCKED' ||
            (liveRes.httpStatus === 400 && /model armor/i.test(liveRes.errorMessage ?? ''))
              ? 'BLOCKED'
              : rawVerdict === 'MASKED'
                ? 'MASKED'
                : 'PASS';

          const detectedFindings = liveRes.agyHeaders['X-AGY-Model-Armor-Findings']
            ? liveRes.agyHeaders['X-AGY-Model-Armor-Findings']
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
            : [];

          const servedCatalog = (await services.repo.getModel(servedModel)) ?? model;
          const cost = computeCostBreakdown({
            modelId: servedModel,
            inputTokens: liveRes.usageMetadata.inputTokens,
            cachedTokens: liveRes.usageMetadata.cachedInputTokens,
            outputTokens: liveRes.usageMetadata.outputTokens,
            thinkingTokens: liveRes.usageMetadata.thinkingTokens,
            pricingEntry: servedCatalog,
          });

          const response: ModelLiveTestResponse = {
            ok: liveRes.ok,
            executionMode: 'live_gateway',
            modelId: model.modelId,
            requestedModel: model.modelId,
            servedModel,
            responseText: liveRes.responseText,
            latencyMs: liveRes.latencyMs,
            httpStatus: liveRes.httpStatus,
            budgetAction,
            modelArmorVerdict,
            detectedFindings,
            usage: {
              inputTokens: liveRes.usageMetadata.inputTokens,
              cachedInputTokens: liveRes.usageMetadata.cachedInputTokens,
              outputTokens: liveRes.usageMetadata.outputTokens,
              thinkingTokens: liveRes.usageMetadata.thinkingTokens,
              costMicroUsd: cost.costMicroUsd,
              estimatedUsd: cost.costUsd,
              cacheSavingsUsd: cost.cacheSavingsUsd,
            },
            error: liveRes.errorMessage,
          };
          return response;
        } finally {
          await services.litellmClient.deleteKey(tempKey.keyHash).catch((err) => {
            console.error(
              '[models/test] Failed to revoke temporary 5m virtual key:',
              err instanceof Error ? err.message : String(err),
            );
          });
        }
      }

      // Offline Local Dev / Unit Test Path (explicitly marked `local_dev`)
      const startedMs = Date.now();
      const estInputTokens = Math.max(16, Math.ceil(prompt.length / 4));
      const estOutputTokens = Math.min(maxOutputTokens, 64);
      const estCost = computeCostBreakdown({
        modelId: model.modelId,
        inputTokens: estInputTokens,
        cachedTokens: 0,
        outputTokens: estOutputTokens,
        thinkingTokens: 0,
        pricingEntry: model,
      });
      const reservation = await services.budgetEngine.checkAndReserve({
        user: actorUser,
        requestedModel: model.modelId,
        estReserveMicroUsd: Math.max(1_000, estCost.costMicroUsd),
      });

      if (reservation.action === 'BLOCK') {
        const response: ModelLiveTestResponse = {
          ok: false,
          executionMode: 'local_dev',
          modelId: model.modelId,
          requestedModel: model.modelId,
          servedModel: model.modelId,
          responseText: '',
          latencyMs: Math.max(1, Date.now() - startedMs),
          httpStatus: 429,
          budgetAction: 'BLOCK',
          modelArmorVerdict: 'PASS',
          detectedFindings: [],
          usage: {
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            thinkingTokens: 0,
            costMicroUsd: 0,
            estimatedUsd: 0,
            cacheSavingsUsd: 0,
          },
          error: `Enterprise AI budget exhausted at scope '${reservation.triggeredScope}' (${reservation.highestPct}% used).`,
        };
        await services.repo
          .updateModel(model.modelId, {
            lastLiveTestAt: new Date().toISOString(),
            lastLiveTestStatus: 'failed',
            lastLiveTestLatencyMs: response.latencyMs,
          })
          .catch(() => {});
        return response;
      }

      const servedCatalog = (await services.repo.getModel(reservation.servedModel)) ?? model;
      const actualCost = computeCostBreakdown({
        modelId: reservation.servedModel,
        inputTokens: estInputTokens,
        cachedTokens: 0,
        outputTokens: estOutputTokens,
        thinkingTokens: 0,
        pricingEntry: servedCatalog,
      });
      await services.budgetEngine.settle(reservation, actualCost.costMicroUsd);

      const response: ModelLiveTestResponse = {
        ok: true,
        executionMode: 'local_dev',
        modelId: model.modelId,
        requestedModel: model.modelId,
        servedModel: reservation.servedModel,
        responseText: `[Local Dev Mode] Budget check succeeded for ${reservation.servedModel} (no remote LiteLLM Gateway configured).`,
        latencyMs: Math.max(1, Date.now() - startedMs),
        httpStatus: 200,
        budgetAction: reservation.wasDowngraded ? 'DOWNGRADE' : 'ALLOW',
        modelArmorVerdict: 'PASS',
        detectedFindings: [],
        usage: {
          inputTokens: estInputTokens,
          cachedInputTokens: 0,
          outputTokens: estOutputTokens,
          thinkingTokens: 0,
          costMicroUsd: actualCost.costMicroUsd,
          estimatedUsd: actualCost.costUsd,
          cacheSavingsUsd: actualCost.cacheSavingsUsd,
        },
        error: null,
      };
      await services.repo
        .updateModel(model.modelId, {
          lastLiveTestAt: new Date().toISOString(),
          lastLiveTestStatus: 'passed',
          lastLiveTestLatencyMs: response.latencyMs,
        })
        .catch(() => {});
      return response;
    },
  );

  // -------------------------------------------------------------------------
  // Provider Credential Vault Endpoints (org_admin-only, Zero Plaintext in DB)
  // -------------------------------------------------------------------------

  app.get('/api/v1/model-credentials', async () => {
    const [credentials, opsSettings] = await Promise.all([
      services.repo.listProviderCredentials(),
      services.repo.getOpsSettings(),
    ]);
    return {
      credentials,
      allowManagedVaultApiKeys: opsSettings.allowManagedVaultApiKeys ?? true,
    };
  });

  app.post('/api/v1/model-credentials/test', async (req, reply) => {
    const input = parseOrReply(TestProviderCredentialInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const opsSettings = await services.repo.getOpsSettings();
    let effectiveStorageMode = input.storageMode;
    if (!effectiveStorageMode && input.credentialId) {
      const existing = await services.repo.getProviderCredential(input.credentialId);
      effectiveStorageMode = existing?.storageMode;
    }

    if (
      opsSettings.allowManagedVaultApiKeys === false &&
      (effectiveStorageMode === 'litellm_encrypted_vault' || Boolean(input.apiKey))
    ) {
      return reply.code(403).send({
        error:
          'LiteLLM Encrypted Vault API keys are disabled by enterprise policy (allowManagedVaultApiKeys=false).',
        code: 'MANAGED_VAULT_DISABLED',
      });
    }

    return testProviderCredentialLive(input, services);
  });

  app.post('/api/v1/model-credentials', async (req, reply) => {
    const input = parseOrReply(CreateProviderCredentialInputSchema, req.body, reply);
    if (!input) return;

    const opsSettings = await services.repo.getOpsSettings();
    if (
      input.storageMode === 'litellm_encrypted_vault' &&
      opsSettings.allowManagedVaultApiKeys === false
    ) {
      return reply.code(403).send({
        error:
          'LiteLLM Encrypted Vault API keys are disabled by enterprise policy (allowManagedVaultApiKeys=false). Use GCP Secret Manager (agy-ext-*) instead.',
        code: 'MANAGED_VAULT_DISABLED',
      });
    }

    if (input.credentialId) {
      const existing = await services.repo.getProviderCredential(input.credentialId);
      if (existing) {
        return reply.code(409).send({
          error: `Provider credential '${input.credentialId}' already exists.`,
          code: 'CREDENTIAL_EXISTS',
        });
      }
    }

    const safeApiBase = assertSafeModelApiBase(input.apiBase);
    if (!safeApiBase.ok) {
      return reply.code(400).send({
        error: safeApiBase.error,
        code: 'INVALID_API_BASE',
      });
    }

    let canonicalSecretRef: string | null = null;
    let maskedKeyPreview: string | null = null;
    let keyFingerprintSha256: string | null = null;

    if (input.storageMode === 'gcp_secret_manager') {
      const refCheck = validateExternalSecretManagerRef(
        input.secretManagerRef,
        resolveDeploymentGcpProjectId(services),
      );
      if (!refCheck.ok) {
        return reply.code(400).send({
          error: refCheck.error,
          code: 'INVALID_SECRET_MANAGER_REF',
          remediation: refCheck.remediation,
        });
      }
      canonicalSecretRef = refCheck.canonicalRef;
    } else if (input.storageMode === 'litellm_encrypted_vault' && input.apiKey) {
      const masked = maskApiKey(input.apiKey);
      maskedKeyPreview = masked.maskedKeyPreview;
      keyFingerprintSha256 = masked.keyFingerprintSha256;
    }

    const rawBody =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : null;
    const verifyLive = rawBody?.verifyLive === true;

    let status: ProviderCredentialStatus = 'unverified';
    let lastTestedAt: string | null = null;
    let lastTestStatus: 'passed' | 'failed' | null = null;
    let lastTestMessage: string | null = null;

    if (verifyLive) {
      const liveTest = await testProviderCredentialLive(
        {
          provider: input.provider,
          storageMode: input.storageMode,
          secretManagerRef: canonicalSecretRef,
          apiKey: input.apiKey ?? null,
          apiBase: safeApiBase.normalized,
          apiVersion: input.apiVersion ?? null,
          persistStatus: false,
        },
        services,
      );
      status = liveTest.ok ? 'verified' : 'error';
      lastTestedAt = new Date().toISOString();
      lastTestStatus = liveTest.ok ? 'passed' : 'failed';
      lastTestMessage = sanitizeRouteError(liveTest.message, input.apiKey).slice(0, 500);
    }

    const actorEmail = resolveActorEmail(req, 'org-admin');
    const created = await services.repo.createProviderCredential({
      credentialId: input.credentialId,
      name: input.name,
      provider: input.provider,
      storageMode: input.storageMode,
      secretManagerRef: canonicalSecretRef,
      maskedKeyPreview,
      keyFingerprintSha256,
      litellmCredentialName: input.litellmCredentialName ?? null,
      apiBase: safeApiBase.normalized,
      apiVersion: input.apiVersion ?? null,
      status,
      lastTestedAt,
      lastTestStatus,
      lastTestMessage,
      expiresAt: input.expiresAt ?? null,
      createdBy: actorEmail,
    });

    await recordAdminAudit(services, req, {
      action: 'model_credential.create',
      targetType: 'provider_credential',
      targetId: created.credentialId,
      summary: `Created provider credential '${created.name}' (${created.provider}, ${created.storageMode}, status=${created.status})`,
      after: created,
    });

    return reply.code(201).send(created);
  });

  app.patch<{ Params: { credentialId: string } }>(
    '/api/v1/model-credentials/:credentialId',
    async (req, reply) => {
      const input = parseOrReply(UpdateProviderCredentialInputSchema, req.body, reply);
      if (!input) return;

      const before = await services.repo.getProviderCredential(req.params.credentialId);
      if (!before) {
        return reply.code(404).send({ error: 'Provider credential not found', code: 'NOT_FOUND' });
      }

      const nextStorageMode = input.storageMode ?? before.storageMode;
      const opsSettings = await services.repo.getOpsSettings();
      if (
        nextStorageMode === 'litellm_encrypted_vault' &&
        opsSettings.allowManagedVaultApiKeys === false
      ) {
        return reply.code(403).send({
          error:
            'LiteLLM Encrypted Vault API keys are disabled by enterprise policy (allowManagedVaultApiKeys=false).',
          code: 'MANAGED_VAULT_DISABLED',
        });
      }

      let nextSecretRef = input.secretManagerRef;
      if (nextStorageMode === 'gcp_secret_manager' && input.secretManagerRef !== undefined) {
        const refCheck = validateExternalSecretManagerRef(
          input.secretManagerRef,
          resolveDeploymentGcpProjectId(services),
        );
        if (!refCheck.ok) {
          return reply.code(400).send({
            error: refCheck.error,
            code: 'INVALID_SECRET_MANAGER_REF',
            remediation: refCheck.remediation,
          });
        }
        nextSecretRef = refCheck.canonicalRef;
      }

      let nextApiBase: string | null | undefined = undefined;
      if (input.apiBase !== undefined) {
        const safeApiBase = assertSafeModelApiBase(input.apiBase);
        if (!safeApiBase.ok) {
          return reply.code(400).send({
            error: safeApiBase.error,
            code: 'INVALID_API_BASE',
          });
        }
        nextApiBase = safeApiBase.normalized;
      }

      const updated = await services.repo.updateProviderCredential(req.params.credentialId, {
        ...input,
        ...(nextSecretRef !== undefined ? { secretManagerRef: nextSecretRef } : {}),
        ...(nextApiBase !== undefined ? { apiBase: nextApiBase } : {}),
      });
      if (!updated) {
        return reply.code(404).send({ error: 'Provider credential not found', code: 'NOT_FOUND' });
      }

      await recordAdminAudit(services, req, {
        action: 'model_credential.update',
        targetType: 'provider_credential',
        targetId: updated.credentialId,
        summary: `Updated provider credential '${updated.name}' (${updated.provider}, status=${updated.status})`,
        before,
        after: updated,
      });

      return updated;
    },
  );

  app.post<{ Params: { credentialId: string } }>(
    '/api/v1/model-credentials/:credentialId/rotate',
    async (req, reply) => {
      const input = parseOrReply(RotateProviderCredentialInputSchema, req.body, reply);
      if (!input) return;

      const before = await services.repo.getProviderCredential(req.params.credentialId);
      if (!before) {
        return reply.code(404).send({ error: 'Provider credential not found', code: 'NOT_FOUND' });
      }

      const opsSettings = await services.repo.getOpsSettings();
      if (input.apiKey && opsSettings.allowManagedVaultApiKeys === false) {
        return reply.code(403).send({
          error:
            'LiteLLM Encrypted Vault API keys are disabled by enterprise policy (allowManagedVaultApiKeys=false).',
          code: 'MANAGED_VAULT_DISABLED',
        });
      }

      if (input.apiKey && before.storageMode !== 'litellm_encrypted_vault') {
        return reply.code(400).send({
          error: `Cannot rotate a '${before.storageMode}' credential with a raw API key.`,
          code: 'INVALID_ROTATION_MODE',
        });
      }
      if (input.secretManagerRef && before.storageMode !== 'gcp_secret_manager') {
        return reply.code(400).send({
          error: `Cannot rotate a '${before.storageMode}' credential with a Secret Manager reference.`,
          code: 'INVALID_ROTATION_MODE',
        });
      }

      let canonicalSecretRef: string | null = before.secretManagerRef;
      if (input.secretManagerRef) {
        const refCheck = validateExternalSecretManagerRef(
          input.secretManagerRef,
          resolveDeploymentGcpProjectId(services),
        );
        if (!refCheck.ok) {
          return reply.code(400).send({
            error: refCheck.error,
            code: 'INVALID_SECRET_MANAGER_REF',
            remediation: refCheck.remediation,
          });
        }
        canonicalSecretRef = refCheck.canonicalRef;
      }

      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : null;
      const requestedSkipLiveTest = rawBody?.skipLiveTest === true;
      const skipLiveTest =
        requestedSkipLiveTest &&
        (!services.litellmClient.isRemote || services.config.nodeEnv === 'test');

      let testResult: Awaited<ReturnType<typeof testProviderCredentialLive>> | null = null;
      if (!skipLiveTest) {
        testResult = await testProviderCredentialLive(
          {
            provider: before.provider,
            storageMode: before.storageMode,
            secretManagerRef: canonicalSecretRef,
            apiKey: input.apiKey ?? null,
            apiBase: before.apiBase,
            apiVersion: before.apiVersion,
            persistStatus: false,
          },
          services,
        );
        if (!testResult.ok) {
          return reply.code(400).send({
            error: sanitizeRouteError(testResult.message, input.apiKey),
            code: 'CREDENTIAL_TEST_FAILED',
            remediation: testResult.remediation ?? null,
          });
        }
      }

      const boundModels = await services.repo.listModelsByCredential(before.credentialId);
      const defaultProjectId = resolveDeploymentGcpProjectId(services);
      let updatedGatewayModels = 0;

      for (const boundModel of boundModels) {
        if (!boundModel.litellmModelId || !services.litellmClient.isRemote) {
          continue;
        }
        let payload: LiteLlmRegisterModelPayload;
        try {
          payload = buildLiteLlmModelPayload(
            {
              modelId: boundModel.modelId,
              provider: boundModel.provider,
              deploymentBackend: boundModel.deploymentBackend ?? 'external_provider_key',
              wireProtocol: boundModel.wireProtocol,
              upstreamModelId: boundModel.upstreamModelId ?? null,
              vertexProject: boundModel.vertexProject ?? null,
              vertexLocation: boundModel.vertexLocation ?? null,
              vertexEndpointId: boundModel.vertexEndpointId ?? null,
              apiBase: boundModel.apiBase ?? before.apiBase ?? null,
              inputUsdPer1m: boundModel.inputUsdPer1m,
              outputUsdPer1m: boundModel.outputUsdPer1m,
              cachedInputUsdPer1m: boundModel.cachedInputUsdPer1m,
            },
            {
              defaultProjectId,
              resolvedApiKey: input.apiKey ?? null,
              secretManagerRef:
                before.storageMode === 'gcp_secret_manager' ? canonicalSecretRef : null,
              apiVersion: before.apiVersion ?? null,
            },
          );
        } catch (err) {
          return reply.code(400).send({
            error: sanitizeRouteError(
              err instanceof Error ? err.message : 'Invalid bound model routing parameters.',
              input.apiKey,
            ),
            code: 'INVALID_MODEL_ROUTE',
          });
        }
        await services.litellmClient.updateRegisteredModel(boundModel.litellmModelId, {
          model_name: payload.model_name,
          litellm_params: payload.litellm_params,
          model_info: payload.model_info,
        });
        updatedGatewayModels += 1;
      }

      const rotatedAt = new Date().toISOString();
      const masked = input.apiKey ? maskApiKey(input.apiKey) : null;
      const updated = await services.repo.updateProviderCredential(before.credentialId, {
        secretManagerRef: canonicalSecretRef,
        ...(masked
          ? {
              maskedKeyPreview: masked.maskedKeyPreview,
              keyFingerprintSha256: masked.keyFingerprintSha256,
            }
          : {}),
        status: testResult ? 'verified' : before.status,
        lastTestedAt: testResult ? rotatedAt : before.lastTestedAt,
        lastTestStatus: testResult ? 'passed' : before.lastTestStatus,
        lastTestMessage: testResult
          ? sanitizeRouteError(testResult.message, input.apiKey).slice(0, 500)
          : before.lastTestMessage,
        rotatedAt,
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      });
      if (!updated) {
        return reply.code(404).send({ error: 'Provider credential not found', code: 'NOT_FOUND' });
      }

      const boundModelIds = boundModels.map((m) => m.modelId);
      await recordAdminAudit(services, req, {
        action: 'model_credential.rotate',
        targetType: 'provider_credential',
        targetId: updated.credentialId,
        summary: `Rotated provider credential '${updated.name}' (${updated.provider}); updated ${updatedGatewayModels} live gateway ${updatedGatewayModels === 1 ? 'route' : 'routes'}`,
        before: {
          maskedKeyPreview: before.maskedKeyPreview,
          keyFingerprintSha256: before.keyFingerprintSha256,
          secretManagerRef: before.secretManagerRef,
          rotatedAt: before.rotatedAt,
        },
        after: {
          maskedKeyPreview: updated.maskedKeyPreview,
          keyFingerprintSha256: updated.keyFingerprintSha256,
          secretManagerRef: updated.secretManagerRef,
          rotatedAt: updated.rotatedAt,
          updatedGatewayModels,
          boundModelIds,
          ...(input.reason ? { reason: input.reason } : {}),
        },
      });

      return {
        ...updated,
        credential: { ...updated },
        updatedGatewayModels,
        boundModelIds,
      };
    },
  );

  app.delete<{ Params: { credentialId: string } }>(
    '/api/v1/model-credentials/:credentialId',
    async (req, reply) => {
      const before = await services.repo.getProviderCredential(req.params.credentialId);
      if (!before) {
        return reply.code(404).send({ error: 'Provider credential not found', code: 'NOT_FOUND' });
      }

      const boundModels = await services.repo.listModelsByCredential(req.params.credentialId);
      if (boundModels.length > 0) {
        const boundModelIds = boundModels.map((m) => m.modelId);
        return reply.code(409).send({
          error: `Cannot delete credential '${before.name}' because it is actively bound to ${boundModelIds.length} ${boundModelIds.length === 1 ? 'model' : 'models'}: ${boundModelIds.join(', ')}. Reassign or delete those models first.`,
          code: 'CREDENTIAL_IN_USE',
          boundModelIds,
        });
      }

      const deleted = await services.repo.deleteProviderCredential(req.params.credentialId);
      if (!deleted) {
        return reply.code(404).send({ error: 'Provider credential not found', code: 'NOT_FOUND' });
      }

      await recordAdminAudit(services, req, {
        action: 'model_credential.delete',
        targetType: 'provider_credential',
        targetId: req.params.credentialId,
        summary: `Deleted provider credential '${before.name}' (${before.provider}, ${before.storageMode})`,
        before,
      });

      return { deleted: true, credentialId: req.params.credentialId };
    },
  );

  // -------------------------------------------------------------------------
  // Runtime Capabilities (public endpoint driving production vs. demo UI)
  // -------------------------------------------------------------------------

  app.get('/api/v1/ops/capabilities', async () => {
    return buildOpsCapabilities(services);
  });

  // -------------------------------------------------------------------------
  // SRE System Health & 24h Gateway SLO Summary (30s per-instance probe cache)
  // -------------------------------------------------------------------------

  const HEALTH_SUMMARY_CACHE_TTL_MS = 30_000;
  const CLOUD_TRACE_PROBE_TIMEOUT_MS = 4_000;
  const MODEL_ARMOR_PROBE_TIMEOUT_MS = 3_000;

  type ModelArmorProbeResult = Pick<
    ComponentHealthCheck,
    'status' | 'latencyMs' | 'detail' | 'missingRole'
  >;

  interface CachedHealthProbes {
    cachedAtMs: number;
    generatedAt: string;
    gcpProjectId: string | null;
    modelArmorConfigKey: string;
    dbProbe: { value: boolean; latencyMs: number };
    redisProbe: { value: boolean; latencyMs: number };
    gatewayProbe: {
      value: { ok: true; count: number; error: null } | { ok: false; count: number; error: string };
      latencyMs: number;
    } | null;
    bqFinopsProbe: { value: { ok: boolean; message: string }; latencyMs: number } | null;
    bqSocProbe: { value: { ok: boolean; message: string }; latencyMs: number } | null;
    cloudTraceProbe: { ok: boolean; latencyMs: number; detail: string } | null;
    modelArmorProbe: ModelArmorProbeResult;
    lastMaintenanceRun: MaintenanceRun | null;
    bqSlo24h: ExtendedGatewaySloSummary | null;
  }

  let healthProbesCache: CachedHealthProbes | null = null;
  let healthProbesInFlight: {
    cacheKey: string;
    promise: Promise<CachedHealthProbes>;
  } | null = null;

  const probeModelArmorEndpoint = async (
    projectId: string | null,
    templateId: string,
    location: string,
    enabled: boolean,
  ): Promise<ModelArmorProbeResult> => {
    if (!enabled) {
      return {
        status: 'unconfigured',
        latencyMs: null,
        detail: 'Model Armor disabled (MODEL_ARMOR_ENABLED=false)',
      };
    }
    const cleanTpl = templateId.trim();
    if (!cleanTpl) {
      return {
        status: 'unconfigured',
        latencyMs: null,
        detail: 'MODEL_ARMOR_TEMPLATE_ID not configured',
      };
    }

    const cleanLoc = location.trim() || 'asia-southeast1';
    const host =
      cleanLoc === 'global'
        ? 'https://modelarmor.googleapis.com'
        : `https://modelarmor.${cleanLoc}.rep.googleapis.com`;

    let templateUrl: string;
    if (cleanTpl.startsWith('projects/')) {
      templateUrl = `${host}/v1/${cleanTpl}`;
    } else if (projectId) {
      templateUrl = `${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(cleanLoc)}/templates/${encodeURIComponent(cleanTpl)}`;
    } else {
      return {
        status: 'degraded',
        latencyMs: 1,
        detail: `MODEL_ARMOR_TEMPLATE_ID '${cleanTpl}' requires GCP_PROJECT_ID (or a full projects/... resource name)`,
      };
    }

    const started = Date.now();
    try {
      let accessToken = (process.env.MODEL_ARMOR_HEALTH_ACCESS_TOKEN ?? '').trim();
      if (!accessToken) {
        try {
          const metaRes = await fetch(
            'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
            {
              method: 'GET',
              headers: { 'Metadata-Flavor': 'Google' },
              signal: AbortSignal.timeout(1_500),
            },
          );
          if (metaRes.ok) {
            const metaJson = (await metaRes.json().catch(() => ({}))) as {
              access_token?: string;
            };
            accessToken = metaJson.access_token?.trim() ?? '';
          }
        } catch {
          // Local/non-GCE environments may not have metadata server; proceed to probe or report cleanly
        }
      }

      const headers: Record<string, string> = {};
      if (accessToken) {
        headers.Authorization = `Bearer ${accessToken}`;
      }

      const res = await fetch(templateUrl, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(MODEL_ARMOR_PROBE_TIMEOUT_MS),
      });
      const latencyMs = Math.max(1, Date.now() - started);

      if (res.ok) {
        return {
          status: 'healthy',
          latencyMs,
          detail: `Model Armor SDP template '${cleanTpl}' reachable (${cleanLoc})`,
        };
      }
      if (res.status === 404) {
        return {
          status: 'degraded',
          latencyMs,
          detail: `Model Armor SDP template '${cleanTpl}' not found in ${cleanLoc} (HTTP 404)`,
        };
      }
      if (res.status === 401 || res.status === 403) {
        const body = await res.text().catch(() => '');
        if (/SERVICE_DISABLED/.test(body)) {
          return {
            status: 'degraded',
            latencyMs,
            detail: 'The Model Armor API is turned off in this Google Cloud project.',
          };
        }
        // The console may not read the template. The gateway uses its own account, so this says
        // nothing about whether prompts are protected.
        return {
          status: 'needs_access',
          latencyMs,
          ...(res.status === 403
            ? {
                detail:
                  'The console may not read the status of Model Armor. Give its service account the role Model Armor Viewer.',
                missingRole: { role: 'roles/modelarmor.viewer', name: 'Model Armor Viewer' },
              }
            : {
                detail:
                  'The console could not sign in to Model Armor to read its status. Check that it runs with its own service account.',
              }),
        };
      }
      return {
        status: 'degraded',
        latencyMs,
        detail: `Model Armor SDP endpoint probe returned HTTP ${res.status}`,
      };
    } catch (err) {
      return {
        status: 'degraded',
        latencyMs: Math.max(1, Date.now() - started),
        detail: `Model Armor SDP probe failed: ${err instanceof Error ? err.message : 'unreachable'}`,
      };
    }
  };

  const probeCloudTraceWithTimeout = async (
    projectId: string,
  ): Promise<{ ok: boolean; latencyMs: number; detail: string }> => {
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pingPromise = services.cloudTraceClient.ping(projectId).catch((err) => ({
      ok: false,
      latencyMs: Math.max(1, Date.now() - started),
      detail: err instanceof Error ? err.message : 'Cloud Trace API probe failed',
    }));
    const timeoutPromise = new Promise<{ ok: boolean; latencyMs: number; detail: string }>(
      (resolve) => {
        timer = setTimeout(() => {
          resolve({
            ok: false,
            latencyMs: Math.max(1, Date.now() - started),
            detail: `Cloud Trace API probe timed out after ${CLOUD_TRACE_PROBE_TIMEOUT_MS}ms`,
          });
        }, CLOUD_TRACE_PROBE_TIMEOUT_MS);
      },
    );
    try {
      return await Promise.race([pingPromise, timeoutPromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const computeLocalSqlSlo24h = async (since24hIso: string): Promise<ExtendedGatewaySloSummary> => {
    const sqlRes = await services.repo.listFinOpsEvents({ limit: 5_000, fromIso: since24hIso });
    const recent = sqlRes.events.filter((e) => e.eventTs >= since24hIso);
    const latencies = recent.map((e) => e.latencyMs).filter((ms) => ms > 0);
    const ttfts = recent
      .map((e) => e.ttftMs)
      .filter((ms): ms is number => typeof ms === 'number' && ms >= 0);
    const budgetChecks = recent
      .map((e) => e.budgetCheckMs)
      .filter((ms): ms is number => typeof ms === 'number' && ms >= 0);
    const armorChecks = recent
      .map((e) => e.modelArmorMs)
      .filter((ms): ms is number => typeof ms === 'number' && ms >= 0);
    const successCount = recent.filter((e) => e.httpStatus >= 200 && e.httpStatus < 300).length;
    const error5xxCount = recent.filter((e) => e.httpStatus >= 500).length;
    // The gateway marks every refusal as BLOCK, also those with status 403, 400 and 503.
    const budgetBlock429Count = recent.filter(
      (e) => e.httpStatus === 429 || (e.budgetAction === 'BLOCK' && e.httpStatus < 400),
    ).length;
    const policyBlock403Count = recent.filter((e) => e.httpStatus === 403).length;
    const modelArmorBlock400Count = recent.filter((e) => e.httpStatus === 400).length;
    const availabilityPct =
      recent.length > 0
        ? Number((((recent.length - error5xxCount) / recent.length) * 100).toFixed(2))
        : 100;
    const success2xxSharePct =
      recent.length > 0 ? Number(((successCount / recent.length) * 100).toFixed(2)) : 100;
    const governanceBlocksCount =
      budgetBlock429Count + policyBlock403Count + modelArmorBlock400Count;
    const authMethodCounts: Record<string, number> = {};
    for (const ev of recent) {
      const k = ev.authMethod || 'virtual_key';
      authMethodCounts[k] = (authMethodCounts[k] ?? 0) + 1;
    }
    return {
      windowHours: 24,
      totalRequests: recent.length,
      successCount,
      successRatePct: availabilityPct,
      availabilityPct,
      success2xxSharePct,
      governanceBlocksCount,
      error5xxCount,
      budgetBlock429Count,
      policyBlock403Count,
      modelArmorBlock400Count,
      downgradeCount: recent.filter((e) => e.budgetAction === 'DOWNGRADE').length,
      p50LatencyMs: computePercentile(latencies, 50),
      p95LatencyMs: computePercentile(latencies, 95),
      p50TtftMs: computePercentile(ttfts, 50),
      p95TtftMs: computePercentile(ttfts, 95),
      avgBudgetCheckMs:
        budgetChecks.length > 0
          ? Number((budgetChecks.reduce((a, b) => a + b, 0) / budgetChecks.length).toFixed(1))
          : null,
      avgModelArmorMs:
        armorChecks.length > 0
          ? Number((armorChecks.reduce((a, b) => a + b, 0) / armorChecks.length).toFixed(1))
          : null,
      authMethodCounts,
    };
  };

  app.get<{ Querystring: { force?: string | boolean } }>(
    '/api/v1/ops/health-summary',
    async (req) => {
      const rawForce = req.query?.force;
      const force =
        rawForce === true ||
        (typeof rawForce === 'string' &&
          (rawForce.trim() === '1' || rawForce.trim().toLowerCase() === 'true'));
      const since24hIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const gcpProjectId = resolveDeploymentGcpProjectId(services);
      const envModelArmorTemplate = (process.env.MODEL_ARMOR_TEMPLATE_ID ?? '').trim();
      const envModelArmorLocation = (
        process.env.MODEL_ARMOR_LOCATION ||
        process.env.GCP_REGION ||
        'asia-southeast1'
      ).trim();
      const envModelArmorEnabled =
        (process.env.MODEL_ARMOR_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
      const modelArmorConfigKey = `${envModelArmorEnabled}:${envModelArmorLocation}:${envModelArmorTemplate}`;
      const cacheKey = `${gcpProjectId ?? ''}|${modelArmorConfigKey}`;

      const timed = async <T>(fn: () => Promise<T>): Promise<{ value: T; latencyMs: number }> => {
        const t0 = Date.now();
        const value = await fn();
        return { value, latencyMs: Math.max(1, Date.now() - t0) };
      };

      const runLiveHealthProbes = async (): Promise<CachedHealthProbes> => {
        const [
          dbProbe,
          redisProbe,
          gatewayProbe,
          bqFinopsProbe,
          bqSocProbe,
          cloudTraceProbe,
          modelArmorProbe,
          lastMaintenanceRun,
          bqSlo24h,
        ] = await Promise.all([
          timed(() => services.repo.ping(2_500).catch(() => false)),
          timed(() => services.budgetEngine.ping(2_500).catch(() => false)),
          services.litellmClient.isRemote
            ? timed(() =>
                services.litellmClient
                  .listServedModels()
                  .then((set) =>
                    set
                      ? { ok: true as const, count: set.size, error: null }
                      : {
                          ok: false as const,
                          count: 0,
                          error: 'Gateway /v1/models returned unavailable response',
                        },
                  )
                  .catch((err) => ({
                    ok: false as const,
                    count: 0,
                    error: err instanceof Error ? err.message : 'LiteLLM unreachable',
                  })),
              )
            : Promise.resolve(null),
          services.bqTelemetry.isFinOpsEnabled
            ? timed(() => services.bqTelemetry.testTableAccess(services.bqTelemetry.finopsTableFqn))
            : Promise.resolve(null),
          services.bqTelemetry.isSocEnabled
            ? timed(() => services.bqTelemetry.testTableAccess(services.bqTelemetry.socTableFqn))
            : Promise.resolve(null),
          gcpProjectId ? probeCloudTraceWithTimeout(gcpProjectId) : Promise.resolve(null),
          probeModelArmorEndpoint(
            gcpProjectId,
            envModelArmorTemplate,
            envModelArmorLocation,
            envModelArmorEnabled,
          ),
          getLastMaintenanceRun(services),
          services.bqTelemetry.isFinOpsEnabled
            ? services.bqTelemetry.getGatewaySloSummary(since24hIso, 24).catch(() => ({
                windowHours: 24,
                totalRequests: 0,
                successCount: 0,
                successRatePct: 100,
                availabilityPct: 100,
                success2xxSharePct: 100,
                governanceBlocksCount: 0,
                error5xxCount: 0,
                budgetBlock429Count: 0,
                policyBlock403Count: 0,
                modelArmorBlock400Count: 0,
                downgradeCount: 0,
                p50LatencyMs: null,
                p95LatencyMs: null,
                p50TtftMs: null,
                p95TtftMs: null,
                avgBudgetCheckMs: null,
                avgModelArmorMs: null,
                authMethodCounts: {},
              }))
            : Promise.resolve(null),
        ]);
        const doneMs = Date.now();
        return {
          cachedAtMs: doneMs,
          generatedAt: new Date(doneMs).toISOString(),
          gcpProjectId,
          modelArmorConfigKey,
          dbProbe,
          redisProbe,
          gatewayProbe,
          bqFinopsProbe,
          bqSocProbe,
          cloudTraceProbe,
          modelArmorProbe,
          lastMaintenanceRun,
          bqSlo24h,
        };
      };

      const checkNowMs = Date.now();
      const cacheFresh =
        !force &&
        healthProbesCache !== null &&
        healthProbesCache.gcpProjectId === gcpProjectId &&
        healthProbesCache.modelArmorConfigKey === modelArmorConfigKey &&
        checkNowMs - healthProbesCache.cachedAtMs < HEALTH_SUMMARY_CACHE_TTL_MS;

      let probes: CachedHealthProbes;
      if (cacheFresh && healthProbesCache) {
        probes = healthProbesCache;
      } else if (
        !force &&
        healthProbesInFlight !== null &&
        healthProbesInFlight.cacheKey === cacheKey
      ) {
        probes = await healthProbesInFlight.promise;
      } else {
        if (force) {
          services.litellmClient.invalidateServedModelsCache();
        }
        const promise = runLiveHealthProbes().then((fresh) => {
          healthProbesCache = fresh;
          return fresh;
        });
        if (!force) {
          healthProbesInFlight = { cacheKey, promise };
        }
        try {
          probes = await promise;
        } finally {
          if (healthProbesInFlight?.promise === promise) {
            healthProbesInFlight = null;
          }
        }
      }

      const [opsSettings, idpConfig, allKeys, localSlo24h, credScan] = await Promise.all([
        services.repo.getOpsSettings(),
        services.repo.getIdpConfig(),
        services.repo.listIssuedKeys({ activeOnly: false }),
        probes.bqSlo24h !== null ? Promise.resolve(null) : computeLocalSqlSlo24h(since24hIso),
        scanExpiringProviderCredentials(services),
      ]);

      const {
        dbProbe,
        redisProbe,
        gatewayProbe,
        bqFinopsProbe,
        bqSocProbe,
        cloudTraceProbe,
        modelArmorProbe,
      } = probes;
      const slo24h: ExtendedGatewaySloSummary = probes.bqSlo24h ?? localSlo24h!;

      const components: ComponentHealthCheck[] = [];

      components.push({
        id: 'postgres',
        label: services.repo.driver === 'postgres' ? 'Cloud SQL PostgreSQL' : 'SQLite Control Plane DB',
        status: dbProbe.value ? 'healthy' : 'down',
        latencyMs: dbProbe.latencyMs,
        detail: dbProbe.value
          ? `${services.repo.driver} connected and responding`
          : `${services.repo.driver} health ping failed`,
      });

      const redisConfigured = services.budgetEngine.mode === 'redis';
      components.push({
        id: 'redis',
        label: 'Memorystore Redis Budget Engine',
        status: !redisConfigured
          ? 'healthy'
          : redisProbe.value && services.budgetEngine.policiesSynced
            ? 'healthy'
            : redisProbe.value
              ? 'degraded'
              : 'down',
        latencyMs: redisConfigured ? redisProbe.latencyMs : null,
        detail: !redisConfigured
          ? 'In-memory local budget engine active (non-Redis dev mode)'
          : redisProbe.value
            ? services.budgetEngine.policiesSynced
              ? 'Redis TLS connected; policies & allowlists synced'
              : 'Redis connected, initial policy sync pending'
            : 'Redis unreachable (gateway fails closed with HTTP 503)',
      });

      components.push({
        id: 'gateway',
        label: 'LiteLLM Enterprise Gateway',
        status:
          gatewayProbe === null
            ? 'unconfigured'
            : gatewayProbe.value.ok
              ? 'healthy'
              : 'down',
        latencyMs: gatewayProbe?.latencyMs ?? null,
        detail:
          gatewayProbe === null
            ? 'Local simulator mode (LITELLM_INTERNAL_URL not configured)'
            : gatewayProbe.value.ok
              ? `Live gateway reachable (${gatewayProbe.value.count} ${gatewayProbe.value.count === 1 ? 'model' : 'models'} served)`
              : gatewayProbe.value.error ?? 'Gateway health check failed',
      });

      components.push({
        id: 'bigquery_finops',
        label: 'BigQuery FinOps (Plane A)',
        status:
          bqFinopsProbe === null
            ? 'unconfigured'
            : bqFinopsProbe.value.ok
              ? 'healthy'
              : 'degraded',
        latencyMs: bqFinopsProbe?.latencyMs ?? null,
        detail:
          bqFinopsProbe === null
            ? 'Using local SQL telemetry (BQ_FINOPS_TABLE not configured)'
            : bqFinopsProbe.value.message,
      });

      components.push({
        id: 'bigquery_soc',
        label: 'BigQuery SOC CMEK Audit (Plane B)',
        status:
          bqSocProbe === null
            ? 'unconfigured'
            : bqSocProbe.value.ok
              ? 'healthy'
              : 'degraded',
        latencyMs: bqSocProbe?.latencyMs ?? null,
        detail:
          bqSocProbe === null
            ? 'BQ_SOC_AUDIT_TABLE not configured'
            : bqSocProbe.value.message,
      });

      components.push({
        id: 'cloud_trace',
        label: 'Google Cloud Trace API',
        status:
          cloudTraceProbe === null
            ? 'unconfigured'
            : cloudTraceProbe.ok
              ? 'healthy'
              : 'degraded',
        latencyMs: cloudTraceProbe?.latencyMs ?? null,
        detail:
          cloudTraceProbe === null
            ? 'GCP_PROJECT_ID not configured'
            : cloudTraceProbe.detail,
      });

      const modelArmorWorked = didModelArmorWork(slo24h);
      components.push({
        id: 'model_armor',
        label: 'Google Cloud Model Armor (SDP)',
        ...(opsSettings.modelArmorMode === 'disabled'
          ? {
              status: 'unconfigured' as const,
              latencyMs: null,
              detail: 'Model Armor disabled in Ops settings (modelArmorMode=disabled)',
            }
          : {
              ...modelArmorProbe,
              detail:
                modelArmorProbe.status === 'needs_access'
                  ? modelArmorProbe.detail
                  : `${modelArmorProbe.detail} (mode=${opsSettings.modelArmorMode})`,
              workedLast24h: modelArmorWorked,
            }),
      });

      const isStandaloneLocal = idpConfig.activeProvider === 'standalone_local';
      const isLocalIdp = isStandaloneLocal || idpConfig.activeProvider === 'self_serve';
      const lastSyncMs = idpConfig.lastSyncAt ? Date.parse(idpConfig.lastSyncAt) : Number.NaN;
      const staleThresholdMs = Math.max(idpConfig.syncIntervalMinutes * 3, 120) * 60_000;
      const idpSyncFresh = Number.isFinite(lastSyncMs) && Date.now() - lastSyncMs <= staleThresholdMs;
      const isJitClaimsOnly = idpConfig.lastSyncMode === 'jit_claims_only';
      const zeroGroupsDiscovered =
        idpConfig.lastSyncGroupsDiscovered === 0 && !isStandaloneLocal;
      const offboardSkippedReason = (idpConfig.lastOffboardSkippedReason ?? '').trim();

      const idpDegradedReasons: string[] = [];
      if (isJitClaimsOnly) {
        idpDegradedReasons.push('Directory API unavailable (running in jit_claims_only fallback mode)');
      }
      if (zeroGroupsDiscovered) {
        idpDegradedReasons.push('Directory sync discovered 0 groups');
      }
      if (offboardSkippedReason) {
        idpDegradedReasons.push(`Auto-offboarding skipped: ${offboardSkippedReason}`);
      }
      if (!isLocalIdp && !idpSyncFresh) {
        idpDegradedReasons.push(
          idpConfig.lastSyncAt
            ? `Last synced ${idpConfig.lastSyncAt} (exceeds ${Math.round(staleThresholdMs / 60_000)}m staleness window)`
            : 'Enterprise IdP configured but directory sync has not run yet',
        );
      }

      const idpStatus: ComponentHealthCheck['status'] =
        idpDegradedReasons.length > 0
          ? 'degraded'
          : isLocalIdp
            ? 'unconfigured'
            : 'healthy';
      components.push({
        id: 'idp_sync',
        label: 'IdP Directory Sync',
        status: idpStatus,
        latencyMs: null,
        detail:
          idpDegradedReasons.length > 0
            ? idpDegradedReasons.join('; ')
            : isLocalIdp
              ? `Local directory mode (${idpConfig.activeProvider})`
              : `Last synced ${idpConfig.lastSyncAt} (interval ${idpConfig.syncIntervalMinutes}m)`,
      });

      if (credScan.expiringCredentials.length > 0) {
        const hasExpiredActive = credScan.expiredBoundToActiveModels.length > 0;
        const summaryNames = (
          hasExpiredActive ? credScan.expiredBoundToActiveModels : credScan.expiringCredentials
        )
          .map((c) =>
            c.expired
              ? `${c.displayName} (${c.provider}, expired)`
              : `${c.displayName} (${c.provider}, ${c.daysRemaining}d left)`,
          )
          .join(', ');
        components.push({
          id: 'provider_credentials',
          label: 'Provider Credentials',
          status: hasExpiredActive ? 'degraded' : 'healthy',
          latencyMs: null,
          detail: hasExpiredActive
            ? `${credScan.expiredBoundToActiveModels.length} expired provider credential(s) bound to active model(s): ${summaryNames}`
            : `${credScan.expiringCredentials.length} provider credential(s) expiring within ${CREDENTIAL_EXPIRY_WINDOW_DAYS} days: ${summaryNames}`,
        });
      }

      components.push({
        id: 'scheduled_checks',
        label: 'Scheduled checks',
        latencyMs: null,
        ...describeScheduledChecks(probes.lastMaintenanceRun),
      });

      components.push({
        id: 'alert_delivery',
        label: 'Alert delivery',
        latencyMs: null,
        ...(await describeAlertDelivery(services, opsSettings)),
      });

      const nowMs = Date.now();
      const [activeDevicesRes] = await Promise.all([
        services.repo.listEnrolledDevices({ status: 'active', page: 1, pageSize: 1 }),
      ]);
      const activeEnrolledDevices = activeDevicesRes.total;
      const activeKeys = allKeys.filter((k) => !k.revokedAt && Date.parse(k.expiresAt) > nowMs);
      const activePhase1Keys = activeKeys.filter((k) => k.authPhase === 'phase1_portal').length;
      const activeLoopbackKeys = activeKeys.filter((k) => k.authPhase === 'phase2_broker').length;
      const expiringWithin7dKeys = activeKeys.filter(
        (k) => Date.parse(k.expiresAt) - nowMs <= 7 * 86_400_000,
      ).length;

      const criticalDown =
        components.some((c) => c.id === 'postgres' && c.status === 'down') ||
        (redisConfigured &&
          opsSettings.failClosedOnRedisError &&
          components.some((c) => c.id === 'redis' && c.status === 'down')) ||
        components.some((c) => c.id === 'gateway' && c.status === 'down');
      // A status the console may not read is a fault only when the gateway shows one as well.
      const anyDegraded =
        components.some(
          (c) =>
            c.status === 'degraded' ||
            c.status === 'down' ||
            (c.status === 'needs_access' && c.workedLast24h === false),
        ) ||
        slo24h.error5xxCount > 0;

      const response: Omit<OpsHealthSummaryResponse, 'slo24h'> & {
        slo24h: ExtendedGatewaySloSummary;
      } = {
        generatedAt: probes.generatedAt,
        overallStatus: criticalDown ? 'down' : anyDegraded ? 'degraded' : 'healthy',
        components,
        slo24h,
        workstationAuth: {
          mtlsEnabled: services.config.mtlsEnabled,
          allowPhase1StaticKeys: opsSettings.allowPhase1StaticKeys,
          activePhase1Keys,
          expiringWithin7dKeys,
          activeLoopbackKeys,
          activeEnrolledDevices,
        },
        lastIdpSyncAt: idpConfig.lastSyncAt,
        expiringCredentials: credScan.expiringCredentials,
      };
      return response;
    },
  );

  // -------------------------------------------------------------------------
  // Operations & Guardrail Settings CRUD
  // -------------------------------------------------------------------------

  app.get('/api/v1/ops/settings', async () => {
    return services.repo.getOpsSettings();
  });

  const handleUpdateOpsSettings = async (req: FastifyRequest, reply: FastifyReply) => {
    const input = parseOrReply(UpdateOpsSettingsInputSchema, req.body, reply);
    if (!input) return;
    const before = await services.repo.getOpsSettings();
    if (
      input.expectedUpdatedAt &&
      input.expectedUpdatedAt.trim().length > 0 &&
      input.expectedUpdatedAt.trim() !== before.updatedAt
    ) {
      return reply.code(409).send({
        code: 'STALE_SETTINGS',
        error: 'Settings were modified in another tab or panel. Reload and retry.',
        currentUpdatedAt: before.updatedAt,
      });
    }
    const { expectedUpdatedAt: _expectedUpdatedAt, ...updatePayload } = input;
    const actorEmail = resolveActorEmail(req, 'ops-admin', updatePayload.updatedBy);
    const updated = await services.repo.upsertOpsSettings({
      ...updatePayload,
      updatedBy: actorEmail,
    });
    await services.budgetEngine.syncOpsSettingsToRedis(updated);
    await recordAdminAudit(services, req, {
      action: 'ops.settings_update',
      targetType: 'ops_settings',
      targetId: 'global',
      summary: `Updated Ops guardrails (profile=${updated.deploymentProfile ?? 'enterprise'}, broker=${updated.zeroExposureBrokerEnabled ?? true}, primaryDist=${updated.primaryDistributionChannel ?? 'ide_extension'}, pipeToShell=${updated.allowPipeToShellInstallers ?? false}, modelArmor=${updated.modelArmorMode}, phase1=${updated.allowPhase1StaticKeys}, tz=${updated.defaultResetTimezone})`,
      before: {
        modelArmorMode: before.modelArmorMode,
        modelArmorTemplateId: before.modelArmorTemplateId,
        allowPhase1StaticKeys: before.allowPhase1StaticKeys,
        allowManagedVaultApiKeys: before.allowManagedVaultApiKeys,
        autoDowngradeEnabled: before.autoDowngradeEnabled,
        failClosedOnRedisError: before.failClosedOnRedisError,
        defaultResetTimezone: before.defaultResetTimezone,
        defaultUserMonthlyUsdLimit: before.defaultUserMonthlyUsdLimit,
        seatBenchmarkUsdPerUser: before.seatBenchmarkUsdPerUser,
        seatPriceConfirmed: before.seatPriceConfirmed ?? false,
        billingCycleStartDay: before.billingCycleStartDay ?? 1,
        cacheTargetPct: before.cacheTargetPct,
        runawayHourlyUsdThreshold: before.runawayHourlyUsdThreshold,
        runawayHourlyReqThreshold: before.runawayHourlyReqThreshold,
        deploymentProfile: before.deploymentProfile,
        zeroExposureBrokerEnabled: before.zeroExposureBrokerEnabled,
        brokerAccessTokenTtlSeconds: before.brokerAccessTokenTtlSeconds,
        brokerRefreshTokenTtlDays: before.brokerRefreshTokenTtlDays,
        maxDevicesPerUser: before.maxDevicesPerUser,
        enforceAntigravityClientOnly: before.enforceAntigravityClientOnly,
        requireCitizenIdDedup: before.requireCitizenIdDedup,
        distIdeExtensionEnabled: before.distIdeExtensionEnabled,
        distDesktopInstallerEnabled: before.distDesktopInstallerEnabled,
        distMdmKitsEnabled: before.distMdmKitsEnabled,
        distBrowserWorkspaceEnabled: before.distBrowserWorkspaceEnabled,
        allowPipeToShellInstallers: before.allowPipeToShellInstallers,
        primaryDistributionChannel: before.primaryDistributionChannel,
        extensionPublisherId: before.extensionPublisherId,
        extensionMarketplaceUrl: before.extensionMarketplaceUrl,
        officialDownloadDomain: before.officialDownloadDomain,
        hostedCloudIdeUrl: before.hostedCloudIdeUrl,
        topupAutoApproveMaxUsd: before.topupAutoApproveMaxUsd ?? null,
        topupBuAdminThresholdUsd: before.topupBuAdminThresholdUsd ?? null,
        topupOrgAdminThresholdUsd: before.topupOrgAdminThresholdUsd ?? null,
        minClientVersion: before.minClientVersion ?? null,
      },
      after: {
        modelArmorMode: updated.modelArmorMode,
        modelArmorTemplateId: updated.modelArmorTemplateId,
        allowPhase1StaticKeys: updated.allowPhase1StaticKeys,
        allowManagedVaultApiKeys: updated.allowManagedVaultApiKeys,
        autoDowngradeEnabled: updated.autoDowngradeEnabled,
        failClosedOnRedisError: updated.failClosedOnRedisError,
        defaultResetTimezone: updated.defaultResetTimezone,
        defaultUserMonthlyUsdLimit: updated.defaultUserMonthlyUsdLimit,
        seatBenchmarkUsdPerUser: updated.seatBenchmarkUsdPerUser,
        seatPriceConfirmed: updated.seatPriceConfirmed ?? false,
        billingCycleStartDay: updated.billingCycleStartDay ?? 1,
        cacheTargetPct: updated.cacheTargetPct,
        runawayHourlyUsdThreshold: updated.runawayHourlyUsdThreshold,
        runawayHourlyReqThreshold: updated.runawayHourlyReqThreshold,
        deploymentProfile: updated.deploymentProfile,
        zeroExposureBrokerEnabled: updated.zeroExposureBrokerEnabled,
        brokerAccessTokenTtlSeconds: updated.brokerAccessTokenTtlSeconds,
        brokerRefreshTokenTtlDays: updated.brokerRefreshTokenTtlDays,
        maxDevicesPerUser: updated.maxDevicesPerUser,
        enforceAntigravityClientOnly: updated.enforceAntigravityClientOnly,
        requireCitizenIdDedup: updated.requireCitizenIdDedup,
        distIdeExtensionEnabled: updated.distIdeExtensionEnabled,
        distDesktopInstallerEnabled: updated.distDesktopInstallerEnabled,
        distMdmKitsEnabled: updated.distMdmKitsEnabled,
        distBrowserWorkspaceEnabled: updated.distBrowserWorkspaceEnabled,
        allowPipeToShellInstallers: updated.allowPipeToShellInstallers,
        primaryDistributionChannel: updated.primaryDistributionChannel,
        extensionPublisherId: updated.extensionPublisherId,
        extensionMarketplaceUrl: updated.extensionMarketplaceUrl,
        officialDownloadDomain: updated.officialDownloadDomain,
        hostedCloudIdeUrl: updated.hostedCloudIdeUrl,
        topupAutoApproveMaxUsd: updated.topupAutoApproveMaxUsd ?? null,
        topupBuAdminThresholdUsd: updated.topupBuAdminThresholdUsd ?? null,
        topupOrgAdminThresholdUsd: updated.topupOrgAdminThresholdUsd ?? null,
        minClientVersion: updated.minClientVersion ?? null,
      },
    });
    return updated;
  };

  app.put('/api/v1/ops/settings', handleUpdateOpsSettings);
  app.patch('/api/v1/ops/settings', handleUpdateOpsSettings);

  // Live Slack / Microsoft Teams Alert Webhook Test (SSRF-guarded public HTTPS only)
  app.post('/api/v1/ops/test-webhook', async (req, reply) => {
    const input = parseOrReply(TestWebhookInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const opsSettings = await services.repo.getOpsSettings();
    const targetUrl = (
      input.webhookUrl?.trim() ||
      (input.channel === 'slack' ? opsSettings.slackWebhookUrl : opsSettings.teamsWebhookUrl) ||
      ''
    ).trim();

    if (!targetUrl) {
      return reply.code(400).send({
        error: `No ${input.channel === 'slack' ? 'Slack' : 'Microsoft Teams'} webhook URL configured or provided`,
        code: 'WEBHOOK_NOT_CONFIGURED',
      });
    }
    if (!isSafeHttpsIssuerUrl(targetUrl)) {
      return reply.code(400).send({
        error: 'Webhook URL must be a public HTTPS endpoint (private/link-local hosts are blocked)',
        code: 'UNSAFE_WEBHOOK_URL',
      });
    }

    const hostLabel = opsSettings.controlPlaneHost || services.config.controlPlaneHost;
    const payload =
      input.channel === 'slack'
        ? {
            text: `Antigravity FinOps webhook test — connection verified (${hostLabel}).`,
          }
        : {
            '@type': 'MessageCard',
            '@context': 'http://schema.org/extensions',
            summary: 'Antigravity FinOps Webhook Test',
            themeColor: '2E6FFF',
            title: 'Antigravity FinOps Alert Webhook Verified',
            text: `Budget guardrail notifications from ${hostLabel} are connected and delivering properly.`,
          };

    try {
      const res = await fetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8_000),
      });
      const response: TestWebhookResponse = {
        ok: res.ok,
        channel: input.channel,
        statusCode: res.status,
        message: res.ok
          ? `${input.channel === 'slack' ? 'Slack' : 'Microsoft Teams'} accepted test alert (HTTP ${res.status}).`
          : `Webhook returned HTTP ${res.status}. Verify the channel webhook URL and permissions.`,
      };
      return response;
    } catch (err) {
      const response: TestWebhookResponse = {
        ok: false,
        channel: input.channel,
        message: `Webhook delivery failed: ${err instanceof Error ? err.message : 'network error'}`,
      };
      return response;
    }
  });

  // Sends a real email to the saved alert recipients and reports what the mail server answered
  app.post('/api/v1/ops/test-email', async (req) => {
    const result = await sendTestEmail(services, { log: req.log });
    await recordAdminAudit(services, req, {
      action: 'ops.test_email',
      targetType: 'ops_settings',
      targetId: 'alert_email',
      summary: `Test email: ${result.message}`,
      after: { ok: result.ok, transport: result.transport, recipients: result.recipients },
    });
    return result;
  });

  // Bulk-revoke all active Phase 1 static virtual keys (Testing / POC Only -> Production mTLS cutover)
  app.post('/api/v1/ops/revoke-phase1-keys', async (req, reply) => {
    const input = parseOrReply(RevokePhase1KeysInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const activePhase1 = await services.repo.listIssuedKeys({
      activeOnly: true,
      authPhase: 'phase1_portal',
    });

    const revokedAt = new Date().toISOString();
    let revokedCount = 0;
    let litellmRevokedCount = 0;
    let firstDeleteError: unknown = null;

    for (const key of activePhase1) {
      const updated = await services.repo.revokeIssuedKey(key.keyId, input.reason, revokedAt);
      if (updated) {
        revokedCount += 1;
      }
      try {
        await services.litellmClient.deleteKey(key.litellmKeyHash);
        litellmRevokedCount += 1;
      } catch (err) {
        if (!firstDeleteError) firstDeleteError = err;
      }
    }

    let opsSettings = await services.repo.getOpsSettings();
    if (input.disablePhase1 && opsSettings.allowPhase1StaticKeys) {
      opsSettings = await services.repo.upsertOpsSettings({
        allowPhase1StaticKeys: false,
        updatedBy: actorEmail,
      });
      await services.budgetEngine.syncOpsSettingsToRedis(opsSettings);
    }

    if (firstDeleteError) {
      throw firstDeleteError;
    }

    await recordAdminAudit(services, req, {
      action: 'ops.revoke_phase1_keys',
      targetType: 'phase1_keys',
      targetId: 'all',
      summary: `Revoked ${revokedCount} Phase 1 static ${revokedCount === 1 ? 'key' : 'keys'} (disablePhase1=${input.disablePhase1}, reason=${input.reason})`,
      after: {
        revokedCount,
        litellmRevokedCount,
        allowPhase1StaticKeys: opsSettings.allowPhase1StaticKeys,
      },
    });

    const response: RevokePhase1KeysResponse = {
      revokedCount,
      litellmRevokedCount,
      revokedAt,
      allowPhase1StaticKeys: opsSettings.allowPhase1StaticKeys,
    };
    return response;
  });

  /**
   * Validates live connectivity for any of the 3 Vertex AI Consumption PAYG telemetry sources:
   * - `custom_logs`: Plane A BigQuery FinOps table or local SQL repository
   * - `litellm`: LiteLLM OSS `/user/daily/activity/aggregated` & `/team/list`
   * - `antigravity_direct`: Direct Vertex AI PAYG Request-Response or Data Access Audit BigQuery table
   */
  app.post('/api/v1/ops/test-telemetry-source', async (req, reply) => {
    const input = parseOrReply(TestTelemetrySourceInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const opsSettings = await services.repo.getOpsSettings();
    if (input.source === 'custom_logs') {
      const target = services.bqTelemetry.finopsTableFqn;
      if (target) {
        const res = await services.bqTelemetry.testTableAccess(target);
        const out: TestTelemetrySourceResponse = {
          ok: res.ok,
          source: 'custom_logs',
          status: res.ok ? 'live' : 'degraded',
          billingModel: 'vertex_payg',
          target,
          rowCountSampled: res.rowCountSampled,
          message: res.message,
        };
        return out;
      }
      const ok = await services.repo.ping();
      const out: TestTelemetrySourceResponse = {
        ok,
        source: 'custom_logs',
        status: ok ? 'live' : 'degraded',
        billingModel: 'vertex_payg',
        target: `${services.repo.driver}:finops_events`,
        message: ok
          ? `Control Plane ${services.repo.driver} FinOps store is reachable (Vertex AI PAYG).`
          : `Control Plane ${services.repo.driver} FinOps store ping failed.`,
      };
      return out;
    }

    if (input.source === 'litellm') {
      if (!services.litellmClient.isRemote) {
        const out: TestTelemetrySourceResponse = {
          ok: false,
          source: 'litellm',
          status: 'not_configured',
          billingModel: 'vertex_payg',
          target: null,
          message: 'LITELLM_INTERNAL_URL is not configured on this Control Plane instance.',
        };
        return out;
      }
      const today = new Date().toISOString().slice(0, 10);
      const act = await services.litellmClient.getNativeDailyActivityBuckets({
        startDate: today,
        endDate: today,
        primaryOrgId: 'org-enterprise',
      });
      const out: TestTelemetrySourceResponse = {
        ok: act.summary.connected && !act.error,
        source: 'litellm',
        status: act.summary.connected && !act.error ? 'live' : 'degraded',
        billingModel: 'vertex_payg',
        target: services.config.litellmInternalUrl,
        rowCountSampled: act.buckets.length,
        message:
          act.summary.connected && !act.error
            ? `Connected to LiteLLM OSS (${act.summary.syncedTeamsCount} ${act.summary.syncedTeamsCount === 1 ? 'team' : 'teams'}, ${act.summary.litellmRequests ?? 0} ${(act.summary.litellmRequests ?? 0) === 1 ? 'request' : 'requests'} today).`
            : (act.error ?? 'Unable to reach LiteLLM OSS telemetry API.'),
      };
      return out;
    }

    // Source 3: Direct Vertex AI PAYG (Cloud Identity / BYOID WIF)
    const candidateTable = (
      input.tableFqn ||
      opsSettings.bqAgyVertexDirectTable ||
      services.config.bqAgyVertexDirectTable ||
      opsSettings.bqAgyVertexAuditTable ||
      services.config.bqAgyVertexAuditTable ||
      ''
    ).trim();

    if (!candidateTable) {
      const out: TestTelemetrySourceResponse = {
        ok: false,
        source: 'antigravity_direct',
        status: 'not_configured',
        billingModel: 'vertex_payg',
        target: null,
        message:
          'No Direct Vertex AI PAYG BigQuery table configured yet. Provide a Vertex AI Request-Response or aiplatform.googleapis.com Audit Sink table FQN.',
      };
      return out;
    }

    const res = await services.bqTelemetry.testTableAccess(candidateTable);
    const out: TestTelemetrySourceResponse = {
      ok: res.ok,
      source: 'antigravity_direct',
      status: res.ok ? 'live' : 'degraded',
      billingModel: 'vertex_payg',
      target: candidateTable,
      rowCountSampled: res.rowCountSampled,
      message: res.message,
    };
    return out;
  });

  // -------------------------------------------------------------------------
  // Dynamic Antigravity MDM `admin_settings.json` Generator
  // Profiles:
  //   - `mtls`         : Enterprise mTLS Workstation Certificate (Recommended Production — zero API key)
  //   - `phase1`       : Testing / POC Only via Enterprise Gateway + personal virtual key
  //   - `phase2`       : Governed PAYG via Enterprise Gateway + Loopback Corporate SSO
  //   - `direct_paygo` : Direct GCP Project PAYG (Standard Google Cloud or BYOID/WIF)
  // -------------------------------------------------------------------------

  app.get<{
    Params: { phase: string };
    Querystring: {
      gcpProjectId?: string;
      gcpLocation?: string;
      wifProvider?: string;
      os?: string;
      certPath?: string;
      keyPath?: string;
      caCertPath?: string;
      buId?: string;
      teamId?: string;
      routeWebFetch?: string;
    };
  }>('/api/v1/ops/mdm-config/:phase', async (req, reply) => {
    const phase = req.params.phase.trim().toLowerCase();
    if (
      phase !== 'mtls' &&
      phase !== 'phase1' &&
      phase !== 'phase2' &&
      phase !== 'direct_paygo'
    ) {
      return reply.code(400).send({
        error: "Phase must be 'mtls', 'phase1', 'phase2', or 'direct_paygo'",
        code: 'INVALID_PHASE',
      });
    }

    const caCertPath = services.config.corpCaCertPath.trim();

    if (phase === 'direct_paygo') {
      const parsed = parseOrReply(DirectPaygoMdmQuerySchema, req.query ?? {}, reply);
      if (!parsed) return;

      const resolvedProject =
        parsed.gcpProjectId?.trim() || resolveDeploymentGcpProjectId(services) || '';
      if (!resolvedProject) {
        return reply.code(400).send({
          error:
            'gcpProjectId is required for direct_paygo MDM profiles (Antigravity requires gcpProjectId, gcpLocation, and licenseType to be pinned together).',
          code: 'MISSING_GCP_PROJECT_ID',
        });
      }

      const wifProvider = parsed.wifProvider?.trim() || '';
      const authControls: Record<string, unknown> = {
        disableConsumerLogin: true,
        ...(wifProvider ? { wifProvider } : {}),
        gcpProjectId: resolvedProject,
        gcpLocation: parsed.gcpLocation,
        licenseType: 'paygo',
      };

      return {
        gateway: {
          enabled: false,
        },
        authControls,
      };
    }

    const [opsSettings, models, orgs] = await Promise.all([
      services.repo.getOpsSettings(),
      services.repo.listModels(),
      services.repo.listOrganizations(),
    ]);

    // Optional BU / Team scoping: strictly intersect org ∩ bu ∩ team allowedModelIds
    const reqTeamId = req.query?.teamId?.trim() || '';
    const reqBuId = req.query?.buId?.trim() || '';
    const scopedTeam = reqTeamId ? await services.repo.getTeam(reqTeamId) : null;
    if (reqTeamId && !scopedTeam) {
      return reply.code(404).send({ error: `Team '${reqTeamId}' not found`, code: 'TEAM_NOT_FOUND' });
    }
    const resolvedBuId = scopedTeam?.buId ?? reqBuId;
    const scopedBu = resolvedBuId ? await services.repo.getBusinessUnit(resolvedBuId) : null;
    if (reqBuId && !scopedBu) {
      return reply.code(404).send({ error: `Business unit '${reqBuId}' not found`, code: 'BU_NOT_FOUND' });
    }
    const resolvedOrgId = scopedTeam?.orgId ?? scopedBu?.orgId ?? orgs[0]?.orgId ?? '';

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
      if (!m.enabled) return false;
      const lifecycle: ModelLifecycleStatus = m.lifecycleStatus ?? 'active';
      if (lifecycle === 'draft') return false;
      if (lifecycle === 'pilot') {
        if (!scopedTeam) return false;
        const pilotTeams = m.pilotTeamIds ?? [];
        if (!pilotTeams.includes(scopedTeam.teamId)) return false;
      }
      if (effectiveAllowed !== null && !effectiveAllowed.has(resolveModelAlias(m.modelId))) {
        return false;
      }
      return true;
    });
    const defaultFlash =
      enabledModels.find((m) => m.modelId === 'gemini-4-hydrogen') ??
      enabledModels.find((m) => m.tier === 'flash') ??
      enabledModels[0];

    const flashTier = enabledModels.filter((m) => m.tier === 'flash').map((m) => m.modelId);
    const explicitFlashLite = enabledModels
      .filter((m) => m.tier === 'flash_lite')
      .map((m) => m.modelId);
    const flashLiteTier =
      explicitFlashLite.length > 0
        ? explicitFlashLite
        : enabledModels.some((m) => m.modelId === 'gemini-4-hydrogen')
          ? ['gemini-4-hydrogen']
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

    const routeWebFetchParam = req.query?.routeWebFetch?.trim().toLowerCase();
    const explicitRouteWebFetch =
      routeWebFetchParam === 'true' ? true : routeWebFetchParam === 'false' ? false : undefined;
    const scopeHeader = scopedTeam
      ? `team:${scopedTeam.teamId}`
      : scopedBu
        ? `bu:${scopedBu.buId}`
        : null;

    let gatewayConfig: Record<string, unknown>;
    let resolvedCaCertPath = caCertPath;

    if (phase === 'mtls') {
      const mtlsQuery = parseOrReply(MtlsMdmQuerySchema, req.query ?? {}, reply);
      if (!mtlsQuery) return;
      const defaults = MTLS_DEFAULT_PATHS[mtlsQuery.os];
      const certPath = mtlsQuery.certPath?.trim() || defaults.certPath;
      const keyPath = mtlsQuery.keyPath?.trim() || defaults.keyPath;
      // Avoid leaking Linux default `/etc/antigravity/corp-ca.pem` into macOS/Windows MDM configs
      const isDefaultLinuxCa = caCertPath === '/etc/antigravity/corp-ca.pem';
      resolvedCaCertPath =
        mtlsQuery.caCertPath !== undefined
          ? mtlsQuery.caCertPath.trim()
          : !caCertPath
            ? ''
            : isDefaultLinuxCa && mtlsQuery.os !== 'linux'
              ? defaults.caCertPath
              : caCertPath;

      // Non-secret sentinel triggers LiteLLM custom_auth.py; Gateway strictly rejects
      // unless ALB mTLS client cert verification + X-AGY-LB-Edge-Secret pass.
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
    } else if (phase === 'phase1') {
      gatewayConfig = {
        enabled: true,
        url: opsSettings.gatewayPublicHost,
        wireProtocol: 'genai',
        routeWebFetch: explicitRouteWebFetch ?? false,
        customHeaders: {
          'X-Enterprise-Deployment': 'phase1-testing-portal',
          ...(scopeHeader ? { 'X-Enterprise-Scope': scopeHeader } : {}),
        },
      };
    } else {
      gatewayConfig = {
        enabled: true,
        url: 'http://127.0.0.1:8787',
        wireProtocol: 'genai',
        apiKey: 'local-loopback-managed-by-agy-auth-helper',
        routeWebFetch: explicitRouteWebFetch ?? false,
        customHeaders: {
          'X-Enterprise-Deployment': 'phase2-loopback-sso',
          ...(scopeHeader ? { 'X-Enterprise-Scope': scopeHeader } : {}),
        },
      };
    }

    const mdmConfig: Record<string, unknown> = {
      ...(resolvedCaCertPath ? { caCertPath: resolvedCaCertPath } : {}),
      gateway: gatewayConfig,
      models: {
        defaultModelId: defaultFlash?.modelId ?? 'gemini-4-hydrogen',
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
    };

    return mdmConfig;
  });
}
