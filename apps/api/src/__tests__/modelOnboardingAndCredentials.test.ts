import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import type { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ModelCandidateTestResponseSchema,
  ModelCatalogEntrySchema,
  ModelGardenDiscoveryResponseSchema,
  ModelLiveTestResponseSchema,
  ModelOnboardingReadinessResponseSchema,
  ProviderCredentialSchema,
  ProviderCredentialTestResponseSchema,
  type AdminAuditEvent,
  type ModelCandidateTestResponse,
  type ModelCatalogEntry,
  type ModelGardenDiscoveryResponse,
  type ModelLiveTestResponse,
  type ModelOnboardingReadinessResponse,
  type ProviderCredential,
  type ProviderCredentialTestResponse,
  type TenantConfigExport,
} from '@agy/shared';
import { loadConfig } from '../config.js';
import { SEED_BU_IDS, SEED_TEAM_IDS, SEED_USER_IDS } from '../db/seed.js';
import { buildApp } from '../server.js';
import { LiteLlmClient, type FetchImpl } from '../services/litellmClient.js';
import {
  CURATED_MODEL_GARDEN_PRESETS,
  assertSafeModelApiBase,
  assertSafeModelApiBaseWithDns,
  buildLiteLlmModelPayload,
  resolveEffectiveVertexLocation,
  runModelCandidateLiveTest,
  setDnsLookupForTests,
  testProviderCredentialLive,
  validateExternalSecretManagerRef,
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
  'MODEL_ARMOR_LOCATION',
  'BQ_FINOPS_TABLE',
] as const;

const ORG_ADMIN_HEADERS = {
  'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
};
const BU_ADMIN_HEADERS = {
  'x-goog-authenticated-user-email': 'accounts.google.com:elena.rostova@acme-fin.internal',
};
const DEVELOPER_HEADERS = {
  'x-goog-authenticated-user-email': 'accounts.google.com:alex.rivera@acme-fin.internal',
};

const LITELLM_TEST_URL = 'https://litellm-oss.internal.test';
const LITELLM_TEST_MASTER_KEY = 'sk-litellm-master-test-key-0001';
const TEST_GCP_PROJECT = 'acme-ai-prod';

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  });
}

