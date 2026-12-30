import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import type { User } from '@agy/shared';
import {
  BigQueryTelemetryService,
  roundIsoToUtcDayStart,
  type MonthlyUsageRollupRow,
} from '../services/bigqueryTelemetry.js';
import {
  buildBrokerPersonalUsage,
  fetchPersonalRecentRequests,
} from '../services/personalUsageService.js';
import { buildApp, type BuiltApp } from '../server.js';

interface RecordedBqCall {
  query: string;
  params: Record<string, string>;
}

function createMockRedis() {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();

  const mockRedis = {
    hset: async (key: string, fields: Record<string, string>) => {
      hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
      return Object.keys(fields).length;
    },
    hgetall: async (key: string) => ({ ...(hashes.get(key) ?? {}) }),
    set: async (key: string, val: string, ...args: Array<string | number>) => {
      const hasNx = args.some((a) => String(a).toUpperCase() === 'NX');
      if (hasNx && kv.has(key)) return null;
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
    incr: async (key: string) => {
      const next = (Number.parseInt(kv.get(key) ?? '0', 10) || 0) + 1;
      kv.set(key, String(next));
      return next;
    },
    expire: async () => 1,
    ping: async () => 'PONG',
    quit: async () => 'OK',
    disconnect: () => {},
    pipeline: () => {
      const ops: Array<() => void> = [];
      const pipe = {
        hset: (key: string, fields: Record<string, string>) => {
          ops.push(() => hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields }));
          return pipe;
        },
        set: (key: string, val: string) => {
          ops.push(() => kv.set(key, val));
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

  return { mockRedis, kv };
}

function makeBqJsonResponse(rows: Array<Record<string, string | null>>) {
  const names = Object.keys(rows[0] ?? {});
  return Response.json({
    jobComplete: true,
    schema: { fields: names.map((name) => ({ name, type: 'STRING' })) },
    rows: rows.map((r) => ({ f: names.map((n) => ({ v: r[n] })) })),
  });
}

function createFakeBqService(
  handler: (call: RecordedBqCall) => Array<Record<string, string | null>> | Promise<Array<Record<string, string | null>>>,
  options?: { initialNowMs?: number; includeToolTable?: boolean; billingTable?: string },
) {
  let nowMs = options?.initialNowMs ?? Date.UTC(2026, 11, 30, 5, 4, 22, 123);
  const calls: RecordedBqCall[] = [];
  const bq = new BigQueryTelemetryService(
    {
      bqFinopsTable: 'demo-proj.ag_finops.inference_usage_events',
      bqToolUsageTable:
        options?.includeToolTable === false ? '' : 'demo-proj.ag_finops.tool_usage_events',
      bqSocAuditTable: '',
      bqBillingExportTable: options?.billingTable ?? '',
    },
    {
      now: () => nowMs,
      tokenFetcher: async () => 'test-token',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          query?: string;
          queryParameters?: Array<{ name?: string; parameterValue?: { value?: string } }>;
        };
        const params: Record<string, string> = {};
        for (const p of body.queryParameters ?? []) {
          if (p.name) params[p.name] = String(p.parameterValue?.value ?? '');
        }
        const call: RecordedBqCall = { query: body.query ?? '', params };
        calls.push(call);
        const rows = await handler(call);
        return makeBqJsonResponse(rows);
      },
    },
  );
  return {
    bq,
    calls,
    getNow: () => nowMs,
    advanceMs: (ms: number) => {
      nowMs += ms;
    },
  };
}

let activeApps: BuiltApp[] = [];

async function startTestApp(
  bqTelemetry: BigQueryTelemetryService,
  redisClient: Redis,
  configOverrides?: Record<string, unknown>,
): Promise<BuiltApp> {
  const built = await buildApp(
    {
      nodeEnv: 'test',
      logLevel: 'silent',
      sqlitePath: ':memory:',
      databaseUrl: '',
      redisUrl: '',
      litellmInternalUrl: '',
      authMode: 'gcp_identity',
      trustIapHeaders: true,
      seedMode: 'bootstrap',
      bootstrapAdminEmail: 'admin1@example.test',
      ...configOverrides,
    },
    { bqTelemetry, redisClient },
  );
  activeApps.push(built);
  return built;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const built of activeApps) {
    await built.app.close();
  }
  activeApps = [];
});

