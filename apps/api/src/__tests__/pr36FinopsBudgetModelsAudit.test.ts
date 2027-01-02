import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import type { ModelCatalogEntry, User } from '@agy/shared';
import { SEED_BU_IDS, SEED_ORG_ID, SEED_TEAM_IDS, SEED_USER_IDS } from '../db/seed.js';
import { buildApp, type BuiltApp } from '../server.js';
import { dispatchAlert } from '../services/alertDispatcher.js';
import { BigQueryTelemetryService } from '../services/bigqueryTelemetry.js';
import { FALLBACK_LUA_SCRIPT } from '../services/budgetEngine.js';
import { describeScheduledChecks, runMaintenance } from '../services/maintenance.js';
import {
  checkModelGardenModelStatus,
  setDnsLookupForTests,
} from '../services/modelOnboardingService.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';
import { buildFocus12RecordsFromBuckets } from '../routes/finops.js';

function createMockRedis() {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();
  const mockRedis = {
    hset: async (key: string, fields: Record<string, string>) => {
      const existing = hashes.get(key) ?? {};
      hashes.set(key, { ...existing, ...fields });
      return Object.keys(fields).length;
    },
    hgetall: async (key: string) => ({ ...(hashes.get(key) ?? {}) }),
    set: async (key: string, val: string) => {
      kv.set(key, val);
      return 'OK';
    },
    get: async (key: string) => kv.get(key) ?? null,
    mget: async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null),
    del: async (key: string) => {
      kv.delete(key);
      hashes.delete(key);
      return 1;
    },
    lrange: async () => [],
    smembers: async () => [],
    expire: async () => 1,
    ping: async () => 'PONG',
    quit: async () => 'OK',
    disconnect: () => {},
    pipeline: () => {
      const ops: Array<() => void> = [];
      const pipe = {
        hset: (key: string, fields: Record<string, string>) => {
          ops.push(() => {
            const existing = hashes.get(key) ?? {};
            hashes.set(key, { ...existing, ...fields });
          });
          return pipe;
        },
        set: (key: string, val: string) => {
          ops.push(() => {
            kv.set(key, val);
          });
          return pipe;
        },
        del: (key: string) => {
          ops.push(() => {
            kv.delete(key);
            hashes.delete(key);
          });
          return pipe;
        },
        exec: async () => {
          for (const fn of ops) fn();
          return ops.map(() => [null, 'OK']);
        },
      };
      return pipe;
    },
  } as unknown as Redis;
  return { mockRedis, kv, hashes };
}

