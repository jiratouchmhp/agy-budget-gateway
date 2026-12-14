import type { FastifyInstance } from 'fastify';
import {
  CreateModelCatalogInputSchema,
  UpdateModelCatalogInputSchema,
  UpdateOpsSettingsInputSchema,
  isSafeHttpsIssuerUrl,
  type IdpProvider,
  type ModelCatalogEntry,
  type OpsCapabilities,
} from '@agy/shared';
import { parseOrReply, type AppServices } from './context.js';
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
  };
}

function mapMdmProvider(provider: ModelCatalogEntry['provider']): string {
  // Antigravity MDM admin_settings schema uses lowercase provider strings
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
    return reply.code(201).send(created);
  });

  app.patch<{ Params: { modelId: string } }>('/api/v1/models/:modelId', async (req, reply) => {
    const input = parseOrReply(UpdateModelCatalogInputSchema, req.body, reply);
    if (!input) return;
    const updated = await services.repo.updateModel(req.params.modelId, input);
    if (!updated) {
      return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
    }
    return updated;
  });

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
    return services.repo.upsertOpsSettings(input);
  });

  // -------------------------------------------------------------------------
  // Dynamic Antigravity MDM `admin_settings.json` Generator (Phase 1 & Phase 2)
  // -------------------------------------------------------------------------

  app.get<{ Params: { phase: string } }>('/api/v1/ops/mdm-config/:phase', async (req, reply) => {
    const phase = req.params.phase.trim().toLowerCase();
    if (phase !== 'phase1' && phase !== 'phase2') {
      return reply.code(400).send({
        error: "Phase must be 'phase1' or 'phase2'",
        code: 'INVALID_PHASE',
      });
    }

    const [opsSettings, models] = await Promise.all([
      services.repo.getOpsSettings(),
      services.repo.listModels(),
    ]);

    const enabledModels = models.filter((m) => m.enabled);
    const defaultFlash =
      enabledModels.find((m) => m.modelId === 'gemini-2.5-flash') ??
      enabledModels.find((m) => m.modelId === 'gemini-3.8-flash') ??
      enabledModels.find((m) => m.tier === 'flash') ??
      enabledModels[0];

    const flashLiteTier = enabledModels
      .filter((m) => m.tier === 'flash_lite')
      .map((m) => m.modelId);
    if (enabledModels.some((m) => m.modelId === 'gemini-3.1-flash-lite')) {
      const idx = flashLiteTier.indexOf('gemini-3.1-flash-lite');
      if (idx === -1) {
        flashLiteTier.unshift('gemini-3.1-flash-lite');
      } else if (idx > 0) {
        flashLiteTier.splice(idx, 1);
        flashLiteTier.unshift('gemini-3.1-flash-lite');
      }
    }
    const flashTier = enabledModels.filter((m) => m.tier === 'flash').map((m) => m.modelId);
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

    const caCertPath = services.config.corpCaCertPath.trim();
    const mdmConfig: Record<string, unknown> = {
      ...(caCertPath ? { caCertPath } : {}),
      gateway: gatewayConfig,
      models: {
        defaultModelId: defaultFlash?.modelId ?? 'gemini-2.5-flash',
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
