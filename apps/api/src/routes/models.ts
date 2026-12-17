import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  CreateModelCatalogInputSchema,
  DirectPaygoMdmQuerySchema,
  GCP_PROJECT_ID_REGEX,
  ModelLiveTestInputSchema,
  MtlsMdmQuerySchema,
  RevokePhase1KeysInputSchema,
  TestTelemetrySourceInputSchema,
  TestWebhookInputSchema,
  UpdateModelCatalogInputSchema,
  UpdateOpsSettingsInputSchema,
  computeCostBreakdown,
  isSafeHttpsIssuerUrl,
  resolveModelAlias,
  type BudgetDecision,
  type ComponentHealthCheck,
  type EnabledOidcSourceSummary,
  type IdpProvider,
  type ModelArmorVerdict,
  type ModelCatalogEntry,
  type ModelLiveTestResponse,
  type OpsCapabilities,
  type OpsHealthSummaryResponse,
  type RevokePhase1KeysResponse,
  type TestTelemetrySourceResponse,
  type TestWebhookResponse,
  type User,
  type WorkstationOs,
} from '@agy/shared';
import { isStandaloneIdpProvider } from '../config.js';
import type { ExtendedGatewaySloSummary } from '../services/bigqueryTelemetry.js';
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

function getOidcProviderLabel(provider: IdpProvider): string {
  switch (provider) {
    case 'gcp_cloud_identity':
      return 'Google Workspace';
    case 'entra_id':
      return 'Microsoft Entra ID';
    case 'generic_oidc':
      return 'Corporate SSO';
    case 'standalone_local':
    case 'self_serve':
      return 'Standalone Local';
  }
}