async function seedTwoDevsAndSecondAdmin(built: BuiltApp) {
  const org = (await built.services.repo.listOrganizations())[0]!;
  const bu = (await built.services.repo.listBusinessUnits())[0]!;
  const team = (await built.services.repo.listTeams())[0]!;
  const users = await built.services.repo.listUsers({ status: 'active' });
  const admin1 = users.find((u) => u.email === 'admin1@example.test')!;

  const dev1 = await built.services.repo.createUser({
    orgId: org.orgId,
    buId: bu.buId,
    teamId: team.teamId,
    email: 'dev1@example.test',
    displayName: 'Dev One',
    role: 'developer',
  });
  const dev2 = await built.services.repo.createUser({
    orgId: org.orgId,
    buId: bu.buId,
    teamId: team.teamId,
    email: 'dev2@example.test',
    displayName: 'Dev Two',
    role: 'developer',
  });
  const admin2 = await built.services.repo.createUser({
    orgId: org.orgId,
    buId: bu.buId,
    teamId: team.teamId,
    email: 'admin2@example.test',
    displayName: 'Admin Two',
    role: 'org_admin',
  });
  await built.services.repo.upsertBudgetPolicy('user', dev1.userId, {
    dailyUsdLimit: 20,
    monthlyUsdLimit: 100,
    monthlyUncapped: false,
    alertPct1: 70,
    alertPct2: 85,
    downgradePct: 90,
    hardStopPct: 100,
  });
  return { org, bu, team, admin1, admin2, dev1, dev2 };
}