function normalizeHeaders(headersInit: RequestInit['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headersInit) return out;
  new Headers(headersInit).forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function parseJsonBody(body: RequestInit['body']): unknown {
  if (typeof body !== 'string' || !body.trim()) return null;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return body;
  }
}

interface MockRedisHarness {
  redis: Redis;
  hashes: Map<string, Record<string, string>>;
  strings: Map<string, string>;
  deletedKeys: string[];
  setFailPing: (fail: boolean) => void;
}

function createMockRedis(options: { failPing?: boolean } = {}): MockRedisHarness {
  const hashes = new Map<string, Record<string, string>>();
  const strings = new Map<string, string>();
  const deletedKeys: string[] = [];
  let failPing = options.failPing ?? false;

  const redis = {
    ping: vi.fn(async () => {
      if (failPing) {
        throw new Error('ECONNREFUSED mock redis');
      }
      return 'PONG';
    }),
    hset: vi.fn(async (key: string, data: Record<string, string>) => {
      hashes.set(key, { ...(hashes.get(key) ?? {}), ...data });
      return Object.keys(data).length;
    }),
    set: vi.fn(async (key: string, value: string) => {
      strings.set(key, value);
      return 'OK';
    }),
    del: vi.fn(async (...keys: string[]) => {
      let count = 0;
      for (const key of keys) {
        deletedKeys.push(key);
        const existed = hashes.delete(key) || strings.delete(key);
        if (existed) count += 1;
      }
      return count;
    }),
    mget: vi.fn(async (...keys: string[]) => keys.map((k) => strings.get(k) ?? null)),
    lrange: vi.fn(async () => [] as string[]),
    smembers: vi.fn(async () => [] as string[]),
    sadd: vi.fn(async () => 1),
    expire: vi.fn(async () => 1),
    script: vi.fn(async () => 'mock-lua-sha'),
    pipeline: () => {
      const ops: Array<() => void> = [];
      const pipe = {
        hset: (key: string, data: Record<string, string>) => {
          ops.push(() => {
            hashes.set(key, { ...(hashes.get(key) ?? {}), ...data });
          });
          return pipe;
        },
        set: (key: string, value: string) => {
          ops.push(() => {
            strings.set(key, value);
          });
          return pipe;
        },
        del: (key: string) => {
          ops.push(() => {
            deletedKeys.push(key);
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

  return {
    redis,
    hashes,
    strings,
    deletedKeys,
    setFailPing: (fail: boolean) => {
      failPing = fail;
    },
  };
}

interface RecordedLiteLlmCall {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

interface MockLiteLlmModelRecord {
  id: string;
  modelName: string;
  litellmParams: Record<string, unknown>;
  modelInfo: Record<string, unknown>;
  isDbModel: boolean;
}

interface MockLiteLlmHarnessOptions {
  initialModels?: Array<{
    id: string;
    modelName: string;
    upstreamModel?: string;
    apiBase?: string;
    isDbModel?: boolean;
  }>;
  gatewayUnreachable?: boolean;
  eulaDeniedUpstreams?: string[];
  onInference?: (ctx: {
    path: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
    registeredModel?: MockLiteLlmModelRecord;
  }) => Response | null;
}

interface MockLiteLlmHarness {
  client: LiteLlmClient;
  calls: RecordedLiteLlmCall[];
  modelsById: Map<string, MockLiteLlmModelRecord>;
  deletedKeyHashes: string[];
  keyAuthPhases: unknown[];
  deletedModelIds: string[];
  setGatewayUnreachable: (unreachable: boolean) => void;
}

function createMockLiteLlmHarness(options: MockLiteLlmHarnessOptions = {}): MockLiteLlmHarness {
  const calls: RecordedLiteLlmCall[] = [];
  const modelsById = new Map<string, MockLiteLlmModelRecord>();
  const deletedKeyHashes: string[] = [];
  const keyAuthPhases: unknown[] = [];
  const deletedModelIds: string[] = [];
  const eulaDeniedSet = new Set(options.eulaDeniedUpstreams ?? []);
  let gatewayUnreachable = options.gatewayUnreachable ?? false;
  let modelSeq = 0;
  let keySeq = 0;

  for (const item of options.initialModels ?? [
    {
      id: 'cfg-gemini-4-hydrogen',
      modelName: 'gemini-4-hydrogen',
      upstreamModel: 'vertex_ai/gemini-4-hydrogen',
      isDbModel: false,
    },
  ]) {
    modelsById.set(item.id, {
      id: item.id,
      modelName: item.modelName,
      litellmParams: {
        model: item.upstreamModel ?? `vertex_ai/${item.modelName}`,
        ...(item.apiBase ? { api_base: item.apiBase } : {}),
      },
      modelInfo: {
        id: item.id,
        db_model: item.isDbModel ?? false,
      },
      isDbModel: item.isDbModel ?? false,
    });
  }

  const findModelByName = (name: string): MockLiteLlmModelRecord | undefined => {
    for (const rec of modelsById.values()) {
      if (rec.modelName === name) return rec;
    }
    return undefined;
  };

  const mockFetch = vi.fn(
    async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const urlStr =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(urlStr);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = normalizeHeaders(init?.headers);
      const body = parseJsonBody(init?.body);

      calls.push({ method, path: parsed.pathname, headers, body });

      if (gatewayUnreachable) {
        throw new Error('ECONNREFUSED litellm-oss.internal.test');
      }

      if (method === 'GET' && parsed.pathname === '/model/info') {
        return jsonResponse({
          data: Array.from(modelsById.values()).map((m) => ({
            model_name: m.modelName,
            litellm_params: {
              model: m.litellmParams.model,
              ...(m.litellmParams.api_base ? { api_base: m.litellmParams.api_base } : {}),
            },
            model_info: {
              ...m.modelInfo,
              id: m.id,
              db_model: m.isDbModel,
            },
          })),
        });
      }

      if (method === 'GET' && parsed.pathname === '/v1/models') {
        return jsonResponse({
          data: Array.from(modelsById.values()).map((m) => ({
            id: m.modelName,
            object: 'model',
          })),
        });
      }

      if (method === 'POST' && parsed.pathname === '/model/new') {
        const rec = (body ?? {}) as Record<string, unknown>;
        const modelName = String(rec.model_name ?? 'unnamed-model');
        const litellmParams =
          rec.litellm_params && typeof rec.litellm_params === 'object'
            ? ({ ...(rec.litellm_params as Record<string, unknown>) })
            : {};
        const modelInfo =
          rec.model_info && typeof rec.model_info === 'object'
            ? ({ ...(rec.model_info as Record<string, unknown>) })
            : {};
        modelSeq += 1;
        const id = `litellm-db-${modelSeq}`;
        modelsById.set(id, {
          id,
          modelName,
          litellmParams,
          modelInfo: { ...modelInfo, id, db_model: true },
          isDbModel: true,
        });
        return jsonResponse({
          model_name: modelName,
          model_info: { ...modelInfo, id, db_model: true },
          litellm_params: litellmParams,
        });
      }

      if (method === 'POST' && parsed.pathname === '/model/update') {
        const rec = (body ?? {}) as Record<string, unknown>;
        const info = (rec.model_info ?? {}) as Record<string, unknown>;
        const id = String(info.id ?? '');
        const existing = modelsById.get(id);
        if (!existing) {
          return jsonResponse({ error: `Model ${id} not found` }, 404);
        }
        const nextParams =
          rec.litellm_params && typeof rec.litellm_params === 'object'
            ? ({ ...(rec.litellm_params as Record<string, unknown>) })
            : existing.litellmParams;
        existing.litellmParams = nextParams;
        existing.modelInfo = { ...existing.modelInfo, ...info, id };
        if (typeof rec.model_name === 'string' && rec.model_name.trim()) {
          existing.modelName = rec.model_name.trim();
        }
        return jsonResponse({ status: 'updated', model_info: { id } });
      }

      if (method === 'POST' && parsed.pathname === '/model/delete') {
        const rec = (body ?? {}) as Record<string, unknown>;
        const id = String(rec.id ?? '');
        deletedModelIds.push(id);
        modelsById.delete(id);
        return jsonResponse({ deleted: true, id });
      }

      if (method === 'POST' && parsed.pathname === '/key/generate') {
        keySeq += 1;
        keyAuthPhases.push((body as { metadata?: { auth_phase?: unknown } } | null)?.metadata?.auth_phase);
        return jsonResponse({
          key: `sk-litellm-probe-${keySeq}`,
          token: `key-hash-probe-${keySeq}`,
          expires: new Date(Date.now() + 300_000).toISOString(),
        });
      }

      if (method === 'POST' && parsed.pathname === '/key/delete') {
        const rec = (body ?? {}) as Record<string, unknown>;
        const keys = Array.isArray(rec.keys) ? rec.keys.map(String) : [];
        deletedKeyHashes.push(...keys);
        return jsonResponse({ deleted_keys: keys });
      }

      // Multi-protocol inference endpoints
      const bodyObj = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;

      if (method === 'POST' && /^\/v1beta\/models\/([^/]+):generateContent$/.test(parsed.pathname)) {
        const match = /^\/v1beta\/models\/([^/]+):generateContent$/.exec(parsed.pathname);
        const requestedName = match ? decodeURIComponent(match[1]) : '';
        const registered = findModelByName(requestedName);
        if (options.onInference) {
          const custom = options.onInference({
            path: parsed.pathname,
            headers,
            body: bodyObj,
            registeredModel: registered,
          });
          if (custom) return custom;
        }
        const upstream = String(registered?.litellmParams.model ?? '');
        if (upstream && eulaDeniedSet.has(upstream)) {
          return jsonResponse(
            { error: { message: `Publisher Model EULA not accepted for ${upstream}` } },
            403,
          );
        }
        return jsonResponse({
          candidates: [
            {
              content: {
                parts: [
                  { thought: true, text: 'internal reasoning hidden from responseText' },
                  { text: `OK from GenAI (${requestedName})` },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 120,
            cachedContentTokenCount: 40,
            candidatesTokenCount: 25,
            thoughtsTokenCount: 15,
          },
          modelVersion: requestedName,
        });
      }

      if (method === 'POST' && parsed.pathname === '/v1/chat/completions') {
        const requestedName = String(bodyObj.model ?? '');
        const registered = findModelByName(requestedName);
        if (options.onInference) {
          const custom = options.onInference({
            path: parsed.pathname,
            headers,
            body: bodyObj,
            registeredModel: registered,
          });
          if (custom) return custom;
        }
        const upstream = String(registered?.litellmParams.model ?? '');
        if (upstream && eulaDeniedSet.has(upstream)) {
          return jsonResponse(
            { error: { message: `Publisher Model EULA not accepted for ${upstream}` } },
            403,
          );
        }
        return jsonResponse({
          id: 'chatcmpl-mock-1',
          model: requestedName,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: `OK from OpenAI (${requestedName})` },
            },
          ],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 25,
            prompt_tokens_details: { cached_tokens: 40 },
            completion_tokens_details: { reasoning_tokens: 15 },
          },
        });
      }

      if (method === 'POST' && parsed.pathname === '/v1/messages') {
        const requestedName = String(bodyObj.model ?? '');
        const registered = findModelByName(requestedName);
        if (options.onInference) {
          const custom = options.onInference({
            path: parsed.pathname,
            headers,
            body: bodyObj,
            registeredModel: registered,
          });
          if (custom) return custom;
        }
        const upstream = String(registered?.litellmParams.model ?? '');
        if (upstream && eulaDeniedSet.has(upstream)) {
          return jsonResponse(
            { error: { message: `Publisher Model EULA not accepted for ${upstream}` } },
            403,
          );
        }
        return jsonResponse({
          id: 'msg-mock-1',
          model: requestedName,
          content: [
            { type: 'thinking', thinking: 'internal thinking block hidden from responseText' },
            { type: 'text', text: `OK from Anthropic (${requestedName})` },
          ],
          usage: {
            input_tokens: 120,
            cache_read_input_tokens: 40,
            output_tokens: 25,
            thinking_tokens: 15,
          },
        });
      }

      return jsonResponse({ error: `Unhandled LiteLLM mock route: ${method} ${urlStr}` }, 404);
    },
  );

  const clientConfig = loadConfig({
    nodeEnv: 'test',
    litellmInternalUrl: LITELLM_TEST_URL,
    litellmMasterKey: LITELLM_TEST_MASTER_KEY,
    litellmIamAudience: '',
  });
  const client = new LiteLlmClient(clientConfig, {
    fetchImpl: mockFetch as unknown as FetchImpl,
  });

  return {
    client,
    calls,
    modelsById,
    deletedKeyHashes,
    keyAuthPhases,
    deletedModelIds,
    setGatewayUnreachable: (unreachable: boolean) => {
      gatewayUnreachable = unreachable;
    },
  };
}

interface MockExternalFetchOptions {
  adcToken?: string | null;
  validOpenAiKeys?: string[];
  openAiModels?: string[];
  validAnthropicKeys?: string[];
  anthropicModels?: string[];
  existingSecretRefs?: string[];
  vertexPublisherModels?: Record<
    string,
    Array<{
      name: string;
      displayName: string;
      supportedActions?: Record<string, unknown>;
      launchStage?: string;
    }>
  >;
  vertexDedicatedEndpoints?: Array<{
    name: string;
    displayName: string;
    deployedModels: Array<{ id: string }>;
  }>;
}

function createMockExternalFetch(options: MockExternalFetchOptions = {}): {
  fetchImpl: FetchImpl;
  calls: Array<{ method: string; url: string; headers: Record<string, string> }>;
} {
  const calls: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
  const validOpenAi = new Set(options.validOpenAiKeys ?? []);
  const validAnthropic = new Set(options.validAnthropicKeys ?? []);
  const existingSecrets = new Set(options.existingSecretRefs ?? []);
  const adcToken = options.adcToken === undefined ? 'mock-gcp-adc-access-token' : options.adcToken;

  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const urlStr =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = normalizeHeaders(init?.headers);
    calls.push({ method, url: urlStr, headers });
    const parsed = new URL(urlStr);

    // 1. GCE Metadata ADC OAuth2 token
    if (
      parsed.hostname === 'metadata.google.internal' &&
      parsed.pathname === '/computeMetadata/v1/instance/service-accounts/default/token'
    ) {
      if (!adcToken) {
        return jsonResponse({ error: 'metadata disabled' }, 503);
      }
      return jsonResponse({ access_token: adcToken, expires_in: 3600, token_type: 'Bearer' });
    }

    // 2. GCP Secret Manager metadata verification
    if (parsed.hostname === 'secretmanager.googleapis.com' && parsed.pathname.startsWith('/v1/')) {
      const resourcePath = parsed.pathname.slice('/v1/'.length);
      if (existingSecrets.has(resourcePath)) {
        return jsonResponse({ name: resourcePath, replication: { automatic: {} } });
      }
      return jsonResponse({ error: { message: `Secret ${resourcePath} not found` } }, 404);
    }

    // 3. Vertex AI Model Garden publisher models discovery (single-wildcard publishers/*/models + legacy per-publisher)
    if (
      parsed.hostname.endsWith('aiplatform.googleapis.com') &&
      /^\/v1beta1\/publishers\/([^/]+)\/models$/.test(parsed.pathname)
    ) {
      const match = /^\/v1beta1\/publishers\/([^/]+)\/models$/.exec(parsed.pathname);
      const publisher = match ? decodeURIComponent(match[1]) : '';
      if (publisher === '*') {
        const allModels = Object.values(options.vertexPublisherModels ?? {}).flat();
        return jsonResponse({ publisherModels: allModels });
      }
      const publisherModels = options.vertexPublisherModels?.[publisher];
      if (!publisherModels) {
        return jsonResponse({ publisherModels: [] });
      }
      return jsonResponse({ publisherModels });
    }

    // 3b. GCP Service Usage batch enabled services check
    if (
      parsed.hostname === 'serviceusage.googleapis.com' &&
      /^\/v1\/projects\/[^/]+\/services$/.test(parsed.pathname)
    ) {
      return jsonResponse({ services: [] });
    }

    // 4. Vertex AI Dedicated Endpoints discovery
    if (
      parsed.hostname.endsWith('aiplatform.googleapis.com') &&
      /^\/v1beta1\/projects\/[^/]+\/locations\/[^/]+\/endpoints$/.test(parsed.pathname)
    ) {
      return jsonResponse({ endpoints: options.vertexDedicatedEndpoints ?? [] });
    }

    // 5. OpenAI models list probe
    if (parsed.hostname === 'api.openai.com' && parsed.pathname === '/v1/models') {
      const auth = headers.authorization ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!validOpenAi.has(token)) {
        return jsonResponse(
          { error: { message: `Incorrect API key provided: ${token}` } },
          401,
        );
      }
      const list = options.openAiModels ?? ['gpt-5.2', 'o4-mini'];
      return jsonResponse({ data: list.map((id) => ({ id, object: 'model' })) });
    }

    // 6. Anthropic models list probe
    if (parsed.hostname === 'api.anthropic.com' && parsed.pathname === '/v1/models') {
      const apiKey = headers['x-api-key'] ?? '';
      if (!validAnthropic.has(apiKey)) {
        return jsonResponse(
          { error: { type: 'authentication_error', message: `Invalid x-api-key: ${apiKey}` } },
          401,
        );
      }
      const list = options.anthropicModels ?? ['claude-sonnet-4-5', 'claude-opus-4-5'];
      return jsonResponse({ data: list.map((id) => ({ id, display_name: id })) });
    }

    return jsonResponse({ error: `Unhandled external mock URL: ${method} ${urlStr}` }, 404);
  });

  return { fetchImpl: fn as unknown as FetchImpl, calls };
}

describe('Phase 4B: Model Onboarding, Pre-Flight Gate & Provider Credential Vault', () => {
  const envBackup = new Map<string, string | undefined>();
  const tempDirs: string[] = [];

  beforeEach(() => {
    for (const k of TEMP_ENV_KEYS) {
      envBackup.set(k, process.env[k]);
      delete process.env[k];
    }
  });

  afterEach(() => {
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

  function makeTempDb(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return path.join(dir, 'test.sqlite');
  }

  // =========================================================================
  // 1. Platform Onboarding Readiness (`GET /api/v1/models/onboarding-readiness`)
  // =========================================================================

  describe('1. Platform Onboarding Readiness (GET /api/v1/models/onboarding-readiness)', () => {
    it('reports all 5 structured prerequisite checks across completed, degraded, and blocked states', async () => {
      process.env.GCP_PROJECT_ID = TEST_GCP_PROJECT;
      process.env.GCP_REGION = 'us-central1';

      const dbPath = makeTempDb('agy-readiness-remote-');
      const mockRedis = createMockRedis();
      const mockLiteLlm = createMockLiteLlmHarness({
        initialModels: [
          { id: 'cfg-h2', modelName: 'gemini-4-hydrogen', isDbModel: false },
          { id: 'db-llama', modelName: 'llama-4-maverick-maas', isDbModel: true },
        ],
      });
      const extMock = createMockExternalFetch({ adcToken: 'mock-adc-token' });

      const { app } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: LITELLM_TEST_URL,
          litellmMasterKey: LITELLM_TEST_MASTER_KEY,
          sqlitePath: dbPath,
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          seedMode: 'demo',
        },
        {
          litellmClient: mockLiteLlm.client,
          redisClient: mockRedis.redis,
          oidcFetchImpl: extMock.fetchImpl,
        },
      );

      try {
        // Healthy remote stack -> overallStatus: 'completed', readyToOnboard: true
        const healthyRes = await app.inject({
          method: 'GET',
          url: '/api/v1/models/onboarding-readiness',
          headers: ORG_ADMIN_HEADERS,
        });
        expect(healthyRes.statusCode).toBe(200);
        const healthy = ModelOnboardingReadinessResponseSchema.parse(
          healthyRes.json(),
        ) as ModelOnboardingReadinessResponse;

        expect(healthy.overallStatus).toBe('completed');
        expect(healthy.readyToOnboard).toBe(true);
        expect(healthy.gatewayStoreModelInDb).toBe(true);
        expect(healthy.defaultGcpProjectId).toBe(TEST_GCP_PROJECT);
        expect(healthy.defaultGcpRegion).toBe('us-central1');

        const checkIds = healthy.checks.map((c) => c.id);
        expect(checkIds).toEqual([
          'gateway_router',
          'redis_policy_sync',
          'vertex_ai_adc',
          'model_armor_guardrail',
          'credential_vault',
        ]);
        for (const check of healthy.checks) {
          expect(check.status).toBe('pass');
        }

        // Gateway unreachable -> critical failure -> overallStatus: 'blocked', readyToOnboard: false
        mockLiteLlm.setGatewayUnreachable(true);
        const gatewayDownRes = await app.inject({
          method: 'GET',
          url: '/api/v1/models/onboarding-readiness',
          headers: ORG_ADMIN_HEADERS,
        });
        expect(gatewayDownRes.statusCode).toBe(200);
        const gatewayDown = gatewayDownRes.json() as ModelOnboardingReadinessResponse;
        expect(gatewayDown.overallStatus).toBe('blocked');
        expect(gatewayDown.readyToOnboard).toBe(false);
        expect(gatewayDown.checks.find((c) => c.id === 'gateway_router')?.status).toBe('fail');
        mockLiteLlm.setGatewayUnreachable(false);

        // Redis ping fails -> critical failure -> overallStatus: 'blocked', readyToOnboard: false
        mockRedis.setFailPing(true);
        const redisDownRes = await app.inject({
          method: 'GET',
          url: '/api/v1/models/onboarding-readiness',
          headers: ORG_ADMIN_HEADERS,
        });
        expect(redisDownRes.statusCode).toBe(200);
        const redisDown = redisDownRes.json() as ModelOnboardingReadinessResponse;
        expect(redisDown.overallStatus).toBe('blocked');
        expect(redisDown.readyToOnboard).toBe(false);
        expect(redisDown.checks.find((c) => c.id === 'redis_policy_sync')?.status).toBe('fail');
      } finally {
        await app.close();
      }

      // Local dev mode (no remote gateway, no GCP_PROJECT_ID) -> overallStatus: 'degraded', readyToOnboard: true
      delete process.env.GCP_PROJECT_ID;
      const localDb = makeTempDb('agy-readiness-local-');
      const { app: localApp } = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        sqlitePath: localDb,
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'demo',
      });
      try {
        const localRes = await localApp.inject({
          method: 'GET',
          url: '/api/v1/models/onboarding-readiness',
          headers: ORG_ADMIN_HEADERS,
        });
        expect(localRes.statusCode).toBe(200);
        const localBody = localRes.json() as ModelOnboardingReadinessResponse;
        expect(localBody.overallStatus).toBe('degraded');
        expect(localBody.readyToOnboard).toBe(true);
        expect(localBody.checks.find((c) => c.id === 'gateway_router')?.status).toBe('warn');
        expect(localBody.checks.find((c) => c.id === 'redis_policy_sync')?.status).toBe('pass');
      } finally {
        await localApp.close();
      }
    });

    it('allows org_admin and bu_admin while blocking developer with HTTP 403', async () => {
      const dbPath = makeTempDb('agy-readiness-rbac-');
      const { app } = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        sqlitePath: dbPath,
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'demo',
      });

      try {
        const orgRes = await app.inject({
          method: 'GET',
          url: '/api/v1/models/onboarding-readiness',
          headers: ORG_ADMIN_HEADERS,
        });
        expect(orgRes.statusCode).toBe(200);

        const buRes = await app.inject({
          method: 'GET',
          url: '/api/v1/models/onboarding-readiness',
          headers: BU_ADMIN_HEADERS,
        });
        expect(buRes.statusCode).toBe(200);

        const devRes = await app.inject({
          method: 'GET',
          url: '/api/v1/models/onboarding-readiness',
          headers: DEVELOPER_HEADERS,
        });
        expect(devRes.statusCode).toBe(403);
        expect((devRes.json() as { code: string }).code).toBe('FORBIDDEN_ROLE');
      } finally {
        await app.close();
      }
    });
  });

  // =========================================================================
  // 2. Provider Credential Vault Security & Lifecycle (`/api/v1/model-credentials*`)
  // =========================================================================

  describe('2. Provider Credential Vault Security & Lifecycle (/api/v1/model-credentials*)', () => {
    it('validates gcp_secret_manager refs (agy-ext-*) and rejects cross-project, platform secrets, and env interpolation', async () => {
      process.env.GCP_PROJECT_ID = TEST_GCP_PROJECT;
      const dbPath = makeTempDb('agy-cred-sm-');
      const { app } = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        sqlitePath: dbPath,
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'demo',
      });

      try {
        // Valid agy-ext-* ref inside deployment project (canonicalizes /versions/latest)
        const okRes = await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            credentialId: 'cred-sm-openai',
            name: 'OpenAI Prod Secret Manager',
            provider: 'openai',
            storageMode: 'gcp_secret_manager',
            secretManagerRef: `projects/${TEST_GCP_PROJECT}/secrets/agy-ext-openai-prod`,
          },
        });
        expect(okRes.statusCode).toBe(201);
        const created = ProviderCredentialSchema.parse(okRes.json()) as ProviderCredential;
        expect(created.storageMode).toBe('gcp_secret_manager');
        expect(created.secretManagerRef).toBe(
          `projects/${TEST_GCP_PROJECT}/secrets/agy-ext-openai-prod/versions/latest`,
        );
        expect(created.maskedKeyPreview).toBeNull();
        expect(created.keyFingerprintSha256).toBeNull();

        // Reject cross-project Secret Manager reference
        const crossProjRes = await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            name: 'Cross-Project Secret',
            provider: 'openai',
            storageMode: 'gcp_secret_manager',
            secretManagerRef: 'projects/foreign-gcp-project/secrets/agy-ext-openai-prod/versions/latest',
          },
        });
        expect(crossProjRes.statusCode).toBe(400);
        expect((crossProjRes.json() as { code: string }).code).toBe('INVALID_SECRET_MANAGER_REF');

        // Reject platform secret (missing agy-ext- prefix)
        const platformSecretRes = await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            name: 'Platform Master Key Theft Attempt',
            provider: 'openai',
            storageMode: 'gcp_secret_manager',
            secretManagerRef: `projects/${TEST_GCP_PROJECT}/secrets/agy-litellm-master-key/versions/latest`,
          },
        });
        expect(platformSecretRes.statusCode).toBe(400);
        expect((platformSecretRes.json() as { code: string }).code).toBe(
          'INVALID_SECRET_MANAGER_REF',
        );

        // Reject env interpolation (os.environ/OPENAI_API_KEY and ${OPENAI_API_KEY})
        const envInterpRes = await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            name: 'Env Interpolation Attempt',
            provider: 'openai',
            storageMode: 'gcp_secret_manager',
            secretManagerRef: 'os.environ/OPENAI_API_KEY',
          },
        });
        expect(envInterpRes.statusCode).toBe(400);

        const directInterp = validateExternalSecretManagerRef(
          'os.environ/OPENAI_API_KEY',
          TEST_GCP_PROJECT,
        );
        expect(directInterp.ok).toBe(false);
        expect(
          validateExternalSecretManagerRef('${OPENAI_API_KEY}', TEST_GCP_PROJECT).ok,
        ).toBe(false);
      } finally {
        await app.close();
      }
    });

    it('stores only masked preview & SHA-256 fingerprint for litellm_encrypted_vault and NEVER leaks raw key in credentials, admin logs, or export-config', async () => {
      const rawSecretKey = 'sk-proj-UltraSecretOpenAiKey9876543210wxyz';
      const secretCore = 'UltraSecretOpenAiKey9876543210';
      const expectedFingerprint = crypto.createHash('sha256').update(rawSecretKey).digest('hex');

      const dbPath = makeTempDb('agy-cred-masking-');
      const { app } = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        sqlitePath: dbPath,
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'demo',
      });

      try {
        const createRes = await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            credentialId: 'cred-vault-openai',
            name: 'OpenAI Managed Vault Key',
            provider: 'openai',
            storageMode: 'litellm_encrypted_vault',
            apiKey: rawSecretKey,
            apiBase: 'https://api.openai.com/v1',
          },
        });
        expect(createRes.statusCode).toBe(201);
        const created = ProviderCredentialSchema.parse(createRes.json()) as ProviderCredential;
        expect(created.maskedKeyPreview).toBe('sk-proj-...wxyz');
        expect(created.maskedKeyPreview?.startsWith('sk-p')).toBe(true);
        expect(created.keyFingerprintSha256).toBe(expectedFingerprint);
        expect(createRes.body).not.toContain(rawSecretKey);
        expect(createRes.body).not.toContain(secretCore);

        // 1. GET /api/v1/model-credentials never returns raw key
        const listRes = await app.inject({
          method: 'GET',
          url: '/api/v1/model-credentials',
          headers: ORG_ADMIN_HEADERS,
        });
        expect(listRes.statusCode).toBe(200);
        const listBody = listRes.json() as {
          credentials: ProviderCredential[];
          allowManagedVaultApiKeys: boolean;
        };
        const found = listBody.credentials.find((c) => c.credentialId === 'cred-vault-openai');
        expect(found?.maskedKeyPreview).toBe('sk-proj-...wxyz');
        expect(found?.keyFingerprintSha256).toBe(expectedFingerprint);
        expect(listRes.body).not.toContain(rawSecretKey);
        expect(listRes.body).not.toContain(secretCore);

        // 2. GET /api/v1/logs/admin never logs raw key
        const auditRes = await app.inject({
          method: 'GET',
          url: '/api/v1/logs/admin?limit=50',
          headers: ORG_ADMIN_HEADERS,
        });
        expect(auditRes.statusCode).toBe(200);
        const auditBody = auditRes.json() as { events: AdminAuditEvent[]; total: number };
        expect(auditBody.events.some((e) => e.action === 'model_credential.create')).toBe(true);
        expect(auditRes.body).not.toContain(rawSecretKey);
        expect(auditRes.body).not.toContain(secretCore);

        // 3. GET /api/v1/ops/export-config never exports raw key or secrets
        const exportRes = await app.inject({
          method: 'GET',
          url: '/api/v1/ops/export-config',
          headers: ORG_ADMIN_HEADERS,
        });
        expect(exportRes.statusCode).toBe(200);
        const exported = exportRes.json() as TenantConfigExport;
        expect(exported.schemaVersion).toBe('1.0');
        expect(exportRes.body).not.toContain(rawSecretKey);
        expect(exportRes.body).not.toContain(secretCore);
      } finally {
        await app.close();
      }
    });

    it('blocks managed vault creation (403 MANAGED_VAULT_DISABLED) when allowManagedVaultApiKeys=false while still allowing gcp_secret_manager', async () => {
      process.env.GCP_PROJECT_ID = TEST_GCP_PROJECT;
      const dbPath = makeTempDb('agy-cred-policy-');
      const { app } = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        sqlitePath: dbPath,
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'demo',
      });

      try {
        const updateRes = await app.inject({
          method: 'PUT',
          url: '/api/v1/ops/settings',
          headers: ORG_ADMIN_HEADERS,
          payload: { allowManagedVaultApiKeys: false },
        });
        expect(updateRes.statusCode).toBe(200);
        expect((updateRes.json() as { allowManagedVaultApiKeys?: boolean }).allowManagedVaultApiKeys).toBe(
          false,
        );

        // Creating managed vault credential must be blocked with 403 MANAGED_VAULT_DISABLED
        const vaultBlocked = await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            name: 'Blocked Managed Vault Key',
            provider: 'openai',
            storageMode: 'litellm_encrypted_vault',
            apiKey: 'sk-proj-BlockedByPolicy1234567890abcd',
          },
        });
        expect(vaultBlocked.statusCode).toBe(403);
        expect((vaultBlocked.json() as { code: string }).code).toBe('MANAGED_VAULT_DISABLED');

        // Testing managed vault credential must also be blocked with 403 MANAGED_VAULT_DISABLED
        const testBlocked = await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials/test',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            provider: 'openai',
            storageMode: 'litellm_encrypted_vault',
            apiKey: 'sk-proj-BlockedByPolicy1234567890abcd',
          },
        });
        expect(testBlocked.statusCode).toBe(403);
        expect((testBlocked.json() as { code: string }).code).toBe('MANAGED_VAULT_DISABLED');

        // GCP Secret Manager credential creation must still succeed (201)
        const smAllowed = await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            credentialId: 'cred-sm-allowed-strict',
            name: 'Anthropic Secret Manager (Strict Policy)',
            provider: 'anthropic',
            storageMode: 'gcp_secret_manager',
            secretManagerRef: `projects/${TEST_GCP_PROJECT}/secrets/agy-ext-anthropic-prod/versions/latest`,
          },
        });
        expect(smAllowed.statusCode).toBe(201);
        expect((smAllowed.json() as ProviderCredential).storageMode).toBe('gcp_secret_manager');
      } finally {
        await app.close();
      }
    });

    it('rejects private/metadata apiBase URLs via SSRF guard and executes deterministic live credential tests (200 vs 401)', async () => {
      const validOpenAiKey = 'sk-proj-ValidLiveProbeKey1234567890abcd';
      const invalidOpenAiKey = 'sk-proj-InvalidProbeKey9999999999zzzz';

      const dbPath = makeTempDb('agy-cred-ssrf-test-');
      const extMock = createMockExternalFetch({
        validOpenAiKeys: [validOpenAiKey],
        openAiModels: ['gpt-5.2', 'o4-mini', 'gpt-5-nano'],
      });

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
        { oidcFetchImpl: extMock.fetchImpl },
      );

      try {
        // SSRF guard rejects cloud metadata & private RFC1918 apiBase
        for (const unsafeBase of [
          'http://169.254.169.254',
          'https://169.254.169.254/latest/meta-data',
          'https://metadata.google.internal',
          'https://10.0.0.42/v1',
        ]) {
          expect(assertSafeModelApiBase(unsafeBase).ok).toBe(false);

          const createSsrfRes = await app.inject({
            method: 'POST',
            url: '/api/v1/model-credentials',
            headers: ORG_ADMIN_HEADERS,
            payload: {
              name: 'SSRF Metadata Probe',
              provider: 'openai',
              storageMode: 'litellm_encrypted_vault',
              apiKey: validOpenAiKey,
              apiBase: unsafeBase,
            },
          });
          expect(createSsrfRes.statusCode).toBe(400);

          const testSsrfRes = await app.inject({
            method: 'POST',
            url: '/api/v1/model-credentials/test',
            headers: ORG_ADMIN_HEADERS,
            payload: {
              provider: 'openai',
              storageMode: 'litellm_encrypted_vault',
              apiKey: validOpenAiKey,
              apiBase: unsafeBase,
            },
          });
          expect(testSsrfRes.statusCode).toBe(400);
        }

        // Valid live credential test (HTTP 200) -> ok: true + discoveredUpstreamModels
        const passRes = await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials/test',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            provider: 'openai',
            storageMode: 'litellm_encrypted_vault',
            apiKey: validOpenAiKey,
            apiBase: 'https://api.openai.com/v1',
          },
        });
        expect(passRes.statusCode).toBe(200);
        const passBody = ProviderCredentialTestResponseSchema.parse(
          passRes.json(),
        ) as ProviderCredentialTestResponse;
        expect(passBody.ok).toBe(true);
        expect(passBody.discoveredUpstreamModels).toEqual(['gpt-5.2', 'o4-mini', 'gpt-5-nano']);
        expect(passBody.maskedKeyPreview).toBe('sk-proj-...abcd');
        expect(passRes.body).not.toContain(validOpenAiKey);

        // Invalid live credential test (HTTP 401) -> ok: false + clean redacted error
        const failRes = await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials/test',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            provider: 'openai',
            storageMode: 'litellm_encrypted_vault',
            apiKey: invalidOpenAiKey,
            apiBase: 'https://api.openai.com/v1',
          },
        });
        expect(failRes.statusCode).toBe(200);
        const failBody = ProviderCredentialTestResponseSchema.parse(
          failRes.json(),
        ) as ProviderCredentialTestResponse;
        expect(failBody.ok).toBe(false);
        expect(failBody.message).toMatch(/401/);
        expect(failBody.remediation).toBeTruthy();
        expect(failRes.body).not.toContain(invalidOpenAiKey);
      } finally {
        await app.close();
      }
    });

    it('enforces zero-downtime rotation (rejects invalid 401 key without mutating models; updates LiteLLM on valid key) and 409 CREDENTIAL_IN_USE delete guard', async () => {
      process.env.GCP_PROJECT_ID = TEST_GCP_PROJECT;
      const initialKey = 'sk-proj-InitialProdOpenAiKey11111111aaaa';
      const invalidReplacementKey = 'sk-proj-InvalidRotationKey22222222bbbb';
      const validReplacementKey = 'sk-proj-RotatedProdOpenAiKey33333333cccc';

      const dbPath = makeTempDb('agy-cred-rotate-delete-');
      const mockRedis = createMockRedis();
      const mockLiteLlm = createMockLiteLlmHarness();
      const extMock = createMockExternalFetch({
        validOpenAiKeys: [initialKey, validReplacementKey],
        openAiModels: ['gpt-5.2-external'],
      });

      const { app, services } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: LITELLM_TEST_URL,
          litellmMasterKey: LITELLM_TEST_MASTER_KEY,
          sqlitePath: dbPath,
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          seedMode: 'demo',
        },
        {
          litellmClient: mockLiteLlm.client,
          redisClient: mockRedis.redis,
          oidcFetchImpl: extMock.fetchImpl,
        },
      );

      try {
        // 1. Create verified managed vault credential
        const credRes = await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            credentialId: 'cred-openai-rotate',
            name: 'OpenAI Production Key',
            provider: 'openai',
            storageMode: 'litellm_encrypted_vault',
            apiKey: initialKey,
            apiBase: 'https://api.openai.com/v1',
            verifyLive: true,
          },
        });
        expect(credRes.statusCode).toBe(201);
        const createdCred = credRes.json() as ProviderCredential;
        expect(createdCred.status).toBe('verified');
        expect(createdCred.maskedKeyPreview).toBe('sk-proj-...aaaa');

        // 2. Pre-flight verify & publish an external model bound to this credential
        const candidateSpec = {
          modelId: 'ext-openai-rotate',
          displayName: 'External OpenAI Rotate Target',
          provider: 'openai' as const,
          tier: 'pro' as const,
          deploymentBackend: 'external_provider_key' as const,
          wireProtocol: 'openai' as const,
          upstreamModelId: 'openai/gpt-5.2-external',
          apiBase: 'https://api.openai.com/v1',
          credentialId: 'cred-openai-rotate',
          inlineApiKey: initialKey,
          inputUsdPer1m: 2.5,
          outputUsdPer1m: 10.0,
          complianceAcknowledged: true,
        };

        const preflightRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models/test-candidate',
          headers: ORG_ADMIN_HEADERS,
          payload: candidateSpec,
        });
        expect(preflightRes.statusCode).toBe(200);
        const preflight = preflightRes.json() as ModelCandidateTestResponse;
        expect(preflight.preFlightStatus).toBe('completed');
        expect(preflight.canPublish).toBe(true);
        expect(preflight.verificationToken).toBeTruthy();

        const publishRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            ...candidateSpec,
            enabled: true,
            lifecycleStatus: 'active',
            enforcePreFlightCheck: true,
            verificationToken: preflight.verificationToken,
          },
        });
        expect(publishRes.statusCode).toBe(201);
        const publishedModel = publishRes.json() as ModelCatalogEntry;
        expect(publishedModel.litellmModelId).toBeTruthy();
        expect(publishedModel.credentialId).toBe('cred-openai-rotate');
        expect(publishRes.body).not.toContain(initialKey);

        // 3. Rotation with INVALID replacement key -> 400 CREDENTIAL_TEST_FAILED, zero /model/update calls, zero DB mutation
        const badRotateRes = await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials/cred-openai-rotate/rotate',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            apiKey: invalidReplacementKey,
            reason: 'Quarterly security rotation',
          },
        });
        expect(badRotateRes.statusCode).toBe(400);
        expect((badRotateRes.json() as { code: string }).code).toBe('CREDENTIAL_TEST_FAILED');
        expect(badRotateRes.body).not.toContain(invalidReplacementKey);

        const updateCallsBeforeGoodRotate = mockLiteLlm.calls.filter(
          (c) => c.method === 'POST' && c.path === '/model/update',
        );
        expect(updateCallsBeforeGoodRotate).toHaveLength(0);

        const unchangedCred = await services.repo.getProviderCredential('cred-openai-rotate');
        expect(unchangedCred?.maskedKeyPreview).toBe('sk-proj-...aaaa');
        expect(unchangedCred?.rotatedAt).toBeNull();

        // 4. Rotation with VALID replacement key -> 200, calls LiteLLM POST /model/update for bound model, updates fingerprint
        const goodRotateRes = await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials/cred-openai-rotate/rotate',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            apiKey: validReplacementKey,
            reason: 'Quarterly security rotation',
          },
        });
        expect(goodRotateRes.statusCode).toBe(200);
        const rotateBody = goodRotateRes.json() as ProviderCredential & {
          updatedGatewayModels: number;
          boundModelIds: string[];
        };
        expect(rotateBody.updatedGatewayModels).toBe(1);
        expect(rotateBody.boundModelIds).toEqual(['ext-openai-rotate']);
        expect(rotateBody.maskedKeyPreview).toBe('sk-proj-...cccc');
        expect(rotateBody.keyFingerprintSha256).toBe(
          crypto.createHash('sha256').update(validReplacementKey).digest('hex'),
        );
        expect(rotateBody.rotatedAt).toBeTruthy();
        expect(goodRotateRes.body).not.toContain(validReplacementKey);

        const updateCallsAfter = mockLiteLlm.calls.filter(
          (c) => c.method === 'POST' && c.path === '/model/update',
        );
        expect(updateCallsAfter).toHaveLength(1);
        const updatePayload = updateCallsAfter[0].body as {
          model_name: string;
          litellm_params: Record<string, unknown>;
          model_info: Record<string, unknown>;
        };
        expect(updatePayload.model_name).toBe('ext-openai-rotate');
        expect(updatePayload.model_info.id).toBe(publishedModel.litellmModelId);
        expect(updatePayload.litellm_params.api_key).toBe(validReplacementKey);

        // 5. DELETE credential while bound to ext-openai-rotate -> 409 CREDENTIAL_IN_USE
        const delBlockedRes = await app.inject({
          method: 'DELETE',
          url: '/api/v1/model-credentials/cred-openai-rotate',
          headers: ORG_ADMIN_HEADERS,
        });
        expect(delBlockedRes.statusCode).toBe(409);
        const delBlockedBody = delBlockedRes.json() as { code: string; boundModelIds: string[] };
        expect(delBlockedBody.code).toBe('CREDENTIAL_IN_USE');
        expect(delBlockedBody.boundModelIds).toEqual(['ext-openai-rotate']);

        // 6. Delete bound model first, then deleting credential succeeds (200)
        const delModelRes = await app.inject({
          method: 'DELETE',
          url: '/api/v1/models/ext-openai-rotate',
          headers: ORG_ADMIN_HEADERS,
        });
        expect(delModelRes.statusCode).toBe(200);
        expect(mockLiteLlm.deletedModelIds).toContain(publishedModel.litellmModelId);

        const delCredRes = await app.inject({
          method: 'DELETE',
          url: '/api/v1/model-credentials/cred-openai-rotate',
          headers: ORG_ADMIN_HEADERS,
        });
        expect(delCredRes.statusCode).toBe(200);
        expect(delCredRes.json()).toEqual({
          deleted: true,
          credentialId: 'cred-openai-rotate',
        });
      } finally {
        await app.close();
      }
    });

    it('enforces strict org_admin-only RBAC across all /api/v1/model-credentials* endpoints (bu_admin & developer receive 403)', async () => {
      process.env.GCP_PROJECT_ID = TEST_GCP_PROJECT;
      const dbPath = makeTempDb('agy-cred-rbac-');
      const { app } = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        sqlitePath: dbPath,
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'demo',
      });

      try {
        // Seed one credential as org_admin so /:id endpoints exist
        const createRes = await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            credentialId: 'cred-rbac-target',
            name: 'RBAC Target Credential',
            provider: 'openai',
            storageMode: 'gcp_secret_manager',
            secretManagerRef: `projects/${TEST_GCP_PROJECT}/secrets/agy-ext-rbac-target/versions/latest`,
          },
        });
        expect(createRes.statusCode).toBe(201);

        const requests: Array<{
          method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
          url: string;
          payload?: Record<string, unknown>;
        }> = [
          { method: 'GET', url: '/api/v1/model-credentials' },
          {
            method: 'POST',
            url: '/api/v1/model-credentials',
            payload: {
              name: 'Unauthorized Create',
              provider: 'openai',
              storageMode: 'gcp_secret_manager',
              secretManagerRef: `projects/${TEST_GCP_PROJECT}/secrets/agy-ext-unauth/versions/latest`,
            },
          },
          {
            method: 'POST',
            url: '/api/v1/model-credentials/test',
            payload: { credentialId: 'cred-rbac-target' },
          },
          {
            method: 'PATCH',
            url: '/api/v1/model-credentials/cred-rbac-target',
            payload: { name: 'Renamed by non-admin' },
          },
          {
            method: 'POST',
            url: '/api/v1/model-credentials/cred-rbac-target/rotate',
            payload: {
              secretManagerRef: `projects/${TEST_GCP_PROJECT}/secrets/agy-ext-rbac-target/versions/2`,
            },
          },
          { method: 'DELETE', url: '/api/v1/model-credentials/cred-rbac-target' },
        ];

        for (const roleHeaders of [BU_ADMIN_HEADERS, DEVELOPER_HEADERS]) {
          for (const spec of requests) {
            const res = await app.inject({
              method: spec.method,
              url: spec.url,
              headers: roleHeaders,
              ...(spec.payload ? { payload: spec.payload } : {}),
            });
            expect(res.statusCode).toBe(403);
            expect((res.json() as { code: string }).code).toBe('FORBIDDEN_ROLE');
          }
        }
      } finally {
        await app.close();
      }
    });
  });

  // =========================================================================
  // 3. Mandatory Pre-Flight Completion Gate & Dynamic LiteLLM Registration
  // =========================================================================

  describe('3. Mandatory Pre-Flight Completion Gate & Dynamic LiteLLM Registration', () => {
    it('returns HTTP 412 PREFLIGHT_CHECK_INCOMPLETE when enforcePreFlightCheck=true and verificationToken is missing', async () => {
      const dbPath = makeTempDb('agy-preflight-gate-412-');
      const { app, services } = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        sqlitePath: dbPath,
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'demo',
      });

      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/models',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            modelId: 'unverified-llama-4',
            displayName: 'Unverified Llama 4',
            provider: 'meta',
            tier: 'flash',
            enabled: true,
            lifecycleStatus: 'active',
            deploymentBackend: 'vertex_model_garden_maas',
            wireProtocol: 'openai',
            upstreamModelId: 'vertex_ai/meta/llama-4-maverick-17b-128e-instruct-maas',
            inputUsdPer1m: 0.35,
            outputUsdPer1m: 1.15,
            enforcePreFlightCheck: true,
          },
        });
        expect(res.statusCode).toBe(412);
        expect((res.json() as { code: string }).code).toBe('PREFLIGHT_CHECK_INCOMPLETE');
        expect(await services.repo.getModel('unverified-llama-4')).toBeNull();
      } finally {
        await app.close();
      }
    });

    it('returns preFlightStatus=failed, canPublish=false, verificationToken=null on SSRF, 401 invalid key, and 403 Vertex EULA failure with ZERO DB writes', async () => {
      process.env.GCP_PROJECT_ID = TEST_GCP_PROJECT;
      const dbPath = makeTempDb('agy-preflight-failures-');
      const mockRedis = createMockRedis();
      const mockLiteLlm = createMockLiteLlmHarness({
        eulaDeniedUpstreams: ['vertex_ai/claude-eula-pending'],
      });
      const extMock = createMockExternalFetch({
        adcToken: 'mock-adc-token',
        validOpenAiKeys: ['sk-proj-OnlyValidKey0000000000000000'],
      });

      const { app, services } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: LITELLM_TEST_URL,
          litellmMasterKey: LITELLM_TEST_MASTER_KEY,
          sqlitePath: dbPath,
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          seedMode: 'demo',
        },
        {
          litellmClient: mockLiteLlm.client,
          redisClient: mockRedis.redis,
          oidcFetchImpl: extMock.fetchImpl,
        },
      );

      try {
        const modelsCountBefore = (await services.repo.listModels()).length;

        // Failure A1: Direct SSRF apiBase on HTTP endpoint rejected by Zod (400) with zero DB writes
        const ssrfHttpRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models/test-candidate',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            modelId: 'cand-ssrf-direct',
            provider: 'openai',
            deploymentBackend: 'external_provider_key',
            apiBase: 'http://169.254.169.254',
            inlineApiKey: 'sk-proj-OnlyValidKey0000000000000000',
          },
        });
        expect(ssrfHttpRes.statusCode).toBe(400);

        // Failure A2: SSRF apiBase evaluated inside runModelCandidateLiveTest (and via bound credential) -> preFlightStatus='failed', canPublish=false, verificationToken=null
        await services.repo.createProviderCredential({
          credentialId: 'cred-unsafe-ssrf-base',
          name: 'Legacy Unsafe Base',
          provider: 'openai',
          storageMode: 'litellm_encrypted_vault',
          maskedKeyPreview: 'sk-proj-...0000',
          keyFingerprintSha256: 'deadbeef',
          apiBase: 'http://169.254.169.254',
          status: 'verified',
        });
        const ssrfBoundRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models/test-candidate',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            modelId: 'cand-ssrf-bound',
            provider: 'openai',
            deploymentBackend: 'external_provider_key',
            credentialId: 'cred-unsafe-ssrf-base',
            inlineApiKey: 'sk-proj-OnlyValidKey0000000000000000',
          },
        });
        expect(ssrfBoundRes.statusCode).toBe(200);
        const ssrfBound = ModelCandidateTestResponseSchema.parse(
          ssrfBoundRes.json(),
        ) as ModelCandidateTestResponse;
        expect(ssrfBound.preFlightStatus).toBe('failed');
        expect(ssrfBound.canPublish).toBe(false);
        expect(ssrfBound.verificationToken).toBeNull();
        expect(ssrfBound.checks.find((c) => c.id === 'route_and_ssrf_safety')?.status).toBe('fail');

        const ssrfServiceDirect = await runModelCandidateLiveTest(
          {
            modelId: 'cand-ssrf-service',
            provider: 'openai',
            deploymentBackend: 'external_provider_key',
            apiBase: 'http://169.254.169.254',
            inlineApiKey: 'sk-proj-OnlyValidKey0000000000000000',
          },
          services,
        );
        expect(ssrfServiceDirect.preFlightStatus).toBe('failed');
        expect(ssrfServiceDirect.canPublish).toBe(false);
        expect(ssrfServiceDirect.verificationToken).toBeNull();

        // Failure B: 401 Invalid external API key -> preFlightStatus='failed', canPublish=false, verificationToken=null
        const badKeyRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models/test-candidate',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            modelId: 'cand-401-openai',
            provider: 'openai',
            deploymentBackend: 'external_provider_key',
            wireProtocol: 'openai',
            upstreamModelId: 'openai/gpt-5.2',
            apiBase: 'https://api.openai.com/v1',
            inlineApiKey: 'sk-proj-BadKey401Rejected9999999999',
          },
        });
        expect(badKeyRes.statusCode).toBe(200);
        const badKeyBody = ModelCandidateTestResponseSchema.parse(
          badKeyRes.json(),
        ) as ModelCandidateTestResponse;
        expect(badKeyBody.preFlightStatus).toBe('failed');
        expect(badKeyBody.canPublish).toBe(false);
        expect(badKeyBody.verificationToken).toBeNull();
        expect(badKeyBody.checks.find((c) => c.id === 'credential_and_iam_access')?.status).toBe(
          'fail',
        );
        expect(badKeyBody.checks.find((c) => c.id === 'live_inference_smoke_test')?.status).toBe(
          'skipped',
        );
        expect(badKeyRes.body).not.toContain('sk-proj-BadKey401Rejected9999999999');

        // Failure C: 403 Vertex Model Garden EULA failure -> preFlightStatus='failed', canPublish=false, verificationToken=null, ephemeral route cleaned up
        const eulaRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models/test-candidate',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            modelId: 'claude-eula-pending',
            provider: 'anthropic',
            deploymentBackend: 'vertex_model_garden_maas',
            wireProtocol: 'anthropic',
            upstreamModelId: 'vertex_ai/claude-eula-pending',
            vertexProject: TEST_GCP_PROJECT,
            vertexLocation: 'global',
          },
        });
        expect(eulaRes.statusCode).toBe(200);
        const eulaBody = ModelCandidateTestResponseSchema.parse(
          eulaRes.json(),
        ) as ModelCandidateTestResponse;
        expect(eulaBody.preFlightStatus).toBe('failed');
        expect(eulaBody.canPublish).toBe(false);
        expect(eulaBody.verificationToken).toBeNull();
        const smokeCheck = eulaBody.checks.find((c) => c.id === 'live_inference_smoke_test');
        expect(smokeCheck?.status).toBe('fail');
        expect(smokeCheck?.detail).toContain('HTTP 403');
        expect(smokeCheck?.remediation).toMatch(/EULA/i);
        // Ephemeral probe route and temporary key must both have been cleaned up
        expect(mockLiteLlm.deletedModelIds.length).toBeGreaterThanOrEqual(1);
        expect(mockLiteLlm.deletedKeyHashes.length).toBeGreaterThanOrEqual(1);
        // Reports leave model checks out, and only this kind of key may use their label.
        expect(new Set(mockLiteLlm.keyAuthPhases)).toEqual(new Set(['model_preflight']));

        // Zero DB writes to model_catalog from all failed candidate tests
        expect((await services.repo.listModels()).length).toBe(modelsCountBefore);
        expect(await services.repo.getModel('cand-ssrf-direct')).toBeNull();
        expect(await services.repo.getModel('cand-ssrf-bound')).toBeNull();
        expect(await services.repo.getModel('cand-401-openai')).toBeNull();
        expect(await services.repo.getModel('claude-eula-pending')).toBeNull();
      } finally {
        await app.close();
      }
    });

    it('issues signed verificationToken on valid Model Garden & External candidates, rejects tampered apiBase/upstreamModelId with 412 PREFLIGHT_SPEC_MISMATCH, and registers + syncs Redis + Pilot Team allowlists on 201', async () => {
      process.env.GCP_PROJECT_ID = TEST_GCP_PROJECT;
      const validAnthropicKey = 'sk-ant-ValidExternalKey5555555555abcd';

      const dbPath = makeTempDb('agy-preflight-publish-pilot-');
      const mockRedis = createMockRedis();
      const mockLiteLlm = createMockLiteLlmHarness();
      const extMock = createMockExternalFetch({
        adcToken: 'mock-adc-token',
        validAnthropicKeys: [validAnthropicKey],
        anthropicModels: ['claude-sonnet-4-5'],
      });

      const { app, services } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: LITELLM_TEST_URL,
          litellmMasterKey: LITELLM_TEST_MASTER_KEY,
          sqlitePath: dbPath,
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          seedMode: 'demo',
        },
        {
          litellmClient: mockLiteLlm.client,
          redisClient: mockRedis.redis,
          oidcFetchImpl: extMock.fetchImpl,
        },
      );

      try {
        // 1. Valid Vertex AI Model Garden candidate passes pre-flight & gets signed verificationToken
        const mgSpec = {
          modelId: 'llama-4-maverick-maas',
          displayName: 'Llama 4 Maverick (MaaS)',
          provider: 'meta' as const,
          tier: 'flash' as const,
          deploymentBackend: 'vertex_model_garden_maas' as const,
          wireProtocol: 'openai' as const,
          upstreamModelId: 'vertex_ai/meta/llama-4-maverick-17b-128e-instruct-maas',
          vertexProject: TEST_GCP_PROJECT,
          vertexLocation: 'us-east5',
          inputUsdPer1m: 0.35,
          outputUsdPer1m: 1.15,
        };
        const mgTestRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models/test-candidate',
          headers: ORG_ADMIN_HEADERS,
          payload: mgSpec,
        });
        expect(mgTestRes.statusCode).toBe(200);
        const mgTest = ModelCandidateTestResponseSchema.parse(
          mgTestRes.json(),
        ) as ModelCandidateTestResponse;
        expect(mgTest.ok).toBe(true);
        expect(mgTest.preFlightStatus).toBe('completed');
        expect(mgTest.canPublish).toBe(true);
        expect(mgTest.verificationToken).toMatch(/^mvt2\./);
        expect(mgTest.egressBoundary).toBe('in_perimeter_gcp');
        expect(mgTest.billingReconciliation).toBe('gcp_billing_export');
        expect(await services.repo.getModel('llama-4-maverick-maas')).toBeNull();

        // 2. Valid External Anthropic candidate passes pre-flight & gets signed verificationToken
        const extSpec = {
          modelId: 'ext-claude-sonnet-pilot',
          displayName: 'External Claude Sonnet (Pilot)',
          provider: 'anthropic' as const,
          tier: 'pro' as const,
          deploymentBackend: 'external_provider_key' as const,
          wireProtocol: 'anthropic' as const,
          upstreamModelId: 'anthropic/claude-sonnet-4-5',
          apiBase: 'https://api.anthropic.com',
          inlineApiKey: validAnthropicKey,
          inputUsdPer1m: 3.0,
          outputUsdPer1m: 15.0,
          complianceAcknowledged: true,
        };
        const extTestRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models/test-candidate',
          headers: ORG_ADMIN_HEADERS,
          payload: extSpec,
        });
        expect(extTestRes.statusCode).toBe(200);
        const extTest = ModelCandidateTestResponseSchema.parse(
          extTestRes.json(),
        ) as ModelCandidateTestResponse;
        expect(extTest.ok).toBe(true);
        expect(extTest.preFlightStatus).toBe('completed');
        expect(extTest.canPublish).toBe(true);
        expect(extTest.verificationToken).toMatch(/^mvt2\./);
        expect(extTest.detectedWireProtocol).toBe('anthropic');
        expect(extTest.egressBoundary).toBe('external_egress');
        expect(extTest.billingReconciliation).toBe('gateway_estimated_only');
        expect(extTest.probeResponseText).toContain('OK from Anthropic');
        expect(extTest.probeUsage?.inputTokens).toBe(120);
        expect(extTest.probeUsage?.outputTokens).toBe(25);

        // 3. Tampering with apiBase after verification -> HTTP 412 PREFLIGHT_SPEC_MISMATCH
        const tamperApiBaseRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            ...extSpec,
            apiBase: 'https://tampered-proxy.example.com',
            enabled: true,
            lifecycleStatus: 'pilot',
            pilotTeamIds: [SEED_TEAM_IDS.fraudMl],
            enforcePreFlightCheck: true,
            verificationToken: extTest.verificationToken,
          },
        });
        expect(tamperApiBaseRes.statusCode).toBe(412);
        expect((tamperApiBaseRes.json() as { code: string }).code).toBe('PREFLIGHT_SPEC_MISMATCH');

        // 4. Tampering with upstreamModelId after verification -> HTTP 412 PREFLIGHT_SPEC_MISMATCH
        const tamperUpstreamRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            ...extSpec,
            upstreamModelId: 'anthropic/claude-opus-4-5',
            enabled: true,
            lifecycleStatus: 'pilot',
            pilotTeamIds: [SEED_TEAM_IDS.fraudMl],
            enforcePreFlightCheck: true,
            verificationToken: extTest.verificationToken,
          },
        });
        expect(tamperUpstreamRes.statusCode).toBe(412);
        expect((tamperUpstreamRes.json() as { code: string }).code).toBe('PREFLIGHT_SPEC_MISMATCH');

        // 5. External egress without complianceAcknowledged -> HTTP 400 COMPLIANCE_ACK_REQUIRED
        const noComplianceRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            ...extSpec,
            complianceAcknowledged: false,
            enabled: true,
            lifecycleStatus: 'pilot',
            pilotTeamIds: [SEED_TEAM_IDS.fraudMl],
            enforcePreFlightCheck: true,
            verificationToken: extTest.verificationToken,
          },
        });
        expect(noComplianceRes.statusCode).toBe(400);
        expect((noComplianceRes.json() as { code: string }).code).toBe('COMPLIANCE_ACK_REQUIRED');

        // 6. Exact spec + valid verificationToken + pilot lifecycle -> 201, calls POST /model/new, persists litellmModelId, syncs Redis, updates Pilot Team allowlist
        const newCallsBefore = mockLiteLlm.calls.filter(
          (c) => c.method === 'POST' && c.path === '/model/new',
        ).length;

        const publishRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            ...extSpec,
            enabled: true,
            lifecycleStatus: 'pilot',
            pilotTeamIds: [SEED_TEAM_IDS.fraudMl],
            enforcePreFlightCheck: true,
            verificationToken: extTest.verificationToken,
          },
        });
        expect(publishRes.statusCode).toBe(201);
        const created = ModelCatalogEntrySchema.parse(publishRes.json()) as ModelCatalogEntry;
        expect(created.modelId).toBe('ext-claude-sonnet-pilot');
        expect(created.lifecycleStatus).toBe('pilot');
        expect(created.pilotTeamIds).toEqual([SEED_TEAM_IDS.fraudMl]);
        expect(created.litellmModelId).toMatch(/^litellm-db-/);
        expect(created.egressBoundary).toBe('external_egress');
        expect(created.lastLiveTestStatus).toBe('passed');
        expect(publishRes.body).not.toContain(validAnthropicKey);

        // Verify LiteLLM POST /model/new was called for the published model
        const newCallsAfter = mockLiteLlm.calls.filter(
          (c) => c.method === 'POST' && c.path === '/model/new',
        );
        expect(newCallsAfter.length).toBe(newCallsBefore + 1);
        const regPayload = newCallsAfter[newCallsAfter.length - 1].body as {
          model_name: string;
          litellm_params: Record<string, unknown>;
        };
        expect(regPayload.model_name).toBe('ext-claude-sonnet-pilot');
        expect(regPayload.litellm_params.model).toBe('anthropic/claude-sonnet-4-5');
        expect(regPayload.litellm_params.api_base).toBe('https://api.anthropic.com');

        // Verify Redis agy:model:<id> sync
        const modelRedisHash = mockRedis.hashes.get('agy:model:ext-claude-sonnet-pilot');
        expect(modelRedisHash).toBeDefined();
        expect(modelRedisHash?.enabled).toBe('true');
        expect(modelRedisHash?.lifecycle_status).toBe('pilot');
        expect(modelRedisHash?.wire_protocol).toBe('anthropic');
        expect(modelRedisHash?.egress_boundary).toBe('external_egress');

        // Verify unrestricted Pilot Team (allowedModelIds === null) is NOT mutated into a static hardcoded allowlist!
        // Pilot visibility for unrestricted teams is governed by pilotTeamIds while keeping future active models unrestricted.
        const pilotTeamPolicy = await services.repo.getBudgetPolicy('team', SEED_TEAM_IDS.fraudMl);
        expect(pilotTeamPolicy?.allowedModelIds).toBeNull();

        const nonPilotTeamPolicy = await services.repo.getBudgetPolicy(
          'team',
          SEED_TEAM_IDS.cloudInfra,
        );
        expect(nonPilotTeamPolicy?.allowedModelIds ?? []).not.toContain('ext-claude-sonnet-pilot');
      } finally {
        await app.close();
      }
    });

    it('supports inactive draft save without activation, enforces verification on draft->active promotion, calls LiteLLM /model/delete on delete, and protects 90% downgrade targets unless ?force=true', async () => {
      process.env.GCP_PROJECT_ID = TEST_GCP_PROJECT;
      const dbPath = makeTempDb('agy-draft-promote-delete-');
      const mockRedis = createMockRedis();
      const mockLiteLlm = createMockLiteLlmHarness();
      const extMock = createMockExternalFetch({ adcToken: 'mock-adc-token' });

      const { app, services } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: LITELLM_TEST_URL,
          litellmMasterKey: LITELLM_TEST_MASTER_KEY,
          sqlitePath: dbPath,
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          seedMode: 'demo',
        },
        {
          litellmClient: mockLiteLlm.client,
          redisClient: mockRedis.redis,
          oidcFetchImpl: extMock.fetchImpl,
        },
      );

      try {
        // 1. Save inactive draft model without verificationToken or LiteLLM activation
        const draftSpec = {
          modelId: 'deepseek-r1-maas',
          displayName: 'DeepSeek R1 (MaaS)',
          provider: 'deepseek' as const,
          tier: 'pro' as const,
          enabled: false,
          lifecycleStatus: 'draft' as const,
          deploymentBackend: 'vertex_model_garden_maas' as const,
          wireProtocol: 'openai' as const,
          upstreamModelId: 'vertex_ai/deepseek-ai/deepseek-r1-0528-maas',
          vertexProject: TEST_GCP_PROJECT,
          vertexLocation: 'us-central1',
          inputUsdPer1m: 1.35,
          outputUsdPer1m: 5.4,
          enforcePreFlightCheck: true,
        };
        const draftRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models',
          headers: ORG_ADMIN_HEADERS,
          payload: draftSpec,
        });
        expect(draftRes.statusCode).toBe(201);
        const draftModel = draftRes.json() as ModelCatalogEntry;
        expect(draftModel.lifecycleStatus).toBe('draft');
        expect(draftModel.enabled).toBe(false);
        expect(draftModel.litellmModelId).toBeNull();
        expect(
          mockLiteLlm.calls.filter((c) => c.method === 'POST' && c.path === '/model/new'),
        ).toHaveLength(0);

        // GET /api/v1/models surfaces routeSyncStatus: 'draft_not_routed'
        const listAfterDraft = await app.inject({
          method: 'GET',
          url: '/api/v1/models',
          headers: ORG_ADMIN_HEADERS,
        });
        expect(listAfterDraft.statusCode).toBe(200);
        const draftRow = (
          listAfterDraft.json() as { models: ModelCatalogEntry[] }
        ).models.find((m) => m.modelId === 'deepseek-r1-maas');
        expect(draftRow?.routeSyncStatus).toBe('draft_not_routed');

        // 2. Promoting draft -> active WITHOUT verificationToken must fail with 412 PREFLIGHT_CHECK_INCOMPLETE
        const unverifiedPromoteRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models/deepseek-r1-maas/promote',
          headers: ORG_ADMIN_HEADERS,
          payload: { lifecycleStatus: 'active' },
        });
        expect(unverifiedPromoteRes.statusCode).toBe(412);
        expect((unverifiedPromoteRes.json() as { code: string }).code).toBe(
          'PREFLIGHT_CHECK_INCOMPLETE',
        );
        expect(
          mockLiteLlm.calls.filter((c) => c.method === 'POST' && c.path === '/model/new'),
        ).toHaveLength(0);

        // 3. Run live pre-flight verification on the draft model (auto-allows existing draft)
        const testDraftRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models/test-candidate',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            modelId: draftSpec.modelId,
            provider: draftSpec.provider,
            deploymentBackend: draftSpec.deploymentBackend,
            wireProtocol: draftSpec.wireProtocol,
            upstreamModelId: draftSpec.upstreamModelId,
            vertexProject: draftSpec.vertexProject,
            vertexLocation: draftSpec.vertexLocation,
            inputUsdPer1m: draftSpec.inputUsdPer1m,
            outputUsdPer1m: draftSpec.outputUsdPer1m,
          },
        });
        expect(testDraftRes.statusCode).toBe(200);
        const draftTest = testDraftRes.json() as ModelCandidateTestResponse;
        expect(draftTest.preFlightStatus).toBe('completed');
        expect(draftTest.canPublish).toBe(true);
        expect(draftTest.verificationToken).toMatch(/^mvt2\./);

        // 4. Promote draft -> active WITH verificationToken -> 200, registers in LiteLLM & syncs Redis
        const promoteRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models/deepseek-r1-maas/promote',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            lifecycleStatus: 'active',
            verificationToken: draftTest.verificationToken,
          },
        });
        expect(promoteRes.statusCode).toBe(200);
        const promoted = promoteRes.json() as ModelCatalogEntry;
        expect(promoted.lifecycleStatus).toBe('active');
        expect(promoted.enabled).toBe(true);
        expect(promoted.litellmModelId).toMatch(/^litellm-db-/);

        const registeredNewCalls = mockLiteLlm.calls.filter(
          (c) =>
            c.method === 'POST' &&
            c.path === '/model/new' &&
            (c.body as { model_name?: string })?.model_name === 'deepseek-r1-maas',
        );
        expect(registeredNewCalls).toHaveLength(1);
        expect(mockRedis.hashes.get('agy:model:deepseek-r1-maas')?.lifecycle_status).toBe('active');
        expect(mockRedis.hashes.get('agy:model:deepseek-r1-maas')?.enabled).toBe('true');

        // 5. DELETE promoted model -> calls LiteLLM POST /model/delete with litellmModelId + deletes Redis key
        const deletePromotedRes = await app.inject({
          method: 'DELETE',
          url: '/api/v1/models/deepseek-r1-maas',
          headers: ORG_ADMIN_HEADERS,
        });
        expect(deletePromotedRes.statusCode).toBe(200);
        expect(deletePromotedRes.json()).toEqual({ deleted: true, modelId: 'deepseek-r1-maas' });
        expect(mockLiteLlm.deletedModelIds).toContain(promoted.litellmModelId);
        expect(mockRedis.deletedKeys).toContain('agy:model:deepseek-r1-maas');
        expect(await services.repo.getModel('deepseek-r1-maas')).toBeNull();

        // 6. DELETE active 90% downgrade target (gemini-4-hydrogen) -> blocked with 409 DOWNGRADE_TARGET_IN_USE unless ?force=true
        const delTargetBlocked = await app.inject({
          method: 'DELETE',
          url: '/api/v1/models/gemini-4-hydrogen',
          headers: ORG_ADMIN_HEADERS,
        });
        expect(delTargetBlocked.statusCode).toBe(409);
        const blockedJson = delTargetBlocked.json() as {
          code: string;
          referencingModels: string[];
          referencingPoliciesCount: number;
        };
        expect(blockedJson.code).toBe('DOWNGRADE_TARGET_IN_USE');
        expect(blockedJson.referencingModels.length).toBeGreaterThan(0);
        expect(await services.repo.getModel('gemini-4-hydrogen')).not.toBeNull();

        const delTargetForced = await app.inject({
          method: 'DELETE',
          url: '/api/v1/models/gemini-4-hydrogen?force=true',
          headers: ORG_ADMIN_HEADERS,
        });
        expect(delTargetForced.statusCode).toBe(200);
        expect(delTargetForced.json()).toEqual({ deleted: true, modelId: 'gemini-4-hydrogen' });
        expect(await services.repo.getModel('gemini-4-hydrogen')).toBeNull();
      } finally {
        await app.close();
      }
    });
  });

  // =========================================================================
  // 4. Multi-Protocol Live Probe (`POST /api/v1/models/:id/test`)
  // =========================================================================

  describe('4. Multi-Protocol Live Probe (POST /api/v1/models/:id/test)', () => {
    it('routes genai to /v1beta/models/:generateContent, openai to /v1/chat/completions, and anthropic to /v1/messages with identically normalized usage & text', async () => {
      const dbPath = makeTempDb('agy-multi-protocol-probe-');
      const mockLiteLlm = createMockLiteLlmHarness({
        initialModels: [
          { id: 'db-genai', modelName: 'probe-genai-model', isDbModel: true },
          { id: 'db-openai', modelName: 'probe-openai-model', isDbModel: true },
          { id: 'db-anthropic', modelName: 'probe-anthropic-model', isDbModel: true },
        ],
      });

      const { app, services } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: LITELLM_TEST_URL,
          litellmMasterKey: LITELLM_TEST_MASTER_KEY,
          sqlitePath: dbPath,
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          seedMode: 'demo',
        },
        { litellmClient: mockLiteLlm.client },
      );

      try {
        const sharedPricing = {
          enabled: true,
          inputUsdPer1m: 2.0,
          outputUsdPer1m: 10.0,
          cachedInputUsdPer1m: 0.2,
          thinkingOutputUsdPer1m: 10.0,
          longContextThreshold: 200_000,
          longContextMultiplier: 1.0,
          downgradeTargetModelId: null,
        };

        await services.repo.createModel({
          modelId: 'probe-genai-model',
          displayName: 'Probe GenAI Model',
          provider: 'google',
          tier: 'pro',
          deploymentBackend: 'vertex_model_garden_maas',
          wireProtocol: 'genai',
          ...sharedPricing,
        });
        await services.repo.createModel({
          modelId: 'probe-openai-model',
          displayName: 'Probe OpenAI Model',
          provider: 'openai',
          tier: 'pro',
          deploymentBackend: 'external_provider_key',
          wireProtocol: 'openai',
          ...sharedPricing,
        });
        await services.repo.createModel({
          modelId: 'probe-anthropic-model',
          displayName: 'Probe Anthropic Model',
          provider: 'anthropic',
          tier: 'pro',
          deploymentBackend: 'external_provider_key',
          wireProtocol: 'anthropic',
          ...sharedPricing,
        });

        const genaiRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models/probe-genai-model/test',
          headers: ORG_ADMIN_HEADERS,
          payload: { prompt: 'Respond OK', maxOutputTokens: 128 },
        });
        expect(genaiRes.statusCode).toBe(200);
        const genaiBody = ModelLiveTestResponseSchema.parse(genaiRes.json()) as ModelLiveTestResponse;

        const openaiRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models/probe-openai-model/test',
          headers: ORG_ADMIN_HEADERS,
          payload: { prompt: 'Respond OK', maxOutputTokens: 128 },
        });
        expect(openaiRes.statusCode).toBe(200);
        const openaiBody = ModelLiveTestResponseSchema.parse(
          openaiRes.json(),
        ) as ModelLiveTestResponse;

        const anthropicRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models/probe-anthropic-model/test',
          headers: ORG_ADMIN_HEADERS,
          payload: { prompt: 'Respond OK', maxOutputTokens: 128 },
        });
        expect(anthropicRes.statusCode).toBe(200);
        const anthropicBody = ModelLiveTestResponseSchema.parse(
          anthropicRes.json(),
        ) as ModelLiveTestResponse;

        // Verify exact LiteLLM endpoints hit per wireProtocol
        const genaiCall = mockLiteLlm.calls.find(
          (c) => c.path === '/v1beta/models/probe-genai-model:generateContent',
        );
        const openaiCall = mockLiteLlm.calls.find((c) => c.path === '/v1/chat/completions');
        const anthropicCall = mockLiteLlm.calls.find((c) => c.path === '/v1/messages');

        expect(genaiCall?.method).toBe('POST');
        expect(openaiCall?.method).toBe('POST');
        expect(anthropicCall?.method).toBe('POST');
        expect(anthropicCall?.headers['anthropic-version']).toBe('2023-06-01');
        expect(anthropicCall?.headers['x-api-key']).toBeTruthy();

        // Verify thought/thinking blocks excluded from normalized responseText
        expect(genaiBody.responseText).toBe('OK from GenAI (probe-genai-model)');
        expect(openaiBody.responseText).toBe('OK from OpenAI (probe-openai-model)');
        expect(anthropicBody.responseText).toBe('OK from Anthropic (probe-anthropic-model)');

        // Verify normalized token usage and cost breakdown are 100% identical across all 3 protocols
        for (const body of [genaiBody, openaiBody, anthropicBody]) {
          expect(body.ok).toBe(true);
          expect(body.executionMode).toBe('live_gateway');
          expect(body.budgetAction).toBe('ALLOW');
          expect(body.usage.inputTokens).toBe(120);
          expect(body.usage.cachedInputTokens).toBe(40);
          expect(body.usage.outputTokens).toBe(25);
          expect(body.usage.thinkingTokens).toBe(15);
        }
        expect(openaiBody.usage).toEqual(genaiBody.usage);
        expect(anthropicBody.usage).toEqual(genaiBody.usage);

        // Verify all 3 ephemeral test keys were generated and revoked in finally
        expect(mockLiteLlm.deletedKeyHashes).toHaveLength(3);

        // Verify lastLiveTestStatus persisted in catalog
        expect((await services.repo.getModel('probe-genai-model'))?.lastLiveTestStatus).toBe(
          'passed',
        );
        expect((await services.repo.getModel('probe-openai-model'))?.lastLiveTestStatus).toBe(
          'passed',
        );
        expect((await services.repo.getModel('probe-anthropic-model'))?.lastLiveTestStatus).toBe(
          'passed',
        );
      } finally {
        await app.close();
      }
    });
  });

  // =========================================================================
  // 5. Model Garden Discovery (`GET /api/v1/models/discover-model-garden`)
  // =========================================================================

  describe('5. Model Garden Discovery (GET /api/v1/models/discover-model-garden)', () => {
    it('returns curated presets merged with live discovered Vertex AI publisher models & dedicated endpoints, supports publisher filtering, and enforces RBAC', async () => {
      process.env.GCP_PROJECT_ID = TEST_GCP_PROJECT;
      process.env.GCP_REGION = 'us-central1';

      const dbPath = makeTempDb('agy-discover-mg-');
      const extMock = createMockExternalFetch({
        adcToken: 'mock-vertex-adc-token',
        vertexPublisherModels: {
          google: [
            { name: 'publishers/google/models/gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen' },
            {
              name: 'publishers/google/models/gemini-4.5-experimental',
              displayName: 'Gemini 4.5 Experimental',
            },
          ],
          anthropic: [
            {
              name: 'publishers/anthropic/models/claude-sonnet-5-5',
              displayName: 'Claude Sonnet 5.5',
              supportedActions: { openGenerationAiStudio: {} },
            },
            {
              name: 'publishers/anthropic/models/claude-sonnet-6-preview',
              displayName: 'Claude Sonnet 6 Preview',
              supportedActions: { openGenerationAiStudio: {} },
            },
          ],
          meta: [
            {
              name: 'publishers/meta/models/llama-4-scout-maas',
              displayName: 'Llama 4 Scout (MaaS)',
            },
          ],
        },
        vertexDedicatedEndpoints: [
          {
            name: `projects/${TEST_GCP_PROJECT}/locations/us-central1/endpoints/9876543210`,
            displayName: 'Llama 4 Fine-Tuned vLLM Endpoint',
            deployedModels: [{ id: 'dm-001' }],
          },
        ],
      });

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
        { oidcFetchImpl: extMock.fetchImpl },
      );

      try {
        // Full live discovery as org_admin
        const res = await app.inject({
          method: 'GET',
          url: `/api/v1/models/discover-model-garden?projectId=${TEST_GCP_PROJECT}&location=us-central1`,
          headers: ORG_ADMIN_HEADERS,
        });
        expect(res.statusCode).toBe(200);
        const body = ModelGardenDiscoveryResponseSchema.parse(
          res.json(),
        ) as ModelGardenDiscoveryResponse;

        expect(body.projectId).toBe(TEST_GCP_PROJECT);
        expect(body.location).toBe('us-central1');
        expect(body.liveDiscoveryStatus).toBe('live');

        // Contains all 4 minimal 1P presets PLUS 4 newly discovered live MaaS models
        expect(body.presets.length).toBe(CURATED_MODEL_GARDEN_PRESETS.length + 4);
        const hydrogen = body.presets.find((p) => p.modelId === 'gemini-4-hydrogen');
        expect(hydrogen?.isLiveDiscovered).toBe(true);
        expect(hydrogen?.resourceName).toBe('publishers/google/models/gemini-4-hydrogen');

        const liveGemini = body.presets.find((p) => p.modelId === 'gemini-4.5-experimental');
        expect(liveGemini?.isLiveDiscovered).toBe(true);
        expect(liveGemini?.upstreamModelId).toBe('vertex_ai/gemini-4.5-experimental');

        const liveLlama = body.presets.find((p) => p.modelId === 'llama-4-scout-maas');
        expect(liveLlama?.isLiveDiscovered).toBe(true);
        expect(liveLlama?.upstreamModelId).toBe('vertex_ai/meta/llama-4-scout-maas');

        // Dedicated Vertex AI endpoints returned (including deployedModels metadata)
        expect(body.dedicatedEndpoints).toEqual([
          {
            endpointId: '9876543210',
            displayName: 'Llama 4 Fine-Tuned vLLM Endpoint',
            location: 'us-central1',
            resourceName: `projects/${TEST_GCP_PROJECT}/locations/us-central1/endpoints/9876543210`,
            deployedModelsCount: 1,
            deployedModels: [{ id: 'dm-001', displayName: 'dm-001' }],
          },
        ]);

        // Publisher query filter works and bu_admin is allowed
        const anthropicOnlyRes = await app.inject({
          method: 'GET',
          url: '/api/v1/models/discover-model-garden?publisher=anthropic',
          headers: BU_ADMIN_HEADERS,
        });
        expect(anthropicOnlyRes.statusCode).toBe(200);
        const anthropicBody = anthropicOnlyRes.json() as ModelGardenDiscoveryResponse;
        expect(anthropicBody.presets.length).toBeGreaterThan(0);
        expect(anthropicBody.presets.every((p) => p.provider === 'anthropic')).toBe(true);
        expect(anthropicBody.presets.some((p) => p.modelId === 'claude-sonnet-6-preview')).toBe(
          true,
        );

        // RBAC: developer blocked with 403
        const devRes = await app.inject({
          method: 'GET',
          url: '/api/v1/models/discover-model-garden',
          headers: DEVELOPER_HEADERS,
        });
        expect(devRes.statusCode).toBe(403);
        expect((devRes.json() as { code: string }).code).toBe('FORBIDDEN_ROLE');
      } finally {
        await app.close();
      }
    });
  });

  // =========================================================================
  // 6. PostgreSQL Schema Parity Check (`apps/api/src/db/pgRepository.ts`)
  // =========================================================================

  describe('6. PostgreSQL Schema Parity Check (pgRepository.ts)', () => {
    it('verifies PostgreSQL schema contains provider_credentials, model onboarding columns, and allow_managed_vault_api_keys', () => {
      const pgRepoPath = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '../db/pgRepository.ts',
      );
      const source = fs.readFileSync(pgRepoPath, 'utf8');

      const requiredTokens = [
        'provider_credentials',
        'deployment_backend',
        'wire_protocol',
        'egress_boundary',
        'lifecycle_status',
        'litellm_model_id',
        'credential_id',
        'allow_managed_vault_api_keys',
      ] as const;

      for (const token of requiredTokens) {
        expect(source).toContain(token);
      }

      // Confirm idempotent DDL creation & ALTER TABLE migrations exist
      expect(source).toContain('CREATE TABLE IF NOT EXISTS provider_credentials');
      expect(source).toContain(
        'ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS deployment_backend',
      );
      expect(source).toContain('ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS wire_protocol');
      expect(source).toContain(
        'ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS egress_boundary',
      );
      expect(source).toContain(
        'ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS lifecycle_status',
      );
      expect(source).toContain(
        'ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS litellm_model_id',
      );
      expect(source).toContain('ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS credential_id');
      expect(source).toContain(
        'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS allow_managed_vault_api_keys',
      );
      expect(source).toContain(
        'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS allow_private_vpc_endpoints',
      );
      expect(source).toContain(
        'ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS last_live_test_error',
      );
      expect(source).toContain(
        'ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS extra_headers_json',
      );
    });
  });

  // =========================================================================
  // 7. Hardening Verification: All 5 Gate Bypasses, 3 Fingerprint Tampering
  //    Vectors, Through-Gateway Probes, Provider Builders, SSRF & Zero Leaks
  // =========================================================================

  describe('7. Connection-Complete Hardening, Gate Bypasses, Tampering, Providers & Zero Leaks', () => {
    afterEach(() => {
      setDnsLookupForTests(null);
    });

    it('closes all 5 pre-flight gate bypasses (PATCH, POST deprecated/external, import-config, sync-gateway, bootstrap 3P drafts)', async () => {
      process.env.GCP_PROJECT_ID = TEST_GCP_PROJECT;
      const dbPath = makeTempDb('agy-gate-bypasses-');
      const mockRedis = createMockRedis();
      const mockLiteLlm = createMockLiteLlmHarness();
      const validExtKey = 'sk-proj-ExternalComplianceCheck000001';
      const extMock = createMockExternalFetch({
        adcToken: 'mock-adc-token',
        validOpenAiKeys: [validExtKey],
      });

      const { app, services } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: LITELLM_TEST_URL,
          litellmMasterKey: LITELLM_TEST_MASTER_KEY,
          sqlitePath: dbPath,
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          seedMode: 'demo',
        },
        {
          litellmClient: mockLiteLlm.client,
          redisClient: mockRedis.redis,
          oidcFetchImpl: extMock.fetchImpl,
        },
      );

      try {
        // Bypass (b): POST deprecated (enabled or disabled) without verificationToken -> 412
        const postDeprecatedRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            modelId: 'bypass-deprecated-model',
            displayName: 'Bypass Deprecated Model',
            provider: 'google',
            tier: 'pro',
            enabled: true,
            lifecycleStatus: 'deprecated',
            inputUsdPer1m: 2,
            outputUsdPer1m: 10,
          },
        });
        expect(postDeprecatedRes.statusCode).toBe(412);
        expect((postDeprecatedRes.json() as { code: string }).code).toBe(
          'PREFLIGHT_CHECK_INCOMPLETE',
        );

        // Bypass (b2): POST external_egress WITHOUT complianceAcknowledged (even without enforcePreFlightCheck flag) -> 400
        const extSpec = {
          modelId: 'ext-no-compliance-ack',
          displayName: 'External No Compliance Ack',
          provider: 'openai' as const,
          tier: 'pro' as const,
          deploymentBackend: 'external_provider_key' as const,
          wireProtocol: 'openai' as const,
          upstreamModelId: 'openai/gpt-5.2',
          apiBase: 'https://api.openai.com/v1',
          inlineApiKey: validExtKey,
          inputUsdPer1m: 2,
          outputUsdPer1m: 10,
        };
        const extPre = await app.inject({
          method: 'POST',
          url: '/api/v1/models/test-candidate',
          headers: ORG_ADMIN_HEADERS,
          payload: extSpec,
        });
        expect(extPre.statusCode).toBe(200);
        const extToken = (extPre.json() as ModelCandidateTestResponse).verificationToken;
        expect(extToken).toMatch(/^mvt2\./);

        const noComplianceRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            ...extSpec,
            enabled: true,
            lifecycleStatus: 'active',
            verificationToken: extToken,
            // complianceAcknowledged intentionally omitted!
          },
        });
        expect(noComplianceRes.statusCode).toBe(400);
        expect((noComplianceRes.json() as { code: string }).code).toBe('COMPLIANCE_ACK_REQUIRED');

        // Bypass (a): Create draft model, then attempt PATCH draft->active, draft->deprecated, and enable without token -> 412
        const createDraft = await app.inject({
          method: 'POST',
          url: '/api/v1/models',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            modelId: 'draft-patch-bypass',
            displayName: 'Draft Patch Bypass',
            provider: 'deepseek',
            tier: 'pro',
            enabled: false,
            lifecycleStatus: 'draft',
            deploymentBackend: 'vertex_model_garden_maas',
            upstreamModelId: 'vertex_ai/deepseek-ai/deepseek-r1',
            vertexLocation: 'us-central1',
            inputUsdPer1m: 1,
            outputUsdPer1m: 4,
          },
        });
        expect(createDraft.statusCode).toBe(201);

        const patchDraftToActive = await app.inject({
          method: 'PATCH',
          url: '/api/v1/models/draft-patch-bypass',
          headers: ORG_ADMIN_HEADERS,
          payload: { lifecycleStatus: 'active', enabled: true },
        });
        expect(patchDraftToActive.statusCode).toBe(412);

        const patchDraftToDeprecated = await app.inject({
          method: 'PATCH',
          url: '/api/v1/models/draft-patch-bypass',
          headers: ORG_ADMIN_HEADERS,
          payload: { lifecycleStatus: 'deprecated' },
        });
        expect(patchDraftToDeprecated.statusCode).toBe(412);

        const promoteDraftToDeprecated = await app.inject({
          method: 'POST',
          url: '/api/v1/models/draft-patch-bypass/promote',
          headers: ORG_ADMIN_HEADERS,
          payload: { lifecycleStatus: 'deprecated' },
        });
        expect(promoteDraftToDeprecated.statusCode).toBe(412);

        // Editing routing on an active model without token -> 412
        const patchActiveRouting = await app.inject({
          method: 'PATCH',
          url: '/api/v1/models/gemini-4-neon',
          headers: ORG_ADMIN_HEADERS,
          payload: { upstreamModelId: 'vertex_ai/gemini-4-neon-tampered' },
        });
        expect(patchActiveRouting.statusCode).toBe(412);

        // Bypass (d): sync-gateway on draft or failed model -> 412 MODEL_NOT_VERIFIED_FOR_SYNC
        const syncDraftRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models/draft-patch-bypass/sync-gateway',
          headers: ORG_ADMIN_HEADERS,
          payload: {},
        });
        expect(syncDraftRes.statusCode).toBe(412);
        expect((syncDraftRes.json() as { code: string }).code).toBe(
          'MODEL_NOT_VERIFIED_FOR_SYNC',
        );

        await services.repo.updateModel('gemini-4-argon', {
          lastLiveTestStatus: 'failed',
          lastLiveTestError: 'Simulated failure',
        });
        const syncFailedRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models/gemini-4-argon/sync-gateway',
          headers: ORG_ADMIN_HEADERS,
          payload: {},
        });
        expect(syncFailedRes.statusCode).toBe(412);
        expect((syncFailedRes.json() as { code: string }).code).toBe(
          'MODEL_NOT_VERIFIED_FOR_SYNC',
        );

        // Bypass (c): POST /api/v1/ops/import-config forces new & routing-changed models to draft + enabled=false
        const importRes = await app.inject({
          method: 'POST',
          url: '/api/v1/ops/import-config',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            config: {
              schemaVersion: '1.0',
              exportedAt: new Date().toISOString(),
              organizations: [],
              businessUnits: [],
              teams: [],
              budgetPolicies: [],
              models: [
                {
                  modelId: 'imported-unverified-model',
                  displayName: 'Imported Unverified',
                  provider: 'mistral',
                  tier: 'pro',
                  enabled: true,
                  lifecycleStatus: 'active',
                  deploymentBackend: 'vertex_model_garden_maas',
                  wireProtocol: 'openai',
                  upstreamModelId: 'vertex_ai/mistralai/mistral-large-2411',
                  inputUsdPer1m: 2,
                  outputUsdPer1m: 6,
                  cachedInputUsdPer1m: 0.2,
                  thinkingOutputUsdPer1m: 6,
                  longContextThreshold: 128_000,
                  longContextMultiplier: 1.0,
                  downgradeTargetModelId: null,
                },
                {
                  modelId: 'gemini-4-carbon',
                  displayName: 'Gemini 4 Carbon (Rerouted)',
                  provider: 'google',
                  tier: 'frontier',
                  enabled: true,
                  lifecycleStatus: 'active',
                  deploymentBackend: 'vertex_model_garden_maas',
                  wireProtocol: 'genai',
                  upstreamModelId: 'vertex_ai/gemini-4-carbon-rerouted',
                  inputUsdPer1m: 4,
                  outputUsdPer1m: 20,
                  cachedInputUsdPer1m: 0.2,
                  thinkingOutputUsdPer1m: 20,
                  longContextThreshold: 1_000_000,
                  longContextMultiplier: 1.0,
                  downgradeTargetModelId: 'gemini-4-hydrogen',
                },
              ],
            },
          },
        });
        expect(importRes.statusCode).toBe(200);
        const importJson = importRes.json() as {
          requiresVerification: boolean;
          modelsRequiringVerification: string[];
        };
        expect(importJson.requiresVerification).toBe(true);
        expect(importJson.modelsRequiringVerification).toEqual(
          expect.arrayContaining(['imported-unverified-model', 'gemini-4-carbon']),
        );
        const importedNew = await services.repo.getModel('imported-unverified-model');
        expect(importedNew?.lifecycleStatus).toBe('draft');
        expect(importedNew?.enabled).toBe(false);
        const importedRerouted = await services.repo.getModel('gemini-4-carbon');
        expect(importedRerouted?.lifecycleStatus).toBe('draft');
        expect(importedRerouted?.enabled).toBe(false);

        // Bypass (e): Option A clean 1P-only Day-0 bootstrap seeds ONLY the 4 active 1P Gemini 4 models
        //             with zero pre-seeded disabled/untested 3P draft rows
        const bootDbPath = makeTempDb('agy-bootstrap-drafts-');
        const bootBuilt = await buildApp({
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: '',
          sqlitePath: bootDbPath,
          authMode: 'dev_open',
          seedMode: 'bootstrap',
        });
        try {
          const bootModels = await bootBuilt.services.repo.listModels();
          const googleModels = bootModels.filter((m) => m.provider === 'google');
          const thirdPartyModels = bootModels.filter((m) => m.provider !== 'google');
          expect(googleModels.length).toBe(5);
          expect(googleModels.every((m) => m.enabled && m.lifecycleStatus === 'active')).toBe(true);
          expect(thirdPartyModels.length).toBe(0);
        } finally {
          await bootBuilt.app.close();
        }
      } finally {
        await app.close();
      }
    });

    it('rejects all 3 fingerprint tampering vectors (provider, inlineApiKey, mutated bound credential) and actor-session replay', async () => {
      process.env.GCP_PROJECT_ID = TEST_GCP_PROJECT;
      const dbPath = makeTempDb('agy-tampering-vectors-');
      const mockLiteLlm = createMockLiteLlmHarness();
      const keyA = 'sk-proj-TamperKeyAlpha00000000001';
      const keyB = 'sk-proj-TamperKeyBravo00000000002';
      const extMock = createMockExternalFetch({
        adcToken: 'mock-adc-token',
        validOpenAiKeys: [keyA, keyB],
        existingSecretRefs: [
          `projects/${TEST_GCP_PROJECT}/secrets/agy-ext-tamper-a`,
          `projects/${TEST_GCP_PROJECT}/secrets/agy-ext-tamper-b`,
        ],
      });

      const { app, services } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: LITELLM_TEST_URL,
          litellmMasterKey: LITELLM_TEST_MASTER_KEY,
          sqlitePath: dbPath,
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          seedMode: 'demo',
        },
        {
          litellmClient: mockLiteLlm.client,
          oidcFetchImpl: extMock.fetchImpl,
        },
      );

      try {
        // Create a second org_admin in Priya's org to verify mvt2 actor binding
        const priyaUser = (await services.repo.getUserByEmail('priya.nair@acme-fin.internal'))!;
        const secondAdmin = await services.repo.createUser({
          email: 'second.admin@acme-fin.internal',
          displayName: 'Second Admin',
          orgId: priyaUser.orgId,
          buId: priyaUser.buId,
          teamId: priyaUser.teamId,
          role: 'org_admin',
          status: 'active',
        });
        const secondAdminHeaders = {
          'x-goog-authenticated-user-email': `accounts.google.com:${secondAdmin.email}`,
        };

        // Create a Secret Manager credential
        const credRes = await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            credentialId: 'cred-tamper-sm',
            name: 'Tamper SM Cred',
            provider: 'openai',
            storageMode: 'gcp_secret_manager',
            secretManagerRef: `projects/${TEST_GCP_PROJECT}/secrets/agy-ext-tamper-a/versions/1`,
            apiBase: 'https://api.openai.com/v1',
          },
        });
        expect(credRes.statusCode).toBe(201);

        // Vector 1 & 2: Test with inlineApiKey = keyA, then tamper provider OR inlineApiKey -> 412 PREFLIGHT_SPEC_MISMATCH
        const baseSpec = {
          modelId: 'tamper-inline-model',
          displayName: 'Tamper Inline Model',
          provider: 'openai' as const,
          tier: 'pro' as const,
          deploymentBackend: 'external_provider_key' as const,
          wireProtocol: 'openai' as const,
          upstreamModelId: 'openai/gpt-5.2',
          apiBase: 'https://api.openai.com/v1',
          inlineApiKey: keyA,
          inputUsdPer1m: 2,
          outputUsdPer1m: 10,
          complianceAcknowledged: true,
        };
        const preInline = await app.inject({
          method: 'POST',
          url: '/api/v1/models/test-candidate',
          headers: ORG_ADMIN_HEADERS,
          payload: baseSpec,
        });
        expect(preInline.statusCode).toBe(200);
        const tokenInline = (preInline.json() as ModelCandidateTestResponse).verificationToken!;
        expect(tokenInline).toMatch(/^mvt2\./);

        // Tamper provider (openai -> xai)
        const tamperProviderRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            ...baseSpec,
            provider: 'xai',
            enabled: true,
            lifecycleStatus: 'active',
            verificationToken: tokenInline,
          },
        });
        expect(tamperProviderRes.statusCode).toBe(412);
        expect((tamperProviderRes.json() as { code: string }).code).toBe('PREFLIGHT_SPEC_MISMATCH');

        // Tamper inlineApiKey (keyA -> keyB)
        const tamperKeyRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            ...baseSpec,
            inlineApiKey: keyB,
            enabled: true,
            lifecycleStatus: 'active',
            verificationToken: tokenInline,
          },
        });
        expect(tamperKeyRes.statusCode).toBe(412);
        expect((tamperKeyRes.json() as { code: string }).code).toBe('PREFLIGHT_SPEC_MISMATCH');

        // Actor mismatch: replay priya's mvt2 token under secondAdminHeaders -> 412 PREFLIGHT_TOKEN_INVALID
        const actorReplayRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models',
          headers: secondAdminHeaders,
          payload: {
            ...baseSpec,
            enabled: true,
            lifecycleStatus: 'active',
            verificationToken: tokenInline,
          },
        });
        expect(actorReplayRes.statusCode).toBe(412);
        expect((actorReplayRes.json() as { code: string }).code).toBe('PREFLIGHT_TOKEN_INVALID');

        // Vector 3: Test with bound credential, then mutate bound credential's secretManagerRef -> 412 PREFLIGHT_SPEC_MISMATCH
        const smSpec = {
          modelId: 'tamper-sm-model',
          displayName: 'Tamper SM Model',
          provider: 'openai' as const,
          tier: 'pro' as const,
          deploymentBackend: 'external_provider_key' as const,
          wireProtocol: 'openai' as const,
          upstreamModelId: 'openai/gpt-5.2',
          credentialId: 'cred-tamper-sm',
          inputUsdPer1m: 2,
          outputUsdPer1m: 10,
          complianceAcknowledged: true,
        };
        const preSm = await app.inject({
          method: 'POST',
          url: '/api/v1/models/test-candidate',
          headers: ORG_ADMIN_HEADERS,
          payload: smSpec,
        });
        expect(preSm.statusCode).toBe(200);
        const tokenSm = (preSm.json() as ModelCandidateTestResponse).verificationToken!;

        // Mutate the bound credential AFTER verification
        const mutateCredRes = await app.inject({
          method: 'PATCH',
          url: '/api/v1/model-credentials/cred-tamper-sm',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            secretManagerRef: `projects/${TEST_GCP_PROJECT}/secrets/agy-ext-tamper-b/versions/2`,
          },
        });
        expect(mutateCredRes.statusCode).toBe(200);

        const publishAfterCredMutate = await app.inject({
          method: 'POST',
          url: '/api/v1/models',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            ...smSpec,
            enabled: true,
            lifecycleStatus: 'active',
            verificationToken: tokenSm,
          },
        });
        expect(publishAfterCredMutate.statusCode).toBe(412);
        expect((publishAfterCredMutate.json() as { code: string }).code).toBe(
          'PREFLIGHT_SPEC_MISMATCH',
        );
      } finally {
        await app.close();
      }
    });

    it('routes through /agy-internal/model-probe, /secret-check, /cache-invalidate, /credentials, never short-circuits alreadyServed, preserves encrypted keys on metadata PATCH, and tombstones deleted static models', async () => {
      process.env.GCP_PROJECT_ID = TEST_GCP_PROJECT;
      const dbPath = makeTempDb('agy-internal-probe-suite-');
      const mockRedis = createMockRedis();
      const recordedCalls: Array<{ method: string; path: string; body: unknown }> = [];
      const createdCredentials = new Map<string, Record<string, unknown>>();
      const dbModels = new Map<
        string,
        { id: string; modelName: string; params: Record<string, unknown>; info: Record<string, unknown> }
      >();
      let failNextModelUpdate = false;
      let failNextProbe = false;

      const customGatewayFetch = vi.fn(
        async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const parsed = new URL(url);
          const method = (init?.method ?? 'GET').toUpperCase();
          const body = parseJsonBody(init?.body);
          recordedCalls.push({ method, path: parsed.pathname, body });

          if (method === 'GET' && parsed.pathname === '/health/readiness') {
            return jsonResponse({ status: 'healthy', db: 'Connected', store_model_in_db: true });
          }
          if (method === 'GET' && parsed.pathname === '/model/info') {
            return jsonResponse({
              data: [
                {
                  model_name: 'gemini-4-hydrogen',
                  litellm_params: { model: 'vertex_ai/gemini-4-hydrogen' },
                  model_info: { id: 'cfg-hydrogen', db_model: false },
                },
                ...Array.from(dbModels.values()).map((m) => ({
                  model_name: m.modelName,
                  litellm_params: m.params,
                  model_info: { ...m.info, id: m.id, db_model: true },
                })),
              ],
            });
          }
          if (method === 'GET' && parsed.pathname === '/v1/models') {
            return jsonResponse({
              data: [
                { id: 'gemini-4-hydrogen', object: 'model' },
                { id: 'already-served-candidate', object: 'model' },
                ...Array.from(dbModels.values()).map((m) => ({ id: m.modelName, object: 'model' })),
              ],
            });
          }
          if (method === 'POST' && parsed.pathname === '/agy-internal/secret-check') {
            const rec = (body ?? {}) as Record<string, unknown>;
            const ref = String(rec.secretManagerRef ?? '');
            if (ref.includes('agy-ext-denied')) {
              return jsonResponse(
                {
                  ok: false,
                  httpStatus: 403,
                  secretRef: ref,
                  errorCode: 'SECRET_ACCESS_DENIED',
                  errorMessage: 'gateway_sa lacks roles/secretmanager.secretAccessor',
                  remediation: 'Grant roles/secretmanager.secretAccessor to gateway_sa.',
                },
                403,
              );
            }
            return jsonResponse({
              ok: true,
              httpStatus: 200,
              secretRef: ref,
              resolvedVersion: '3',
              byteLength: 42,
            });
          }
          if (method === 'POST' && parsed.pathname === '/agy-internal/model-probe') {
            if (failNextProbe) {
              return jsonResponse(
                {
                  ok: false,
                  httpStatus: 400,
                  latencyMs: 22,
                  errorCode: 'FAILED_PRECONDITION',
                  errorMessage: 'FAILED_PRECONDITION: Publisher Model EULA not accepted',
                },
                400,
              );
            }
            return jsonResponse({
              ok: true,
              httpStatus: 200,
              latencyMs: 37,
              responseText: 'OK from through-gateway internal probe',
              modelVersion: 'probed-v1',
              streamVerified: true,
              usageMetadata: {
                inputTokens: 45,
                cachedInputTokens: 0,
                outputTokens: 12,
                thinkingTokens: 0,
              },
            });
          }
          if (method === 'POST' && parsed.pathname === '/agy-internal/cache-invalidate') {
            return jsonResponse({ ok: true });
          }
          if (method === 'POST' && parsed.pathname === '/credentials') {
            const rec = (body ?? {}) as Record<string, unknown>;
            createdCredentials.set(String(rec.credential_name), rec);
            return jsonResponse({ credential_name: rec.credential_name });
          }
          if (method === 'DELETE' && parsed.pathname.startsWith('/credentials/')) {
            const name = decodeURIComponent(parsed.pathname.slice('/credentials/'.length));
            createdCredentials.delete(name);
            return jsonResponse({ deleted: true });
          }
          if (method === 'POST' && parsed.pathname === '/model/new') {
            const rec = (body ?? {}) as Record<string, unknown>;
            const id = `db-id-${dbModels.size + 1}`;
            dbModels.set(id, {
              id,
              modelName: String(rec.model_name),
              params: (rec.litellm_params ?? {}) as Record<string, unknown>,
              info: (rec.model_info ?? {}) as Record<string, unknown>,
            });
            return jsonResponse({ model_info: { id } });
          }
          if (method === 'POST' && parsed.pathname === '/model/update') {
            if (failNextModelUpdate) {
              return jsonResponse({ error: 'simulated LiteLLM DB outage' }, 500);
            }
            const rec = (body ?? {}) as Record<string, unknown>;
            const info = (rec.model_info ?? {}) as Record<string, unknown>;
            const id = String(info.id ?? '');
            const existing = dbModels.get(id);
            if (existing) {
              if (rec.litellm_params && typeof rec.litellm_params === 'object') {
                existing.params = rec.litellm_params as Record<string, unknown>;
              }
              existing.info = { ...existing.info, ...info };
            }
            return jsonResponse({ status: 'updated', model_info: { id } });
          }
          if (method === 'POST' && parsed.pathname === '/model/delete') {
            const rec = (body ?? {}) as Record<string, unknown>;
            dbModels.delete(String(rec.id ?? ''));
            return jsonResponse({ deleted: true });
          }
          return jsonResponse({ error: 'Not found' }, 404);
        },
      ) as unknown as FetchImpl;

      const gwConfig = loadConfig({
        litellmInternalUrl: LITELLM_TEST_URL,
        litellmMasterKey: LITELLM_TEST_MASTER_KEY,
        litellmIamAudience: '',
      });
      const gwClient = new LiteLlmClient(gwConfig, { fetchImpl: customGatewayFetch });
      const extMock = createMockExternalFetch({ adcToken: 'mock-adc-token' });

      const { app, services } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: LITELLM_TEST_URL,
          litellmMasterKey: LITELLM_TEST_MASTER_KEY,
          sqlitePath: dbPath,
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          seedMode: 'demo',
        },
        {
          litellmClient: gwClient,
          redisClient: mockRedis.redis,
          oidcFetchImpl: extMock.fetchImpl,
        },
      );

      try {
        // 1. Check 3 calls /agy-internal/secret-check and fails when gateway_sa lacks access
        await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            credentialId: 'cred-sm-denied',
            name: 'Denied SM Cred',
            provider: 'openai',
            storageMode: 'gcp_secret_manager',
            secretManagerRef: `projects/${TEST_GCP_PROJECT}/secrets/agy-ext-denied/versions/latest`,
          },
        });
        const deniedCandidate = await app.inject({
          method: 'POST',
          url: '/api/v1/models/test-candidate',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            modelId: 'already-served-candidate',
            provider: 'openai',
            deploymentBackend: 'external_provider_key',
            upstreamModelId: 'openai/gpt-5.2',
            credentialId: 'cred-sm-denied',
          },
        });
        expect(deniedCandidate.statusCode).toBe(200);
        const deniedBody = deniedCandidate.json() as ModelCandidateTestResponse;
        expect(deniedBody.ok).toBe(false);
        expect(deniedBody.canPublish).toBe(false);
        expect(
          deniedBody.checks.find((c) => c.id === 'credential_and_iam_access')?.status,
        ).toBe('fail');
        expect(recordedCalls.some((c) => c.path === '/agy-internal/secret-check')).toBe(true);

        // 2. Reusable vault credential registers via POST /credentials -> bound model needs NO inlineApiKey
        const vaultCredRes = await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            credentialId: 'cred-vault-reusable',
            name: 'Reusable OpenAI Vault',
            provider: 'openai',
            storageMode: 'litellm_encrypted_vault',
            apiKey: 'sk-proj-ReusableVaultKey00000001',
            apiBase: 'https://api.openai.com/v1',
          },
        });
        expect(vaultCredRes.statusCode).toBe(201);
        const vaultCred = vaultCredRes.json() as ProviderCredential;
        expect(vaultCred.litellmCredentialName).toBe('agy-cred-cred-vault-reusable');
        expect(createdCredentials.has('agy-cred-cred-vault-reusable')).toBe(true);

        // 3. Even though 'already-served-candidate' is already in /v1/models, Check 4 MUST still call /agy-internal/model-probe (NO alreadyServed short-circuit!)
        const probeCallsBefore = recordedCalls.filter(
          (c) => c.path === '/agy-internal/model-probe',
        ).length;
        const reusableSpec = {
          modelId: 'already-served-candidate',
          displayName: 'Reusable Vault Model',
          provider: 'openai' as const,
          tier: 'pro' as const,
          deploymentBackend: 'external_provider_key' as const,
          wireProtocol: 'openai' as const,
          upstreamModelId: 'openai/gpt-5.2',
          credentialId: 'cred-vault-reusable',
          inputUsdPer1m: 2.0,
          outputUsdPer1m: 10.0,
          complianceAcknowledged: true,
        };
        const preReusable = await app.inject({
          method: 'POST',
          url: '/api/v1/models/test-candidate',
          headers: ORG_ADMIN_HEADERS,
          payload: reusableSpec,
        });
        expect(preReusable.statusCode).toBe(200);
        const preReusableBody = preReusable.json() as ModelCandidateTestResponse;
        expect(preReusableBody.ok).toBe(true);
        expect(preReusableBody.canPublish).toBe(true);
        const probeCallsAfter = recordedCalls.filter(
          (c) => c.path === '/agy-internal/model-probe',
        );
        expect(probeCallsAfter.length).toBe(probeCallsBefore + 1);
        const sentProbeParams = (probeCallsAfter[probeCallsAfter.length - 1].body as {
          litellmParams?: Record<string, unknown>;
        }).litellmParams;
        expect(sentProbeParams?.litellm_credential_name).toBe('agy-cred-cred-vault-reusable');

        // Also test pilot allowlist preservation: restrict cloudInfra, leave fraudMl unrestricted (null)
        await services.repo.upsertBudgetPolicy('team', SEED_TEAM_IDS.cloudInfra, {
          monthlyUsdLimit: 2000,
          allowedModelIds: ['gemini-4-hydrogen'],
        });
        const pubRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            ...reusableSpec,
            enabled: true,
            lifecycleStatus: 'pilot',
            pilotTeamIds: [SEED_TEAM_IDS.cloudInfra, SEED_TEAM_IDS.fraudMl],
            verificationToken: preReusableBody.verificationToken,
          },
        });
        expect(pubRes.statusCode).toBe(201);
        const published = pubRes.json() as ModelCatalogEntry;
        expect(published.litellmModelId).toBeTruthy();

        // Restricted team got pilot model appended; unrestricted team stayed null!
        const restrictedPolicy = await services.repo.getBudgetPolicy('team', SEED_TEAM_IDS.cloudInfra);
        expect(restrictedPolicy?.allowedModelIds).toEqual(
          expect.arrayContaining(['gemini-4-hydrogen', 'already-served-candidate']),
        );
        const unrestrictedPolicy = await services.repo.getBudgetPolicy('team', SEED_TEAM_IDS.fraudMl);
        expect(unrestrictedPolicy?.allowedModelIds).toBeNull();

        // 4. Disabling in-use credential blocked with 409 CREDENTIAL_IN_USE
        const disableCredRes = await app.inject({
          method: 'PATCH',
          url: '/api/v1/model-credentials/cred-vault-reusable',
          headers: ORG_ADMIN_HEADERS,
          payload: { status: 'disabled' },
        });
        expect(disableCredRes.statusCode).toBe(409);
        expect((disableCredRes.json() as { code: string }).code).toBe('CREDENTIAL_IN_USE');

        // 5. Metadata/pricing-only PATCH omits litellm_params (preserving encrypted key) AND fails 502 if LiteLLM /model/update errors
        const metaPatchRes = await app.inject({
          method: 'PATCH',
          url: '/api/v1/models/already-served-candidate',
          headers: ORG_ADMIN_HEADERS,
          payload: { inputUsdPer1m: 3.5 },
        });
        expect(metaPatchRes.statusCode).toBe(200);
        const metaUpdateCall = recordedCalls
          .filter((c) => c.path === '/model/update')
          .pop();
        expect((metaUpdateCall?.body as Record<string, unknown>)?.litellm_params).toBeUndefined();

        failNextModelUpdate = true;
        const failedMetaPatch = await app.inject({
          method: 'PATCH',
          url: '/api/v1/models/already-served-candidate',
          headers: ORG_ADMIN_HEADERS,
          payload: { inputUsdPer1m: 9.9 },
        });
        failNextModelUpdate = false;
        expect(failedMetaPatch.statusCode).toBe(502);
        expect((failedMetaPatch.json() as { code: string }).code).toBe('LITELLM_SYNC_FAILED');
        expect((await services.repo.getModel('already-served-candidate'))?.inputUsdPer1m).toBe(3.5);

        // 6. sync-gateway on existing litellmModelId calls /model/update (no duplicate /model/new)
        const newCallsBeforeSync = recordedCalls.filter((c) => c.path === '/model/new').length;
        const syncExistingRes = await app.inject({
          method: 'POST',
          url: '/api/v1/models/already-served-candidate/sync-gateway',
          headers: ORG_ADMIN_HEADERS,
          payload: {},
        });
        expect(syncExistingRes.statusCode).toBe(200);
        expect(recordedCalls.filter((c) => c.path === '/model/new').length).toBe(newCallsBeforeSync);

        // 7. POST /api/v1/models/:id/test uses /agy-internal/model-probe and persists lastLiveTestError & remediation on fail
        failNextProbe = true;
        const failedLiveTest = await app.inject({
          method: 'POST',
          url: '/api/v1/models/already-served-candidate/test',
          headers: ORG_ADMIN_HEADERS,
          payload: { prompt: 'hello' },
        });
        failNextProbe = false;
        expect(failedLiveTest.statusCode).toBe(200);
        expect((failedLiveTest.json() as ModelLiveTestResponse).ok).toBe(false);
        const afterFailModel = await services.repo.getModel('already-served-candidate');
        expect(afterFailModel?.lastLiveTestStatus).toBe('failed');
        expect(afterFailModel?.lastLiveTestError).toContain('FAILED_PRECONDITION');
        expect(afterFailModel?.lastLiveTestRemediation).toBeTruthy();
        expect(mockRedis.hashes.get('agy:model:already-served-candidate')?.last_live_test_status).toBe(
          'failed',
        );

        // 8. Demote to draft removes LiteLLM route, forces enabled=false, allows free routing edit & clears error
        const demoteRes = await app.inject({
          method: 'PATCH',
          url: '/api/v1/models/already-served-candidate',
          headers: ORG_ADMIN_HEADERS,
          payload: { lifecycleStatus: 'draft' },
        });
        expect(demoteRes.statusCode).toBe(200);
        const demoted = demoteRes.json() as ModelCatalogEntry;
        expect(demoted.enabled).toBe(false);
        expect(demoted.lifecycleStatus).toBe('draft');
        expect(demoted.litellmModelId).toBeNull();
        expect(recordedCalls.some((c) => c.path === '/model/delete')).toBe(true);

        // Draft repair: routing edit allowed freely without token and clears failed test state
        const repairRes = await app.inject({
          method: 'PATCH',
          url: '/api/v1/models/already-served-candidate',
          headers: ORG_ADMIN_HEADERS,
          payload: { upstreamModelId: 'openai/gpt-5.2-repaired' },
        });
        expect(repairRes.statusCode).toBe(200);
        const repaired = repairRes.json() as ModelCatalogEntry;
        expect(repaired.lastLiveTestStatus).toBeNull();
        expect(repaired.lastLiveTestError).toBeNull();
        expect(repaired.lastLiveTestRemediation).toBeNull();

        // 9. Credential rotate invalidates Gateway cache and returns per-model sync status
        const smRotCredRes = await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            credentialId: 'cred-sm-rotate-cache',
            name: 'SM Rotate Cache Cred',
            provider: 'openai',
            storageMode: 'gcp_secret_manager',
            secretManagerRef: `projects/${TEST_GCP_PROJECT}/secrets/agy-ext-rot/versions/1`,
          },
        });
        expect(smRotCredRes.statusCode).toBe(201);
        const rotRes = await app.inject({
          method: 'POST',
          url: '/api/v1/model-credentials/cred-sm-rotate-cache/rotate',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            secretManagerRef: `projects/${TEST_GCP_PROJECT}/secrets/agy-ext-rot/versions/2`,
          },
        });
        expect(rotRes.statusCode).toBe(200);
        const rotJson = rotRes.json() as { modelSyncResults?: unknown[] };
        expect(Array.isArray(rotJson.modelSyncResults)).toBe(true);
        expect(
          recordedCalls.some(
            (c) =>
              c.path === '/agy-internal/cache-invalidate' &&
              String((c.body as Record<string, unknown>)?.secretManagerRef ?? '').includes(
                'agy-ext-rot',
              ),
          ),
        ).toBe(true);

        // 10. Deleting a static config.yaml model (litellmModelId === null) writes a Redis tombstone
        const delStaticRes = await app.inject({
          method: 'DELETE',
          url: '/api/v1/models/gemini-4-hydrogen?force=true',
          headers: ORG_ADMIN_HEADERS,
        });
        expect(delStaticRes.statusCode).toBe(200);
        const tombstoneHash = mockRedis.hashes.get('agy:model:gemini-4-hydrogen');
        expect(tombstoneHash?.enabled).toBe('false');
        expect(tombstoneHash?.lifecycle_status).toBe('draft');
        expect(tombstoneHash?.last_live_test_status).toBe('failed');
      } finally {
        await app.close();
      }
    });

    it('supports Dedicated Endpoint DNS (forbidding global), AWS Bedrock, Azure apiVersion, Google AI Studio header auth, extraHeaders, keyless private VPC, and DNS-rebinding SSRF protection', async () => {
      // 1. Vertex Dedicated Endpoint forbids 'global' and builds OpenAI-compat /openapi payload with dedicated DNS
      expect(() =>
        resolveEffectiveVertexLocation(
          {
            modelId: 'my-vllm',
            deploymentBackend: 'vertex_dedicated_endpoint',
            vertexLocation: 'global',
            vertexEndpointId: '99887766',
          },
          'us-central1',
        ),
      ).toThrow(/global/i);

      const dedicatedPayload = buildLiteLlmModelPayload(
        {
          modelId: 'vllm-dedicated',
          provider: 'meta',
          deploymentBackend: 'vertex_dedicated_endpoint',
          wireProtocol: 'openai',
          upstreamModelId: 'meta-llama/Llama-4-Maverick',
          vertexProject: TEST_GCP_PROJECT,
          vertexLocation: 'us-central1',
          vertexEndpointId: '99887766',
          apiBase: '99887766.us-central1-123456.prediction.vertexai.goog',
          inputUsdPer1m: 1.0,
          outputUsdPer1m: 4.0,
          longContextThreshold: 200_000,
          longContextMultiplier: 2.0,
        },
        { defaultProjectId: TEST_GCP_PROJECT, defaultLocation: 'us-central1' },
      );
      expect(dedicatedPayload.litellm_params.api_base).toBe(
        `https://99887766.us-central1-123456.prediction.vertexai.goog/v1/projects/${TEST_GCP_PROJECT}/locations/us-central1/endpoints/99887766/openapi`,
      );
      expect(dedicatedPayload.litellm_params.vertex_location).toBe('us-central1');
      expect(dedicatedPayload.model_info?.input_cost_per_token_above_200k_tokens).toBeCloseTo(
        2 / 1_000_000,
        12,
      );
      expect(dedicatedPayload.model_info?.discoverable).toBe(true);

      // 2. AWS Bedrock payload
      const bedrockPayload = buildLiteLlmModelPayload(
        {
          modelId: 'bedrock-claude',
          provider: 'aws_bedrock',
          deploymentBackend: 'external_provider_key',
          wireProtocol: 'openai',
          upstreamModelId: 'anthropic.claude-sonnet-4-5-v1:0',
          awsRegion: 'us-east-1',
        },
        {
          defaultProjectId: TEST_GCP_PROJECT,
          secretManagerRef: `projects/${TEST_GCP_PROJECT}/secrets/agy-ext-bedrock/versions/latest`,
        },
      );
      expect(bedrockPayload.litellm_params.model).toBe('bedrock/anthropic.claude-sonnet-4-5-v1:0');
      expect(bedrockPayload.litellm_params.aws_region_name).toBe('us-east-1');
      expect(bedrockPayload.litellm_params.agy_secret_ref).toContain('agy-ext-bedrock');

      // 3. Azure OpenAI per-model apiVersion & no double /openai
      const azurePayload = buildLiteLlmModelPayload(
        {
          modelId: 'azure-gpt5',
          provider: 'azure_openai',
          deploymentBackend: 'external_provider_key',
          upstreamModelId: 'gpt-5-deploy',
          apiBase: 'https://contoso.openai.azure.com/openai/',
          apiVersion: '2025-03-01-preview',
        },
        { resolvedApiKey: 'az-key-0001', apiVersion: '2024-06-01' },
      );
      expect(azurePayload.litellm_params.model).toBe('azure/gpt-5-deploy');
      expect(azurePayload.litellm_params.api_base).toBe('https://contoso.openai.azure.com');
      expect(azurePayload.litellm_params.api_version).toBe('2025-03-01-preview');

      // 4. Google Gemini AI Studio normalization & x-goog-api-key header (NEVER ?key= query param!)
      const geminiStudioPayload = buildLiteLlmModelPayload(
        {
          modelId: 'aistudio-gemini',
          provider: 'google',
          deploymentBackend: 'external_provider_key',
          wireProtocol: 'genai',
          upstreamModelId: 'google/gemini-2.5-pro',
        },
        { resolvedApiKey: 'AIzaSyTestKey12345678901234567890' },
      );
      expect(geminiStudioPayload.litellm_params.model).toBe('gemini/gemini-2.5-pro');

      const capturedUrls: string[] = [];
      const capturedHeaders: Record<string, string>[] = [];
      const studioFetch = vi.fn(
        async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          capturedUrls.push(url);
          capturedHeaders.push(normalizeHeaders(init?.headers));
          return jsonResponse({ models: [{ name: 'models/gemini-2.5-pro' }] });
        },
      ) as unknown as FetchImpl;

      const studioDb = makeTempDb('agy-studio-header-');
      const studioBuilt = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: '',
          sqlitePath: studioDb,
          authMode: 'dev_open',
          seedMode: 'demo',
        },
        { oidcFetchImpl: studioFetch },
      );
      try {
        const credTest = await testProviderCredentialLive(
          {
            provider: 'google',
            storageMode: 'litellm_encrypted_vault',
            apiKey: 'AIzaSySecretHeaderOnly0000000001',
          },
          studioBuilt.services,
        );
        expect(credTest.ok).toBe(true);
        expect(capturedUrls[0]).not.toContain('key=');
        expect(capturedUrls[0]).not.toContain('AIzaSy');
        expect(capturedHeaders[0]['x-goog-api-key']).toBe('AIzaSySecretHeaderOnly0000000001');
      } finally {
        await studioBuilt.app.close();
      }

      // 5. Keyless private VPC + extraHeaders + authHeaderName
      const vpcPayload = buildLiteLlmModelPayload(
        {
          modelId: 'internal-vllm',
          provider: 'custom_openai',
          deploymentBackend: 'openai_compatible_custom',
          upstreamModelId: 'qwen-32b',
          apiBase: 'https://vllm.corp.internal:8443/v1',
          allowKeylessAuth: true,
          extraHeaders: { 'X-Tenant-Id': 'finops-prod' },
          authHeaderName: 'X-Custom-Auth',
          authHeaderPrefix: '',
        },
        {
          allowPrivateVpc: true,
          allowedPrivateHosts: ['*.corp.internal'],
        },
      );
      expect(vpcPayload.litellm_params.api_key).toBe('agy-keyless-vpc');
      expect(vpcPayload.litellm_params.extra_headers).toEqual({ 'X-Tenant-Id': 'finops-prod' });
      expect(vpcPayload.litellm_params.agy_auth_header_name).toBe('X-Custom-Auth');
      expect(vpcPayload.litellm_params.agy_auth_header_prefix).toBe('');

      // 6. Async DNS-rebinding SSRF protection rejects public hostname resolving to cloud metadata IP
      setDnsLookupForTests(async () => [{ address: '169.254.169.254', family: 4 }]);
      const rebindCheck = await assertSafeModelApiBaseWithDns('https://evil-rebind.example.com/v1', {
        allowPrivateVpc: true,
        allowedPrivateHosts: ['evil-rebind.example.com'],
      });
      expect(rebindCheck.ok).toBe(false);
      if (!rebindCheck.ok) {
        expect(rebindCheck.error).toContain('169.254.169.254');
      }

      // 7. Expired credential rejected with 400 CREDENTIAL_EXPIRED on model create
      const expDb = makeTempDb('agy-expired-cred-');
      const expBuilt = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        sqlitePath: expDb,
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'demo',
      });
      try {
        await expBuilt.services.repo.createProviderCredential({
          credentialId: 'cred-expired-1',
          name: 'Expired Cred',
          provider: 'openai',
          storageMode: 'gcp_secret_manager',
          secretManagerRef: `projects/${TEST_GCP_PROJECT}/secrets/agy-ext-exp/versions/1`,
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
        });
        const expModelRes = await expBuilt.app.inject({
          method: 'POST',
          url: '/api/v1/models',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            modelId: 'model-with-expired-cred',
            displayName: 'Expired Cred Model',
            provider: 'openai',
            tier: 'pro',
            enabled: false,
            lifecycleStatus: 'draft',
            deploymentBackend: 'external_provider_key',
            credentialId: 'cred-expired-1',
            inputUsdPer1m: 1,
            outputUsdPer1m: 4,
          },
        });
        expect(expModelRes.statusCode).toBe(400);
        expect((expModelRes.json() as { code: string }).code).toBe('CREDENTIAL_EXPIRED');
      } finally {
        await expBuilt.app.close();
      }
    });

    it('enforces zero downstream leaks across /models, /mdm-config, /mdm-bundle, /portal/me, /gateway/simulate, /budgets, and /service-accounts', async () => {
      const dbPath = makeTempDb('agy-zero-leaks-');
      const mockLiteLlm = createMockLiteLlmHarness({
        initialModels: [
          { id: 'cfg-h', modelName: 'gemini-4-hydrogen', isDbModel: false },
          { id: 'cfg-n', modelName: 'gemini-4-neon', isDbModel: false },
          { id: 'db-pilot-allowed', modelName: 'pilot-for-cloud', isDbModel: true },
          { id: 'db-pilot-other', modelName: 'pilot-for-fraud', isDbModel: true },
          { id: 'db-failed', modelName: 'failed-live-model', isDbModel: true },
          { id: 'db-3p-qwen', modelName: 'active-qwen-model', isDbModel: true },
          // Note: 'drifted-active-model' intentionally NOT in Gateway served models!
        ],
      });

      const { app, services } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: LITELLM_TEST_URL,
          litellmMasterKey: LITELLM_TEST_MASTER_KEY,
          sqlitePath: dbPath,
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          seedMode: 'demo',
          enableGatewaySimulator: true,
        },
        { litellmClient: mockLiteLlm.client },
      );

      try {
        // Seed diverse visibility states:
        // 1. Draft model
        await services.repo.createModel({
          modelId: 'draft-secret-model',
          displayName: 'Draft Secret Model',
          provider: 'deepseek',
          tier: 'pro',
          enabled: false,
          lifecycleStatus: 'draft',
          vertexProject: 'secret-internal-project',
          inputUsdPer1m: 1,
          outputUsdPer1m: 3,
        });
        // 2. Failed live test active model
        await services.repo.createModel({
          modelId: 'failed-live-model',
          displayName: 'Failed Live Model',
          provider: 'openai',
          tier: 'pro',
          enabled: true,
          lifecycleStatus: 'active',
          lastLiveTestStatus: 'failed',
          litellmModelId: 'db-failed',
          inputUsdPer1m: 2,
          outputUsdPer1m: 8,
        });
        // 3. Drifted active model (enabled=true, active, NOT in Gateway)
        await services.repo.createModel({
          modelId: 'drifted-active-model',
          displayName: 'Drifted Active Model',
          provider: 'openai',
          tier: 'pro',
          enabled: true,
          lifecycleStatus: 'active',
          lastLiveTestStatus: 'passed',
          inputUsdPer1m: 2,
          outputUsdPer1m: 8,
        });
        // 4. Pilot model for Alex's team (paymentsCore? Check Alex's team dynamically!)
        const devUser = (await services.repo.getUserByEmail('alex.rivera@acme-fin.internal'))!;
        const otherTeamId =
          devUser.teamId === SEED_TEAM_IDS.fraudMl
            ? SEED_TEAM_IDS.cloudInfra
            : SEED_TEAM_IDS.fraudMl;

        await services.repo.createModel({
          modelId: 'pilot-for-cloud',
          displayName: 'Pilot For Dev Team',
          provider: 'anthropic',
          tier: 'pro',
          enabled: true,
          lifecycleStatus: 'pilot',
          pilotTeamIds: [devUser.teamId],
          litellmModelId: 'db-pilot-allowed',
          inputUsdPer1m: 3,
          outputUsdPer1m: 15,
        });
        await services.repo.createModel({
          modelId: 'pilot-for-fraud',
          displayName: 'Pilot For Other Team',
          provider: 'anthropic',
          tier: 'pro',
          enabled: true,
          lifecycleStatus: 'pilot',
          pilotTeamIds: [otherTeamId],
          litellmModelId: 'db-pilot-other',
          inputUsdPer1m: 3,
          outputUsdPer1m: 15,
        });
        // 5. Active 3P Qwen model (served in Gateway) with internal routing fields to verify non-admin field stripping + mapMdmProvider
        await services.repo.createModel({
          modelId: 'active-qwen-model',
          displayName: 'Active Qwen Model',
          provider: 'qwen',
          tier: 'pro',
          enabled: true,
          lifecycleStatus: 'active',
          lastLiveTestStatus: 'passed',
          vertexProject: 'internal-proj-redacted',
          apiBase: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
          credentialName: 'internal-cred-name',
          litellmModelId: 'db-3p-qwen',
          upstreamModelId: 'openai/qwen3-coder',
          inputUsdPer1m: 1,
          outputUsdPer1m: 3,
        });

        const leakedIds = [
          'draft-secret-model',
          'failed-live-model',
          'drifted-active-model',
          'pilot-for-fraud',
        ];

        // A. GET /api/v1/models as developer: zero leaks + strips internal routing fields
        const devModelsRes = await app.inject({
          method: 'GET',
          url: '/api/v1/models',
          headers: DEVELOPER_HEADERS,
        });
        expect(devModelsRes.statusCode).toBe(200);
        const devModels = (devModelsRes.json() as { models: ModelCatalogEntry[] }).models;
        const devModelIds = devModels.map((m) => m.modelId);
        for (const forbidden of leakedIds) {
          expect(devModelIds).not.toContain(forbidden);
        }
        expect(devModelIds).toContain('pilot-for-cloud');
        const qwenEntry = devModels.find((m) => m.modelId === 'active-qwen-model') as
          | Record<string, unknown>
          | undefined;
        expect(qwenEntry).toBeDefined();
        expect(qwenEntry?.vertexProject).toBeUndefined();
        expect(qwenEntry?.apiBase).toBeUndefined();
        expect(qwenEntry?.credentialName).toBeUndefined();
        expect(qwenEntry?.litellmModelId).toBeUndefined();
        expect(qwenEntry?.upstreamModelId).toBeUndefined();

        // B. GET /api/v1/ops/mdm-config/phase2: developer blocked from querying another team's ?teamId=
        const devOtherTeamMdm = await app.inject({
          method: 'GET',
          url: `/api/v1/ops/mdm-config/phase2?teamId=${otherTeamId}`,
          headers: DEVELOPER_HEADERS,
        });
        expect(devOtherTeamMdm.statusCode).toBe(403);
        expect((devOtherTeamMdm.json() as { code: string }).code).toBe('FORBIDDEN_TEAM_SCOPE');

        const devOwnMdm = await app.inject({
          method: 'GET',
          url: '/api/v1/ops/mdm-config/phase2',
          headers: DEVELOPER_HEADERS,
        });
        expect(devOwnMdm.statusCode).toBe(200);
        const mdmList = devOwnMdm.json().models.list as Array<{ modelId: string; provider: string }>;
        const mdmIds = mdmList.map((m) => m.modelId);
        for (const forbidden of leakedIds) {
          expect(mdmIds).not.toContain(forbidden);
        }
        expect(mdmList.find((m) => m.modelId === 'active-qwen-model')?.provider).toBe('openai');

        // C. GET /api/v1/ops/mdm-bundle/macos (org-wide): excludes drafts, failed, drifted, and pilots
        const bundleRes = await app.inject({
          method: 'GET',
          url: '/api/v1/ops/mdm-bundle/macos?mode=mtls',
          headers: ORG_ADMIN_HEADERS,
        });
        expect(bundleRes.statusCode).toBe(200);
        const bundleSettings = JSON.parse(
          (bundleRes.json() as { adminSettingsJson: string }).adminSettingsJson,
        ) as { models: { list: Array<{ modelId: string; provider: string }> } };
        const bundleIds = bundleSettings.models.list.map((m) => m.modelId);
        for (const forbidden of [...leakedIds, 'pilot-for-cloud']) {
          expect(bundleIds).not.toContain(forbidden);
        }
        expect(bundleSettings.models.list.find((m) => m.modelId === 'active-qwen-model')?.provider).toBe(
          'openai',
        );

        // D. GET /api/v1/portal/me: excludes drafts/failed/drifted/other-pilot AND maps provider via mapMdmProvider in userConfigJson
        const portalRes = await app.inject({
          method: 'GET',
          url: '/api/v1/portal/me',
          headers: DEVELOPER_HEADERS,
        });
        expect(portalRes.statusCode).toBe(200);
        const portalJson = portalRes.json() as {
          effectiveAllowedModels: Array<{ modelId: string }>;
          setupSnippets: { userConfigJson: string };
        };
        const portalModelIds = portalJson.effectiveAllowedModels.map((m) => m.modelId);
        for (const forbidden of leakedIds) {
          expect(portalModelIds).not.toContain(forbidden);
        }
        expect(portalModelIds).toContain('pilot-for-cloud');
        const userConfig = JSON.parse(portalJson.setupSnippets.userConfigJson) as {
          models: { list: Array<{ modelId: string; provider: string }> };
        };
        expect(userConfig.models.list.find((m) => m.modelId === 'active-qwen-model')?.provider).toBe(
          'openai',
        );

        // D2. Broker device enrollment (`POST /api/v1/broker/self-bootstrap` + `/bootstrap/complete`) excludes drafts/failed/drifted/other-pilot
        const bootStartRes = await app.inject({
          method: 'POST',
          url: '/api/v1/broker/self-bootstrap',
          headers: DEVELOPER_HEADERS,
          payload: {},
        });
        expect(bootStartRes.statusCode).toBe(200);
        const bootstrapCode = (bootStartRes.json() as { bootstrapCode: string }).bootstrapCode;
        const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
          namedCurve: 'prime256v1',
        });
        const exportedJwk = publicKey.export({ format: 'jwk' });
        const publicJwk = {
          kty: 'EC' as const,
          crv: 'P-256' as const,
          x: String(exportedJwk.x),
          y: String(exportedJwk.y),
        };
        const dpopProof = await new SignJWT({
          jti: crypto.randomUUID(),
          htm: 'POST',
          htu: `${services.config.controlPlaneHost}/api/v1/broker/bootstrap/complete`,
          iat: Math.floor(Date.now() / 1000),
        })
          .setProtectedHeader({ typ: 'dpop+jwt', alg: 'ES256', jwk: publicJwk })
          .sign(privateKey);
        const bootCompleteRes = await app.inject({
          method: 'POST',
          url: '/api/v1/broker/bootstrap/complete',
          headers: { dpop: dpopProof },
          payload: {
            bootstrapCode,
            deviceName: 'Zero-Leak Test Laptop',
            os: 'macos',
            arch: 'arm64',
            clientVersion: '1.1.0',
            publicJwk,
          },
        });
        expect(bootCompleteRes.statusCode).toBe(200);
        const brokerModels = (
          bootCompleteRes.json() as { allowedModels: Array<{ modelId: string }> }
        ).allowedModels.map((m) => m.modelId);
        for (const forbidden of leakedIds) {
          expect(brokerModels).not.toContain(forbidden);
        }
        expect(brokerModels).toContain('pilot-for-cloud');
        expect(brokerModels).toContain('active-qwen-model');

        // E. POST /api/v1/gateway/simulate blocks draft, failed, drifted, and unauthorized pilot models (HTTP 403)
        for (const [modelId, expectedCode] of [
          ['draft-secret-model', 'MODEL_DISABLED'],
          ['failed-live-model', 'MODEL_NOT_ALLOWED_FOR_SCOPE'],
          ['drifted-active-model', 'MODEL_NOT_ALLOWED_FOR_SCOPE'],
          ['pilot-for-fraud', 'MODEL_NOT_ALLOWED_FOR_SCOPE'],
        ] as const) {
          const simRes = await app.inject({
            method: 'POST',
            url: '/api/v1/gateway/simulate',
            headers: ORG_ADMIN_HEADERS,
            payload: {
              userId: devUser.userId,
              modelId,
              prompt: 'Test visibility enforcement',
            },
          });
          expect(simRes.statusCode).toBe(403);
          expect((simRes.json() as { code: string }).code).toBe(expectedCode);
        }

        // F. PUT /api/v1/budgets/:scopeType/:scopeId & POST /api/v1/service-accounts reject draft models in allowedModelIds (HTTP 400)
        const budgetDraftRes = await app.inject({
          method: 'PUT',
          url: `/api/v1/budgets/team/${devUser.teamId}`,
          headers: ORG_ADMIN_HEADERS,
          payload: {
            monthlyUsdLimit: 2000,
            allowedModelIds: ['gemini-4-hydrogen', 'draft-secret-model'],
          },
        });
        expect(budgetDraftRes.statusCode).toBe(400);
        expect((budgetDraftRes.json() as { code: string }).code).toBe('DRAFT_MODEL_NOT_ALLOWED');

        const saDraftRes = await app.inject({
          method: 'POST',
          url: '/api/v1/service-accounts',
          headers: ORG_ADMIN_HEADERS,
          payload: {
            name: 'CI Draft Leak Test',
            orgId: devUser.orgId,
            buId: devUser.buId,
            teamId: devUser.teamId,
            wifIssuer: 'https://token.actions.githubusercontent.com',
            wifSubjectPattern: 'repo:acme/app:*',
            monthlyUsdLimit: 100,
            allowedModelIds: ['draft-secret-model'],
          },
        });
        expect(saDraftRes.statusCode).toBe(400);
        expect((saDraftRes.json() as { code: string }).code).toBe('DRAFT_MODEL_NOT_ALLOWED');
      } finally {
        await app.close();
      }
    });
  });
});