function resolveDeploymentGcpProjectId(services: AppServices): string | null {
  const candidates = [
    process.env.GCP_PROJECT_ID,
    process.env.GOOGLE_CLOUD_PROJECT,
    services.config.bqFinopsTable ? services.config.bqFinopsTable.split('.')[0] : '',
  ];
  for (const raw of candidates) {
    const trimmed = (raw ?? '').trim();
    if (trimmed && GCP_PROJECT_ID_REGEX.test(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

export async function buildOpsCapabilities(services: AppServices): Promise<OpsCapabilities> {
  const [
    opsSettings,
    onboardingState,
    idpConfig,
    allIdpSources,
    controlPlaneServiceAccountEmail,
    activePhase1Keys,
  ] = await Promise.all([
    services.repo.getOpsSettings(),
    services.repo.getOnboardingState(),
    services.repo.getIdpConfig(),
    services.repo.listIdpSources(),
    services.idpDirectorySync.getControlPlaneServiceAccountEmail(),
    services.repo.listIssuedKeys({ activeOnly: true, authPhase: 'phase1_portal' }),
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
    oidcProviderLabel: getOidcProviderLabel(idpConfig.activeProvider),
    unmappedUserPolicy: idpConfig.unmappedUserPolicy,
    allowLocalSelfRegistration: idpConfig.allowLocalSelfRegistration,
    bootstrapAdminRetired: idpConfig.bootstrapAdminRetired,
    controlPlaneServiceAccountEmail,
    gcpProjectId: resolveDeploymentGcpProjectId(services),
    directVertexPaygConfigured,
    billingModel: 'vertex_payg',
    allowPhase1StaticKeys: opsSettings.allowPhase1StaticKeys,
    mtlsEnabled: services.config.mtlsEnabled,
    activePhase1KeyCount: activePhase1Keys.length,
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
    deployedPromptAuditRetentionDays: services.config.deployedPromptAuditRetentionDays,
    enabledOidcSources,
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

function mapMdmProvider(provider: ModelCatalogEntry['provider']): string {
  // Antigravity MDM admin_settings.schema.json accepts 'google' | 'openai' | 'anthropic'
  if (provider === 'xai') return 'openai';
  return provider;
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

export function registerModelAndOpsRoutes(app: FastifyInstance, services: AppServices): void {
  // -------------------------------------------------------------------------
  // Model Garden Catalog & Pricing CRUD
  // -------------------------------------------------------------------------

  app.get('/api/v1/models', async () => {
    const [models, servedSet] = await Promise.all([
      services.repo.listModels(),
      services.litellmClient.isRemote
        ? services.litellmClient.listServedModels().catch(() => null)
        : Promise.resolve(null),
    ]);
    return {
      models: models.map((m) => ({
        ...m,
        servedByGateway: servedSet
          ? servedSet.has(m.modelId) || servedSet.has(resolveModelAlias(m.modelId))
          : undefined,
      })),
    };
  });

  app.post('/api/v1/models', async (req, reply) => {
    const input = parseOrReply(CreateModelCatalogInputSchema, req.body, reply);
    if (!input) return;
    const existing = await services.repo.getModel(input.modelId);
    if (existing) {
      return reply
        .code(409)
        .send({ error: `Model '${input.modelId}' already exists`, code: 'MODEL_EXISTS' });
    }
    const created = await services.repo.createModel(input);
    await services.budgetEngine.syncModelToRedis(created);
    await recordAdminAudit(services, req, {
      action: 'model.create',
      targetType: 'model',
      targetId: created.modelId,
      summary: `Added model '${created.modelId}' (${created.provider}, $${created.inputUsdPer1m}/$${created.outputUsdPer1m} per 1M)`,
      after: created,
    });
    return reply.code(201).send(created);
  });

  app.patch<{ Params: { modelId: string } }>('/api/v1/models/:modelId', async (req, reply) => {
    const input = parseOrReply(UpdateModelCatalogInputSchema, req.body, reply);
    if (!input) return;
    const before = await services.repo.getModel(req.params.modelId);
    if (!before) {
      return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
    }
    const q = (req.query ?? {}) as Record<string, unknown>;
    const force = String(q.force ?? 'false').toLowerCase() === 'true';

    // Guard against disabling a model that is actively configured as a 90% downgrade target
    if (input.enabled === false && before.enabled && !force) {
      const [allModels, allPolicies] = await Promise.all([
        services.repo.listModels(),
        services.repo.listBudgetPolicies(),
      ]);
      const referencingModels = allModels
        .filter(
          (m) =>
            m.enabled &&
            m.modelId !== req.params.modelId &&
            m.downgradeTargetModelId === req.params.modelId,
        )
        .map((m) => m.modelId);
      const referencingPolicies = allPolicies.filter((p) =>
        Object.values(p.downgradeMap ?? {}).includes(req.params.modelId),
      );
      if (referencingModels.length > 0 || referencingPolicies.length > 0) {
        return reply.code(409).send({
          error:
            `Cannot disable '${req.params.modelId}' because it is an active 90% auto-downgrade target` +
            (referencingModels.length > 0
              ? ` for model(s): ${referencingModels.join(', ')}`
              : ` in ${referencingPolicies.length} budget policy downgrade map(s)`) +
            '. Reassign downgrade targets first or pass ?force=true.',
          code: 'DOWNGRADE_TARGET_IN_USE',
          referencingModels,
          referencingPoliciesCount: referencingPolicies.length,
        });
      }
    }

    const updated = await services.repo.updateModel(req.params.modelId, input);
    if (!updated) {
      return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
    }
    await services.budgetEngine.syncModelToRedis(updated);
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
      },
      after: {
        enabled: updated.enabled,
        inputUsdPer1m: updated.inputUsdPer1m,
        outputUsdPer1m: updated.outputUsdPer1m,
        downgradeTargetModelId: updated.downgradeTargetModelId,
      },
    });
    return updated;
  });

  app.delete<{ Params: { modelId: string } }>('/api/v1/models/:modelId', async (req, reply) => {
    const before = await services.repo.getModel(req.params.modelId);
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
          const liveRes = await services.litellmClient.invokeNativeGenAi({
            modelId: model.modelId,
            apiKey: tempKey.apiKey,
            prompt,
            maxOutputTokens,
            clientSurface: 'ops-model-test',
          });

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
      return response;
    },
  );

  // -------------------------------------------------------------------------
  // Runtime Capabilities (public endpoint driving production vs. demo UI)
  // -------------------------------------------------------------------------

  app.get('/api/v1/ops/capabilities', async () => {
    return buildOpsCapabilities(services);
  });

  // -------------------------------------------------------------------------
  // SRE System Health & 24h Gateway SLO Summary
  // -------------------------------------------------------------------------

  app.get('/api/v1/ops/health-summary', async () => {
    const since24hIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const gcpProjectId = resolveDeploymentGcpProjectId(services);

    const timed = async <T>(fn: () => Promise<T>): Promise<{ value: T; latencyMs: number }> => {
      const t0 = Date.now();
      const value = await fn();
      return { value, latencyMs: Math.max(1, Date.now() - t0) };
    };

    const [
      dbProbe,
      redisProbe,
      gatewayProbe,
      bqFinopsProbe,
      bqSocProbe,
      cloudTraceProbe,
      opsSettings,
      idpConfig,
      allKeys,
      slo24h,
    ] = await Promise.all([
      timed(() => services.repo.ping(2_500).catch(() => false)),
      timed(() => services.budgetEngine.ping(2_500).catch(() => false)),
      services.litellmClient.isRemote
        ? timed(() =>
            services.litellmClient
              .listServedModels()
              .then((set) =>
                set
                  ? { ok: true as const, count: set.size, error: null as string | null }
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
      gcpProjectId
        ? services.cloudTraceClient.ping(gcpProjectId)
        : Promise.resolve(null),
      services.repo.getOpsSettings(),
      services.repo.getIdpConfig(),
      services.repo.listIssuedKeys({ activeOnly: false }),
      (async (): Promise<ExtendedGatewaySloSummary> => {
        if (services.bqTelemetry.isFinOpsEnabled) {
          return services.bqTelemetry.getGatewaySloSummary(since24hIso, 24).catch(() => ({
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
          }));
        }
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
        const budgetBlock429Count = recent.filter(
          (e) => e.httpStatus === 429 || e.budgetAction === 'BLOCK',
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
              ? Number(
                  (budgetChecks.reduce((a, b) => a + b, 0) / budgetChecks.length).toFixed(1),
                )
              : null,
          avgModelArmorMs:
            armorChecks.length > 0
              ? Number((armorChecks.reduce((a, b) => a + b, 0) / armorChecks.length).toFixed(1))
              : null,
          authMethodCounts,
        };
      })(),
    ]);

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
            ? `Live gateway reachable (${gatewayProbe.value.count} model(s) served)`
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

    const nowMs = Date.now();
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
    const anyDegraded =
      components.some((c) => c.status === 'degraded' || c.status === 'down') ||
      slo24h.error5xxCount > 0;

    const response: Omit<OpsHealthSummaryResponse, 'slo24h'> & {
      slo24h: ExtendedGatewaySloSummary;
    } = {
      generatedAt: new Date().toISOString(),
      overallStatus: criticalDown ? 'down' : anyDegraded ? 'degraded' : 'healthy',
      components,
      slo24h,
      workstationAuth: {
        mtlsEnabled: services.config.mtlsEnabled,
        allowPhase1StaticKeys: opsSettings.allowPhase1StaticKeys,
        activePhase1Keys,
        expiringWithin7dKeys,
        activeLoopbackKeys,
      },
      lastIdpSyncAt: idpConfig.lastSyncAt,
    };
    return response;
  });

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
        autoDowngradeEnabled: before.autoDowngradeEnabled,
        failClosedOnRedisError: before.failClosedOnRedisError,
        defaultResetTimezone: before.defaultResetTimezone,
        defaultUserMonthlyUsdLimit: before.defaultUserMonthlyUsdLimit,
        seatBenchmarkUsdPerUser: before.seatBenchmarkUsdPerUser,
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
      },
      after: {
        modelArmorMode: updated.modelArmorMode,
        modelArmorTemplateId: updated.modelArmorTemplateId,
        allowPhase1StaticKeys: updated.allowPhase1StaticKeys,
        autoDowngradeEnabled: updated.autoDowngradeEnabled,
        failClosedOnRedisError: updated.failClosedOnRedisError,
        defaultResetTimezone: updated.defaultResetTimezone,
        defaultUserMonthlyUsdLimit: updated.defaultUserMonthlyUsdLimit,
        seatBenchmarkUsdPerUser: updated.seatBenchmarkUsdPerUser,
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
      summary: `Revoked ${revokedCount} Phase 1 static key(s) (disablePhase1=${input.disablePhase1}, reason=${input.reason})`,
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
            ? `Connected to LiteLLM OSS (${act.summary.syncedTeamsCount} team(s), ${act.summary.litellmRequests ?? 0} request(s) today).`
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

    const enabledModels = models.filter(
      (m) => m.enabled && (effectiveAllowed === null || effectiveAllowed.has(resolveModelAlias(m.modelId))),
    );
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
