import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EnableModelGardenModelResponseSchema,
  ModelCandidateTestResponseSchema,
  ModelGardenDiscoveryResponseSchema,
  ModelGardenModelStatusResponseSchema,
  OpsCapabilitiesSchema,
  QuickActivateModelGardenResponseSchema,
  type AdminAuditEvent,
  type EnableModelGardenModelResponse,
  type ModelCandidateTestResponse,
  type ModelCatalogEntry,
  type ModelGardenDiscoveryResponse,
  type ModelGardenModelStatusResponse,
  type OpsCapabilities,
  type QuickActivateModelGardenResponse,
} from '@agy/shared';
import { loadConfig } from '../config.js';
import { buildApp } from '../server.js';
import { LiteLlmClient, type FetchImpl } from '../services/litellmClient.js';
import {
  CURATED_MODEL_GARDEN_PRESETS,
  classifyProbeError,
  cleanUpstreamProbeDetail,
  clearModelGardenDiscoveryCache,
  computeCandidateSpecFingerprint,
  enableModelGardenModel,
  extractEnablementActionFromProbe,
  inferTierFromModelSlug,
} from '../services/modelOnboardingService.js';

const TEMP_ENV_KEYS = [
  'AUTH_MODE',
  'SEED_MODE',
  'TRUST_IAP_HEADERS',
  'SESSION_SECRET',
  'DATABASE_URL',
  'REDIS_URL',
  'LITELLM_INTERNAL_URL',
  'LITELLM_MASTER_KEY',
  'LITELLM_IAM_AUDIENCE',
  'GCP_PROJECT_ID',
  'GOOGLE_CLOUD_PROJECT',
  'GCP_REGION',
  'VERTEX_LOCATION',
  'MODEL_GARDEN_MAAS_ONLY',
  'ENABLE_MODEL_GARDEN_MANAGEMENT',
] as const;

const TEST_PROJECT = 'demo-maas-project';
const LITELLM_URL = 'https://litellm-maas.internal.test';
const LITELLM_MASTER_KEY = 'sk-litellm-master-maas-test-0001';

