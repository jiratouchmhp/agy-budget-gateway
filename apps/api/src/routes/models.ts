import type { FastifyInstance } from 'fastify';
import {
  CreateModelCatalogInputSchema,
  UpdateModelCatalogInputSchema,
  UpdateOpsSettingsInputSchema,
  type ModelCatalogEntry,
} from '@agy/shared';
import { parseOrReply, type AppServices } from './context.js';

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
      enabledModels.find((m) => m.modelId === 'gemini-3.8-flash') ??
      enabledModels.find((m) => m.tier === 'flash') ??
      enabledModels[0];

    const flashLiteTier = enabledModels
      .filter((m) => m.tier === 'flash_lite')
      .map((m) => m.modelId);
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

    const mdmConfig = {
      caCertPath: '/etc/ssl/certs/corp-root-ca.pem',
      gateway: gatewayConfig,
      models: {
        defaultModelId: defaultFlash?.modelId ?? 'gemini-3.8-flash',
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
