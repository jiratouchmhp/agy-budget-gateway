import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  CreateModelCatalogInputSchema,
  DirectPaygoMdmQuerySchema,
  GCP_PROJECT_ID_REGEX,
  ModelLiveTestInputSchema,
  UpdateModelCatalogInputSchema,
  UpdateOpsSettingsInputSchema,
  computeCostBreakdown,
  isSafeHttpsIssuerUrl,
  resolveModelAlias,
  type BudgetDecision,
  type IdpProvider,
  type ModelArmorVerdict,
  type ModelCatalogEntry,
  type ModelLiveTestResponse,
  type OpsCapabilities,
  type User,
} from '@agy/shared';
import { getAuthenticatedUser, parseOrReply, type AppServices } from './context.js';
import { resolveOidcClientConfig } from './oidcSso.js';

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
  const [opsSettings, onboardingState, idpConfig, controlPlaneServiceAccountEmail] =
    await Promise.all([
      services.repo.getOpsSettings(),
      services.repo.getOnboardingState(),
      services.repo.getIdpConfig(),
      services.idpDirectorySync.getControlPlaneServiceAccountEmail(),
    ]);
  const billingExportConfigured = Boolean(
    (opsSettings.bqBillingExportTable || services.config.bqBillingExportTable || '').trim(),
  );
  const oidcCfg = resolveOidcClientConfig(idpConfig, services.config);
  const oidcSsoReady = Boolean(
    oidcCfg &&
      oidcCfg.clientId.length > 0 &&
      oidcCfg.issuer.length > 0 &&
      isSafeHttpsIssuerUrl(oidcCfg.issuer),
  );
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
  };
}

function mapMdmProvider(provider: ModelCatalogEntry['provider']): string {
  // Antigravity MDM admin_settings.schema.json accepts 'google' | 'openai' | 'anthropic'
  if (provider === 'xai') return 'openai';
  return provider;
}

export function registerModelAndOpsRoutes(app: FastifyInstance, services: AppServices): void {
  // -------------------------------------------------------------------------
  // Model Garden Catalog & Pricing CRUD
  // -------------------------------------------------------------------------

  app.get('/api/v1/models', async () => {
    const models = await services.repo.listModels();
    return { models };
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
    return reply.code(201).send(created);
  });

  app.patch<{ Params: { modelId: string } }>('/api/v1/models/:modelId', async (req, reply) => {
    const input = parseOrReply(UpdateModelCatalogInputSchema, req.body, reply);
    if (!input) return;
    const updated = await services.repo.updateModel(req.params.modelId, input);
    if (!updated) {
      return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
    }
    await services.budgetEngine.syncModelToRedis(updated);
    return updated;
  });

  app.delete<{ Params: { modelId: string } }>('/api/v1/models/:modelId', async (req, reply) => {
    const deleted = await services.repo.deleteModel(req.params.modelId);
    if (!deleted) {
      return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
    }
    await services.budgetEngine.deleteModelFromRedis(req.params.modelId);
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
  // Operations & Guardrail Settings CRUD
  // -------------------------------------------------------------------------

  app.get('/api/v1/ops/settings', async () => {
    return services.repo.getOpsSettings();
  });

  app.put('/api/v1/ops/settings', async (req, reply) => {
    const input = parseOrReply(UpdateOpsSettingsInputSchema, req.body, reply);
    if (!input) return;
    const updated = await services.repo.upsertOpsSettings(input);
    await services.budgetEngine.syncOpsSettingsToRedis(updated);
    return updated;
  });

  // -------------------------------------------------------------------------
  // Dynamic Antigravity MDM `admin_settings.json` Generator
  // Profiles:
  //   - `phase1`       : Governed PAYG via Enterprise Gateway + personal virtual key
  //   - `phase2`       : Governed PAYG via Enterprise Gateway + Loopback Corporate SSO
  //   - `direct_paygo` : Direct GCP Project PAYG (Standard Google Cloud or BYOID/WIF)
  // -------------------------------------------------------------------------

  app.get<{
    Params: { phase: string };
    Querystring: { gcpProjectId?: string; gcpLocation?: string; wifProvider?: string };
  }>('/api/v1/ops/mdm-config/:phase', async (req, reply) => {
    const phase = req.params.phase.trim().toLowerCase();
    if (phase !== 'phase1' && phase !== 'phase2' && phase !== 'direct_paygo') {
      return reply.code(400).send({
        error: "Phase must be 'phase1', 'phase2', or 'direct_paygo'",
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

    const [opsSettings, models] = await Promise.all([
      services.repo.getOpsSettings(),
      services.repo.listModels(),
    ]);

    const enabledModels = models.filter((m) => m.enabled);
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

    const gatewayConfig =
      phase === 'phase1'
        ? {
            enabled: true,
            url: opsSettings.gatewayPublicHost,
            wireProtocol: 'genai',
            routeWebFetch: false,
            customHeaders: {
              'X-Enterprise-Deployment': 'phase1-portal',
            },
          }
        : {
            enabled: true,
            url: 'http://127.0.0.1:8787',
            wireProtocol: 'genai',
            apiKey: 'local-loopback-managed-by-agy-auth-helper',
            routeWebFetch: false,
            customHeaders: {
              'X-Enterprise-Deployment': 'phase2-loopback-sso',
            },
          };

    const mdmConfig: Record<string, unknown> = {
      ...(caCertPath ? { caCertPath } : {}),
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