const ORG_ADMIN_HEADERS = {
  'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
};
const BU_ADMIN_HEADERS = {
  'x-goog-authenticated-user-email': 'accounts.google.com:elena.rostova@acme-fin.internal',
};
const DEV_HEADERS = {
  'x-goog-authenticated-user-email': 'accounts.google.com:alex.rivera@acme-fin.internal',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createMockRedis(): {
  redis: Redis;
  hashes: Map<string, Record<string, string>>;
} {
  const hashes = new Map<string, Record<string, string>>();
  const strings = new Map<string, string>();
  const redis = {
    ping: vi.fn(async () => 'PONG'),
    hset: vi.fn(async (key: string, data: Record<string, string>) => {
      hashes.set(key, { ...(hashes.get(key) ?? {}), ...data });
      return Object.keys(data).length;
    }),
    set: vi.fn(async (key: string, val: string) => {
      strings.set(key, val);
      return 'OK';
    }),
    del: vi.fn(async (...keys: string[]) => {
      let count = 0;
      for (const k of keys) {
        if (hashes.delete(k) || strings.delete(k)) count += 1;
      }
      return count;
    }),
    mget: vi.fn(async (...keys: string[]) => keys.map((k) => strings.get(k) ?? null)),
    lrange: vi.fn(async () => [] as string[]),
    smembers: vi.fn(async () => [] as string[]),
    sadd: vi.fn(async () => 1),
    expire: vi.fn(async () => 1),
    script: vi.fn(async () => 'mock-sha'),
    pipeline: () => {
      const ops: Array<() => void> = [];
      const pipe = {
        hset: (key: string, data: Record<string, string>) => {
          ops.push(() => {
            hashes.set(key, { ...(hashes.get(key) ?? {}), ...data });
          });
          return pipe;
        },
        set: (key: string, val: string) => {
          ops.push(() => {
            strings.set(key, val);
          });
          return pipe;
        },
        del: (key: string) => {
          ops.push(() => {
            hashes.delete(key);
            strings.delete(key);
          });
          return pipe;
        },
        exec: async () => {
          for (const op of ops) op();
          return ops.map(() => [null, 'OK']);
        },
      };
      return pipe;
    },
    quit: vi.fn(async () => 'OK'),
    disconnect: vi.fn(() => {}),
  } as unknown as Redis;
  return { redis, hashes };
}

describe('Dynamic Vertex AI Model Garden MaaS Discovery, 1-Click Enablement & Quick-Activate', () => {
  const envBackup = new Map<string, string | undefined>();
  const tempDirs: string[] = [];

  function makeTempDb(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return path.join(dir, 'control-plane.db');
  }

  beforeEach(() => {
    clearModelGardenDiscoveryCache();
    for (const k of TEMP_ENV_KEYS) {
      envBackup.set(k, process.env[k]);
      delete process.env[k];
    }
  });

  afterEach(() => {
    clearModelGardenDiscoveryCache();
    for (const k of TEMP_ENV_KEYS) {
      const prev = envBackup.get(k);
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
    envBackup.clear();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // 1. Config Flags, OpsCapabilities & Option A Clean 1P Day-0 Seed
  // =========================================================================

  it('defaults MODEL_GARDEN_MAAS_ONLY and ENABLE_MODEL_GARDEN_MANAGEMENT to true, parses false/0, and exposes them in OpsCapabilities', async () => {
    const defaultCfg = loadConfig({ nodeEnv: 'test' });
    expect(defaultCfg.modelGardenMaasOnly).toBe(true);
    expect(defaultCfg.enableModelGardenManagement).toBe(true);

    process.env.MODEL_GARDEN_MAAS_ONLY = 'false';
    process.env.ENABLE_MODEL_GARDEN_MANAGEMENT = '0';
    const disabledCfg = loadConfig({ nodeEnv: 'test' });
    expect(disabledCfg.modelGardenMaasOnly).toBe(false);
    expect(disabledCfg.enableModelGardenManagement).toBe(false);

    // Check /api/v1/ops/capabilities with GCP_PROJECT_ID set vs unset
    process.env.MODEL_GARDEN_MAAS_ONLY = 'true';
    process.env.ENABLE_MODEL_GARDEN_MANAGEMENT = 'true';
    process.env.GCP_PROJECT_ID = TEST_PROJECT;

    const dbPath = makeTempDb('agy-caps-maas-');
    const { app } = await buildApp({
      nodeEnv: 'test',
      logLevel: 'silent',
      databaseUrl: '',
      redisUrl: '',
      litellmInternalUrl: '',
      sqlitePath: dbPath,
      authMode: 'dev_open',
      seedMode: 'bootstrap',
    });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/ops/capabilities' });
      expect(res.statusCode).toBe(200);
      const caps = OpsCapabilitiesSchema.parse(res.json()) as OpsCapabilities;
      expect(caps.modelGardenMaasOnly).toBe(true);
      expect(caps.canEnableModelGardenModels).toBe(true);

      // Without GCP_PROJECT_ID, canEnableModelGardenModels becomes false
      delete process.env.GCP_PROJECT_ID;
      const resNoProj = await app.inject({ method: 'GET', url: '/api/v1/ops/capabilities' });
      const capsNoProj = OpsCapabilitiesSchema.parse(resNoProj.json()) as OpsCapabilities;
      expect(capsNoProj.canEnableModelGardenModels).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('includes 5 core 1P Google Gemini models in CURATED_MODEL_GARDEN_PRESETS, infers gemini-helium as flash, and seeds ONLY 1P Gemini on Day-0 bootstrap', async () => {
    expect(CURATED_MODEL_GARDEN_PRESETS).toHaveLength(5);
    expect(CURATED_MODEL_GARDEN_PRESETS.map((p) => p.modelId)).toEqual([
      'gemini-4-hydrogen',
      'gemini-helium',
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-argon',
    ]);
    expect(CURATED_MODEL_GARDEN_PRESETS.every((p) => p.provider === 'google' && p.publisher === 'google')).toBe(true);
    const heliumPreset = CURATED_MODEL_GARDEN_PRESETS.find((p) => p.modelId === 'gemini-helium');
    expect(heliumPreset).toMatchObject({
      displayName: 'Gemini Helium',
      provider: 'google',
      publisher: 'google',
      tier: 'flash',
      upstreamModelId: 'vertex_ai/gemini-helium',
      inputUsdPer1m: 1.5,
      outputUsdPer1m: 7.5,
      cachedInputUsdPer1m: 0.075,
      thinkingOutputUsdPer1m: 7.5,
    });

    // Token-bounded tier inference: `gemini` must not falsely match `mini` -> `flash_lite`
    expect(inferTierFromModelSlug('gemini-helium')).toBe('flash');
    expect(inferTierFromModelSlug('gemini-4-helium')).toBe('flash');
    expect(inferTierFromModelSlug('gemini-4-hydrogen')).toBe('flash');
    expect(inferTierFromModelSlug('gemini-4-neon')).toBe('pro');
    expect(inferTierFromModelSlug('gemini-4-carbon')).toBe('frontier');
    expect(inferTierFromModelSlug('gemini-4-argon')).toBe('frontier');
    expect(inferTierFromModelSlug('gemini-2.5-flash-lite')).toBe('flash_lite');
    expect(inferTierFromModelSlug('gpt-4o-mini')).toBe('flash_lite');

    const dbPath = makeTempDb('agy-bootstrap-1p-only-');
    const { app, services } = await buildApp({
      nodeEnv: 'test',
      logLevel: 'silent',
      databaseUrl: '',
      redisUrl: '',
      litellmInternalUrl: '',
      sqlitePath: dbPath,
      authMode: 'dev_open',
      seedMode: 'bootstrap',
    });
    try {
      const models = await services.repo.listModels();
      expect(models).toHaveLength(5);
      expect(models.map((m) => m.modelId).sort()).toEqual([
        'gemini-4-argon',
        'gemini-4-carbon',
        'gemini-4-hydrogen',
        'gemini-4-neon',
        'gemini-helium',
      ]);
      expect(models.every((m) => m.enabled && m.lifecycleStatus === 'active' && m.publisherId === 'google')).toBe(
        true,
      );
    } finally {
      await app.close();
    }
  });

  // =========================================================================
  // 2. Single-Wildcard Live Discovery, Service Usage Batch, Pricing Hints & Cache
  // =========================================================================

  it('discovers all MaaS publishers via single-wildcard publishers/*/models across global + us-central1 + deployment region, filters self-deploy/non-chat, hydrates LiteLLM pricing hints, checks Service Usage in 1 call, and caches 5m with ?refresh=true', async () => {
    process.env.GCP_PROJECT_ID = TEST_PROJECT;
    process.env.GCP_REGION = 'asia-southeast1';

    const visitedUrls: string[] = [];
    let wildcardCallCount = 0;

    const gcpFetchImpl: FetchImpl = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      visitedUrls.push(url);

      if (url.includes('metadata.google.internal')) {
        return jsonResponse({ access_token: 'mock-adc-token', expires_in: 3600 });
      }

      if (url.includes('/v1beta1/publishers/*/models')) {
        wildcardCallCount += 1;
        expect(url).toContain('pageSize=300');
        expect(url).toContain('filter=is_hf_wildcard(false)');

        if (url.startsWith('https://aiplatform.googleapis.com/')) {
          // global host (page 1 -> page 2)
          if (url.includes('pageToken=global-p2')) {
            return jsonResponse({
              publisherModels: [
                {
                  name: 'publishers/anthropic/models/claude-fable-5-2',
                  displayName: 'Claude Fable 5.2',
                  launchStage: 'PUBLIC_PREVIEW',
                  supportedActions: {
                    requestAccess: {
                      references: {
                        partner: {
                          uri: 'https://console.cloud.google.com/vertex-ai/publishers/anthropic/model-garden/claude-fable-5-2?service=anthropic-917.cloudpartnerservices.goog',
                        },
                      },
                    },
                  },
                },
              ],
            });
          }
          return jsonResponse({
            publisherModels: [
              {
                name: 'publishers/google/models/gemini-4-neon',
                displayName: 'Gemini 4 Neon',
                versionId: 'default',
                launchStage: 'GA',
                supportedActions: { openGenerationAiStudio: {} },
              },
              {
                name: 'publishers/anthropic/models/claude-sonnet-5-6',
                displayName: 'Claude Sonnet 5.6',
                launchStage: 'GA',
                supportedActions: {
                  openGenerationAiStudio: {},
                  requestAccess: {
                    references: {
                      enable: {
                        uri: 'https://console.cloud.google.com/vertex-ai/publishers/anthropic/model-garden/claude-sonnet-5-6?service=anthropic-managed-claude.cloudpartnerservices.goog',
                      },
                    },
                  },
                },
              },
              // Internal test publisher MUST be skipped
              {
                name: 'publishers/internal-test-canary/models/canary-maas',
                displayName: 'Canary Internal',
                supportedActions: { openGenerationAiStudio: {} },
              },
            ],
            nextPageToken: 'global-p2',
          });
        }

        if (url.startsWith('https://us-central1-aiplatform.googleapis.com/')) {
          return jsonResponse({
            publisherModels: [
              {
                name: 'publishers/google/models/gemini-4-neon',
                displayName: 'Gemini 4 Neon',
                launchStage: 'GA',
                supportedActions: { openGenerationAiStudio: {} },
              },
              {
                name: 'publishers/zai-org/models/glm-5.2-maas',
                displayName: 'GLM 5.2 MaaS',
                launchStage: 'GA',
                openSourceCategory: 'OPEN_WEIGHTS',
                supportedActions: { openGenerationAiStudio: {} },
              },
              {
                name: 'publishers/deepseek-ai/models/deepseek-v4.1-flash-maas',
                displayName: 'DeepSeek V4.1 Flash',
                launchStage: 'PUBLIC_PREVIEW',
                supportedActions: { openGenerationAiStudio: {} },
              },
              // Future unknown publisher -> must map cleanly to vertex_partner
              {
                name: 'publishers/acme-future-labs/models/nova-ultra-maas',
                displayName: 'Nova Ultra MaaS',
                launchStage: 'EXPERIMENTAL',
                supportedActions: {
                  requestAccess: {
                    references: {
                      console: {
                        uri: 'https://console.cloud.google.com/vertex-ai/publishers/acme-future-labs/model-garden/nova-ultra-maas?service=acme-nova.cloudpartnerservices.goog',
                      },
                    },
                  },
                },
              },
              // Self-deploy-only model -> MUST be excluded!
              {
                name: 'publishers/meta/models/llama-3-70b-self-deploy',
                displayName: 'Llama 3 70B Self Deploy',
                supportedActions: { deploy: {}, multiDeployVertex: {} },
              },
              // Gated self-deploy (requestAccess + deploy) -> MUST be excluded!
              {
                name: 'publishers/meta/models/llama-3-gated-gpu',
                displayName: 'Llama 3 Gated GPU',
                supportedActions: { requestAccess: {}, deploy: {} },
              },
              // Specialized non-chat MaaS models -> excluded by default, shown on includeNonChat=true
              {
                name: 'publishers/mistralai/models/mistral-ocr-2505',
                displayName: 'Mistral OCR 2505',
                supportedActions: { openGenerationAiStudio: {} },
              },
              {
                name: 'publishers/google/models/gemini-robotics-er-1.5-preview',
                displayName: 'Gemini Robotics',
                supportedActions: { openGenerationAiStudio: {} },
              },
              {
                name: 'publishers/google/models/virtual-try-on-001',
                displayName: 'Virtual Try On',
                supportedActions: { openGenerationAiStudio: {} },
              },
              {
                name: 'publishers/google/models/alphagenome-v1',
                displayName: 'AlphaGenome',
                supportedActions: { openGenerationAiStudio: {} },
              },
              {
                name: 'publishers/google/models/gemini-2.5-computer-use-preview',
                displayName: 'Gemini Computer Use',
                supportedActions: { openGenerationAiStudio: {} },
              },
            ],
          });
        }

        if (url.startsWith('https://asia-southeast1-aiplatform.googleapis.com/')) {
          return jsonResponse({
            publisherModels: [
              {
                name: 'publishers/google/models/gemini-4-neon',
                displayName: 'Gemini 4 Neon',
                launchStage: 'GA',
                supportedActions: { openGenerationAiStudio: {} },
              },
            ],
          });
        }
      }

      if (url.includes('serviceusage.googleapis.com/v1/projects/') && url.includes('filter=state%3AENABLED')) {
        return jsonResponse({
          services: [
            {
              name: `projects/123456/services/anthropic-managed-claude.cloudpartnerservices.goog`,
              config: { name: 'anthropic-managed-claude.cloudpartnerservices.goog' },
            },
            {
              name: `projects/123456/services/aiplatform.googleapis.com`,
              config: { name: 'aiplatform.googleapis.com' },
            },
          ],
        });
      }

      if (url.includes('/endpoints')) {
        return jsonResponse({ endpoints: [] });
      }

      return jsonResponse({ error: `Unexpected URL: ${url}` }, 404);
    };

    let pricingHintsCalls = 0;
    const mockLiteLlmFetch: FetchImpl = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      if (url.endsWith('/agy-internal/pricing-hints')) {
        pricingHintsCalls += 1;
        expect(headers.get('authorization')).toBe(`Bearer ${LITELLM_MASTER_KEY}`);
        expect(headers.get('x-serverless-authorization')).toBe('Bearer mock-iam-oidc-id-token');
        return jsonResponse({
          ok: true,
          hints: {
            'vertex_ai/claude-sonnet-5-6': {
              inputUsdPer1m: 3.25,
              outputUsdPer1m: 16.5,
              cachedInputUsdPer1m: 0.325,
              maxInputTokens: 1_000_000,
            },
            'zai-org/glm-5.2-maas': {
              inputUsdPer1m: 0.85,
              outputUsdPer1m: 2.55,
              cachedInputUsdPer1m: 0.085,
              maxInputTokens: 256_000,
            },
          },
        });
      }
      return jsonResponse({ data: [] });
    };

    const litellmClient = new LiteLlmClient(
      loadConfig({
        nodeEnv: 'test',
        litellmInternalUrl: LITELLM_URL,
        litellmMasterKey: LITELLM_MASTER_KEY,
        litellmIamAudience: LITELLM_URL,
      }),
      {
        fetchImpl: mockLiteLlmFetch,
        metadataFetcher: async () => 'mock-iam-oidc-id-token',
      },
    );

    const dbPath = makeTempDb('agy-wildcard-discovery-');
    const { app } = await buildApp(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: LITELLM_URL,
        litellmMasterKey: LITELLM_MASTER_KEY,
        sqlitePath: dbPath,
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'demo',
      },
      { oidcFetchImpl: gcpFetchImpl, litellmClient },
    );

    try {
      const res1 = await app.inject({
        method: 'GET',
        url: `/api/v1/models/discover-model-garden?projectId=${TEST_PROJECT}`,
        headers: ORG_ADMIN_HEADERS,
      });
      expect(res1.statusCode).toBe(200);
      const body1 = ModelGardenDiscoveryResponseSchema.parse(
        res1.json(),
      ) as ModelGardenDiscoveryResponse;

      expect(body1.liveDiscoveryStatus).toBe('live');
      expect(body1.serviceUsageChecked).toBe(true);
      expect(body1.pricingHintsSource).toBe('gateway_litellm');
      expect(body1.cachedAt).toBeTruthy();
      expect(body1.discoveredPublishers).toEqual(
        expect.arrayContaining(['google', 'anthropic', 'zai-org', 'deepseek-ai', 'acme-future-labs']),
      );

      // Verify all 3 hosts (global, us-central1, asia-southeast1) were queried via wildcard
      expect(visitedUrls.some((u) => u.startsWith('https://aiplatform.googleapis.com/v1beta1/publishers/*/models'))).toBe(true);
      expect(visitedUrls.some((u) => u.startsWith('https://us-central1-aiplatform.googleapis.com/v1beta1/publishers/*/models'))).toBe(true);
      expect(visitedUrls.some((u) => u.startsWith('https://asia-southeast1-aiplatform.googleapis.com/v1beta1/publishers/*/models'))).toBe(true);

      const byId = new Map(body1.presets.map((p) => [p.modelId, p]));

      // Merged locations on 1P Gemini 4 Neon across all 3 hosts
      const neon = byId.get('gemini-4-neon');
      expect(neon?.supportedLocations).toEqual(['global', 'us-central1', 'asia-southeast1']);
      expect(neon?.defaultLocation).toBe('global');
      expect(neon?.gcpEnablementStatus).toBe('ready_1p');
      expect(neon?.versionId).toBe('default');

      // Claude Sonnet 5.6: enabled via Service Usage + live LiteLLM pricing hints
      const sonnet56 = byId.get('claude-sonnet-5-6');
      expect(sonnet56?.provider).toBe('anthropic');
      expect(sonnet56?.publisher).toBe('anthropic');
      expect(sonnet56?.wireProtocol).toBe('anthropic');
      expect(sonnet56?.upstreamModelId).toBe('vertex_ai/claude-sonnet-5-6');
      expect(sonnet56?.gcpEnablementStatus).toBe('enabled');
      expect(sonnet56?.partnerServiceName).toBe('anthropic-managed-claude.cloudpartnerservices.goog');
      expect(sonnet56?.pricingSource).toBe('litellm_live');
      expect(sonnet56?.inputUsdPer1m).toBe(3.25);
      expect(sonnet56?.outputUsdPer1m).toBe(16.5);
      expect(sonnet56?.longContextThreshold).toBe(1_000_000);

      // Claude Fable 5.2: partner service anthropic-917 NOT enabled -> needs_partner_service + data-sharing hint
      const fable = byId.get('claude-fable-5-2');
      expect(fable?.gcpEnablementStatus).toBe('needs_partner_service');
      expect(fable?.partnerServiceName).toBe('anthropic-917.cloudpartnerservices.goog');
      expect(fable?.requiresDataSharingProvider).toBe('ANTHROPIC');
      expect(fable?.consoleEnableUrl).toContain('service=anthropic-917.cloudpartnerservices.goog');

      // Z.ai GLM 5.2 MaaS: hydrated via LiteLLM pricing hints
      const glm = byId.get('glm-5.2-maas');
      expect(glm?.provider).toBe('zai');
      expect(glm?.publisher).toBe('zai-org');
      expect(glm?.wireProtocol).toBe('openai');
      expect(glm?.upstreamModelId).toBe('vertex_ai/zai-org/glm-5.2-maas');
      expect(glm?.supportedLocations).toEqual(['us-central1']);
      expect(glm?.defaultLocation).toBe('us-central1');
      expect(glm?.openSourceCategory).toBe('OPEN_WEIGHTS');
      expect(glm?.pricingSource).toBe('litellm_live');
      expect(glm?.inputUsdPer1m).toBe(0.85);

      // Unknown future publisher -> maps cleanly to vertex_partner with exact publisher slug preserved
      const futurePartner = byId.get('nova-ultra-maas');
      expect(futurePartner?.provider).toBe('vertex_partner');
      expect(futurePartner?.publisher).toBe('acme-future-labs');
      expect(futurePartner?.wireProtocol).toBe('openai');
      expect(futurePartner?.upstreamModelId).toBe('vertex_ai/acme-future-labs/nova-ultra-maas');
      expect(futurePartner?.gcpEnablementStatus).toBe('needs_partner_service');
      expect(futurePartner?.partnerServiceName).toBe('acme-nova.cloudpartnerservices.goog');
      expect(futurePartner?.pricingSource).toBe('fallback_estimate');

      // Excluded: self-deploy, gated self-deploy, internal-test-*, non-chat specialized
      expect(byId.has('llama-3-70b-self-deploy')).toBe(false);
      expect(byId.has('llama-3-gated-gpu')).toBe(false);
      expect(byId.has('canary-maas')).toBe(false);
      expect(byId.has('mistral-ocr-2505')).toBe(false);
      expect(byId.has('gemini-robotics-er-1.5-preview')).toBe(false);
      expect(byId.has('virtual-try-on-001')).toBe(false);
      expect(byId.has('alphagenome-v1')).toBe(false);
      expect(byId.has('gemini-2.5-computer-use-preview')).toBe(false);

      // 5m cache hit: second call does NOT re-query publishers/*/models
      const callsAfterFirst = wildcardCallCount;
      const res2 = await app.inject({
        method: 'GET',
        url: `/api/v1/models/discover-model-garden?projectId=${TEST_PROJECT}&publisher=acme-future-labs`,
        headers: ORG_ADMIN_HEADERS,
      });
      expect(res2.statusCode).toBe(200);
      expect(wildcardCallCount).toBe(callsAfterFirst);
      const filteredBody = res2.json() as ModelGardenDiscoveryResponse;
      expect(filteredBody.presets.map((p) => p.modelId)).toEqual(['nova-ultra-maas']);

      // ?refresh=true bypasses 5m cache and re-fetches
      const res3 = await app.inject({
        method: 'GET',
        url: `/api/v1/models/discover-model-garden?projectId=${TEST_PROJECT}&refresh=true`,
        headers: ORG_ADMIN_HEADERS,
      });
      expect(res3.statusCode).toBe(200);
      expect(wildcardCallCount).toBeGreaterThan(callsAfterFirst);
      expect(pricingHintsCalls).toBe(2);

      // ?includeNonChat=true returns specialized non-chat models
      const resNonChat = await app.inject({
        method: 'GET',
        url: `/api/v1/models/discover-model-garden?projectId=${TEST_PROJECT}&includeNonChat=true`,
        headers: ORG_ADMIN_HEADERS,
      });
      expect(resNonChat.statusCode).toBe(200);
      const nonChatIds = (resNonChat.json() as ModelGardenDiscoveryResponse).presets.map((p) => p.modelId);
      expect(nonChatIds).toContain('mistral-ocr-2505');
      expect(nonChatIds).toContain('gemini-robotics-er-1.5-preview');
      expect(nonChatIds).toContain('alphagenome-v1');
    } finally {
      await app.close();
    }
  });

  // =========================================================================
  // 3. Live Per-Model Status (`GET /api/v1/models/model-garden/status`)
  // =========================================================================

  it('checks EULA, fetchPublisherModelConfig (404 -> null), and Service Usage on GET /api/v1/models/model-garden/status and enforces org_admin RBAC', async () => {
    process.env.GCP_PROJECT_ID = TEST_PROJECT;

    const gcpFetchImpl: FetchImpl = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('metadata.google.internal')) {
        return jsonResponse({ access_token: 'mock-adc-token' });
      }
      if (url.endsWith(`/v1beta1/projects/${TEST_PROJECT}/modelGardenEula:check`)) {
        return jsonResponse({ accepted: true });
      }
      if (url.includes('/models/claude-fable-5-2:fetchPublisherModelConfig')) {
        return jsonResponse({ error: { code: 404, message: 'Config not found' } }, 404);
      }
      if (url.includes('/models/claude-sonnet-5-6:fetchPublisherModelConfig')) {
        return jsonResponse({ dataSharingEnabledProvider: 'ANTHROPIC' }, 200);
      }
      if (url.includes('/services/anthropic-917.cloudpartnerservices.goog')) {
        return jsonResponse({ state: 'ENABLED' });
      }
      if (url.includes('/services/mistral-555.cloudpartnerservices.goog')) {
        return jsonResponse({ state: 'DISABLED' });
      }
      return jsonResponse({}, 404);
    };

    const dbPath = makeTempDb('agy-mg-status-');
    const { app } = await buildApp(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        sqlitePath: dbPath,
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'demo',
      },
      { oidcFetchImpl: gcpFetchImpl },
    );

    try {
      // RBAC: bu_admin and developer must be rejected with 403
      const buRes = await app.inject({
        method: 'GET',
        url: '/api/v1/models/model-garden/status?publisher=anthropic&modelSlug=claude-fable-5-2&location=global',
        headers: BU_ADMIN_HEADERS,
      });
      expect(buRes.statusCode).toBe(403);

      const devRes = await app.inject({
        method: 'GET',
        url: '/api/v1/models/model-garden/status?publisher=anthropic&modelSlug=claude-fable-5-2&location=global',
        headers: DEV_HEADERS,
      });
      expect(devRes.statusCode).toBe(403);

      // SSRF / arbitrary service name rejection
      const badSvcRes = await app.inject({
        method: 'GET',
        url: '/api/v1/models/model-garden/status?publisher=anthropic&modelSlug=claude-fable-5-2&partnerServiceName=compute.googleapis.com',
        headers: ORG_ADMIN_HEADERS,
      });
      expect(badSvcRes.statusCode).toBe(400);

      // Claude Fable 5.2 with 404 fetchPublisherModelConfig -> needs_data_sharing
      const fableRes = await app.inject({
        method: 'GET',
        url: '/api/v1/models/model-garden/status?publisher=anthropic&modelSlug=claude-fable-5-2&location=global&partnerServiceName=anthropic-917.cloudpartnerservices.goog',
        headers: ORG_ADMIN_HEADERS,
      });
      expect(fableRes.statusCode).toBe(200);
      const fableStatus = ModelGardenModelStatusResponseSchema.parse(
        fableRes.json(),
      ) as ModelGardenModelStatusResponse;
      expect(fableStatus.gcpEnablementStatus).toBe('needs_data_sharing');
      expect(fableStatus.eulaAccepted).toBe(true);
      expect(fableStatus.partnerServiceEnabled).toBe(true);
      expect(fableStatus.dataSharingEnabledProvider).toBeNull();
      expect(fableStatus.canEnableInApp).toBe(true);
      expect(fableStatus.cliCommand).toContain('setPublisherModelConfig?updateMask=data_sharing_enabled_provider');

      // Disabled partner service -> needs_partner_service
      const mistralRes = await app.inject({
        method: 'GET',
        url: '/api/v1/models/model-garden/status?publisher=mistralai&modelSlug=mistral-large-2512&location=us-central1&partnerServiceName=mistral-555.cloudpartnerservices.goog',
        headers: ORG_ADMIN_HEADERS,
      });
      expect(mistralRes.statusCode).toBe(200);
      const mistralStatus = ModelGardenModelStatusResponseSchema.parse(
        mistralRes.json(),
      ) as ModelGardenModelStatusResponse;
      expect(mistralStatus.gcpEnablementStatus).toBe('needs_partner_service');
      expect(mistralStatus.partnerServiceEnabled).toBe(false);
      expect(mistralStatus.cliCommand).toBe(
        `gcloud services enable mistral-555.cloudpartnerservices.goog --project=${TEST_PROJECT}`,
      );
    } finally {
      await app.close();
    }
  });

  // =========================================================================
  // 4. 1-Click Enablement (`POST /api/v1/models/model-garden/enable`)
  // =========================================================================

  it('executes EULA accept, Service Usage LRO enable, and setPublisherModelConfig?updateMask=data_sharing_enabled_provider with consent guard, Marketplace fallback, audit log, and read-only mode', async () => {
    process.env.GCP_PROJECT_ID = TEST_PROJECT;

    let suPollCount = 0;
    let vertexPollCount = 0;
    let setConfigBody: Record<string, unknown> | null = null;
    let setConfigUrl = '';

    const gcpFetchImpl: FetchImpl = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      if (url.includes('metadata.google.internal')) {
        return jsonResponse({ access_token: 'mock-adc-token' });
      }
      if (url.endsWith(`/v1beta1/projects/${TEST_PROJECT}/modelGardenEula:accept`)) {
        return jsonResponse({ accepted: true });
      }
      if (url.endsWith(`/services/anthropic-917.cloudpartnerservices.goog:enable`)) {
        return jsonResponse({ name: 'operations/su-op-123', done: false });
      }
      if (url.endsWith('/v1/operations/su-op-123')) {
        suPollCount += 1;
        return jsonResponse({ name: 'operations/su-op-123', done: suPollCount >= 2 });
      }
      if (url.endsWith(`/services/commercial-marketplace.cloudpartnerservices.goog:enable`)) {
        return jsonResponse(
          { error: { code: 400, status: 'FAILED_PRECONDITION', message: 'Accept Marketplace billing terms in Cloud Console first.' } },
          400,
        );
      }
      if (url.includes(':setPublisherModelConfig')) {
        setConfigUrl = url;
        setConfigBody = JSON.parse(bodyStr) as Record<string, unknown>;
        return jsonResponse({
          name: `projects/${TEST_PROJECT}/locations/global/operations/vertex-op-456`,
          done: false,
        });
      }
      if (url.endsWith(`/v1beta1/projects/${TEST_PROJECT}/locations/global/operations/vertex-op-456`)) {
        vertexPollCount += 1;
        return jsonResponse({
          name: `projects/${TEST_PROJECT}/locations/global/operations/vertex-op-456`,
          done: vertexPollCount >= 2,
        });
      }
      return jsonResponse({}, 404);
    };

    const dbPath = makeTempDb('agy-mg-enable-');
    const { app, services } = await buildApp(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        sqlitePath: dbPath,
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'demo',
      },
      { oidcFetchImpl: gcpFetchImpl },
    );

    try {
      // 1. Consent guard: enableDataSharingProvider without confirmDataSharingConsent=true -> HTTP 400
      const noConsentRes = await app.inject({
        method: 'POST',
        url: '/api/v1/models/model-garden/enable',
        headers: ORG_ADMIN_HEADERS,
        payload: {
          publisher: 'anthropic',
          modelSlug: 'claude-fable-5-2',
          location: 'global',
          enableDataSharingProvider: 'ANTHROPIC',
          confirmDataSharingConsent: false,
        },
      });
      expect(noConsentRes.statusCode).toBe(400);
      expect((noConsentRes.json() as { code: string }).code).toBe('DATA_SHARING_CONSENT_REQUIRED');

      // 2. Full 3-step enablement (EULA + Service Usage LRO + setPublisherModelConfig LRO)
      const enableRes = await app.inject({
        method: 'POST',
        url: '/api/v1/models/model-garden/enable',
        headers: ORG_ADMIN_HEADERS,
        payload: {
          publisher: 'anthropic',
          modelSlug: 'claude-fable-5-2',
          location: 'global',
          partnerServiceName: 'anthropic-917.cloudpartnerservices.goog',
          acceptEula: true,
          enablePartnerService: true,
          enableDataSharingProvider: 'ANTHROPIC',
          confirmDataSharingConsent: true,
        },
      });
      expect(enableRes.statusCode).toBe(200);
      const enableBody = EnableModelGardenModelResponseSchema.parse(
        enableRes.json(),
      ) as EnableModelGardenModelResponse;
      expect(enableBody.ok).toBe(true);
      expect(enableBody.status).toBe('enabled');
      expect(enableBody.steps.map((s) => `${s.id}:${s.status}`)).toEqual([
        'accept_eula:pass',
        'enable_partner_service:pass',
        'enable_data_sharing:pass',
      ]);
      expect(suPollCount).toBe(2);
      expect(vertexPollCount).toBe(2);
      expect(setConfigUrl).toContain('updateMask=data_sharing_enabled_provider');
      expect(setConfigBody).toEqual({
        publisherModelConfig: { dataSharingEnabledProvider: 'ANTHROPIC' },
      });

      // Verify model.garden_enable admin audit log was recorded
      const audits = (await services.repo.listAdminAuditEvents({ limit: 20 })).events as AdminAuditEvent[];
      expect(
        audits.some(
          (a) => a.action === 'model.garden_enable' && a.targetId === 'anthropic/claude-fable-5-2',
        ),
      ).toBe(true);

      // 3. Marketplace click-through fallback -> warn + console_action_required + gcloud command
      const mpRes = await app.inject({
        method: 'POST',
        url: '/api/v1/models/model-garden/enable',
        headers: ORG_ADMIN_HEADERS,
        payload: {
          publisher: 'writer',
          modelSlug: 'palmyra-x5',
          location: 'us-central1',
          partnerServiceName: 'commercial-marketplace.cloudpartnerservices.goog',
          enablePartnerService: true,
        },
      });
      expect(mpRes.statusCode).toBe(200);
      const mpBody = EnableModelGardenModelResponseSchema.parse(
        mpRes.json(),
      ) as EnableModelGardenModelResponse;
      expect(mpBody.ok).toBe(false);
      expect(mpBody.status).toBe('console_action_required');
      expect(mpBody.steps[0]?.status).toBe('warn');
      expect(mpBody.consoleEnableUrl).toContain('console.cloud.google.com/vertex-ai/publishers/writer/model-garden/palmyra-x5');
      expect(mpBody.cliCommand).toBe(
        `gcloud services enable commercial-marketplace.cloudpartnerservices.goog --project=${TEST_PROJECT}`,
      );
    } finally {
      await app.close();
    }

    // 4. Read-only fallback when ENABLE_MODEL_GARDEN_MANAGEMENT=false
    const roDbPath = makeTempDb('agy-mg-enable-ro-');
    const roBuilt = await buildApp(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        sqlitePath: roDbPath,
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'demo',
        enableModelGardenManagement: false,
      },
      { oidcFetchImpl: gcpFetchImpl },
    );
    try {
      const roRes = await roBuilt.app.inject({
        method: 'POST',
        url: '/api/v1/models/model-garden/enable',
        headers: ORG_ADMIN_HEADERS,
        payload: {
          publisher: 'anthropic',
          modelSlug: 'claude-fable-5-2',
          location: 'global',
          enableDataSharingProvider: 'ANTHROPIC',
          confirmDataSharingConsent: true,
        },
      });
      expect(roRes.statusCode).toBe(200);
      const roBody = EnableModelGardenModelResponseSchema.parse(
        roRes.json(),
      ) as EnableModelGardenModelResponse;
      expect(roBody.ok).toBe(false);
      expect(roBody.status).toBe('permission_denied');
      expect(roBody.consoleEnableUrl).toContain('claude-fable-5-2');
      expect(roBody.cliCommand).toContain('setPublisherModelConfig');
    } finally {
      await roBuilt.app.close();
    }
  });

  // =========================================================================
  // 5. Probe Error Classifier & 1-Click Quick-Activate
  // =========================================================================

  it('classifies Anthropic data-sharing 403 and partner service disabled BEFORE VERTEX_IAM_MISSING', () => {
    const ds = classifyProbeError({
      httpStatus: 403,
      errorMessage:
        "PERMISSION_DENIED: Access to this model requires data sharing to be enabled for publisher 'anthropic'. Please set PublisherModelConfig.data_sharing_enabled_provider to 'anthropic' via the setPublisherModelConfig API to use this model.",
      deploymentBackend: 'vertex_model_garden_maas',
      provider: 'anthropic',
    });
    expect(ds.code).toBe('VERTEX_DATA_SHARING_REQUIRED');

    const partnerSvc = classifyProbeError({
      httpStatus: 403,
      errorMessage:
        'PERMISSION_DENIED: Service anthropic-917.cloudpartnerservices.goog has not been used in project demo-maas-project before or it is disabled.',
      deploymentBackend: 'vertex_model_garden_maas',
      provider: 'anthropic',
    });
    expect(partnerSvc.code).toBe('VERTEX_PARTNER_SERVICE_DISABLED');

    const iam = classifyProbeError({
      httpStatus: 403,
      errorMessage: "PERMISSION_DENIED: Permission 'aiplatform.endpoints.predict' denied on resource.",
      deploymentBackend: 'vertex_model_garden_maas',
      provider: 'google',
    });
    expect(iam.code).toBe('VERTEX_IAM_MISSING');
  });

  it('blocks quick-activate with structured enablementActionRequired on VERTEX_DATA_SHARING_REQUIRED, and activates + syncs to LiteLLM & Redis on passing probe', async () => {
    process.env.GCP_PROJECT_ID = TEST_PROJECT;
    process.env.GCP_REGION = 'us-central1';

    let probeShouldPass = false;
    const registeredInLiteLlm: Array<Record<string, unknown>> = [];

    const mockLiteLlmFetch: FetchImpl = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      const parsedBody = bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : {};

      if (url.endsWith('/model/info')) {
        return jsonResponse({
          data: [
            {
              model_name: 'gemini-4-hydrogen',
              litellm_params: { model: 'vertex_ai/gemini-4-hydrogen' },
              model_info: { id: 'db-hydrogen', db_model: true },
            },
          ],
        });
      }
      if (url.endsWith('/v1/models')) {
        return jsonResponse({ data: [{ id: 'gemini-4-hydrogen' }] });
      }
      if (url.endsWith('/agy-internal/pricing-hints')) {
        return jsonResponse({ ok: true, hints: {} });
      }
      if (url.endsWith('/agy-internal/model-probe')) {
        if (!probeShouldPass) {
          return jsonResponse({
            ok: false,
            httpStatus: 403,
            latencyMs: 85,
            responseText: '',
            modelVersion: null,
            usageMetadata: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, thinkingTokens: 0 },
            errorCode: 'VERTEX_DATA_SHARING_REQUIRED',
            errorMessage:
              "Access to this model requires data sharing to be enabled for publisher 'anthropic'. Please set PublisherModelConfig.data_sharing_enabled_provider via setPublisherModelConfig.",
            remediation:
              'Enable Anthropic data sharing via "Enable in Vertex AI" or setPublisherModelConfig.',
          });
        }
        return jsonResponse({
          ok: true,
          httpStatus: 200,
          latencyMs: 142,
          responseText: 'OK — ready.',
          modelVersion: String((parsedBody.litellmParams as Record<string, unknown>)?.model ?? 'ok'),
          usageMetadata: { inputTokens: 12, cachedInputTokens: 0, outputTokens: 6, thinkingTokens: 0 },
          streamVerified: true,
        });
      }
      if (url.endsWith('/model/new')) {
        registeredInLiteLlm.push(parsedBody);
        return jsonResponse({ model_info: { id: `litellm-db-${registeredInLiteLlm.length}` } });
      }
      if (url.endsWith('/agy-internal/cache-invalidate')) {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({}, 404);
    };

    const gcpFetchImpl: FetchImpl = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('metadata.google.internal')) {
        return jsonResponse({ access_token: 'mock-adc-token' });
      }
      if (url.includes('/v1beta1/publishers/*/models')) {
        return jsonResponse({
          publisherModels: [
            {
              name: 'publishers/anthropic/models/claude-fable-5-2',
              displayName: 'Claude Fable 5.2',
              supportedActions: {
                requestAccess: {
                  references: {
                    p: {
                      uri: 'https://console.cloud.google.com/vertex-ai/publishers/anthropic/model-garden/claude-fable-5-2?service=anthropic-917.cloudpartnerservices.goog',
                    },
                  },
                },
              },
            },
            {
              name: 'publishers/acme-future-labs/models/nova-ultra-maas',
              displayName: 'Nova Ultra MaaS',
              supportedActions: { openGenerationAiStudio: {} },
            },
          ],
        });
      }
      if (url.includes('serviceusage.googleapis.com')) {
        return jsonResponse({ services: [] });
      }
      if (url.includes('/endpoints')) {
        return jsonResponse({ endpoints: [] });
      }
      return jsonResponse({}, 404);
    };

    const mockRedis = createMockRedis();
    const litellmClient = new LiteLlmClient(
      loadConfig({
        nodeEnv: 'test',
        litellmInternalUrl: LITELLM_URL,
        litellmMasterKey: LITELLM_MASTER_KEY,
      }),
      { fetchImpl: mockLiteLlmFetch },
    );

    const dbPath = makeTempDb('agy-mg-quick-activate-');
    const { app, services } = await buildApp(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: LITELLM_URL,
        litellmMasterKey: LITELLM_MASTER_KEY,
        sqlitePath: dbPath,
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'priya.nair@acme-fin.internal',
      },
      { oidcFetchImpl: gcpFetchImpl, litellmClient, redisClient: mockRedis.redis },
    );

    try {
      // 1. Failing probe blocks activation and returns structured enablementActionRequired
      const blockedRes = await app.inject({
        method: 'POST',
        url: '/api/v1/models/model-garden/quick-activate',
        headers: ORG_ADMIN_HEADERS,
        payload: {
          publisher: 'anthropic',
          modelSlug: 'claude-fable-5-2',
          location: 'global',
        },
      });
      expect(blockedRes.statusCode).toBe(200);
      const blockedBody = QuickActivateModelGardenResponseSchema.parse(
        blockedRes.json(),
      ) as QuickActivateModelGardenResponse;
      expect(blockedBody.ok).toBe(false);
      expect(blockedBody.activated).toBe(false);
      expect(blockedBody.model).toBeUndefined();
      expect(blockedBody.probe.canPublish).toBe(false);
      expect(blockedBody.enablementActionRequired?.code).toBe('VERTEX_DATA_SHARING_REQUIRED');
      expect(blockedBody.enablementActionRequired?.provider).toBe('ANTHROPIC');
      expect(blockedBody.enablementActionRequired?.partnerServiceName).toBe(
        'anthropic-917.cloudpartnerservices.goog',
      );
      expect(await services.repo.getModel('claude-fable-5-2')).toBeNull();
      expect(registeredInLiteLlm).toHaveLength(0);

      // 2. Once probe passes, quick-activate persists model, syncs to LiteLLM & Redis, and records audit
      probeShouldPass = true;
      const okRes = await app.inject({
        method: 'POST',
        url: '/api/v1/models/model-garden/quick-activate',
        headers: ORG_ADMIN_HEADERS,
        payload: {
          publisher: 'acme-future-labs',
          modelSlug: 'nova-ultra-maas',
          inputUsdPer1m: 1.75,
          outputUsdPer1m: 7.0,
        },
      });
      expect(okRes.statusCode).toBe(200);
      const okBody = QuickActivateModelGardenResponseSchema.parse(
        okRes.json(),
      ) as QuickActivateModelGardenResponse;
      expect(okBody.ok).toBe(true);
      expect(okBody.activated).toBe(true);
      expect(okBody.enablementActionRequired).toBeNull();
      expect(okBody.probe.canPublish).toBe(true);
      expect(okBody.model?.modelId).toBe('nova-ultra-maas');
      expect(okBody.model?.provider).toBe('vertex_partner');
      expect(okBody.model?.publisherId).toBe('acme-future-labs');
      expect(okBody.model?.deploymentBackend).toBe('vertex_model_garden_maas');
      expect(okBody.model?.upstreamModelId).toBe('vertex_ai/acme-future-labs/nova-ultra-maas');
      expect(okBody.model?.enabled).toBe(true);
      expect(okBody.model?.lifecycleStatus).toBe('active');
      expect(okBody.model?.lastLiveTestStatus).toBe('passed');
      expect(okBody.model?.litellmModelId).toBe('litellm-db-1');

      // Verify LiteLLM registration payload & Redis hash sync
      expect(registeredInLiteLlm).toHaveLength(1);
      expect((registeredInLiteLlm[0].litellm_params as Record<string, unknown>).model).toBe(
        'vertex_ai/acme-future-labs/nova-ultra-maas',
      );
      expect(mockRedis.hashes.get('agy:model:nova-ultra-maas')?.enabled).toBe('true');
      expect(mockRedis.hashes.get('agy:model:nova-ultra-maas')?.input_usd_per_1m).toBe('1.75');

      // Verify persisted in DB with publisherId round-trip
      const persisted = (await services.repo.getModel('nova-ultra-maas')) as ModelCatalogEntry | null;
      expect(persisted?.publisherId).toBe('acme-future-labs');
      expect(persisted?.provider).toBe('vertex_partner');

      // 3. POST /api/v1/models/:modelId/test returns errorCode + remediation immediately for QuickCheck inline fix
      probeShouldPass = false;
      const liveTestFailRes = await app.inject({
        method: 'POST',
        url: '/api/v1/models/nova-ultra-maas/test',
        headers: ORG_ADMIN_HEADERS,
        payload: { prompt: 'ping' },
      });
      expect(liveTestFailRes.statusCode).toBe(200);
      const liveTestBody = liveTestFailRes.json() as {
        ok: boolean;
        errorCode?: string | null;
        remediation?: string | null;
      };
      expect(liveTestBody.ok).toBe(false);
      expect(liveTestBody.errorCode).toBe('VERTEX_DATA_SHARING_REQUIRED');
      expect(liveTestBody.remediation).toContain('setPublisherModelConfig');

      // 4. quick-activate must NOT silently clobber an existing non-MaaS external_provider_key model
      await services.repo.createModel({
        modelId: 'ext-protected-slug',
        displayName: 'External Model',
        provider: 'openai',
        tier: 'pro',
        enabled: true,
        lifecycleStatus: 'active',
        deploymentBackend: 'external_provider_key',
        wireProtocol: 'openai',
        upstreamModelId: 'openai/gpt-4.1',
        inputUsdPer1m: 2,
        outputUsdPer1m: 8,
        cachedInputUsdPer1m: 0.2,
        thinkingOutputUsdPer1m: 8,
        longContextThreshold: 200_000,
        longContextMultiplier: 1,
        downgradeTargetModelId: null,
      });
      const clashRes = await app.inject({
        method: 'POST',
        url: '/api/v1/models/model-garden/quick-activate',
        headers: ORG_ADMIN_HEADERS,
        payload: {
          publisher: 'openai',
          modelSlug: 'ext-protected-slug',
        },
      });
      expect(clashRes.statusCode).toBe(409);
      expect((clashRes.json() as { code: string }).code).toBe('MODEL_EXISTS');
    } finally {
      await app.close();
    }
  });

  // =========================================================================
  // 6. Security Hardening: CSRF, RBAC, SSRF/Injection, LRO Path & Fingerprint
  // =========================================================================

  it('enforces CSRF, org_admin RBAC, SSRF/path-traversal validation, LRO opName safety, and publisherId fingerprint binding', async () => {
    process.env.GCP_PROJECT_ID = TEST_PROJECT;

    const gcpFetchImpl: FetchImpl = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('metadata.google.internal')) {
        return jsonResponse({ access_token: 'mock-adc-token' });
      }
      if (url.includes(':setPublisherModelConfig')) {
        // Malicious/corrupted LRO operation name attempting SSRF/path traversal
        return jsonResponse({ name: 'https://169.254.169.254/computeMetadata/v1/', done: false });
      }
      return jsonResponse({}, 404);
    };

    const dbPath = makeTempDb('agy-mg-security-');
    const { app, services } = await buildApp(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        sqlitePath: dbPath,
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'demo',
      },
      { oidcFetchImpl: gcpFetchImpl },
    );

    try {
      // 1. CSRF cross-site Origin / Sec-Fetch-Site blocked on enable & quick-activate
      for (const path of ['/api/v1/models/model-garden/enable', '/api/v1/models/model-garden/quick-activate']) {
        const csrfOriginRes = await app.inject({
          method: 'POST',
          url: path,
          headers: {
            ...ORG_ADMIN_HEADERS,
            origin: 'https://attacker.example',
          },
          payload: { publisher: 'anthropic', modelSlug: 'claude-fable-5-2' },
        });
        expect(csrfOriginRes.statusCode).toBe(403);
        expect((csrfOriginRes.json() as { code: string }).code).toBe('CSRF_ORIGIN_MISMATCH');

        const csrfFetchSiteRes = await app.inject({
          method: 'POST',
          url: path,
          headers: {
            ...ORG_ADMIN_HEADERS,
            'sec-fetch-site': 'cross-site',
          },
          payload: { publisher: 'anthropic', modelSlug: 'claude-fable-5-2' },
        });
        expect(csrfFetchSiteRes.statusCode).toBe(403);
        expect((csrfFetchSiteRes.json() as { code: string }).code).toBe('CSRF_ORIGIN_MISMATCH');
      }

      // 2. Non-org_admin roles blocked on enable & quick-activate
      for (const roleHeaders of [BU_ADMIN_HEADERS, DEV_HEADERS]) {
        const enableForbidden = await app.inject({
          method: 'POST',
          url: '/api/v1/models/model-garden/enable',
          headers: roleHeaders,
          payload: { publisher: 'anthropic', modelSlug: 'claude-fable-5-2', acceptEula: true },
        });
        expect(enableForbidden.statusCode).toBe(403);

        const qaForbidden = await app.inject({
          method: 'POST',
          url: '/api/v1/models/model-garden/quick-activate',
          headers: roleHeaders,
          payload: { publisher: 'anthropic', modelSlug: 'claude-fable-5-2' },
        });
        expect(qaForbidden.statusCode).toBe(403);
      }

      // 3. Path traversal / injection / arbitrary partnerServiceName rejected with 400
      const badPayloads = [
        { publisher: '../google', modelSlug: 'gemini-4-neon', location: 'global' },
        { publisher: 'anthropic', modelSlug: 'claude/../../secret', location: 'global' },
        { publisher: 'anthropic', modelSlug: 'claude-fable-5-2', location: 'us-central1/evil' },
        {
          publisher: 'anthropic',
          modelSlug: 'claude-fable-5-2',
          location: 'global',
          partnerServiceName: 'aiplatform.googleapis.com',
        },
        {
          publisher: 'anthropic',
          modelSlug: 'claude-fable-5-2',
          location: 'global',
          partnerServiceName: 'anthropic.cloudpartnerservices.goog.evil.com',
        },
      ];
      for (const payload of badPayloads) {
        const badRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models/model-garden/enable',
          headers: ORG_ADMIN_HEADERS,
          payload,
        });
        expect(badRes.statusCode).toBe(400);
      }

      // 4. Direct service defense-in-depth rejects invalid partnerServiceName and malformed LRO opName
      const badDirectSvc = await enableModelGardenModel(services, {
        publisher: 'anthropic',
        modelSlug: 'claude-fable-5-2',
        location: 'global',
        partnerServiceName: 'compute.googleapis.com',
        enablePartnerService: true,
      });
      expect(badDirectSvc.ok).toBe(false);
      expect(badDirectSvc.status).toBe('failed');

      const badLroRes = await enableModelGardenModel(services, {
        publisher: 'anthropic',
        modelSlug: 'claude-fable-5-2',
        location: 'global',
        enableDataSharingProvider: 'ANTHROPIC',
        confirmDataSharingConsent: true,
      });
      expect(badLroRes.ok).toBe(false);
      expect(badLroRes.status).toBe('failed');
      expect(badLroRes.steps[0]?.detail).toContain('unexpected operation resource name');

      // 5. publisherId tampering changes candidate spec fingerprint (prevents mvt2 token reuse across publishers)
      const fpA = computeCandidateSpecFingerprint({
        modelId: 'nova-ultra-maas',
        provider: 'vertex_partner',
        publisherId: 'acme-labs-a',
        deploymentBackend: 'vertex_model_garden_maas',
        wireProtocol: 'openai',
      });
      const fpB = computeCandidateSpecFingerprint({
        modelId: 'nova-ultra-maas',
        provider: 'vertex_partner',
        publisherId: 'acme-labs-b',
        deploymentBackend: 'vertex_model_garden_maas',
        wireProtocol: 'openai',
      });
      expect(fpA).not.toBe(fpB);
    } finally {
      await app.close();
    }
  });

  // =========================================================================
  // 7. Clean Upstream Error Parsing, dataSharing=true Detection, 404 Partner
  //    Access Region Retry, and allowExisting on test-candidate
  // =========================================================================

  it('detects dataSharing=true inside consoleEnableUrl for GA Anthropic models during discovery', async () => {
    process.env.GCP_PROJECT_ID = TEST_PROJECT;
    process.env.GCP_REGION = 'us-central1';

    const gcpFetchImpl: FetchImpl = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('metadata.google.internal')) {
        return jsonResponse({ access_token: 'mock-adc-token' });
      }
      if (url.includes('/v1beta1/publishers/*/models')) {
        if (url.startsWith('https://aiplatform.googleapis.com/')) {
          return jsonResponse({
            publisherModels: [
              {
                name: 'publishers/anthropic/models/claude-sonnet-5-6',
                displayName: 'Claude Sonnet 5.6',
                launchStage: 'GA',
                supportedActions: {
                  openGenerationAiStudio: {},
                  requestAccess: {
                    references: {
                      enable: {
                        uri: 'https://console.cloud.google.com/vertex-ai/publishers/anthropic/model-garden/claude-sonnet-5-6?service=anthropic-936.cloudpartnerservices.goog&dataSharing=true',
                      },
                    },
                  },
                },
              },
            ],
          });
        }
        return jsonResponse({ publisherModels: [] });
      }
      if (url.includes('serviceusage.googleapis.com')) {
        return jsonResponse({
          services: [
            {
              name: 'projects/123/services/anthropic-936.cloudpartnerservices.goog',
              config: { name: 'anthropic-936.cloudpartnerservices.goog' },
            },
          ],
        });
      }
      if (url.includes('/endpoints')) {
        return jsonResponse({ endpoints: [] });
      }
      return jsonResponse({}, 404);
    };

    const dbPath = makeTempDb('agy-mg-datasharing-url-');
    const { app } = await buildApp(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        sqlitePath: dbPath,
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'priya.nair@acme-fin.internal',
      },
      { oidcFetchImpl: gcpFetchImpl },
    );

    try {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/models/discover-model-garden?projectId=${TEST_PROJECT}&refresh=true`,
        headers: ORG_ADMIN_HEADERS,
      });
      expect(res.statusCode).toBe(200);
      const body = ModelGardenDiscoveryResponseSchema.parse(
        res.json(),
      ) as ModelGardenDiscoveryResponse;
      const sonnet = body.presets.find((p) => p.modelId === 'claude-sonnet-5-6');
      expect(sonnet).toBeDefined();
      expect(sonnet?.launchStage).toBe('GA');
      expect(sonnet?.requiresDataSharingProvider).toBe('ANTHROPIC');
      expect(sonnet?.consoleEnableUrl).toContain('dataSharing=true');
    } finally {
      await app.close();
    }
  });

  it('cleans raw Python bytes / Vertex_aiException errors, classifies 404 partner access errors as VERTEX_MODEL_ACCESS_UNAVAILABLE, and never recommends already-tried regions', () => {
    const rawTruncatedVertexErr =
      "litellm.NotFoundError: Vertex_aiException - b'[{\\n  \"error\": {\\n    \"code\": 404,\\n    \"message\": \"Publisher Model `projects/demo-maas-project/locations/global/publishers/anthropic/models/claude-sonnet-5-6` was not found or your project does not have access to it. Please ensure that model is enabled in Model Garden. For more information, see https://docs.clo";

    const cleaned = cleanUpstreamProbeDetail(rawTruncatedVertexErr);
    expect(cleaned).not.toContain("b'[");
    expect(cleaned).not.toContain('Vertex_aiException');
    expect(cleaned).not.toContain('https://docs.clo');
    expect(cleaned).toContain(
      'Publisher Model `projects/demo-maas-project/locations/global/publishers/anthropic/models/claude-sonnet-5-6` was not found or your project does not have access to it.',
    );

    // Partner 404 classifies as VERTEX_MODEL_ACCESS_UNAVAILABLE and excludes 'global'
    const partner404 = classifyProbeError({
      httpStatus: 404,
      errorMessage: rawTruncatedVertexErr,
      deploymentBackend: 'vertex_model_garden_maas',
      provider: 'anthropic',
      publisher: 'anthropic',
      triedLocations: ['global'],
    });
    expect(partner404.code).toBe('VERTEX_MODEL_ACCESS_UNAVAILABLE');
    expect(partner404.remediation).not.toContain("'global'");
    expect(partner404.remediation).toContain("'us-central1'");

    // When both global and us-central1 were tried, neither is suggested
    const bothTried = classifyProbeError({
      httpStatus: 404,
      errorCode: 'VERTEX_REGION_UNSUPPORTED',
      errorMessage: rawTruncatedVertexErr,
      gatewayRemediation: "Try 'global' or 'us-central1'.",
      deploymentBackend: 'vertex_model_garden_maas',
      provider: 'anthropic',
      publisher: 'anthropic',
      triedLocations: ['global', 'us-central1'],
    });
    expect(bothTried.code).toBe('VERTEX_MODEL_ACCESS_UNAVAILABLE');
    expect(bothTried.remediation).not.toContain("'global'");
    expect(bothTried.remediation).not.toContain("'us-central1'");
    expect(bothTried.remediation).toContain("'us-east5'");

    // 1P Google model 404 stays VERTEX_REGION_UNSUPPORTED and excludes parsed tried region
    const google404 = classifyProbeError({
      httpStatus: 404,
      errorMessage:
        'Publisher Model `projects/demo/locations/global/publishers/google/models/gemini-4-neon` was not found or your project does not have access to it.',
      deploymentBackend: 'vertex_model_garden_maas',
      provider: 'google',
      publisher: 'google',
    });
    expect(google404.code).toBe('VERTEX_REGION_UNSUPPORTED');
    expect(google404.remediation).not.toContain("'global'");

    // extractEnablementActionFromProbe returns structured VERTEX_MODEL_ACCESS_UNAVAILABLE with clean message
    const consoleUrl =
      'https://console.cloud.google.com/vertex-ai/publishers/anthropic/model-garden/claude-sonnet-5-6?service=anthropic-936.cloudpartnerservices.goog&project=demo-maas-project';
    const syntheticProbe: ModelCandidateTestResponse = {
      ok: false,
      preFlightStatus: 'failed',
      canPublish: false,
      verificationToken: null,
      verificationExpiresAt: null,
      specFingerprint: 'fp-test',
      testedAt: new Date().toISOString(),
      totalLatencyMs: 120,
      completedChecks: 4,
      totalChecks: 5,
      checks: [
        {
          id: 'live_inference_smoke_test',
          label: 'Live Inference Smoke Test',
          severity: 'critical',
          status: 'fail',
          detail: `Through-Gateway anthropic probe failed (HTTP 404, VERTEX_MODEL_ACCESS_UNAVAILABLE): ${rawTruncatedVertexErr}`,
          remediation: bothTried.remediation,
          rawDetail: rawTruncatedVertexErr,
        },
      ],
      detectedWireProtocol: 'anthropic',
      egressBoundary: 'in_perimeter_gcp',
      billingReconciliation: 'gcp_billing_export',
    };
    const action = extractEnablementActionFromProbe(syntheticProbe, {
      publisher: 'anthropic',
      modelSlug: 'claude-sonnet-5-6',
      projectId: 'demo-maas-project',
      partnerServiceName: 'anthropic-936.cloudpartnerservices.goog',
      consoleEnableUrl: consoleUrl,
      triedLocations: ['global', 'us-central1'],
      supportedLocations: ['global', 'us-central1'],
    });
    expect(action).not.toBeNull();
    expect(action?.code).toBe('VERTEX_MODEL_ACCESS_UNAVAILABLE');
    expect(action?.consoleEnableUrl).toBe(consoleUrl);
    expect(action?.triedLocations).toEqual(['global', 'us-central1']);
    expect(action?.message).toContain("'global' and 'us-central1'");
    expect(action?.message).toContain('Google Cloud Console');
    expect(action?.message).not.toContain("b'[");
    expect(action?.message).not.toContain('Vertex_aiException');
    expect(action?.message).not.toContain('https://docs.clo');
    expect(action?.rawDetail).toBe(rawTruncatedVertexErr);
  });

  it('quick-activate retries alternate supportedLocation once on 404 partner access error, returning VERTEX_MODEL_ACCESS_UNAVAILABLE when both fail and activating on alternate region when retry succeeds', async () => {
    process.env.GCP_PROJECT_ID = TEST_PROJECT;
    process.env.GCP_REGION = 'us-central1';

    let allowUsCentral1 = false;
    const probedLocations: string[] = [];
    const registeredInLiteLlm: Array<Record<string, unknown>> = [];
    const expectedConsoleUrl = `https://console.cloud.google.com/vertex-ai/publishers/anthropic/model-garden/claude-sonnet-5-6?service=anthropic-936.cloudpartnerservices.goog&dataSharing=true&project=${TEST_PROJECT}`;

    const mockLiteLlmFetch: FetchImpl = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      const parsedBody = bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : {};

      if (url.endsWith('/model/info')) {
        return jsonResponse({
          data: [
            {
              model_name: 'gemini-4-hydrogen',
              litellm_params: { model: 'vertex_ai/gemini-4-hydrogen' },
              model_info: { id: 'db-hydrogen', db_model: true },
            },
          ],
        });
      }
      if (url.endsWith('/v1/models')) {
        return jsonResponse({ data: [{ id: 'gemini-4-hydrogen' }] });
      }
      if (url.endsWith('/agy-internal/pricing-hints')) {
        return jsonResponse({ ok: true, hints: {} });
      }
      if (url.endsWith('/agy-internal/model-probe')) {
        const params = (parsedBody.litellmParams ?? {}) as Record<string, unknown>;
        const loc = String(params.vertex_location ?? 'global');
        probedLocations.push(loc);

        if (allowUsCentral1 && loc === 'us-central1') {
          return jsonResponse({
            ok: true,
            httpStatus: 200,
            latencyMs: 118,
            responseText: 'OK — Claude Sonnet 5.6 in us-central1.',
            modelVersion: 'vertex_ai/claude-sonnet-5-6',
            usageMetadata: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 8, thinkingTokens: 0 },
            streamVerified: true,
          });
        }

        const rawVertex404 = `litellm.NotFoundError: Vertex_aiException - b'[{\\n  "error": {\\n    "code": 404,\\n    "message": "Publisher Model \`projects/${TEST_PROJECT}/locations/${loc}/publishers/anthropic/models/claude-sonnet-5-6\` was not found or your project does not have access to it. For more information, see https://docs.clo`;
        return jsonResponse({
          ok: false,
          httpStatus: 404,
          latencyMs: 75,
          responseText: '',
          modelVersion: null,
          usageMetadata: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, thinkingTokens: 0 },
          errorCode: 'VERTEX_REGION_UNSUPPORTED',
          errorMessage: rawVertex404,
          remediation: "Try 'global' or 'us-central1'.",
        });
      }
      if (url.endsWith('/model/new')) {
        registeredInLiteLlm.push(parsedBody);
        return jsonResponse({ model_info: { id: `litellm-db-${registeredInLiteLlm.length}` } });
      }
      if (url.endsWith('/agy-internal/cache-invalidate')) {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({}, 404);
    };

    const gcpFetchImpl: FetchImpl = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('metadata.google.internal')) {
        return jsonResponse({ access_token: 'mock-adc-token' });
      }
      if (url.includes('/v1beta1/publishers/*/models')) {
        return jsonResponse({
          publisherModels: [
            {
              name: 'publishers/anthropic/models/claude-sonnet-5-6',
              displayName: 'Claude Sonnet 5.6',
              launchStage: 'GA',
              supportedActions: {
                openGenerationAiStudio: {},
                requestAccess: {
                  references: {
                    enable: {
                      uri: 'https://console.cloud.google.com/vertex-ai/publishers/anthropic/model-garden/claude-sonnet-5-6?service=anthropic-936.cloudpartnerservices.goog&dataSharing=true',
                    },
                  },
                },
              },
            },
          ],
        });
      }
      if (url.includes('serviceusage.googleapis.com')) {
        return jsonResponse({
          services: [
            {
              name: 'projects/123/services/anthropic-936.cloudpartnerservices.goog',
              config: { name: 'anthropic-936.cloudpartnerservices.goog' },
            },
          ],
        });
      }
      if (url.includes('/endpoints')) {
        return jsonResponse({ endpoints: [] });
      }
      return jsonResponse({}, 404);
    };

    const mockRedis = createMockRedis();
    const litellmClient = new LiteLlmClient(
      loadConfig({
        nodeEnv: 'test',
        litellmInternalUrl: LITELLM_URL,
        litellmMasterKey: LITELLM_MASTER_KEY,
      }),
      { fetchImpl: mockLiteLlmFetch },
    );

    const dbPath = makeTempDb('agy-mg-404-retry-');
    const { app, services } = await buildApp(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: LITELLM_URL,
        litellmMasterKey: LITELLM_MASTER_KEY,
        sqlitePath: dbPath,
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'priya.nair@acme-fin.internal',
      },
      { oidcFetchImpl: gcpFetchImpl, litellmClient, redisClient: mockRedis.redis },
    );

    try {
      // 1. Both global and us-central1 return 404 -> retries alternate region once, returns structured action
      const failRes = await app.inject({
        method: 'POST',
        url: '/api/v1/models/model-garden/quick-activate',
        headers: ORG_ADMIN_HEADERS,
        payload: {
          publisher: 'anthropic',
          modelSlug: 'claude-sonnet-5-6',
          location: 'global',
        },
      });
      expect(failRes.statusCode).toBe(200);
      const failBody = QuickActivateModelGardenResponseSchema.parse(
        failRes.json(),
      ) as QuickActivateModelGardenResponse;

      expect(probedLocations).toEqual(['global', 'us-central1']);
      expect(failBody.ok).toBe(false);
      expect(failBody.activated).toBe(false);
      expect(failBody.triedLocations).toEqual(['global', 'us-central1']);
      expect(failBody.enablementActionRequired?.code).toBe('VERTEX_MODEL_ACCESS_UNAVAILABLE');
      expect(failBody.enablementActionRequired?.consoleEnableUrl).toBe(expectedConsoleUrl);
      expect(failBody.enablementActionRequired?.triedLocations).toEqual(['global', 'us-central1']);
      expect(failBody.enablementActionRequired?.message).toContain("'global' and 'us-central1'");
      expect(failBody.enablementActionRequired?.message).not.toContain("b'[");
      expect(failBody.enablementActionRequired?.message).not.toContain('Vertex_aiException');
      expect(failBody.enablementActionRequired?.message).not.toContain('https://docs.clo');

      const liveCheck = failBody.probe.checks.find((c) => c.id === 'live_inference_smoke_test');
      expect(liveCheck?.detail).not.toContain("b'[");
      expect(liveCheck?.detail).not.toContain('Vertex_aiException');
      expect(liveCheck?.remediation).not.toContain("'global'");
      expect(liveCheck?.remediation).not.toContain("'us-central1'");
      expect(await services.repo.getModel('claude-sonnet-5-6')).toBeNull();

      // 2. When global fails with 404 but alternate region us-central1 passes -> activates on us-central1!
      probedLocations.length = 0;
      allowUsCentral1 = true;
      const retrySuccessRes = await app.inject({
        method: 'POST',
        url: '/api/v1/models/model-garden/quick-activate',
        headers: ORG_ADMIN_HEADERS,
        payload: {
          publisher: 'anthropic',
          modelSlug: 'claude-sonnet-5-6',
          location: 'global',
        },
      });
      expect(retrySuccessRes.statusCode).toBe(200);
      const retrySuccessBody = QuickActivateModelGardenResponseSchema.parse(
        retrySuccessRes.json(),
      ) as QuickActivateModelGardenResponse;

      expect(probedLocations).toEqual(['global', 'us-central1']);
      expect(retrySuccessBody.ok).toBe(true);
      expect(retrySuccessBody.activated).toBe(true);
      expect(retrySuccessBody.triedLocations).toEqual(['global', 'us-central1']);
      expect(retrySuccessBody.enablementActionRequired).toBeNull();
      expect(retrySuccessBody.model?.vertexLocation).toBe('us-central1');
      expect(registeredInLiteLlm).toHaveLength(1);
      expect((registeredInLiteLlm[0].litellm_params as Record<string, unknown>).vertex_location).toBe(
        'us-central1',
      );
    } finally {
      await app.close();
    }
  });

  it('POST /api/v1/models/test-candidate honors allowExisting: true on an existing ACTIVE model and returns the clearer duplicate-ID message when omitted', async () => {
    process.env.GCP_PROJECT_ID = TEST_PROJECT;
    process.env.GCP_REGION = 'us-central1';

    const dbPath = makeTempDb('agy-test-candidate-allow-existing-');
    const { app, services } = await buildApp({
      nodeEnv: 'test',
      logLevel: 'silent',
      databaseUrl: '',
      redisUrl: '',
      litellmInternalUrl: '',
      sqlitePath: dbPath,
      authMode: 'gcp_identity',
      trustIapHeaders: true,
      seedMode: 'bootstrap',
      bootstrapAdminEmail: 'priya.nair@acme-fin.internal',
    });

    try {
      const existing = await services.repo.getModel('gemini-4-hydrogen');
      expect(existing?.lifecycleStatus).toBe('active');

      // 1. With allowExisting: true -> Check 2 (route_and_ssrf_safety) passes and all critical checks pass
      const allowRes = await app.inject({
        method: 'POST',
        url: '/api/v1/models/test-candidate',
        headers: ORG_ADMIN_HEADERS,
        payload: {
          modelId: 'gemini-4-hydrogen',
          provider: 'google',
          deploymentBackend: 'vertex_model_garden_maas',
          wireProtocol: 'genai',
          upstreamModelId: 'vertex_ai/gemini-4-hydrogen',
          vertexProject: TEST_PROJECT,
          vertexLocation: 'global',
          allowExisting: true,
        },
      });
      expect(allowRes.statusCode).toBe(200);
      const allowBody = ModelCandidateTestResponseSchema.parse(
        allowRes.json(),
      ) as ModelCandidateTestResponse;
      const addressCheckPass = allowBody.checks.find((c) => c.id === 'route_and_ssrf_safety');
      expect(addressCheckPass?.status).toBe('pass');
      expect(allowBody.canPublish).toBe(true);
      expect(allowBody.verificationToken).toBeTruthy();

      // 2. Without allowExisting -> Check 2 fails with the clearer duplicate-ID message
      const dupRes = await app.inject({
        method: 'POST',
        url: '/api/v1/models/test-candidate',
        headers: ORG_ADMIN_HEADERS,
        payload: {
          modelId: 'gemini-4-hydrogen',
          provider: 'google',
          deploymentBackend: 'vertex_model_garden_maas',
          wireProtocol: 'genai',
          upstreamModelId: 'vertex_ai/gemini-4-hydrogen',
          vertexProject: TEST_PROJECT,
          vertexLocation: 'global',
        },
      });
      expect(dupRes.statusCode).toBe(200);
      const dupBody = ModelCandidateTestResponseSchema.parse(
        dupRes.json(),
      ) as ModelCandidateTestResponse;
      const addressCheckFail = dupBody.checks.find((c) => c.id === 'route_and_ssrf_safety');
      expect(addressCheckFail?.status).toBe('fail');
      expect(addressCheckFail?.detail).toBe(
        "Model ID 'gemini-4-hydrogen' is already in your catalog. Pick a different ID or open the existing model to edit it.",
      );
      expect(dupBody.canPublish).toBe(false);
    } finally {
      await app.close();
    }
  });
});