async function buildCookieForUser(built: BuiltApp, user: User): Promise<string> {
  const token = await createSessionToken(
    {
      userId: user.userId,
      email: user.email,
      role: user.role,
      sessionVersion: user.sessionVersion ?? 1,
    },
    built.services.sessionSecret,
  );
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

function makeBqJsonResponse(
  fields: Array<{ name: string; type: string }>,
  rows: Array<Array<string | number | null | Array<{ v: string }>>> = [],
): Response {
  return new Response(
    JSON.stringify({
      jobComplete: true,
      schema: { fields },
      rows: rows.map((cells) => ({
        f: cells.map((v) => ({ v: v === null ? null : Array.isArray(v) ? v : String(v) })),
      })),
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('PR36 Backend Budget, FinOps, BigQuery & Model-Sync Audit Remediation', () => {
  let built: BuiltApp | null = null;

  afterEach(async () => {
    setDnsLookupForTests(null);
    vi.restoreAllMocks();
    if (built) {
      await built.app.close();
      built = null;
    }
  });

  // =========================================================================
  // 1. BigQuery Telemetry SQL Fixes (APPROX_TOP_COUNT CTE, Probe Exclusions,
  //    SOC Export 25k Cap, Multi-Project + Partner SKU Billing Recon + Cache)
  // =========================================================================

  it('generates valid CTE SQL for mcpSql without UNNEST(APPROX_TOP_COUNT(...)) and excludes probes across queries', async () => {
    const capturedQueries: Array<{ sql: string; params: Array<{ name: string; parameterValue?: { value?: string } }> }> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        query?: string;
        queryParameters?: Array<{ name: string; parameterValue?: { value?: string } }>;
      };
      const sql = body.query ?? '';
      capturedQueries.push({ sql, params: body.queryParameters ?? [] });
      if (sql.includes('WITH per_server AS')) {
        return makeBqJsonResponse(
          [
            { name: 'mcp_server', type: 'STRING' },
            { name: 'tool_count', type: 'INT64' },
            { name: 'top_tools_csv', type: 'STRING' },
            { name: 'invocations', type: 'INT64' },
            { name: 'error_count', type: 'INT64' },
            { name: 'p95_duration_ms', type: 'FLOAT64' },
            { name: 'attributed_usd', type: 'FLOAT64' },
            { name: 'result_est_tokens', type: 'INT64' },
            { name: 'unique_users', type: 'INT64' },
          ],
          [['github-mcp', 2, 'search_code,get_pr', 15, 1, 210, 0.42, 4200, 3]],
        );
      }
      return makeBqJsonResponse([]);
    };

    const bq = new BigQueryTelemetryService(
      {
        bqFinopsTable: 'demo-finops-proj.ag_finops.inference_usage_events',
        bqToolUsageTable: 'demo-finops-proj.ag_finops.tool_usage_events',
        bqSocAuditTable: 'demo-finops-proj.ag_audit_prompts.prompt_audit_events',
        bqBillingExportTable: 'demo-billing-proj.billing.gcp_billing_export_v1_demo',
      },
      { fetchImpl: mockFetch, tokenFetcher: async () => 'mock-token' },
    );

    const rollup = await bq.getToolAnalyticsRollup({
      currentFilter: { sinceIso: '2026-12-01T00:00:00Z' },
      previousFilter: { sinceIso: '2026-11-01T00:00:00Z', untilIso: '2026-12-01T00:00:00Z' },
      timeZone: 'UTC',
      childScopeType: 'bu',
    });

    const mcpQuery = capturedQueries.find((q) => q.sql.includes('top_tools_csv'));
    expect(mcpQuery).toBeDefined();
    expect(mcpQuery!.sql).toContain('WITH per_server AS');
    expect(mcpQuery!.sql).toContain('AS top_tools_arr');
    expect(mcpQuery!.sql).toContain('UNNEST(top_tools_arr)');
    expect(mcpQuery!.sql).not.toMatch(/UNNEST\s*\(\s*APPROX_TOP_COUNT/i);
    expect(rollup!.mcpServers[0]).toMatchObject({
      mcpServer: 'github-mcp',
      topTools: ['search_code', 'get_pr'],
      invocations: 15,
    });

    capturedQueries.length = 0;
    await Promise.all([
      bq.getRunawayBurstOutliers(
        { sinceIso: '2026-12-01T00:00:00Z' },
        { minHourlyUsd: 5, minHourlyRequests: 10 },
      ),
      bq.getDailySpendSeries('2026-12-01T00:00:00Z', 'UTC'),
      bq.getModelSpendBreakdown('2026-12-01T00:00:00Z'),
    ]);
    expect(capturedQueries).toHaveLength(3);
    for (const q of capturedQueries) {
      expect(q.sql).toContain('__agy_probe_');
      expect(q.sql).toContain('ops-model-preflight');
    }
  });

  it('reconciles multi-project & partner AI SKUs with a 5-minute TTL cache in getBillingReconciliation', async () => {
    let callCount = 0;
    let lastSql = '';
    let lastParams: Array<{ name: string; parameterValue?: { value?: string } }> = [];
    let currentTimeMs = Date.parse('2026-12-24T12:00:00Z');

    const mockFetch: typeof fetch = async (_input, init) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        query?: string;
        queryParameters?: Array<{ name: string; parameterValue?: { value?: string } }>;
      };
      lastSql = body.query ?? '';
      lastParams = body.queryParameters ?? [];
      return makeBqJsonResponse(
        [
          { name: 'usage_date', type: 'STRING' },
          { name: 'gcp_billed_net_usd', type: 'FLOAT64' },
        ],
        [['2026-12-23', 142.5]],
      );
    };

    const bq = new BigQueryTelemetryService(
      {
        bqFinopsTable: 'finops-host-proj.ag_finops.inference_usage_events',
        bqSocAuditTable: '',
        bqBillingExportTable: 'billing-host-proj.billing.gcp_billing_export_v1_demo',
      },
      { fetchImpl: mockFetch, tokenFetcher: async () => 'mock-token', now: () => currentTimeMs },
    );

    const first = await bq.getBillingReconciliation('2026-12-18', null, {
      projectIds: ['vertex-model-proj-b', 'vertex-model-proj-a'],
    });
    expect(first?.get('2026-12-23')).toBe(142.5);
    expect(callCount).toBe(1);
    expect(lastSql).toContain("UNNEST(SPLIT(@projectIdsCsv, ','))");
    expect(lastSql).toContain('%anthropic%');
    expect(lastSql).toContain('%claude%');
    expect(lastSql).toContain('%model garden%');
    const csvParam = lastParams.find((p) => p.name === 'projectIdsCsv')?.parameterValue?.value;
    expect(csvParam).toBe('finops-host-proj,vertex-model-proj-a,vertex-model-proj-b');

    // Second call within 5 minutes hits cache
    currentTimeMs += 2 * 60 * 1000;
    const second = await bq.getBillingReconciliation('2026-12-18', null, {
      projectIds: ['vertex-model-proj-a', 'vertex-model-proj-b'],
    });
    expect(second?.get('2026-12-23')).toBe(142.5);
    expect(callCount).toBe(1);

    // After 5-minute TTL expires, queries again
    currentTimeMs += 4 * 60 * 1000;
    await bq.getBillingReconciliation('2026-12-18', null, {
      projectIds: ['vertex-model-proj-a', 'vertex-model-proj-b'],
    });
    expect(callCount).toBe(2);
  });

  it('exports >500 SOC audit rows on GET /api/v1/logs/soc/export.json and fails closed on traces missing scope attributes', async () => {
    let observedLimitParam: number | null = null;
    const totalRows = 620;
    const mockFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        query?: string;
        queryParameters?: Array<{ name: string; parameterValue?: { value?: string } }>;
      };
      const limStr = body.queryParameters?.find((p) => p.name === 'limit')?.parameterValue?.value;
      if (limStr) observedLimitParam = Number(limStr);
      const rows = Array.from({ length: totalRows }, (_, i) => [
        '2026-12-24T10:00:00.000Z',
        `req-${i}`,
        `trace-${i}`,
        'dev@example.com',
        SEED_BU_IDS.platform,
        SEED_TEAM_IDS.paymentsCore,
        'gemini-4-neon',
        'MASKED',
        'EMAIL_ADDRESS',
        '[]',
        'ok',
        'hash-1',
        totalRows,
      ]);
      return makeBqJsonResponse(
        [
          { name: 'event_ts', type: 'STRING' },
          { name: 'request_id', type: 'STRING' },
          { name: 'trace_id', type: 'STRING' },
          { name: 'user_email', type: 'STRING' },
          { name: 'bu_id', type: 'STRING' },
          { name: 'team_id', type: 'STRING' },
          { name: 'served_model', type: 'STRING' },
          { name: 'model_armor_verdict', type: 'STRING' },
          { name: 'detected_findings', type: 'STRING' },
          { name: 'redacted_prompt_json', type: 'STRING' },
          { name: 'redacted_response_text', type: 'STRING' },
          { name: 'client_ip_hash', type: 'STRING' },
          { name: '_total_count', type: 'INT64' },
        ],
        rows,
      );
    };

    const customBq = new BigQueryTelemetryService(
      {
        bqFinopsTable: '',
        bqSocAuditTable: 'demo-proj.ag_audit_prompts.prompt_audit_events',
        bqBillingExportTable: '',
      },
      { fetchImpl: mockFetch, tokenFetcher: async () => 'mock-token' },
    );

    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'pr36-soc-export-test-secret-0123456789abcdef',
      },
      { bqTelemetry: customBq },
    );

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);

    const exportRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/soc/export.json',
      headers: { cookie: adminCookie },
    });
    expect(exportRes.statusCode).toBe(200);
    const body = exportRes.json() as { count: number; events: unknown[] };
    expect(observedLimitParam).toBe(25_000);
    expect(body.count).toBe(totalRows);
    expect(body.events).toHaveLength(totalRows);

    // Trace lacking agy.team_id / agy.bu_id MUST fail closed (403) for team_manager & bu_admin
    await built.services.repo.insertTraceSpans('req-missing-scope-001', [
      {
        spanId: 'sp-1',
        traceId: 'trace-missing-scope-001',
        parentSpanId: null,
        name: 'gateway.proxy',
        service: 'litellm-gateway',
        startOffsetMs: 0,
        durationMs: 42,
        status: 'ok',
        attributes: { 'http.status_code': 200 },
      },
    ]);

    const teamMgr = (await built.services.repo.getUser(SEED_USER_IDS.david))!;
    const buAdmin = (await built.services.repo.getUser(SEED_USER_IDS.elena))!;

    const tmTraceRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/traces/trace-missing-scope-001',
      headers: { cookie: await buildCookieForUser(built, teamMgr) },
    });
    expect(tmTraceRes.statusCode).toBe(403);

    const buTraceRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/traces/trace-missing-scope-001',
      headers: { cookie: await buildCookieForUser(built, buAdmin) },
    });
    expect(buTraceRes.statusCode).toBe(403);
  });

  // =========================================================================
  // 2. Budget Engine: FALLBACK_LUA_SCRIPT Shadow vs Enforce, Uncapped 0%,
  //    Timezone Inflight, and Redis Model display_name + provider
  // =========================================================================

  it('evaluates enforcement_mode inside FALLBACK_LUA_SCRIPT loop, matches gateway/redis_budget.lua verbatim, reports uncapped scopes as 0% healthy, honors timezone inflight, and syncs display_name/provider + default_downgrade_model_id to Redis', async () => {
    // Verify FALLBACK_LUA_SCRIPT matches gateway/redis_budget.lua line-for-line (ignoring comments/blanks)
    const normalizeLua = (src: string) =>
      src
        .split('\n')
        .map((line) => line.trimEnd())
        .filter((line) => {
          const trimmed = line.trim();
          return trimmed.length > 0 && !trimmed.startsWith('--');
        })
        .join('\n');
    const canonicalLuaPath = path.resolve(process.cwd(), '../../gateway/redis_budget.lua');
    const canonicalLua = fs.readFileSync(canonicalLuaPath, 'utf8');
    expect(normalizeLua(FALLBACK_LUA_SCRIPT)).toBe(normalizeLua(canonicalLua));
    expect(FALLBACK_LUA_SCRIPT).toContain('shadow_action = "SHADOW_BLOCK"');
    expect(FALLBACK_LUA_SCRIPT).toContain('shadow_action = "SHADOW_DOWNGRADE"');
    expect(FALLBACK_LUA_SCRIPT).toContain('local key_ttl = tonumber(ARGV[10]) or 3900');
    expect(FALLBACK_LUA_SCRIPT).toContain(
      'return { action, triggered_scope, highest_pct, table.concat(new_alerts, ","), user_snap, "", 0, shadow_action, shadow_scope, min_rem_str, min_remaining_scope }',
    );
    expect(FALLBACK_LUA_SCRIPT).toContain('pending_alerts');
    expect(FALLBACK_LUA_SCRIPT).toContain(
      'local should_emit = (action ~= "BLOCK") or (item.scope_label == triggered_scope and item.is_hard_stop)',
    );

    // Pin Date so demo seeding aligns with the hardcoded 2026-12-24 timestamps regardless of when tests run.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T12:00:00Z') });
    try {
    const { mockRedis, hashes } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'pr36-budget-engine-secret-0123456789abcdef',
      },
      { redisClient: mockRedis },
    );

    // Redis agy:model:* carries display_name and provider
    const neonModel = (await built.services.repo.getModel('gemini-4-neon'))!;
    await built.services.budgetEngine.syncModelToRedis(neonModel);
    const redisModelHash = hashes.get('agy:model:gemini-4-neon');
    expect(redisModelHash?.display_name).toBe(neonModel.displayName);
    expect(redisModelHash?.provider).toBe(neonModel.provider);

    // Redis agy:ops:settings carries default_downgrade_model_id for Gateway parity
    const updatedOps = await built.services.repo.upsertOpsSettings({
      defaultDowngradeModelId: 'gemini-4-hydrogen',
      updatedBy: 'test',
    });
    await built.services.budgetEngine.syncOpsSettingsToRedis(updatedOps);
    expect(hashes.get('agy:ops:settings')?.default_downgrade_model_id).toBe('gemini-4-hydrogen');

    // Rate-limit BLOCK from Redis Lua must NEVER be downgraded to ALLOW even on a shadow scope
    const devForRl = (await built.services.repo.getUser(SEED_USER_IDS.elena))!;
    await built.services.repo.upsertBudgetPolicy('team', devForRl.teamId, {
      monthlyUsdLimit: 5000,
      monthlyUncapped: false,
      enforcementMode: 'shadow',
      rpmLimit: 1,
      updatedBy: 'test',
    });
    (mockRedis as unknown as { script: () => Promise<string>; evalsha: () => Promise<unknown[]> }).script =
      async () => 'mock-lua-sha';
    (mockRedis as unknown as { evalsha: () => Promise<unknown[]> }).evalsha = async () => [
      'BLOCK',
      'team_monthly',
      100,
      '',
      '',
      'RATE_LIMIT_RPM',
      45,
    ];
    const rlBlocked = await built.services.budgetEngine.checkAndReserve({
      user: devForRl,
      requestedModel: 'gemini-4-neon',
      estReserveMicroUsd: 100_000,
      now: new Date('2026-12-24T20:00:00Z'),
    });
    expect(rlBlocked.action).toBe('BLOCK');
    expect(rlBlocked.triggeredScope).toBe('team_monthly');

    // Transient BUDGET_RESERVED_IN_FLIGHT hold preserves retryAfterSec=5 and emits no exhausted alerts
    (mockRedis as unknown as { evalsha: () => Promise<unknown[]> }).evalsha = async () => [
      'BLOCK',
      'team_monthly',
      60,
      '',
      '',
      'BUDGET_RESERVED_IN_FLIGHT',
      5,
    ];
    const inflightBlocked = await built.services.budgetEngine.checkAndReserve({
      user: devForRl,
      requestedModel: 'gemini-4-neon',
      estReserveMicroUsd: 10_000_000_000,
      now: new Date('2026-12-24T20:00:00Z'),
    });
    expect(inflightBlocked.action).toBe('BLOCK');
    expect(inflightBlocked.rateLimitReason).toBe('BUDGET_RESERVED_IN_FLIGHT');
    expect(inflightBlocked.retryAfterSec).toBe(5);
    expect(inflightBlocked.alertsEmitted).toEqual([]);

    // Local BudgetEngine: test uncapped scope -> 0% healthy (NEVER 100% blocked) + shadow-vs-enforce
    await built.app.close();
    built = await buildApp({
      sqlitePath: ':memory:',
      seedMode: 'demo',
      authMode: 'local_pilot',
      sessionSecret: 'pr36-budget-local-secret-0123456789abcdef',
    });

    const devUser = (await built.services.repo.getUser(SEED_USER_IDS.elena))!;
    // Uncapped user monthly AND null dailyUsdLimit -> must report 0% and healthy
    await built.services.repo.upsertBudgetPolicy('user', devUser.userId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
      dailyUsdLimit: null,
      updatedBy: 'test',
    });
    await built.services.repo.upsertBudgetPolicy('team', devUser.teamId, {
      monthlyUsdLimit: 5000,
      monthlyUncapped: false,
      enforcementMode: 'enforce',
      updatedBy: 'test',
    });

    const uncappedCheck = await built.services.budgetEngine.checkAndReserve({
      user: devUser,
      requestedModel: 'gemini-4-neon',
      estReserveMicroUsd: 250_000,
      now: new Date('2026-12-24T20:00:00Z'),
    });
    expect(uncappedCheck.action).toBe('ALLOW');
    const dailySnap = uncappedCheck.scopesBefore.find((s) => s.scope === 'user_daily')!;
    const monthlySnap = uncappedCheck.scopesBefore.find((s) => s.scope === 'user_monthly')!;
    expect(dailySnap.pctBefore).toBe(0);
    expect(dailySnap.status).toBe('healthy');
    expect(monthlySnap.pctBefore).toBe(0);
    expect(monthlySnap.status).toBe('healthy');

    // Timezone-aware getLocalInflightMicroUsd: 2026-12-24T20:00:00Z is 2026-12-25 in Asia/Bangkok (+7)
    await built.services.repo.upsertOpsSettings({ defaultResetTimezone: 'Asia/Bangkok' });
    const tzNow = new Date('2026-12-24T20:00:00Z');
    const tzCheck = await built.services.budgetEngine.checkAndReserve({
      user: devUser,
      requestedModel: 'gemini-4-neon',
      estReserveMicroUsd: 300_000,
      now: tzNow,
    });
    expect(
      built.services.budgetEngine.getLocalInflightMicroUsd('user_daily', devUser.userId, tzNow, 1, 'Asia/Bangkok'),
    ).toBeGreaterThanOrEqual(300_000);

    const settled = await built.services.budgetEngine.settle(tzCheck, 10_000);
    const settledMonthly = settled.scopesAfter.find((s) => s.scope === 'user_monthly')!;
    const settledDaily = settled.scopesAfter.find((s) => s.scope === 'user_daily')!;
    expect(settledMonthly.pctAfter).toBe(0);
    expect(settledMonthly.status).toBe('healthy');
    expect(settledDaily.pctAfter).toBe(0);
    expect(settledDaily.status).toBe('healthy');

    // Lower-scope shadow ($0 hard-stop in shadow) MUST NOT bypass higher-scope enforce ($0 hard-stop in enforce)
    await built.services.repo.upsertBudgetPolicy('user', devUser.userId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: false,
      dailyUsdLimit: null,
      enforcementMode: 'shadow',
      updatedBy: 'test',
    });
    await built.services.repo.upsertBudgetPolicy('team', devUser.teamId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: false,
      enforcementMode: 'enforce',
      updatedBy: 'test',
    });
    const enforceWins = await built.services.budgetEngine.checkAndReserve({
      user: devUser,
      requestedModel: 'gemini-4-neon',
      estReserveMicroUsd: 100_000,
      now: new Date('2026-12-24T20:05:00Z'),
    });
    expect(enforceWins.action).toBe('BLOCK');
    expect(enforceWins.triggeredScope).toBe('team_monthly');
    } finally {
      vi.useRealTimers();
    }
  });

  // =========================================================================
  // 3. Top-Ups: Target-Scoped Concurrent Auto-Approve & Exact Grant-ID Revoke
  // =========================================================================

  it('serializes auto-approve by target (scopeType, scopeId) and revokes emergency top-ups by exact grantId', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      seedMode: 'demo',
      authMode: 'local_pilot',
      sessionSecret: 'pr36-topups-secret-0123456789abcdef',
    });

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const devUser = (await built.services.repo.getUser(SEED_USER_IDS.alex))!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);
    const devCookie = await buildCookieForUser(built, devUser);

    await built.services.repo.upsertOpsSettings({ topupAutoApproveMaxUsd: 50 });

    // Fire two concurrent auto-approve requests targeting the same user (one from dev, one from admin on behalf of dev)
    const [res1, res2] = await Promise.all([
      built.app.inject({
        method: 'POST',
        url: '/api/v1/topups',
        headers: { cookie: devCookie },
        payload: {
          scopeType: 'user',
          scopeId: devUser.userId,
          requestedUsd: 25,
          durationDays: 7,
          justification: 'Concurrent self-serve burst 1',
        },
      }),
      built.app.inject({
        method: 'POST',
        url: '/api/v1/topups',
        headers: { cookie: adminCookie },
        payload: {
          requesterUserId: orgAdmin.userId,
          scopeType: 'user',
          scopeId: devUser.userId,
          requestedUsd: 25,
          durationDays: 7,
          justification: 'Concurrent request by another requester for same target',
        },
      }),
    ]);

    expect(res1.statusCode).toBe(201);
    expect(res2.statusCode).toBe(201);
    const statuses = [res1.json().status, res2.json().status].sort();
    expect(statuses).toEqual(['approved', 'pending']);

    // Emergency top-up -> exact grantId matches audit requestId -> DELETE revokes the grant completely
    const emgRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: adminCookie },
      payload: {
        scopeType: 'team',
        scopeId: SEED_TEAM_IDS.paymentsCore,
        amountUsd: 120,
        durationDays: 3,
        reason: 'Incident mitigation burst capacity',
      },
    });
    expect(emgRes.statusCode).toBe(201);
    const emgBody = emgRes.json() as {
      topup: { requestId: string };
      policy: { tempTopupUsd: number; activeTopupGrants?: Array<{ requestId?: string; amountUsd: number }> };
    };
    expect(emgBody.topup?.requestId).toBeTruthy();
    expect(emgBody.policy.activeTopupGrants?.some((g) => g.requestId === emgBody.topup.requestId)).toBe(true);

    const revokeRes = await built.app.inject({
      method: 'DELETE',
      url: `/api/v1/topups/${emgBody.topup.requestId}`,
      headers: { cookie: adminCookie },
      payload: { reason: 'Incident resolved early' },
    });
    expect(revokeRes.statusCode).toBe(200);
    const revokedPolicy = await built.services.repo.getBudgetPolicy('team', SEED_TEAM_IDS.paymentsCore);
    expect(
      Boolean(revokedPolicy?.activeTopupGrants?.some((g) => g.requestId === emgBody.topup.requestId)),
    ).toBe(false);
    expect(revokedPolicy?.tempTopupUsd ?? 0).toBe(0);
  });

  // =========================================================================
  // 4. Maintenance Reverse-Drift Pruning, Active Resync & Degraded Reporting
  // =========================================================================

  it('prunes orphaned/disabled reverse-drift routes, resyncs or marks degraded on drift, and clamps SOC retention', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      seedMode: 'bootstrap',
      authMode: 'local_pilot',
      sessionSecret: 'pr36-maint-secret-0123456789abcdef',
    });

    // Add a disabled draft model that somehow still exists as a DB-backed route in LiteLLM
    await built.services.repo.createModel({
      modelId: 'claude-sonnet-5-5',
      displayName: 'Claude Sonnet 5.5 (Disabled Draft)',
      provider: 'anthropic',
      tier: 'pro',
      enabled: false,
      lifecycleStatus: 'draft',
      litellmModelId: 'lt-orphan-claude-55',
      inputUsdPer1m: 3,
      outputUsdPer1m: 15,
      cachedInputUsdPer1m: 0.3,
      thinkingOutputUsdPer1m: 15,
      longContextThreshold: 200_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: null,
    });

    const deletedIds: string[] = [];
    const registeredModels: string[] = [];
    const fakeLitellm = {
      isRemote: true,
      listDetailedModels: async () => [
        // Active 1P models except gemini-4-argon (missing -> forward drift!)
        { modelName: 'gemini-4-hydrogen', litellmModelId: 'lt-h', upstreamModel: 'vertex_ai/gemini-4-hydrogen', apiBase: null, isDbModel: false },
        { modelName: 'gemini-helium', litellmModelId: 'lt-he', upstreamModel: 'vertex_ai/gemini-helium', apiBase: null, isDbModel: false },
        { modelName: 'gemini-4-neon', litellmModelId: 'lt-n', upstreamModel: 'vertex_ai/gemini-4-neon', apiBase: null, isDbModel: false },
        { modelName: 'gemini-4-carbon', litellmModelId: 'lt-c', upstreamModel: 'vertex_ai/gemini-4-carbon', apiBase: null, isDbModel: false },
        // Reverse drift: disabled draft route + completely deleted catalog route
        { modelName: 'claude-sonnet-5-5', litellmModelId: 'lt-orphan-claude-55', upstreamModel: 'vertex_ai/claude-sonnet-5-5', apiBase: null, isDbModel: true },
        { modelName: 'deleted-legacy-model', litellmModelId: 'lt-orphan-deleted', upstreamModel: 'openai/deleted', apiBase: null, isDbModel: true },
      ],
      deleteRegisteredModel: async (id: string) => {
        deletedIds.push(id);
        return { deleted: true };
      },
      registerModel: async (payload: { model_name: string }) => {
        registeredModels.push(payload.model_name);
        throw new Error('simulated gateway 503 during resync');
      },
      invalidateGatewayCache: async () => ({ ok: true }),
    };

    // Retention clamp check: opsSettings = 90d, config.deployedPromptAuditRetentionDays = 30d
    await built.services.repo.upsertOpsSettings({ promptAuditRetentionDays: 90 });
    const purgeSpy = vi.spyOn(built.services.repo, 'purgeExpiredSocAuditEvents');

    const run = await runMaintenance({
      config: { ...built.services.config, deployedPromptAuditRetentionDays: 30 },
      repo: built.services.repo,
      bqTelemetry: built.services.bqTelemetry,
      budgetEngine: built.services.budgetEngine,
      litellmClient: fakeLitellm as never,
    });

    expect(deletedIds).toEqual(['lt-orphan-claude-55', 'lt-orphan-deleted']);
    expect(registeredModels).toContain('gemini-4-argon');
    expect(purgeSpy).toHaveBeenCalledWith(30);

    const reconTask = run.tasks.find((t) => t.id === 'model_reconciliation')!;
    expect(reconTask.ok).toBe(false);
    expect(reconTask.prunedModelIds).toEqual(['claude-sonnet-5-5', 'deleted-legacy-model']);
    expect(reconTask.driftedModelIds).toContain('gemini-4-argon');
    expect(run.ok).toBe(false);
    expect(describeScheduledChecks(run).status).toBe('degraded');
  });

  // =========================================================================
  // 5. Model Routes, Credential Vault, SSRF DNS Guard & Data-Sharing Metadata
  // =========================================================================

  it('recovers from 404 drift on PATCH /models, fails fast on vault createCredential error, blocks DNS-rebound webhooks, and detects data-sharing via metadata', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      seedMode: 'demo',
      authMode: 'local_pilot',
      sessionSecret: 'pr36-models-ssrf-secret-0123456789abcdef',
    });

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);

    // 5a. PATCH /models/:modelId falls back to registerModel when updateRegisteredModel returns 404 drift
    await built.services.repo.updateModel('gemini-4-neon', { litellmModelId: 'stale-drifted-id' });
    vi.spyOn(built.services.litellmClient, 'isRemote', 'get').mockReturnValue(true);
    vi.spyOn(built.services.litellmClient, 'updateRegisteredModel').mockRejectedValueOnce(
      new Error('LiteLLM HTTP 404: model not found'),
    );
    const regSpy = vi
      .spyOn(built.services.litellmClient, 'registerModel')
      .mockResolvedValueOnce({ litellmModelId: 're-registered-neon-id', synced: true });

    const patchRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/models/gemini-4-neon',
      headers: { cookie: adminCookie },
      payload: { inputUsdPer1m: 1.35 },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(regSpy).toHaveBeenCalledTimes(1);
    const updatedNeon = await built.services.repo.getModel('gemini-4-neon');
    expect(updatedNeon?.litellmModelId).toBe('re-registered-neon-id');

    // 5b. POST /model-credentials fails fast with 502 when createCredential returns ok === false
    vi.spyOn(built.services.litellmClient, 'createCredential').mockResolvedValueOnce({
      ok: false,
      credentialName: 'agy-cred-fail',
      error: 'LiteLLM vault unavailable',
    });
    const credFailRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/model-credentials',
      headers: { cookie: adminCookie },
      payload: {
        name: 'Failing Vault Key',
        provider: 'openai',
        storageMode: 'litellm_encrypted_vault',
        apiKey: 'sk-test-vault-failure-000000001',
      },
    });
    expect(credFailRes.statusCode).toBe(502);
    expect(credFailRes.json().code).toBe('LITELLM_CREDENTIAL_SYNC_FAILED');

    // 5c. DNS SSRF guard blocks DNS-rebound webhook hosts on /ops/test-webhook, /analytics/digest/send, and alertDispatcher
    setDnsLookupForTests(async () => [{ address: '169.254.169.254', family: 4 }]);

    const testWhRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/ops/test-webhook',
      headers: { cookie: adminCookie },
      payload: { channel: 'slack', webhookUrl: 'https://rebind.example.com/hook' },
    });
    expect(testWhRes.statusCode).toBe(400);
    expect(testWhRes.json().code).toBe('UNSAFE_WEBHOOK_URL');

    await built.services.repo.upsertOpsSettings({
      slackWebhookUrl: 'https://rebind.example.com/digest',
    });
    const digestRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/analytics/digest/send',
      headers: { cookie: adminCookie },
      payload: { target: 'slack', range: '7d' },
    });
    expect(digestRes.statusCode).toBe(400);
    expect(digestRes.json().code).toBe('UNSAFE_WEBHOOK_URL');

    const alertRes = await dispatchAlert(built.services, {
      category: 'test',
      severity: 'info',
      title: 'SSRF Test',
      summary: 'Should skip DNS-rebound webhook',
      text: 'Test body',
    });
    expect(alertRes.channels.find((c) => c.channel === 'slack')).toMatchObject({
      status: 'skipped',
      reason: 'unsafe_webhook_dns',
    });

    // Reset DNS-rebind stub before testing Google Cloud API metadata checks
    setDnsLookupForTests(null);

    // 5d. checkModelGardenModelStatus detects needs_data_sharing for non-'fable' Anthropic preview model via metadata
    const status = await checkModelGardenModelStatus(
      built.services,
      {
        publisher: 'anthropic',
        modelSlug: 'claude-next-preview-6-0',
        location: 'global',
        projectId: 'demo-project-123',
      },
      {
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes('metadata.google.internal')) {
            return new Response(JSON.stringify({ access_token: 'mock-tok' }), { status: 200 });
          }
          if (url.includes(':check')) {
            return new Response(JSON.stringify({ accepted: true }), { status: 200 });
          }
          if (url.includes(':fetchPublisherModelConfig')) {
            return new Response(JSON.stringify({ dataSharingEnabledProvider: 'PROVIDER_UNSPECIFIED' }), { status: 200 });
          }
          if (url.includes('/services/')) {
            return new Response(JSON.stringify({ state: 'ENABLED' }), { status: 200 });
          }
          if (url.includes('/publishers/anthropic/models/claude-next-preview-6-0')) {
            return new Response(
              JSON.stringify({
                name: 'publishers/anthropic/models/claude-next-preview-6-0',
                launchStage: 'PUBLIC_PREVIEW',
              }),
              { status: 200 },
            );
          }
          return new Response('{}', { status: 404 });
        },
      },
    );
    expect(status.gcpEnablementStatus).toBe('needs_data_sharing');
  });

  // =========================================================================
  // 6. FOCUS 1.2 Rate Cards (Higher Historical Price & Zero Double-Discount)
  // =========================================================================

  it('applies historical rate cards higher than current catalog and avoids double-discounting negotiated unit prices', () => {
    const catalogById = new Map<string, ModelCatalogEntry>([
      [
        'gemini-4-neon',
        {
          modelId: 'gemini-4-neon',
          displayName: 'Gemini 4 Neon',
          provider: 'google',
          tier: 'pro',
          enabled: true,
          inputUsdPer1m: 1.25,
          outputUsdPer1m: 10.0,
          cachedInputUsdPer1m: 0.125,
          thinkingOutputUsdPer1m: 10.0,
          longContextThreshold: 200_000,
          longContextMultiplier: 1.0,
          downgradeTargetModelId: 'gemini-4-hydrogen',
        },
      ],
    ]);

    const baseBucket = {
      usageDate: '2026-12-10',
      orgId: 'org-1',
      buId: 'bu-1',
      teamId: 'team-1',
      userId: 'user-1',
      userEmail: 'dev@example.com',
      clientSurface: 'antigravity',
      requestedModel: 'gemini-4-neon',
      servedModel: 'gemini-4-neon',
      budgetAction: 'ALLOW' as const,
      requestCount: 1,
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      estimatedUsd: 1.25,
      hasSettledCost: true,
      totalLatencyMs: 500,
      telemetrySource: 'custom_logs' as const,
      authMethod: 'gateway_key' as const,
    };

    // Case A: Negotiated rate card with unit price $1.00 and contractedDiscountPct: 20 -> must NOT double-discount to $0.80
    const negotiatedRows = buildFocus12RecordsFromBuckets({
      buckets: [baseBucket],
      rangeStartDate: '2026-12-01',
      rangeEndDate: '2026-12-31',
      billingPeriodStart: '2026-12-01T00:00:00Z',
      billingPeriodEnd: '2027-01-01T00:00:00Z',
      orgId: 'org-1',
      orgName: 'Demo Org',
      buById: new Map([['bu-1', { name: 'Platform', costCenter: 'CC-100' }]]),
      teamById: new Map([['team-1', { name: 'Core' }]]),
      catalogById,
      pricingHistory: [
        {
          pricingId: 'rc-neg',
          modelId: 'gemini-4-neon',
          effectiveFrom: '2026-12-01',
          inputUsdPer1m: 1.0,
          outputUsdPer1m: 8.0,
          cachedInputUsdPer1m: 0.1,
          thinkingOutputUsdPer1m: 8.0,
          contractedDiscountPct: 20,
          pricingCategory: 'Negotiated',
          note: 'Negotiated net unit price',
          createdBy: 'admin@example.com',
          createdAt: '2026-12-01T00:00:00Z',
        },
      ],
    });
    expect(negotiatedRows).toHaveLength(1);
    expect(negotiatedRows[0]!.ContractedCost).toBe(1.0);
    expect(negotiatedRows[0]!.EffectiveCost).toBe(1.0);
    expect(negotiatedRows[0]!.ListCost).toBe(1.25);
    expect(negotiatedRows[0]!.PricingCategory).toBe('Negotiated');

    // Case B: Historical Standard rate card priced HIGHER ($6.00/1M) than today's catalog ($1.25/1M)
    const higherHistRows = buildFocus12RecordsFromBuckets({
      buckets: [baseBucket],
      rangeStartDate: '2026-12-01',
      rangeEndDate: '2026-12-31',
      billingPeriodStart: '2026-12-01T00:00:00Z',
      billingPeriodEnd: '2027-01-01T00:00:00Z',
      orgId: 'org-1',
      orgName: 'Demo Org',
      buById: new Map([['bu-1', { name: 'Platform', costCenter: 'CC-100' }]]),
      teamById: new Map([['team-1', { name: 'Core' }]]),
      catalogById,
      pricingHistory: [
        {
          pricingId: 'rc-hist',
          modelId: 'gemini-4-neon',
          effectiveFrom: '2026-12-01',
          inputUsdPer1m: 6.0,
          outputUsdPer1m: 20.0,
          cachedInputUsdPer1m: 0.6,
          thinkingOutputUsdPer1m: 20.0,
          contractedDiscountPct: 0,
          pricingCategory: 'Standard',
          note: 'Pre-price-drop historical rate',
          createdBy: 'admin@example.com',
          createdAt: '2026-12-01T00:00:00Z',
        },
      ],
    });
    expect(higherHistRows).toHaveLength(1);
    expect(higherHistRows[0]!.EffectiveCost).toBe(6.0);
    expect(higherHistRows[0]!.ListCost).toBe(6.0);
    expect(higherHistRows[0]!.ListUnitPrice).toBe(6.0);
  });

  // =========================================================================
  // 7. Commitments (No Double-Counting + Date Bounds), Period Lock 409,
  //    Rebalance Concurrency, Executive Report Isolation & Efficiency Tenant Isolation
  // =========================================================================

  it('prevents commitment double-counting, enforces period lock 409 on backdated rate cards, guards rebalance TOCTOU, and isolates bu_admin reports & top-ups', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      seedMode: 'demo',
      authMode: 'local_pilot',
      sessionSecret: 'pr36-finops-advanced-secret-0123456789abcdef',
    });

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const buAdmin = (await built.services.repo.getUser(SEED_USER_IDS.elena))!; // Platform BU admin
    const adminCookie = await buildCookieForUser(built, orgAdmin);
    const buCookie = await buildCookieForUser(built, buAdmin);

    const now = new Date();
    const curMonth = now.toISOString().slice(0, 7);
    const todayIso = now.toISOString();

    // Seed a deterministic Gemini spend event today
    await built.services.repo.insertFinOpsEvent({
      eventId: 'ev-commit-01',
      eventTs: todayIso,
      requestId: 'req-commit-01',
      traceId: 'trace-commit-01',
      orgId: SEED_ORG_ID,
      buId: SEED_BU_IDS.platform,
      teamId: SEED_TEAM_IDS.paymentsCore,
      userId: SEED_USER_IDS.alex,
      userEmail: 'alex@example.com',
      requestedModel: 'gemini-4-neon',
      servedModel: 'gemini-4-neon',
      provider: 'google',
      wasDowngraded: false,
      inputTokens: 100_000,
      cachedInputTokens: 0,
      outputTokens: 50_000,
      thinkingTokens: 0,
      costMicroUsd: 50_000_000, // $50
      estimatedUsd: 50,
      cacheSavingsUsd: 0,
      budgetAction: 'ALLOW',
      triggeredScope: null,
      httpStatus: 200,
      latencyMs: 320,
      clientSurface: 'antigravity',
    });

    // Create two overlapping active pools (specific gemini + broad google) AND one expired-date pool
    await built.services.repo.createCommitmentPool({
      name: 'Specific Gemini CUD',
      provider: 'google',
      modelFamily: 'gemini',
      commitmentType: 'gcp_cud',
      monthlyCommitmentUsd: 500,
      discountPct: 25,
      effectiveFrom: '2025-01-01',
      status: 'active',
    });
    await built.services.repo.createCommitmentPool({
      name: 'Broad Google Pool',
      provider: 'google',
      commitmentType: 'gcp_cud',
      monthlyCommitmentUsd: 500,
      discountPct: 10,
      effectiveFrom: '2025-01-01',
      status: 'active',
    });
    await built.services.repo.createCommitmentPool({
      name: 'Future Pool Out Of Bounds',
      provider: 'google',
      commitmentType: 'gcp_cud',
      monthlyCommitmentUsd: 500,
      discountPct: 30,
      effectiveFrom: '2099-01-01',
      status: 'active',
    });

    const commitRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/finops/commitments',
      headers: { cookie: adminCookie },
    });
    expect(commitRes.statusCode).toBe(200);
    const commitData = commitRes.json() as {
      commitments: Array<{ name: string; realizedSpendUsd: number }>;
      summary: { activePoolsCount: number; totalRealizedSpendUsd: number };
    };
    const specificPool = commitData.commitments.find((c) => c.name === 'Specific Gemini CUD')!;
    const broadPool = commitData.commitments.find((c) => c.name === 'Broad Google Pool')!;
    const futurePool = commitData.commitments.find((c) => c.name === 'Future Pool Out Of Bounds')!;

    expect(specificPool.realizedSpendUsd).toBeGreaterThanOrEqual(50);
    // Broad pool must NOT double-count the Gemini buckets already attributed to Specific Gemini CUD!
    expect(broadPool.realizedSpendUsd).toBe(0);
    // Out-of-bounds future pool gets $0 and is excluded from activePoolsCount
    expect(futurePool.realizedSpendUsd).toBe(0);
    expect(commitData.summary.activePoolsCount).toBe(2);

    // Executive report for bu_admin omits org-wide commitment pools
    const buExecRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/finops/executive-report?format=json&month=${curMonth}`,
      headers: { cookie: buCookie },
    });
    expect(buExecRes.statusCode).toBe(200);
    expect(buExecRes.json().commitments.items).toEqual([]);
    expect(buExecRes.json().commitments.summary.activePoolsCount).toBe(0);

    // Period Lock -> reject backdated rate-card mutation with 409 PERIOD_LOCKED
    const lockRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/period-locks',
      headers: { cookie: adminCookie },
      payload: { billingMonth: '2026-10', status: 'locked' },
    });
    expect(lockRes.statusCode).toBe(200);

    const backdateRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/rate-cards',
      headers: { cookie: adminCookie },
      payload: {
        modelId: 'gemini-4-neon',
        effectiveFrom: '2026-10-15T00:00:00.000Z',
        inputUsdPer1m: 0.9,
        outputUsdPer1m: 4.0,
        cachedInputUsdPer1m: 0.1,
        thinkingOutputUsdPer1m: 4.0,
        contractedDiscountPct: 10,
        pricingCategory: 'Negotiated',
      },
    });
    expect(backdateRes.statusCode).toBe(409);
    expect(backdateRes.json().code).toBe('PERIOD_LOCKED');

    // Concurrent Rebalance TOCTOU: give team exactly $200 headroom above current spend,
    // then fire two concurrent $150 rebalances -> strictly ONE succeeds (200) and ONE fails (400)
    const monthStartIso = `${curMonth}-01T00:00:00.000Z`;
    const teamSpendMicro = await built.services.repo.getSingleScopeSpendMicroUsd(
      'team_monthly',
      SEED_TEAM_IDS.paymentsCore,
      monthStartIso,
    );
    const teamCapWith200Headroom = Math.ceil(teamSpendMicro / 1_000_000) + 200;
    await built.services.repo.upsertBudgetPolicy('team', SEED_TEAM_IDS.paymentsCore, {
      monthlyUsdLimit: teamCapWith200Headroom,
      monthlyUncapped: false,
      updatedBy: 'test',
    });
    const [reb1, reb2] = await Promise.all([
      built.app.inject({
        method: 'POST',
        url: '/api/v1/finops/rebalance',
        headers: { cookie: adminCookie },
        payload: {
          fromScopeType: 'team',
          fromScopeId: SEED_TEAM_IDS.paymentsCore,
          toScopeType: 'team',
          toScopeId: SEED_TEAM_IDS.cloudInfra,
          amountUsd: 150,
          reason: 'Concurrent rebalance test A',
        },
      }),
      built.app.inject({
        method: 'POST',
        url: '/api/v1/finops/rebalance',
        headers: { cookie: adminCookie },
        payload: {
          fromScopeType: 'team',
          fromScopeId: SEED_TEAM_IDS.paymentsCore,
          toScopeType: 'team',
          toScopeId: SEED_TEAM_IDS.cloudInfra,
          amountUsd: 150,
          reason: 'Concurrent rebalance test B',
        },
      }),
    ]);
    const rebCodes = [reb1.statusCode, reb2.statusCode].sort();
    expect(rebCodes).toEqual([200, 400]);

    // Cross-tenant top-up isolation on GET /api/v1/analytics/efficiency:
    // Create 3 approved top-ups in Digital BU (other tenant!) — Platform BU admin MUST NOT see them!
    for (let i = 0; i < 3; i += 1) {
      await built.services.repo.createTopUpRequest({
        requesterUserId: SEED_USER_IDS.marcus,
        scopeType: 'team',
        scopeId: SEED_TEAM_IDS.webChannels,
        requestedUsd: 500,
        durationDays: 7,
        justification: `Web Channels burst ${i}`,
        status: 'approved',
        approverEmail: 'admin@example.com',
        decidedAt: todayIso,
        createdAt: todayIso,
      });
    }
    const effRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/efficiency?range=30d',
      headers: { cookie: buCookie },
    });
    expect(effRes.statusCode).toBe(200);
    const effJson = effRes.json() as {
      recommendations: Array<{ id: string; title: string; detail: string }>;
    };
    const leakedDigitalRec = effJson.recommendations.find((r) =>
      `${r.title} ${r.detail}`.toLowerCase().includes('web channels'),
    );
    expect(leakedDigitalRec).toBeUndefined();
  });

  // =========================================================================
  // 8. Tools Catalog-Rate Blended Input Price, Home DAU Union & Overview Fixes
  // =========================================================================

  it('computes tools blendedInputUsdPer1m directly from observed catalog rates without 0.55/clamp and flags fallback pricing', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      seedMode: 'bootstrap',
      authMode: 'local_pilot',
      sessionSecret: 'pr36-tools-rate-secret-0123456789abcdef',
    });

    const orgAdmin = (await built.services.repo.listUsers())[0]!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);
    const nowIso = new Date().toISOString();

    // Add a high-rate custom model ($50/1M input — would previously have been clamped to $20 and multiplied by 0.55!)
    await built.services.repo.createModel({
      modelId: 'ultra-research-model',
      displayName: 'Ultra Research Model',
      provider: 'google',
      tier: 'frontier',
      enabled: true,
      inputUsdPer1m: 50,
      outputUsdPer1m: 100,
      cachedInputUsdPer1m: 5,
      thinkingOutputUsdPer1m: 100,
      longContextThreshold: 200_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: null,
    });

    await built.services.repo.insertFinOpsEvent({
      eventId: 'ev-tool-rate-1',
      eventTs: nowIso,
      requestId: 'req-tool-rate-1',
      traceId: 'trace-tool-rate-1',
      orgId: orgAdmin.orgId,
      buId: orgAdmin.buId,
      teamId: orgAdmin.teamId,
      userId: orgAdmin.userId,
      userEmail: orgAdmin.email,
      requestedModel: 'ultra-research-model',
      servedModel: 'ultra-research-model',
      provider: 'google',
      wasDowngraded: false,
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      outputTokens: 10_000,
      thinkingTokens: 0,
      toolSchemaEstTokens: 100_000,
      costMicroUsd: 51_000_000,
      estimatedUsd: 51,
      cacheSavingsUsd: 0,
      budgetAction: 'ALLOW',
      triggeredScope: null,
      httpStatus: 200,
      latencyMs: 400,
      clientSurface: 'antigravity',
    });

    const toolsRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/tools?range=7d',
      headers: { cookie: adminCookie },
    });
    expect(toolsRes.statusCode).toBe(200);
    const toolsJson = toolsRes.json() as {
      summary: { estimatedToolTokenTaxUsd: number; hasFallbackPricing?: boolean };
      hasFallbackPricing?: boolean;
    };
    // 100,000 schema tokens at $50/1M input = $5.00 exact (neither clamped at $20=$2 nor multiplied by 0.55!)
    expect(toolsJson.summary.estimatedToolTokenTaxUsd).toBeCloseTo(5.0, 2);
    expect(toolsJson.hasFallbackPricing).toBeUndefined();
  });

  it('unions distinct active users between Gateway and Direct Vertex on /home, hydrates Redis spend on /overview, and reports partial credential rotation failures', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const mockBq = {
      isFinOpsEnabled: true,
      isSocEnabled: false,
      isToolUsageEnabled: false,
      isBillingExportEnabled: false,
      finopsTableFqn: 'demo.ag_finops.inference_usage_events',
      finopsProjectId: 'demo',
      socTableFqn: '',
      getHomeSummaryAggregates: async () => ({
        dailyModelBuckets: [
          {
            usageDate: today,
            orgId: SEED_ORG_ID,
            buId: SEED_BU_IDS.platform,
            teamId: SEED_TEAM_IDS.paymentsCore,
            userId: SEED_USER_IDS.elena,
            userEmail: 'elena@example.com',
            clientSurface: 'antigravity',
            requestedModel: 'gemini-4-neon',
            servedModel: 'gemini-4-neon',
            budgetAction: 'ALLOW' as const,
            requestCount: 1,
            inputTokens: 1000,
            cachedInputTokens: 0,
            outputTokens: 500,
            thinkingTokens: 0,
            estimatedUsd: 1.0,
            hasSettledCost: true,
            totalLatencyMs: 200,
            telemetrySource: 'custom_logs' as const,
            authMethod: 'gateway_key' as const,
          },
        ],
        childSpend: [],
        dailyActiveUsers: new Map([[today, 1]]),
        dailyActiveUserIds: new Map([[today, new Set([SEED_USER_IDS.elena])]]),
        userSummary: [
          { userId: SEED_USER_IDS.elena, monthSpendUsd: 1.0, hadMonthEvent: true, had7dEvent: true },
        ],
      }),
      getDirectVertexPaygBuckets: async () => ({
        configured: true,
        mode: 'direct_table' as const,
        targetTable: 'demo.ag_finops.vertex_direct_logs',
        hourly: Array.from({ length: 24 }, (_, hour) => ({
          hour: `${String(hour).padStart(2, '0')}:00`,
          hourUtc: `${String(hour).padStart(2, '0')}:00`,
          requests: 0,
          totalTokens: 0,
          spendUsd: 0,
        })),
        lastEventAt: null,
        buckets: [
          {
            usageDate: today,
            orgId: SEED_ORG_ID,
            buId: SEED_BU_IDS.platform,
            teamId: SEED_TEAM_IDS.paymentsCore,
            userId: SEED_USER_IDS.marcus,
            userEmail: 'marcus@example.com',
            clientSurface: 'antigravity-direct',
            requestedModel: 'gemini-4-neon',
            servedModel: 'gemini-4-neon',
            budgetAction: 'ALLOW' as const,
            requestCount: 1,
            inputTokens: 1000,
            cachedInputTokens: 0,
            outputTokens: 500,
            thinkingTokens: 0,
            estimatedUsd: 1.5,
            hasSettledCost: true,
            totalLatencyMs: 200,
            telemetrySource: 'antigravity_direct' as const,
            authMethod: 'vertex_direct_payg' as const,
          },
        ],
      }),
      getEfficiencyAndFrictionSignals: async () => [],
      getScopeSpendSummary: async () => ({
        monthlyByUser: new Map(),
        dailyByUser: new Map(),
        monthlyByTeam: new Map(),
        monthlyByBu: new Map(),
        monthlyByOrg: new Map(),
      }),
      getUsageAnalyticsBuckets: async () => [],
      getHourlyDemandSeries: async () => [],
      getDailyHeatmapSummary: async () => [],
    };

    const { mockRedis, kv } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'pr36-home-overview-secret-0123456789abcdef',
      },
      { bqTelemetry: mockBq as never, redisClient: mockRedis },
    );

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);

    await built.services.repo.upsertOpsSettings({
      bqAgyVertexDirectTable: 'demo.ag_finops.vertex_direct_logs',
    });

    // 1. /api/v1/home unions Gateway user (elena) + Direct Vertex user (marcus) -> 2 (not Math.max(1,1)=1)
    const homeRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/home',
      headers: { cookie: adminCookie },
    });
    expect(homeRes.statusCode).toBe(200);
    const todayPoint = (homeRes.json().dailySeries as Array<{ date: string; activeUsers: number }>).find(
      (p) => p.date === today,
    );
    expect(todayPoint?.activeUsers).toBe(2);

    // 2. /api/v1/overview hydrates live Redis user spend into activeBlocksCount
    const monthKey = today.slice(0, 7);
    await built.services.repo.upsertBudgetPolicy('user', SEED_USER_IDS.elena, {
      monthlyUsdLimit: 10,
      monthlyUncapped: false,
      dailyUsdLimit: null,
      hardStopPct: 100,
      updatedBy: 'test',
    });
    kv.set(`agy:spend:user_monthly:${SEED_USER_IDS.elena}:${monthKey}`, String(15_000_000)); // $15 > $10 cap
    const ovRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/overview?range=7d',
      headers: { cookie: adminCookie },
    });
    expect(ovRes.statusCode).toBe(200);
    expect(ovRes.json().kpis.activeBlocksCount).toBeGreaterThanOrEqual(1);

    // 3. Credential rotation reports partial/full Gateway route sync failures without marking verified
    const cred = await built.services.repo.createProviderCredential({
      credentialId: 'cred-rot-fail',
      name: 'Rotate Failure Test Cred',
      provider: 'openai',
      storageMode: 'gcp_secret_manager',
      secretManagerRef: 'projects/demo/secrets/agy-ext-openai-key/versions/1',
      status: 'verified',
      createdBy: orgAdmin.email,
    });
    await built.services.repo.createModel({
      modelId: 'ext-rot-model',
      displayName: 'External Rotate Model',
      provider: 'openai',
      publisherId: 'openai',
      tier: 'pro',
      enabled: true,
      deploymentBackend: 'external_provider_key',
      wireProtocol: 'openai',
      upstreamModelId: 'openai/gpt-test',
      credentialId: cred.credentialId,
      litellmModelId: 'lt-ext-rot-1',
      inputUsdPer1m: 2,
      outputUsdPer1m: 10,
      cachedInputUsdPer1m: 0.2,
      thinkingOutputUsdPer1m: 10,
      longContextThreshold: 200_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: null,
    });
    vi.spyOn(built.services.litellmClient, 'isRemote', 'get').mockReturnValue(true);
    vi.spyOn(built.services.litellmClient, 'updateRegisteredModel').mockRejectedValueOnce(
      new Error('LiteLLM 503 route update failed'),
    );
    vi.spyOn(built.services.litellmClient, 'invalidateGatewayCache').mockResolvedValue({ ok: true });

    const rotRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/model-credentials/${cred.credentialId}/rotate`,
      headers: { cookie: adminCookie },
      payload: {
        secretManagerRef: 'projects/demo/secrets/agy-ext-openai-key/versions/2',
        skipLiveTest: true,
      },
    });
    expect(rotRes.statusCode).toBe(502);
    const rotBody = rotRes.json();
    expect(rotBody.partialSyncFailure).toBe(true);
    expect(rotBody.code).toBe('LITELLM_PARTIAL_SYNC_FAILED');
    const afterCred = await built.services.repo.getProviderCredential(cred.credentialId);
    expect(afterCred?.status).toBe('error');
  });
});