describe('Release 1 Item #3: personal usage BigQuery bounds, shared rollup, and includeDetails', () => {
  it('runs zero BigQuery queries when buildBrokerPersonalUsage is called with includeDetails: false', async () => {
    const fixedNow = new Date('2026-12-30T05:04:22.789Z');
    const { mockRedis, kv } = createMockRedis();
    const { bq, calls } = createFakeBqService(() => {
      throw new Error('BigQuery must not be called when includeDetails is false');
    });
    const built = await startTestApp(bq, mockRedis);
    const { dev1 } = await seedTwoDevsAndSecondAdmin(built);

    // Seed Redis live counters ($3.50 today, $12.25 month)
    kv.set(`agy:spend:user_daily:${dev1.userId}:2026-12-30`, '3500000');
    kv.set(`agy:spend:user_monthly:${dev1.userId}:2026-12`, '12250000');

    const usage = await buildBrokerPersonalUsage(built.services, dev1, null, {
      includeDetails: false,
      now: fixedNow,
    });

    expect(calls).toHaveLength(0);
    expect(usage.detailsLoaded).toBe(false);
    expect(usage.limits.daily.spendUsd).toBeCloseTo(3.5, 4);
    expect(usage.limits.monthly.spendUsd).toBeCloseTo(12.25, 4);
    expect(usage.limits.monthly.status).toBe('healthy');
    expect(usage.windows.today.spendUsd).toBeCloseTo(3.5, 4);
    expect(usage.windows.month.spendUsd).toBeCloseTo(12.25, 4);
    expect(usage.recentRequests).toEqual([]);
    expect(usage.topModels).toEqual([]);
    expect(usage.topTools).toEqual([]);
    expect(usage.dailyBurn14d).toEqual([]);
  });

  it('bounds recent requests to 7d UTC day start with clustering keys, rounds 30d start, and shares rollup across calls within 5 minutes', async () => {
    const baseMs = Date.UTC(2026, 11, 30, 5, 4, 22, 111);
    const { mockRedis } = createMockRedis();
    let dev1Ref: User | null = null;
    let dev2Ref: User | null = null;

    const { bq, calls, advanceMs } = createFakeBqService(
      (call) => {
        if (call.query.includes('GROUP BY 1, 2, 3, 4, 5, 6, 7')) {
          return [
            {
              usage_date: '2026-12-30',
              org_id: dev1Ref?.orgId ?? '',
              bu_id: dev1Ref?.buId ?? '',
              team_id: dev1Ref?.teamId ?? '',
              user_id: dev1Ref?.userId ?? '',
              requested_model: 'gemini-2.5-flash',
              served_model: 'gemini-2.5-flash',
              req_count: '4',
              input_tokens: '10000',
              cached_input_tokens: '2000',
              output_tokens: '1500',
              thinking_tokens: '0',
              estimated_usd: '1.25',
              total_latency_ms: '4000',
            },
            {
              usage_date: '2026-12-30',
              org_id: dev2Ref?.orgId ?? '',
              bu_id: dev2Ref?.buId ?? '',
              team_id: dev2Ref?.teamId ?? '',
              user_id: dev2Ref?.userId ?? '',
              requested_model: 'gemini-2.5-flash',
              served_model: 'gemini-2.5-flash',
              req_count: '2',
              input_tokens: '5000',
              cached_input_tokens: '0',
              output_tokens: '500',
              thinking_tokens: '0',
              estimated_usd: '0.50',
              total_latency_ms: '2000',
            },
          ];
        }
        if (call.query.includes('COUNT(*) OVER() AS _total_count') && call.query.includes('inference_usage_events')) {
          return [
            {
              event_ts: '2026-12-30T04:55:00.000Z',
              request_id: 'req-1',
              trace_id: 'tr-1',
              org_id: dev1Ref?.orgId ?? '',
              bu_id: dev1Ref?.buId ?? '',
              team_id: dev1Ref?.teamId ?? '',
              user_id: call.params.userId ?? '',
              user_email: 'dev1@example.test',
              client_surface: 'antigravity-ide',
              requested_model: 'gemini-2.5-flash',
              served_model: 'gemini-2.5-flash',
              budget_action: 'ALLOW',
              input_tokens: '2000',
              cached_input_tokens: '500',
              output_tokens: '400',
              thinking_tokens: '0',
              estimated_usd: '0.25',
              latency_ms: '800',
              http_status: '200',
              effort: null,
              _total_count: '1',
            },
          ];
        }
        return [];
      },
      { initialNowMs: baseMs },
    );

    const built = await startTestApp(bq, mockRedis);
    const { org, bu, team, dev1, dev2 } = await seedTwoDevsAndSecondAdmin(built);
    dev1Ref = dev1;
    dev2Ref = dev2;

    const scopeSummarySpy = vi.spyOn(bq, 'getScopeSpendSummary');
    const rawBucketsSpy = vi.spyOn(bq, 'getUsageAnalyticsBuckets');
    const listFinOpsSpy = vi.spyOn(bq, 'listFinOpsEvents');
    const sharedRollupSpy = vi.spyOn(bq, 'getSharedPersonalDailyUsageRollup');

    const first = await buildBrokerPersonalUsage(built.services, dev1, null, {
      includeDetails: true,
      now: new Date(baseMs),
    });
    expect(first.detailsLoaded).toBe(true);
    expect(first.windows.today.requestCount).toBe(4);
    expect(first.recentRequests).toHaveLength(1);
    expect(first.dailyBurn14d).toHaveLength(14);
    expect(scopeSummarySpy).not.toHaveBeenCalled();
    expect(rawBucketsSpy).not.toHaveBeenCalled();

    // 7-day UTC day-start bound + clustering keys on recent-requests query
    expect(listFinOpsSpy).toHaveBeenCalledTimes(1);
    expect(listFinOpsSpy.mock.calls[0]?.[0]).toMatchObject({
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      userId: dev1.userId,
      sinceIso: '2026-12-23T00:00:00.000Z',
    });

    // 30-day start rounded to UTC day start on shared rollup query
    expect(sharedRollupSpy).toHaveBeenCalledWith({
      monthStartIso: '2026-12-01T00:00:00.000Z',
      since30dDayIso: '2026-11-30T00:00:00.000Z',
      timeZone: 'UTC',
    });

    const rollupQueriesAfterFirst = calls.filter((c) =>
      c.query.includes('GROUP BY 1, 2, 3, 4, 5, 6, 7'),
    );
    expect(rollupQueriesAfterFirst).toHaveLength(1);
    expect(rollupQueriesAfterFirst[0]?.params.sinceTs).toBe('2026-11-30T00:00:00.000Z');
    const totalCallsAfterFirst = calls.length;

    // Second call for the same user 90 seconds later (different milliseconds) -> 0 extra BQ queries
    advanceMs(90_000);
    const second = await buildBrokerPersonalUsage(built.services, dev1, null, {
      includeDetails: true,
      now: new Date(baseMs + 90_000 + 456),
    });
    expect(second.windows.today.requestCount).toBe(4);
    expect(calls.length).toBe(totalCallsAfterFirst);

    // Call for a second user within 5 minutes -> reuses the SAME shared rollup query (still 1)
    const dev2Usage = await buildBrokerPersonalUsage(built.services, dev2, null, {
      includeDetails: true,
      now: new Date(baseMs + 120_000),
    });
    expect(dev2Usage.windows.today.requestCount).toBe(2);
    expect(
      calls.filter((c) => c.query.includes('GROUP BY 1, 2, 3, 4, 5, 6, 7')),
    ).toHaveLength(1);

    // After advancing past 5 minutes, the shared rollup refreshes
    advanceMs(5 * 60_000);
    await buildBrokerPersonalUsage(built.services, dev1, null, {
      includeDetails: true,
      now: new Date(baseMs + 6 * 60_000 + 90_000),
    });
    expect(
      calls.filter((c) => c.query.includes('GROUP BY 1, 2, 3, 4, 5, 6, 7')),
    ).toHaveLength(2);
  });

  it('fetchPersonalRecentRequests looks up user clustering keys and applies 7-day UTC day-start sinceIso', async () => {
    const { mockRedis } = createMockRedis();
    const { bq } = createFakeBqService(() => []);
    const built = await startTestApp(bq, mockRedis);
    const { org, bu, team, dev1 } = await seedTwoDevsAndSecondAdmin(built);
    const listSpy = vi.spyOn(bq, 'listFinOpsEvents');

    await fetchPersonalRecentRequests(built.services, dev1.userId, 10, undefined, {
      now: new Date('2026-12-30T19:45:12.345Z'),
    });

    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy.mock.calls[0]?.[0]).toMatchObject({
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      userId: dev1.userId,
      sinceIso: '2026-12-23T00:00:00.000Z',
    });
  });

  it('getPersonalTelemetryHealth runs a single tool-usage query with day-rounded 5-min cache and getPersonalDeepDive normalizes sinceIso', async () => {
    const baseMs = Date.UTC(2026, 11, 30, 5, 4, 22, 123);
    const { bq, calls, advanceMs } = createFakeBqService(
      (call) => {
        if (call.query.includes('LOGICAL_OR(telemetry_source')) {
          return [
            {
              otlp_active: 'true',
              last_otlp_at: '2026-12-30T04:00:00.000Z',
              last_client_version: '1.2.0',
              last_client_surface: 'vscode-ext',
              last_repo_slug: 'acme/app',
            },
          ];
        }
        return [];
      },
      { initialNowMs: baseMs },
    );

    expect(roundIsoToUtcDayStart('2026-11-30T18:22:11.987Z')).toBe('2026-11-30T00:00:00.000Z');

    const health1 = await bq.getPersonalTelemetryHealth('u-1', '2026-11-30T05:04:22.123Z', {
      orgId: 'org-1',
      buId: 'bu-1',
      teamId: 'team-1',
    });
    expect(health1.otlpActive).toBe(true);
    expect(health1.lastClientVersion).toBe('1.2.0');
    expect(health1.lastRepoSlug).toBe('acme/app');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.query).toContain('tool_usage_events');
    expect(calls[0]?.params.sinceTs).toBe('2026-11-30T00:00:00.000Z');
    expect(calls[0]?.params.orgId).toBe('org-1');

    // Different millisecond on the same UTC day within 5 min -> cache hit
    advanceMs(3 * 60_000);
    await bq.getPersonalTelemetryHealth('u-1', '2026-11-30T05:07:59.999Z', {
      orgId: 'org-1',
      buId: 'bu-1',
      teamId: 'team-1',
    });
    expect(calls).toHaveLength(1);

    // Past 5 min -> refreshes
    advanceMs(3 * 60_000);
    await bq.getPersonalTelemetryHealth('u-1', '2026-11-30T05:10:59.999Z', {
      orgId: 'org-1',
      buId: 'bu-1',
      teamId: 'team-1',
    });
    expect(calls).toHaveLength(2);

    // getPersonalDeepDive normalizes millisecond sinceIso in cache key and SQL param
    const beforeDeepDive = calls.length;
    await bq.getPersonalDeepDive('u-1', '2026-11-30T05:04:22.111Z', undefined, 'UTC');
    const afterFirstDeepDive = calls.length;
    expect(afterFirstDeepDive - beforeDeepDive).toBe(4);
    expect(calls[beforeDeepDive]?.params.sinceTs).toBe('2026-11-30T00:00:00.000Z');

    advanceMs(10_000);
    await bq.getPersonalDeepDive('u-1', '2026-11-30T05:04:32.999Z', undefined, 'UTC');
    expect(calls.length).toBe(afterFirstDeepDive);
  });
});

