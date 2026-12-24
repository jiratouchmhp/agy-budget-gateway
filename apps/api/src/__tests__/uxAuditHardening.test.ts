import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChargebackReportResponse,
  FinOpsEfficiencyResponse,
  ModelGardenDiscoveryResponse,
  TokenUsageAnalyticsResponse,
  TopSpendersResponse,
} from '@agy/shared';
import { loadConfig } from '../config.js';
import { SqliteControlPlaneRepository } from '../db/repository.js';
import { buildApp } from '../server.js';
import { CloudTraceClient } from '../services/cloudTraceClient.js';
import { LiteLlmClient, type FetchImpl } from '../services/litellmClient.js';

const TEMP_ENV_KEYS = [
  'AUTH_MODE',
  'SEED_MODE',
  'TRUST_IAP_HEADERS',
  'SESSION_SECRET',
  'DATABASE_URL',
  'REDIS_URL',
  'LITELLM_INTERNAL_URL',
  'LITELLM_MASTER_KEY',
  'GCP_PROJECT_ID',
  'GOOGLE_CLOUD_PROJECT',
  'GCP_REGION',
  'BQ_FINOPS_TABLE',
] as const;

const TEST_ADMIN_EMAIL = 'org-admin@corp.example';
const ADMIN_HEADERS = {
  'x-goog-authenticated-user-email': `accounts.google.com:${TEST_ADMIN_EMAIL}`,
};
const TEST_GCP_PROJECT = 'acme-ai-test';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('UX Audit Backend Hardening', () => {
  const tempDirs: string[] = [];
  const savedEnv: Record<string, string | undefined> = {};

  function makeTempDb(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return path.join(dir, 'control-plane.db');
  }

  beforeEach(() => {
    for (const key of TEMP_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.SESSION_SECRET = 'ux-audit-hardening-test-secret-0123456789abcdef';
  });

  afterEach(() => {
    for (const key of TEMP_ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  // =========================================================================
  // 1. Wire Protocol Startup Backfill (SQLite + PostgreSQL Parity)
  // =========================================================================

  it('backfills wire_protocol on startup for pre-existing 3P models while preserving Google models as genai', async () => {
    const dbPath = makeTempDb('agy-wire-protocol-backfill-');

    // First init creates schema, then we simulate legacy pre-migration rows stuck at wire_protocol='genai'
    const repo1 = new SqliteControlPlaneRepository(dbPath);
    await repo1.init();
    await repo1.close();

    const rawDb = new DatabaseSync(dbPath);
    try {
      const now = new Date().toISOString();
      const insertStmt = rawDb.prepare(`
        INSERT INTO model_catalog (
          model_id, display_name, provider, tier, enabled,
          input_usd_per_1m, output_usd_per_1m, cached_input_usd_per_1m,
          thinking_output_usd_per_1m, long_context_threshold, long_context_multiplier,
          wire_protocol, updated_at
        ) VALUES (?, ?, ?, ?, 1, 2.0, 10.0, 0.2, 10.0, 200000, 1.0, 'genai', ?)
      `);
      insertStmt.run('gemini-4-hydrogen', 'Gemini 4 Hydrogen', 'google', 'flash', now);
      insertStmt.run('claude-sonnet-5-5', 'Claude Sonnet 5.5', 'anthropic', 'pro', now);
      insertStmt.run('gpt-6.2-sol', 'GPT-6.2 Sol', 'openai', 'pro', now);
      insertStmt.run('grok-4.7', 'Grok 4.7', 'xai', 'pro', now);
      insertStmt.run('llama-4-maverick', 'Llama 4 Maverick', 'meta', 'flash', now);
      insertStmt.run('deepseek-r1', 'DeepSeek R1', 'deepseek', 'pro', now);
      insertStmt.run('mistral-large', 'Mistral Large', 'mistral', 'pro', now);
      insertStmt.run('azure-gpt-5', 'Azure GPT-5', 'azure_openai', 'pro', now);
      insertStmt.run('custom-vllm', 'Custom vLLM', 'custom_openai', 'pro', now);
    } finally {
      rawDb.close();
    }

    // Re-open repository and run init() -> MUST preserve explicit wire_protocol values on existing rows
    // (never destructively clobber operator-configured wire_protocol overrides on startup!)
    const repo2 = new SqliteControlPlaneRepository(dbPath);
    await repo2.init();
    try {
      const byId = new Map((await repo2.listModels()).map((m) => [m.modelId, m]));
      expect(byId.get('gemini-4-hydrogen')?.wireProtocol).toBe('genai');
      expect(byId.get('claude-sonnet-5-5')?.wireProtocol).toBe('genai');
      expect(byId.get('gpt-6.2-sol')?.wireProtocol).toBe('genai');

      // New models created without explicit wireProtocol receive canonical defaults per provider
      const createdAnthropic = await repo2.createModel({
        modelId: 'default-proto-claude',
        displayName: 'Default Proto Claude',
        provider: 'anthropic',
        tier: 'pro',
        enabled: false,
        lifecycleStatus: 'draft',
        inputUsdPer1m: 2,
        outputUsdPer1m: 10,
      });
      const createdBedrock = await repo2.createModel({
        modelId: 'default-proto-bedrock',
        displayName: 'Default Proto Bedrock',
        provider: 'aws_bedrock',
        tier: 'pro',
        enabled: false,
        lifecycleStatus: 'draft',
        inputUsdPer1m: 2,
        outputUsdPer1m: 10,
      });
      const createdQwen = await repo2.createModel({
        modelId: 'default-proto-qwen',
        displayName: 'Default Proto Qwen',
        provider: 'qwen',
        tier: 'pro',
        enabled: false,
        lifecycleStatus: 'draft',
        inputUsdPer1m: 1,
        outputUsdPer1m: 3,
      });
      expect(createdAnthropic.wireProtocol).toBe('anthropic');
      expect(createdBedrock.wireProtocol).toBe('openai');
      expect(createdQwen.wireProtocol).toBe('openai');

      // Re-running init() is strictly idempotent and preserves explicit protocols
      await repo2.init();
      const afterSecondInit = await repo2.getModel('default-proto-claude');
      expect(afterSecondInit?.wireProtocol).toBe('anthropic');
    } finally {
      await repo2.close();
    }

    // Verify PostgreSQL schema init does NOT destructively overwrite wire_protocol on startup
    const pgRepoPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../db/pgRepository.ts',
    );
    const pgSource = fs.readFileSync(pgRepoPath, 'utf8');
    expect(pgSource).not.toContain("SET wire_protocol = 'anthropic'");
    expect(pgSource).not.toContain("SET wire_protocol = 'openai'");
    expect(pgSource).toContain('defaultWireProtocolForProvider');
  });

  // =========================================================================
  // 2. Canonical Email Deduplication in Top Spenders + Probe Exclusion
  // =========================================================================

  it('merges historical usage events with matching userEmail across distinct userIds into one canonical top-spender row with real budget cap', async () => {
    const dbPath = makeTempDb('agy-top-spenders-dedup-');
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
      bootstrapAdminEmail: TEST_ADMIN_EMAIL,
    });

    try {
      const orgs = await services.repo.listOrganizations();
      const bus = await services.repo.listBusinessUnits();
      const teams = await services.repo.listTeams();
      const users = await services.repo.listUsers({ status: 'active' });
      const admin = users.find((u) => u.email === TEST_ADMIN_EMAIL)!;
      expect(admin).toBeTruthy();

      // Set explicit $200 monthly cap on canonical Admin user
      await services.repo.upsertBudgetPolicy('user', admin.userId, {
        monthlyUsdLimit: 200,
        monthlyUncapped: false,
        dailyUsdLimit: 50,
        updatedBy: TEST_ADMIN_EMAIL,
      });

      const nowIso = new Date().toISOString();

      // Current canonical userId event ($1.50)
      await services.repo.insertFinOpsEvent({
        eventId: 'evt-admin-current',
        requestId: 'req-admin-current',
        traceId: '0123456789abcdef0123456789abcdef',
        eventTs: nowIso,
        orgId: orgs[0].orgId,
        buId: bus[0].buId,
        teamId: teams[0].teamId,
        userId: admin.userId,
        userEmail: TEST_ADMIN_EMAIL,
        clientSurface: 'antigravity-ide',
        requestedModel: 'gemini-4-neon',
        servedModel: 'gemini-4-neon',
        provider: 'google',
        budgetAction: 'ALLOW',
        triggeredScope: null,
        wasDowngraded: false,
        inputTokens: 100_000,
        cachedInputTokens: 20_000,
        outputTokens: 50_000,
        thinkingTokens: 0,
        costMicroUsd: 1_500_000,
        estimatedUsd: 1.5,
        cacheSavingsUsd: 0.05,
        latencyMs: 420,
        httpStatus: 200,
      });

      // Historical alias userId #1 with same email (different case) ($2.25)
      await services.repo.insertFinOpsEvent({
        eventId: 'evt-admin-legacy-1',
        requestId: 'req-admin-legacy-1',
        traceId: '1123456789abcdef0123456789abcdef',
        eventTs: nowIso,
        orgId: orgs[0].orgId,
        buId: 'bu-legacy-unknown',
        teamId: 'team-legacy-unknown',
        userId: 'usr-legacy-bq-001',
        userEmail: 'ORG-ADMIN@corp.example',
        clientSurface: 'antigravity-ide',
        requestedModel: 'gemini-4-neon',
        servedModel: 'gemini-4-neon',
        provider: 'google',
        budgetAction: 'ALLOW',
        triggeredScope: null,
        wasDowngraded: false,
        inputTokens: 150_000,
        cachedInputTokens: 30_000,
        outputTokens: 75_000,
        thinkingTokens: 0,
        costMicroUsd: 2_250_000,
        estimatedUsd: 2.25,
        cacheSavingsUsd: 0.08,
        latencyMs: 510,
        httpStatus: 200,
      });

      // Historical alias userId #2 with same email ($0.75)
      await services.repo.insertFinOpsEvent({
        eventId: 'evt-admin-legacy-2',
        requestId: 'req-admin-legacy-2',
        traceId: '2123456789abcdef0123456789abcdef',
        eventTs: nowIso,
        orgId: orgs[0].orgId,
        buId: bus[0].buId,
        teamId: teams[0].teamId,
        userId: 'usr-legacy-bq-002',
        userEmail: TEST_ADMIN_EMAIL,
        clientSurface: 'antigravity-ide',
        requestedModel: 'gemini-4-hydrogen',
        servedModel: 'gemini-4-hydrogen',
        provider: 'google',
        budgetAction: 'ALLOW',
        triggeredScope: null,
        wasDowngraded: false,
        inputTokens: 50_000,
        cachedInputTokens: 10_000,
        outputTokens: 20_000,
        thinkingTokens: 0,
        costMicroUsd: 750_000,
        estimatedUsd: 0.75,
        cacheSavingsUsd: 0.02,
        latencyMs: 210,
        httpStatus: 200,
      });

      // Ephemeral pre-flight probe attributed to admin — MUST NOT become top model or inflate spend
      await services.repo.insertFinOpsEvent({
        eventId: 'evt-admin-probe',
        requestId: 'req-admin-probe',
        traceId: '3123456789abcdef0123456789abcdef',
        eventTs: nowIso,
        orgId: orgs[0].orgId,
        buId: bus[0].buId,
        teamId: teams[0].teamId,
        userId: admin.userId,
        userEmail: TEST_ADMIN_EMAIL,
        clientSurface: 'ops-model-preflight',
        requestedModel: '__agy_probe_deadbeef',
        servedModel: '__agy_probe_deadbeef',
        provider: 'google',
        budgetAction: 'ALLOW',
        triggeredScope: null,
        wasDowngraded: false,
        inputTokens: 500_000,
        cachedInputTokens: 0,
        outputTokens: 500_000,
        thinkingTokens: 0,
        costMicroUsd: 9_990_000,
        estimatedUsd: 9.99,
        cacheSavingsUsd: 0,
        latencyMs: 90,
        httpStatus: 200,
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/analytics/top-spenders?range=30d',
        headers: ADMIN_HEADERS,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as TopSpendersResponse;

      const adminRows = body.items.filter(
        (r) => r.email.toLowerCase() === TEST_ADMIN_EMAIL.toLowerCase(),
      );
      expect(adminRows).toHaveLength(1);
      const row = adminRows[0];
      expect(row.userId).toBe(admin.userId);
      expect(row.monthlyUncapped).toBe(false);
      expect(row.effectiveLimitUsd).toBe(200);
      expect(row.requestCount).toBe(3);
      expect(row.spendUsd).toBeCloseTo(4.5, 2);
      expect(row.topModelId).toBe('gemini-4-neon');
      expect(row.topModelId?.startsWith('__agy_probe_')).toBe(false);

      // Default MTD range also collapses to one canonical row without probe spend inflation
      const mtdRes = await app.inject({
        method: 'GET',
        url: '/api/v1/analytics/top-spenders?range=mtd',
        headers: ADMIN_HEADERS,
      });
      expect(mtdRes.statusCode).toBe(200);
      const mtdBody = mtdRes.json() as TopSpendersResponse;
      const mtdAdminRows = mtdBody.items.filter(
        (r) => r.email.toLowerCase() === TEST_ADMIN_EMAIL.toLowerCase(),
      );
      expect(mtdAdminRows).toHaveLength(1);
      expect(mtdAdminRows[0].monthlyUncapped).toBe(false);
      expect(mtdAdminRows[0].effectiveLimitUsd).toBe(200);
      expect(mtdAdminRows[0].spendUsd).toBeCloseTo(4.5, 2);

      // Executive usage breakdown also excludes __agy_probe_*
      const usageRes = await app.inject({
        method: 'GET',
        url: '/api/v1/analytics/usage?range=30d',
        headers: ADMIN_HEADERS,
      });
      expect(usageRes.statusCode).toBe(200);
      const usageBody = usageRes.json() as TokenUsageAnalyticsResponse;
      expect(usageBody.byModel.some((m) => m.modelId.startsWith('__agy_probe_'))).toBe(false);
      expect(usageBody.summary.requestCount).toBe(3);
      expect(usageBody.summary.totalUsd).toBeCloseTo(4.5, 2);
    } finally {
      await app.close();
    }
  });

  // =========================================================================
  // 3. Exclude Ephemeral __agy_probe_* from FinOps Efficiency, Chargeback & FOCUS 1.2
  // =========================================================================

  it('excludes __agy_probe_* ephemeral pre-flight rows from efficiency, chargeback, and FOCUS 1.2 CSV while keeping real model usage', async () => {
    const dbPath = makeTempDb('agy-finops-probe-filter-');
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
      bootstrapAdminEmail: TEST_ADMIN_EMAIL,
    });

    try {
      const orgs = await services.repo.listOrganizations();
      const bus = await services.repo.listBusinessUnits();
      const teams = await services.repo.listTeams();
      const users = await services.repo.listUsers({ status: 'active' });
      const admin = users[0]!;
      const nowIso = new Date().toISOString();

      // Normal production model traffic
      await services.repo.insertFinOpsEvent({
        eventId: 'evt-real-model',
        requestId: 'req-real-model',
        traceId: 'a123456789abcdef0123456789abcdef',
        eventTs: nowIso,
        orgId: orgs[0].orgId,
        buId: bus[0].buId,
        teamId: teams[0].teamId,
        userId: admin.userId,
        userEmail: admin.email,
        clientSurface: 'antigravity-ide',
        requestedModel: 'gemini-4-hydrogen',
        servedModel: 'gemini-4-hydrogen',
        provider: 'google',
        budgetAction: 'ALLOW',
        triggeredScope: null,
        wasDowngraded: false,
        inputTokens: 200_000,
        cachedInputTokens: 100_000,
        outputTokens: 50_000,
        thinkingTokens: 0,
        costMicroUsd: 3_200_000,
        estimatedUsd: 3.2,
        cacheSavingsUsd: 0.14,
        latencyMs: 300,
        httpStatus: 200,
      });

      // Ephemeral pre-flight probe row (servedModel starts with __agy_probe_)
      await services.repo.insertFinOpsEvent({
        eventId: 'evt-probe-1',
        requestId: 'req-probe-1',
        traceId: 'b123456789abcdef0123456789abcdef',
        eventTs: nowIso,
        orgId: orgs[0].orgId,
        buId: bus[0].buId,
        teamId: teams[0].teamId,
        userId: 'sa:ops-preflight-probe',
        userEmail: 'ops-preflight@enterprise.local',
        clientSurface: 'antigravity-ide',
        requestedModel: '__agy_probe_80bb00a8',
        servedModel: '__agy_probe_80bb00a8',
        provider: 'openai',
        budgetAction: 'ALLOW',
        triggeredScope: null,
        wasDowngraded: false,
        inputTokens: 150_000,
        cachedInputTokens: 0,
        outputTokens: 50_000,
        thinkingTokens: 0,
        costMicroUsd: 5_000_000,
        estimatedUsd: 5.0,
        cacheSavingsUsd: 0,
        latencyMs: 180,
        httpStatus: 500,
      });

      // 1. Efficiency endpoint excludes __agy_probe_* from modelEfficiency, whatIfBaseline, and frictionBreakdown
      const effRes = await app.inject({
        method: 'GET',
        url: '/api/v1/analytics/efficiency?range=30d',
        headers: ADMIN_HEADERS,
      });
      expect(effRes.statusCode).toBe(200);
      const eff = effRes.json() as FinOpsEfficiencyResponse;
      expect(eff.modelEfficiency.map((m) => m.modelId)).toEqual(['gemini-4-hydrogen']);
      expect(eff.whatIfBaseline.models.map((m) => m.modelId)).toEqual(['gemini-4-hydrogen']);
      expect(eff.kpis.frictionBreakdown.upstream5xx).toBe(0);

      // 2. Chargeback endpoint excludes __agy_probe_* from spend totals and FOCUS preview
      const cbRes = await app.inject({
        method: 'GET',
        url: '/api/v1/analytics/chargeback?range=30d',
        headers: ADMIN_HEADERS,
      });
      expect(cbRes.statusCode).toBe(200);
      const cb = cbRes.json() as ChargebackReportResponse;
      expect(cb.summary.totalActualSpendUsd).toBeCloseTo(3.2, 2);
      expect(cb.focusPreview.length).toBeGreaterThan(0);
      expect(cb.focusPreview.some((r) => r.SkuId.startsWith('__agy_probe_'))).toBe(false);
      expect(cb.focusPreview.every((r) => r.SkuId === 'gemini-4-hydrogen')).toBe(true);

      // 3. FOCUS 1.2 CSV export excludes __agy_probe_* rows while including gemini-4-hydrogen
      const csvRes = await app.inject({
        method: 'GET',
        url: '/api/v1/analytics/focus/export.csv?range=30d',
        headers: ADMIN_HEADERS,
      });
      expect(csvRes.statusCode).toBe(200);
      expect(csvRes.body).toContain('gemini-4-hydrogen');
      expect(csvRes.body).not.toContain('__agy_probe_');

      // 4. Raw operational Audit FinOps ledger STILL retains the probe event for full auditability
      const logsRes = await app.inject({
        method: 'GET',
        url: '/api/v1/logs/finops?limit=20',
        headers: ADMIN_HEADERS,
      });
      expect(logsRes.statusCode).toBe(200);
      const logEvents = (logsRes.json() as { events: Array<{ servedModel: string }> }).events;
      expect(logEvents.some((e) => e.servedModel === '__agy_probe_80bb00a8')).toBe(true);
    } finally {
      await app.close();
    }
  });

  // =========================================================================
  // 4. 30s In-Memory Probe Cache + ?force=1 Refresh + Pluralization on /ops/health-summary
  // =========================================================================

  it('caches GET /api/v1/ops/health-summary probes within 30s, refreshes on ?force=1, and humanizes model counts', async () => {
    process.env.GCP_PROJECT_ID = TEST_GCP_PROJECT;
    const dbPath = makeTempDb('agy-health-cache-');

    let servedModelCount = 1;
    const litellmFetch = vi.fn<FetchImpl>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/models')) {
        const data = Array.from({ length: servedModelCount }, (_, idx) => ({
          id: `model-${idx + 1}`,
          object: 'model',
        }));
        return jsonResponse({ data });
      }
      return jsonResponse({});
    });

    const litellmClient = new LiteLlmClient(
      loadConfig({
        nodeEnv: 'test',
        litellmInternalUrl: 'https://litellm-oss.internal.test',
        litellmMasterKey: 'sk-test-master-key',
      }),
      { fetchImpl: litellmFetch },
    );

    let tracePingCalls = 0;
    const cloudTraceClient = new CloudTraceClient({
      tokenFetcher: async () => 'mock-trace-token',
      fetchImpl: async () => jsonResponse({ traces: [] }),
    });
    vi.spyOn(cloudTraceClient, 'ping').mockImplementation(async (projectId: string) => {
      tracePingCalls += 1;
      return {
        ok: true,
        latencyMs: 12,
        detail: `Cloud Trace API reachable on ${projectId} (probe #${tracePingCalls})`,
      };
    });

    const { app } = await buildApp(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: 'https://litellm-oss.internal.test',
        litellmMasterKey: 'sk-test-master-key',
        sqlitePath: dbPath,
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'bootstrap',
        bootstrapAdminEmail: TEST_ADMIN_EMAIL,
      },
      { litellmClient, cloudTraceClient },
    );

    try {
      // 1. Cold call populates cache (singular "1 model served")
      const res1 = await app.inject({
        method: 'GET',
        url: '/api/v1/ops/health-summary',
        headers: ADMIN_HEADERS,
      });
      expect(res1.statusCode).toBe(200);
      const body1 = res1.json() as {
        generatedAt: string;
        components: Array<{ id: string; detail: string; status: string }>;
      };
      expect(tracePingCalls).toBe(1);
      expect(litellmFetch).toHaveBeenCalledTimes(1);
      const gw1 = body1.components.find((c) => c.id === 'gateway');
      expect(gw1?.detail).toBe('Live gateway reachable (1 model served)');
      expect(gw1?.detail).not.toContain('model(s)');
      expect(body1.components.find((c) => c.id === 'cloud_trace')?.detail).toContain('probe #1');

      // 2. Second call within 30s returns cached probe results without re-running live probes
      servedModelCount = 48;
      const res2 = await app.inject({
        method: 'GET',
        url: '/api/v1/ops/health-summary',
        headers: ADMIN_HEADERS,
      });
      expect(res2.statusCode).toBe(200);
      const body2 = res2.json() as {
        generatedAt: string;
        components: Array<{ id: string; detail: string; status: string }>;
      };
      expect(tracePingCalls).toBe(1);
      expect(litellmFetch).toHaveBeenCalledTimes(1);
      expect(body2.generatedAt).toBe(body1.generatedAt);
      expect(body2.components.find((c) => c.id === 'gateway')?.detail).toBe(
        'Live gateway reachable (1 model served)',
      );

      // 3. Explicit ?force=1 bypasses cache, refreshes live probes (plural "48 models served")
      const res3 = await app.inject({
        method: 'GET',
        url: '/api/v1/ops/health-summary?force=1',
        headers: ADMIN_HEADERS,
      });
      expect(res3.statusCode).toBe(200);
      const body3 = res3.json() as {
        generatedAt: string;
        components: Array<{ id: string; detail: string; status: string }>;
      };
      expect(tracePingCalls).toBe(2);
      expect(litellmFetch).toHaveBeenCalledTimes(2);
      expect(body3.components.find((c) => c.id === 'gateway')?.detail).toBe(
        'Live gateway reachable (48 models served)',
      );
      expect(body3.components.find((c) => c.id === 'cloud_trace')?.detail).toContain('probe #2');
    } finally {
      await app.close();
    }
  });

  // =========================================================================
  // 5. Filter Non-Chat Audio/Image/Media Models in Default Model Garden Discovery
  // =========================================================================

  it('filters non-chat TTS/image/embedding/audio models by default in Model Garden discovery unless includeNonChat=true', async () => {
    process.env.GCP_PROJECT_ID = TEST_GCP_PROJECT;
    process.env.GCP_REGION = 'us-central1';
    const dbPath = makeTempDb('agy-mg-filter-nonchat-');

    const oidcFetchImpl: FetchImpl = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('metadata.google.internal')) {
        return jsonResponse({ access_token: 'mock-adc-token' });
      }
      if (url.includes('/publishers/*/models') || url.includes('/publishers/google/models')) {
        return jsonResponse({
          publisherModels: [
            { name: 'publishers/google/models/gemini-4.5-experimental', displayName: 'Gemini 4.5 Experimental', supportedActions: { openGenerationAiStudio: {} } },
            { name: 'publishers/google/models/gemini-2.5-flash-tts', displayName: 'Gemini 2.5 Flash TTS', supportedActions: { openGenerationAiStudio: {} } },
            { name: 'publishers/google/models/gemini-2.5-flash-image', displayName: 'Gemini 2.5 Flash Image', supportedActions: { openGenerationAiStudio: {} } },
            { name: 'publishers/google/models/imagen-3.0-generate-002', displayName: 'Imagen 3', supportedActions: { openGenerationAiStudio: {} } },
            { name: 'publishers/google/models/veo-2.0-generate-001', displayName: 'Veo 2', supportedActions: { openGenerationAiStudio: {} } },
            { name: 'publishers/google/models/text-embedding-005', displayName: 'Text Embedding 005', supportedActions: { openGenerationAiStudio: {} } },
            { name: 'publishers/google/models/gemini-2.0-flash-live-native-audio', displayName: 'Gemini Live Audio', supportedActions: { openGenerationAiStudio: {} } },
            { name: 'publishers/google/models/chirp-2', displayName: 'Chirp 2', supportedActions: { openGenerationAiStudio: {} } },
            { name: 'publishers/google/models/lyria-002', displayName: 'Lyria 2', supportedActions: { openGenerationAiStudio: {} } },
            { name: 'publishers/google/models/medlm-large', displayName: 'MedLM Large', supportedActions: { openGenerationAiStudio: {} } },
            { name: 'publishers/google/models/translation-llm', displayName: 'Translation LLM', supportedActions: { openGenerationAiStudio: {} } },
          ],
        });
      }
      if (url.includes('serviceusage.googleapis.com')) {
        return jsonResponse({ services: [] });
      }
      if (url.includes('/publishers/')) {
        return jsonResponse({ publisherModels: [] });
      }
      if (url.includes('/endpoints')) {
        return jsonResponse({ endpoints: [] });
      }
      return jsonResponse({});
    };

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
        bootstrapAdminEmail: TEST_ADMIN_EMAIL,
      },
      { oidcFetchImpl },
    );

    try {
      // Default discovery hides TTS / image / audio / embedding / media models
      const defaultRes = await app.inject({
        method: 'GET',
        url: `/api/v1/models/discover-model-garden?projectId=${TEST_GCP_PROJECT}&location=us-central1`,
        headers: ADMIN_HEADERS,
      });
      expect(defaultRes.statusCode).toBe(200);
      const defaultBody = defaultRes.json() as ModelGardenDiscoveryResponse;
      const defaultIds = defaultBody.presets.map((p) => p.modelId);
      expect(defaultIds).toContain('gemini-4.5-experimental');
      expect(defaultIds).not.toContain('gemini-2.5-flash-tts');
      expect(defaultIds).not.toContain('gemini-2.5-flash-image');
      expect(defaultIds).not.toContain('imagen-3.0-generate-002');
      expect(defaultIds).not.toContain('veo-2.0-generate-001');
      expect(defaultIds).not.toContain('text-embedding-005');
      expect(defaultIds).not.toContain('gemini-2.0-flash-live-native-audio');
      expect(defaultIds).not.toContain('chirp-2');
      expect(defaultIds).not.toContain('lyria-002');
      expect(defaultIds).not.toContain('medlm-large');
      expect(defaultIds).not.toContain('translation-llm');

      // Opt-in includeNonChat=true returns them when explicitly requested
      const fullRes = await app.inject({
        method: 'GET',
        url: `/api/v1/models/discover-model-garden?projectId=${TEST_GCP_PROJECT}&location=us-central1&includeNonChat=true`,
        headers: ADMIN_HEADERS,
      });
      expect(fullRes.statusCode).toBe(200);
      const fullBody = fullRes.json() as ModelGardenDiscoveryResponse;
      const fullIds = fullBody.presets.map((p) => p.modelId);
      expect(fullIds).toContain('gemini-2.5-flash-tts');
      expect(fullIds).toContain('gemini-2.5-flash-image');
      expect(fullIds).toContain('imagen-3.0-generate-002');
    } finally {
      await app.close();
    }
  });
});