describe('Release 1 Item #4: long-window analytics skips per-person buckets and shares cached responses', () => {
  it('skips getUsageAnalyticsBuckets for org/12m (even with billing table), uses getMonthlyUsageRollup + adds direct Vertex, and shares one in-flight/cached execution across concurrent admins', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T05:04:22.000Z'));

    const { mockRedis } = createMockRedis();
    const { bq } = createFakeBqService(() => [], {
      billingTable: 'demo-proj.billing.gcp_billing_export_v1',
    });
    const built = await startTestApp(bq, mockRedis, {
      bqBillingExportTable: 'demo-proj.billing.gcp_billing_export_v1',
    });
    const { org, bu, team, admin1, admin2, dev1 } = await seedTwoDevsAndSecondAdmin(built);

    // Create a pending top-up requested by admin1 to verify per-viewer canDecide on shared cache hits
    await built.services.repo.createTopUpRequest({
      requestId: 'topup-admin1-self',
      requesterUserId: admin1.userId,
      scopeType: 'team',
      scopeId: team.teamId,
      requestedUsd: 50,
      durationDays: 30,
      justification: 'Extra project capacity',
    });

    const bucketsSpy = vi.spyOn(bq, 'getUsageAnalyticsBuckets');
    let resolveRollupGate: (() => void) | null = null;
    const rollupGate = new Promise<void>((resolve) => {
      resolveRollupGate = resolve;
    });
    let rollupCallCount = 0;

    const currentRows: MonthlyUsageRollupRow[] = [
      {
        month: '2026-11',
        date: '2026-11-01',
        uncachedInputTokens: 100_000,
        cachedInputTokens: 20_000,
        outputTokens: 10_000,
        thinkingTokens: 0,
        totalTokens: 130_000,
        totalUsd: 120,
        requestCount: 300,
        activeUsersCount: 2,
        activeDaysCount: 19,
        downgradedCount: 5,
        blockedCount: 1,
      },
      {
        month: '2026-12',
        date: '2026-12-01',
        uncachedInputTokens: 200_000,
        cachedInputTokens: 50_000,
        outputTokens: 20_000,
        thinkingTokens: 0,
        totalTokens: 270_000,
        totalUsd: 250,
        requestCount: 500,
        activeUsersCount: 3,
        activeDaysCount: 21,
        downgradedCount: 8,
        blockedCount: 2,
      },
    ];
    const prevRows: MonthlyUsageRollupRow[] = [
      {
        month: '2025-12',
        date: '2025-12-01',
        uncachedInputTokens: 80_000,
        cachedInputTokens: 10_000,
        outputTokens: 5_000,
        thinkingTokens: 0,
        totalTokens: 95_000,
        totalUsd: 90,
        requestCount: 180,
        activeUsersCount: 2,
        activeDaysCount: 15,
        downgradedCount: 0,
        blockedCount: 0,
      },
    ];

    const monthlySpy = vi
      .spyOn(bq, 'getMonthlyUsageRollup')
      .mockImplementation(async (filter) => {
        rollupCallCount += 1;
        await rollupGate;
        if (filter.untilIso && filter.untilIso.startsWith('2026-01')) {
          return prevRows;
        }
        if (filter.sinceIso < '2025-06-01') {
          return prevRows;
        }
        return currentRows;
      });

    // Simulate Direct Vertex AI PAYG usage in 2026-12 ($30, 40 requests) — must be ADDED on top of $250
    vi.spyOn(bq, 'getDirectVertexPaygBuckets').mockResolvedValue({
      configured: true,
      mode: 'vertex_req_resp',
      targetTable: 'demo-proj.vertex.req_resp',
      buckets: [
        {
          usageDate: '2026-12-15',
          orgId: org.orgId,
          buId: bu.buId,
          teamId: team.teamId,
          userId: dev1.userId,
          userEmail: dev1.email,
          clientSurface: 'antigravity',
          requestedModel: 'gemini-2.5-flash',
          servedModel: 'gemini-2.5-flash',
          budgetAction: 'ALLOW',
          requestCount: 40,
          inputTokens: 10_000,
          cachedInputTokens: 0,
          outputTokens: 2_000,
          thinkingTokens: 0,
          estimatedUsd: 30,
          hasSettledCost: true,
          telemetrySource: 'antigravity_direct',
          authMethod: 'cloud_identity',
        },
      ],
      hourly: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        requests: 0,
        usd: 0,
        tokens: 0,
        isOfficeHour: hour >= 9 && hour < 17,
      })),
      lastEventAt: '2026-12-15T12:00:00.000Z',
    });

    vi.spyOn(bq, 'getBillingReconciliation').mockResolvedValue(new Map([['2026-12-28', 10]]));
    const spendByModelDaySpy = vi.spyOn(bq, 'getSpendByModelDay').mockResolvedValue({
      days: ['2026-12-28'],
      models: [
        {
          modelId: 'gemini-2.5-flash',
          displayName: 'Gemini 2.5 Flash',
          provider: 'google',
          totalUsd: 10,
          dailyUsd: [10],
        },
      ],
    });

    // Fire 2 concurrent requests from two different org_admins in the same org
    const req1 = built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/usage?scopeType=org&range=12m',
      headers: { 'x-goog-authenticated-user-email': `accounts.google.com:${admin1.email}` },
    });
    const req2 = built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/usage?scopeType=org&range=12m',
      headers: { 'x-goog-authenticated-user-email': `accounts.google.com:${admin2.email}` },
    });

    // Wait a microtask turn then release the rollup gate
    await Promise.resolve();
    resolveRollupGate!();
    const [res1, res2] = await Promise.all([req1, req2]);

    expect(res1.statusCode).toBe(200);
    expect(res2.statusCode).toBe(200);
    expect(bucketsSpy).not.toHaveBeenCalled();
    expect(spendByModelDaySpy).toHaveBeenCalledTimes(1);
    // One in-flight execution: 1 current + 1 previous monthly rollup call total (NOT 4)
    expect(monthlySpy).toHaveBeenCalledTimes(2);
    expect(rollupCallCount).toBe(2);

    const body1 = res1.json();
    const body2 = res2.json();
    expect(body1.granularity).toBe('month');
    expect(body1.generatedAt).toBe(body2.generatedAt);
    expect(body1.monthlySeries.length).toBeGreaterThanOrEqual(12);

    const nov = body1.monthlySeries.find((m: { month: string }) => m.month === '2026-11');
    const dec = body1.monthlySeries.find((m: { month: string }) => m.month === '2026-12');
    expect(nov).toMatchObject({ totalUsd: 120, requestCount: 300, activeUsersCount: 2, activeDaysCount: 19 });
    // Dec combines gateway rollup ($250 / 500) + direct Vertex ($30 / 40)
    expect(dec).toMatchObject({ totalUsd: 280, requestCount: 540, activeDaysCount: 21 });
    expect(body1.summary.totalUsd).toBeCloseTo(400, 4);
    expect(body1.summary.requestCount).toBe(840);
    expect(body1.previousPeriod.spendUsd).toBeCloseTo(90, 2);
    expect(body1.previousPeriod.requestCount).toBe(180);

    // Self-approval rule stays accurate per viewer even when sharing the cached response
    const topup1 = body1.pendingTopups.find((t: { requestId: string }) => t.requestId === 'topup-admin1-self');
    const topup2 = body2.pendingTopups.find((t: { requestId: string }) => t.requestId === 'topup-admin1-self');
    expect(topup1?.canDecide).toBe(false);
    expect(topup2?.canDecide).toBe(true);

    // Third request within 45s hits the finished-response cache (0 additional rollup calls)
    vi.advanceTimersByTime(20_000);
    const res3 = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/usage?scopeType=org&range=12m',
      headers: { 'x-goog-authenticated-user-email': `accounts.google.com:${admin1.email}` },
    });
    expect(res3.statusCode).toBe(200);
    expect(res3.json().generatedAt).toBe(body1.generatedAt);
    expect(rollupCallCount).toBe(2);

    // Also verify user scope over >45 days STILL calls getUsageAnalyticsBuckets
    const userRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/analytics/usage?scopeType=user&scopeId=${dev1.userId}&range=12m`,
      headers: { 'x-goog-authenticated-user-email': `accounts.google.com:${admin1.email}` },
    });
    expect(userRes.statusCode).toBe(200);
    expect(bucketsSpy).toHaveBeenCalledTimes(1);
    expect(bucketsSpy.mock.calls[0]?.[0]).toMatchObject({ userId: dev1.userId });

    // Developer asking for org/12m still gets 403 (never served admin's cached response)
    const devForbidden = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/usage?scopeType=org&range=12m',
      headers: { 'x-goog-authenticated-user-email': `accounts.google.com:${dev1.email}` },
    });
    expect(devForbidden.statusCode).toBe(403);

    // BU scope over >45 days also skips getUsageAnalyticsBuckets
    const buRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/analytics/usage?scopeType=bu&scopeId=${bu.buId}&range=12m`,
      headers: { 'x-goog-authenticated-user-email': `accounts.google.com:${admin1.email}` },
    });
    expect(buRes.statusCode).toBe(200);
    expect(bucketsSpy).toHaveBeenCalledTimes(1);
  });
});
