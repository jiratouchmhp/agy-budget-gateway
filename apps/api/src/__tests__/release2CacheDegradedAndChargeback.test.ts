import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import {
  BillingPeriodClosureSchema,
  BillingPeriodClosureSnapshotSchema,
} from '@agy/shared';
import { BigQueryTelemetryService } from '../services/bigqueryTelemetry.js';
import {
  DEFAULT_DATA_UNAVAILABLE_REASON,
  bumpFinopsCacheEpoch,
  createScopedResponseCache,
} from '../services/telemetryAggregator.js';
import { buildApp, type BuiltApp } from '../server.js';
import type { UsageAnalyticsBucketRow } from '../db/repository.js';

function createMockRedis(): Redis {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();
  return {
    hset: async (key: string, fields: Record<string, string>) => {
      hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
      return Object.keys(fields).length;
    },
    hgetall: async (key: string) => ({ ...(hashes.get(key) ?? {}) }),
    set: async (key: string, val: string, ...args: Array<string | number>) => {
      if (args.some((a) => String(a).toUpperCase() === 'NX') && kv.has(key)) return null;
      kv.set(key, val);
      return 'OK';
    },
    get: async (key: string) => kv.get(key) ?? null,
    mget: async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null),
    lrange: async () => [],
    smembers: async () => [],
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
}

function makeBqService(initialNowMs = Date.UTC(2026, 11, 30, 6, 0, 0)): BigQueryTelemetryService {
  return new BigQueryTelemetryService(
    {
      bqFinopsTable: 'example-proj.ag_finops.inference_usage_events',
      bqToolUsageTable: '',
      bqSocAuditTable: '',
      bqBillingExportTable: '',
    },
    {
      now: () => initialNowMs,
      tokenFetcher: async () => 'mock-token',
      fetchImpl: async () =>
        Response.json({
          jobComplete: true,
          schema: { fields: [] },
          rows: [],
        }),
    },
  );
}

let activeApps: BuiltApp[] = [];

async function startTestApp(options?: { withBigQuery?: boolean }) {
  const bq = options?.withBigQuery ? makeBqService() : undefined;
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
    },
    { redisClient: createMockRedis(), ...(bq ? { bqTelemetry: bq } : {}) },
  );
  activeApps.push(built);
  return built;
}

function iap(email: string) {
  return { 'x-goog-authenticated-user-email': `accounts.google.com:${email}` };
}

async function seedFixture(built: BuiltApp) {
  const org = (await built.services.repo.listOrganizations())[0]!;
  const existingBus = await built.services.repo.listBusinessUnits();
  const buEng = existingBus[0]!;
  await built.services.repo.updateBusinessUnit(buEng.buId, {
    name: 'Core Engineering',
    costCenter: 'CC-ENG',
  });
  let buRisk = existingBus[1];
  if (buRisk) {
    await built.services.repo.updateBusinessUnit(buRisk.buId, {
      name: 'Applied Risk',
      costCenter: 'CC-RISK',
    });
  } else {
    buRisk = await built.services.repo.createBusinessUnit({
      orgId: org.orgId,
      name: 'Applied Risk',
      costCenter: 'CC-RISK',
    });
  }
  const existingTeams = await built.services.repo.listTeams();
  const teamEng = existingTeams.find((t) => t.buId === buEng.buId)!;
  const teamRisk =
    existingTeams.find((t) => t.buId === buRisk.buId) ??
    (await built.services.repo.createTeam({
      orgId: org.orgId,
      buId: buRisk.buId,
      name: 'Risk Models',
      managerEmail: 'risk-admin@example.test',
    }));

  await built.services.repo.upsertBudgetPolicy('org', org.orgId, {
    monthlyUsdLimit: 25_000,
    monthlyUncapped: false,
    updatedBy: 'test',
  });
  await built.services.repo.upsertBudgetPolicy('bu', buEng.buId, {
    monthlyUsdLimit: 5_000,
    monthlyUncapped: false,
    updatedBy: 'test',
  });
  await built.services.repo.upsertBudgetPolicy('bu', buRisk.buId, {
    monthlyUsdLimit: 2_000,
    monthlyUncapped: false,
    updatedBy: 'test',
  });

  const admin1 = (await built.services.repo.listUsers()).find(
    (u) => u.email === 'admin1@example.test',
  )!;
  const admin2 = await built.services.repo.createUser({
    orgId: org.orgId,
    buId: buEng.buId,
    teamId: teamEng.teamId,
    email: 'admin2@example.test',
    displayName: 'Admin Two',
    role: 'org_admin',
  });
  const engBuAdmin = await built.services.repo.createUser({
    orgId: org.orgId,
    buId: buEng.buId,
    teamId: teamEng.teamId,
    email: 'eng-admin@example.test',
    displayName: 'Eng Admin',
    role: 'bu_admin',
  });
  const riskBuAdmin = await built.services.repo.createUser({
    orgId: org.orgId,
    buId: buRisk.buId,
    teamId: teamRisk.teamId,
    email: 'risk-admin@example.test',
    displayName: 'Risk Admin',
    role: 'bu_admin',
  });
  const devEng = await built.services.repo.createUser({
    orgId: org.orgId,
    buId: buEng.buId,
    teamId: teamEng.teamId,
    email: 'dev-eng@example.test',
    displayName: 'Dev Eng',
    role: 'developer',
  });
  const devRisk = await built.services.repo.createUser({
    orgId: org.orgId,
    buId: buRisk.buId,
    teamId: teamRisk.teamId,
    email: 'dev-risk@example.test',
    displayName: 'Dev Risk',
    role: 'developer',
  });

  return {
    org,
    buEng,
    buRisk,
    teamEng,
    teamRisk,
    admin1,
    admin2,
    engBuAdmin,
    riskBuAdmin,
    devEng,
    devRisk,
  };
}

function makeBucket(overrides: Partial<UsageAnalyticsBucketRow>): UsageAnalyticsBucketRow {
  return {
    usageDate: '2026-12-10',
    orgId: 'org-1',
    buId: 'bu-1',
    teamId: 'team-1',
    userId: 'user-1',
    userEmail: 'dev@example.test',
    clientSurface: 'antigravity',
    requestedModel: 'gemini-2.5-flash',
    servedModel: 'gemini-2.5-flash',
    budgetAction: 'ALLOW',
    requestCount: 10,
    inputTokens: 100_000,
    cachedInputTokens: 40_000,
    outputTokens: 20_000,
    thinkingTokens: 0,
    estimatedUsd: 125.5,
    hasSettledCost: true,
    totalLatencyMs: 5_000,
    ...overrides,
  };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const built of activeApps) {
    await built.app.close();
  }
  activeApps = [];
});

describe('Release 2 Item #29: shared 45s caches, in-flight dedupe, RBAC isolation, and totalsOnly', () => {
  it('enforces bounded LRU max 200 entries on createScopedResponseCache and skips rejected/non-cacheable entries', async () => {
    const cache = createScopedResponseCache<string>(200, 45_000);
    for (let i = 0; i < 205; i += 1) {
      await cache.getOrLoad(`k-${i}`, async () => `v-${i}`);
    }
    expect(cache.size).toBe(200);

    // k-0..k-4 evicted -> loader runs again
    let reloaded = false;
    await cache.getOrLoad('k-0', async () => {
      reloaded = true;
      return 'v-0-new';
    });
    expect(reloaded).toBe(true);

    // shouldCache: false is never stored
    let degradedCalls = 0;
    await cache.getOrLoad(
      'degraded',
      async () => {
        degradedCalls += 1;
        return 'bad';
      },
      { shouldCache: () => false },
    );
    await cache.getOrLoad(
      'degraded',
      async () => {
        degradedCalls += 1;
        return 'good';
      },
      { shouldCache: () => true },
    );
    expect(degradedCalls).toBe(2);

    // Rejected promises are never stored
    await expect(
      cache.getOrLoad('err', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const recovered = await cache.getOrLoad('err', async () => 'ok');
    expect(recovered).toBe('ok');
  });

  it('deduplicates concurrent and repeated calls for 45s across chargeback, efficiency, digest, top-spenders, commitments, and executive-report (json + html), and shares one covering bucket fetch across endpoints', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-30T06:00:00.000Z'), toFake: ['Date'] });

    const built = await startTestApp({ withBigQuery: true });
    const { org, buEng, buRisk, teamEng, teamRisk, admin1, admin2, engBuAdmin, riskBuAdmin, devEng, devRisk } =
      await seedFixture(built);

    let releaseGate!: () => void;
    let gatePromise: Promise<void> | null = new Promise<void>((r) => {
      releaseGate = r;
    });

    const sampleBuckets = [
      makeBucket({
        usageDate: '2026-11-15',
        orgId: org.orgId,
        buId: buEng.buId,
        teamId: teamEng.teamId,
        userId: devEng.userId,
        userEmail: devEng.email,
        estimatedUsd: 80,
      }),
      makeBucket({
        usageDate: '2026-12-10',
        orgId: org.orgId,
        buId: buEng.buId,
        teamId: teamEng.teamId,
        userId: devEng.userId,
        userEmail: devEng.email,
        estimatedUsd: 200,
      }),
      makeBucket({
        usageDate: '2026-12-12',
        orgId: org.orgId,
        buId: buRisk.buId,
        teamId: teamRisk.teamId,
        userId: devRisk.userId,
        userEmail: devRisk.email,
        estimatedUsd: 50,
      }),
    ];

    const bucketsSpy = vi
      .spyOn(built.services.bqTelemetry, 'getUsageAnalyticsBuckets')
      .mockImplementation(async (filter) => {
        if (gatePromise) await gatePromise;
        return sampleBuckets.filter((b) => {
          if (filter.buId && b.buId !== filter.buId) return false;
          if (filter.teamId && b.teamId !== filter.teamId) return false;
          if (filter.userId && b.userId !== filter.userId) return false;
          if (filter.sinceIso && `${b.usageDate}T00:00:00.000Z` < filter.sinceIso) return false;
          if (filter.untilIso && `${b.usageDate}T00:00:00.000Z` >= filter.untilIso) return false;
          return true;
        });
      });
    const heatmapSpy = vi
      .spyOn(built.services.bqTelemetry, 'getDailyHeatmapSummary')
      .mockResolvedValue([]);
    const hourlySpy = vi
      .spyOn(built.services.bqTelemetry, 'getHourlyDemandSeries')
      .mockResolvedValue(
        Array.from({ length: 24 }, (_, hour) => ({
          hour,
          requests: 0,
          usd: 0,
          tokens: 0,
          isOfficeHour: hour >= 9 && hour < 17,
        })),
      );
    vi.spyOn(built.services.bqTelemetry, 'getEfficiencyAndFrictionSignals').mockResolvedValue([]);
    vi.spyOn(built.services.bqTelemetry, 'getRunawayBurstOutliers').mockResolvedValue([]);

    // Fire 2 concurrent chargeback requests from 2 different org_admins -> share 1 execution
    const cb1P = built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/chargeback?range=mtd',
      headers: iap(admin1.email),
    });
    const cb2P = built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/chargeback?range=mtd',
      headers: iap(admin2.email),
    });
    await Promise.resolve();
    releaseGate();
    gatePromise = null;
    const [cb1, cb2] = await Promise.all([cb1P, cb2P]);
    expect(cb1.statusCode).toBe(200);
    expect(cb2.statusCode).toBe(200);
    expect(cb1.json().generatedAt).toBe(cb2.json().generatedAt);
    expect(cb1.json().summary.totalActualSpendUsd).toBe(250);
    expect(bucketsSpy).toHaveBeenCalledTimes(1);

    // Repeating within 45s hits finished-response cache (0 extra BQ calls)
    vi.advanceTimersByTime(10_000);
    const cb3 = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/chargeback?range=mtd',
      headers: iap(admin1.email),
    });
    expect(cb3.statusCode).toBe(200);
    expect(cb3.json().generatedAt).toBe(cb1.json().generatedAt);
    expect(bucketsSpy).toHaveBeenCalledTimes(1);

    // Advance past 45s and call usage?range=mtd (widened window covering Nov + Dec, open-ended)
    vi.advanceTimersByTime(40_000);
    const usageRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/usage?range=mtd',
      headers: iap(admin1.email),
    });
    expect(usageRes.statusCode).toBe(200);
    expect(usageRes.json().summary.totalUsd).toBe(250);
    const callsAfterUsage = bucketsSpy.mock.calls.length;
    expect(callsAfterUsage).toBe(2);

    // Now efficiency, chargeback, digest/preview, top-spenders, and executive-report (json & html)
    // ALL reuse the covering raw bucket cache entry from `usage` -> 0 extra BQ bucket calls!
    const [effRes, cb4, digRes, topRes, execJson, execHtml] = await Promise.all([
      built.app.inject({ method: 'GET', url: '/api/v1/analytics/efficiency?range=mtd', headers: iap(admin1.email) }),
      built.app.inject({ method: 'GET', url: '/api/v1/analytics/chargeback?range=mtd', headers: iap(admin1.email) }),
      built.app.inject({ method: 'GET', url: '/api/v1/analytics/digest/preview?range=mtd', headers: iap(admin1.email) }),
      built.app.inject({ method: 'GET', url: '/api/v1/analytics/top-spenders?range=mtd', headers: iap(admin1.email) }),
      built.app.inject({ method: 'GET', url: '/api/v1/finops/executive-report?range=mtd&format=json', headers: iap(admin1.email) }),
      built.app.inject({ method: 'GET', url: '/api/v1/finops/executive-report?range=mtd&format=html', headers: iap(admin2.email) }),
    ]);
    expect(effRes.statusCode).toBe(200);
    expect(cb4.statusCode).toBe(200);
    expect(cb4.json().summary.totalActualSpendUsd).toBe(250);
    expect(digRes.statusCode).toBe(200);
    expect(digRes.json().mtdSpendUsd).toBe(250);
    expect(topRes.statusCode).toBe(200);
    expect(topRes.json().summary.totalSpendUsd).toBe(250);
    expect(execJson.statusCode).toBe(200);
    expect(execHtml.statusCode).toBe(200);
    expect(execHtml.headers['content-type']).toContain('text/html');
    expect(execJson.json().kpis.totalSpendUsd).toBe(250);
    expect(bucketsSpy).toHaveBeenCalledTimes(callsAfterUsage);

    // Cold executive-report?range=mtd (after cache expires) issues ONLY 1 bucket fetch (not 3!)
    // and skips heatmap & hourly queries.
    vi.advanceTimersByTime(46_000);
    bucketsSpy.mockClear();
    heatmapSpy.mockClear();
    hourlySpy.mockClear();
    const coldExec = await built.app.inject({
      method: 'GET',
      url: '/api/v1/finops/executive-report?range=mtd&format=json',
      headers: iap(admin1.email),
    });
    expect(coldExec.statusCode).toBe(200);
    expect(bucketsSpy).toHaveBeenCalledTimes(1);
    expect(heatmapSpy).not.toHaveBeenCalled();
    expect(hourlySpy).not.toHaveBeenCalled();

    // Cold commitments?status=active is cached on repeat
    bucketsSpy.mockClear();
    const com1 = await built.app.inject({
      method: 'GET',
      url: '/api/v1/finops/commitments?status=active',
      headers: iap(admin1.email),
    });
    const com2 = await built.app.inject({
      method: 'GET',
      url: '/api/v1/finops/commitments?status=active',
      headers: iap(admin2.email),
    });
    expect(com1.statusCode).toBe(200);
    expect(com2.statusCode).toBe(200);
    expect(com1.json().generatedAt).toBe(com2.json().generatedAt);
    expect(bucketsSpy).toHaveBeenCalledTimes(0); // covered by coldExec's bucket fetch!

    // RBAC isolation: bu_admin for Eng and Risk get distinct cached responses, and developer is blocked
    const engCb = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/chargeback?range=mtd',
      headers: iap(engBuAdmin.email),
    });
    const riskCb = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/chargeback?range=mtd',
      headers: iap(riskBuAdmin.email),
    });
    expect(engCb.json().scope.scopeId).toBe(buEng.buId);
    expect(engCb.json().summary.totalActualSpendUsd).toBe(200);
    expect(riskCb.json().scope.scopeId).toBe(buRisk.buId);
    expect(riskCb.json().summary.totalActualSpendUsd).toBe(50);

    const crossBuEff = await built.app.inject({
      method: 'GET',
      url: `/api/v1/analytics/efficiency?scopeType=bu&scopeId=${buRisk.buId}&range=mtd`,
      headers: iap(engBuAdmin.email),
    });
    expect(crossBuEff.statusCode).toBe(403);

    const devTop = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/top-spenders?range=mtd',
      headers: iap(devEng.email),
    });
    expect(devTop.statusCode).toBe(403);

    // bumpFinopsCacheEpoch forces refresh within 45s
    bucketsSpy.mockClear();
    vi.advanceTimersByTime(1_000);
    bumpFinopsCacheEpoch(built.services);
    const cbAfterBump = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/chargeback?range=mtd',
      headers: iap(admin1.email),
    });
    expect(cbAfterBump.statusCode).toBe(200);
    expect(cbAfterBump.json().generatedAt).not.toBe(cb4.json().generatedAt);
    expect(bucketsSpy).toHaveBeenCalledTimes(1);

    // bqTelemetry.invalidateQueryCaches() also forces refresh via bqEpoch
    bucketsSpy.mockClear();
    vi.advanceTimersByTime(1_000);
    built.services.bqTelemetry.invalidateQueryCaches();
    const cbAfterBqInv = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/chargeback?range=mtd',
      headers: iap(admin1.email),
    });
    expect(cbAfterBqInv.statusCode).toBe(200);
    expect(cbAfterBqInv.json().generatedAt).not.toBe(cbAfterBump.json().generatedAt);
    expect(bucketsSpy).toHaveBeenCalledTimes(1);

    // POST /api/v1/finops/rebalance invalidates cached chargeback immediately
    vi.advanceTimersByTime(1_000);
    const rebRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/rebalance',
      headers: iap(admin1.email),
      payload: {
        fromScopeType: 'bu',
        fromScopeId: buEng.buId,
        toScopeType: 'bu',
        toScopeId: buRisk.buId,
        amountUsd: 100,
        reason: 'Shift capacity for verification',
      },
    });
    expect(rebRes.statusCode).toBe(200);
    const cbAfterReb = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/chargeback?range=mtd',
      headers: iap(admin1.email),
    });
    expect(cbAfterReb.statusCode).toBe(200);
    expect(
      cbAfterReb.json().costCenterRows.find((r: { costCenter: string }) => r.costCenter === 'CC-RISK')
        .effectiveBudgetUsd,
    ).toBe(2100);

    // POST/DELETE /api/v1/finops/commitments invalidates cached commitments immediately
    const comBefore = await built.app.inject({
      method: 'GET',
      url: '/api/v1/finops/commitments',
      headers: iap(admin1.email),
    });
    expect(comBefore.json().total).toBe(0);
    const createdCom = await built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/commitments',
      headers: iap(admin1.email),
      payload: {
        name: 'Test CUD Pool',
        provider: 'google',
        commitmentType: 'gcp_cud',
        monthlyCommitmentUsd: 1000,
        discountPct: 20,
        effectiveFrom: '2026-01-01',
        status: 'active',
      },
    });
    expect(createdCom.statusCode).toBe(201);
    const comAfterCreate = await built.app.inject({
      method: 'GET',
      url: '/api/v1/finops/commitments',
      headers: iap(admin1.email),
    });
    expect(comAfterCreate.json().total).toBe(1);
    const delCom = await built.app.inject({
      method: 'DELETE',
      url: `/api/v1/finops/commitments/${createdCom.json().commitmentId}`,
      headers: iap(admin1.email),
    });
    expect(delCom.statusCode).toBe(200);
    const comAfterDel = await built.app.inject({
      method: 'GET',
      url: '/api/v1/finops/commitments',
      headers: iap(admin1.email),
    });
    expect(comAfterDel.json().total).toBe(0);

    // totalsOnly=true on /api/v1/analytics/usage skips heatmap, hourly, top-ups, and attribution,
    // returning accurate summary + byModel and empty heavy arrays.
    vi.advanceTimersByTime(46_000);
    heatmapSpy.mockClear();
    hourlySpy.mockClear();
    const attrSpy = vi
      .spyOn(built.services.bqTelemetry, 'getAttributionAndOutcomes')
      .mockResolvedValue({
        attribution: { byRepo: [], byProject: [], byWorkflow: [] },
        aiCoeOutcomes: {
          completedRequests: 0,
          erroredRequests: 0,
          errorLoopWasteUsd: 0,
          costPerCompletedRequestUsd: 0,
          successRatePct: 0,
        },
      });
    const topupSpy = vi.spyOn(built.services.repo, 'listTopUpRequests');
    const totalsRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/usage?range=mtd&totalsOnly=true',
      headers: iap(admin1.email),
    });
    expect(totalsRes.statusCode).toBe(200);
    const totalsBody = totalsRes.json();
    expect(totalsBody.totalsOnly).toBe(true);
    expect(totalsBody.summary.totalUsd).toBe(250);
    expect(totalsBody.summary.requestCount).toBe(20);
    expect(totalsBody.summary.cacheHitRatePct).toBe(40);
    expect(totalsBody.byModel).toHaveLength(1);
    expect(totalsBody.dailySeries).toEqual([]);
    expect(totalsBody.monthlySeries).toEqual([]);
    expect(totalsBody.byChildScope).toEqual([]);
    expect(totalsBody.bySurface).toEqual([]);
    expect(totalsBody.hourlySeries).toEqual([]);
    expect(totalsBody.activityHeatmap).toEqual([]);
    expect(totalsBody.dailyLedger).toEqual([]);
    expect(heatmapSpy).not.toHaveBeenCalled();
    expect(hourlySpy).not.toHaveBeenCalled();
    expect(attrSpy).not.toHaveBeenCalled();
    expect(topupSpy).not.toHaveBeenCalled();
  });
});

describe('Release 2 Item #30: missing-data reporting and 503 on exports when BigQuery fails', () => {
  it('flags degraded/dataUnavailable without leaking raw errors, returns 503 on exports & lock, and recovers immediately on retry without caching failures', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-30T06:00:00.000Z'), toFake: ['Date'] });

    const built = await startTestApp({ withBigQuery: true });
    const { org, buEng, teamEng, admin1, devEng } = await seedFixture(built);

    await built.services.repo.upsertOpsSettings({
      slackWebhookUrl: 'https://hooks.example.test/services/abc',
      updatedBy: admin1.email,
    });

    let failBq = true;
    const bucketsSpy = vi
      .spyOn(built.services.bqTelemetry, 'getUsageAnalyticsBuckets')
      .mockImplementation(async () => {
        if (failBq) {
          throw new Error('Quota exceeded for project secret-internal-proj-999');
        }
        return [
          makeBucket({
            usageDate: '2026-12-20',
            orgId: org.orgId,
            buId: buEng.buId,
            teamId: teamEng.teamId,
            userId: devEng.userId,
            userEmail: devEng.email,
            estimatedUsd: 42,
          }),
        ];
      });
    vi.spyOn(built.services.bqTelemetry, 'getDailyHeatmapSummary').mockResolvedValue([]);
    vi.spyOn(built.services.bqTelemetry, 'getHourlyDemandSeries').mockResolvedValue(
      Array.from({ length: 24 }, (_, hour) => ({
        hour,
        requests: 0,
        usd: 0,
        tokens: 0,
        isOfficeHour: hour >= 9 && hour < 17,
      })),
    );
    vi.spyOn(built.services.bqTelemetry, 'getEfficiencyAndFrictionSignals').mockResolvedValue([]);
    vi.spyOn(built.services.bqTelemetry, 'getRunawayBurstOutliers').mockResolvedValue([]);
    vi.spyOn(built.services.bqTelemetry, 'getMonthlyUsageRollup').mockRejectedValue(
      new Error('Quota exceeded on monthly rollup'),
    );

    const [usageRes, usage12mRes, effRes, cbRes, digRes, topRes, comRes, execJsonRes] =
      await Promise.all([
        built.app.inject({ method: 'GET', url: '/api/v1/analytics/usage?range=mtd', headers: iap(admin1.email) }),
        built.app.inject({ method: 'GET', url: '/api/v1/analytics/usage?range=12m', headers: iap(admin1.email) }),
        built.app.inject({ method: 'GET', url: '/api/v1/analytics/efficiency?range=mtd', headers: iap(admin1.email) }),
        built.app.inject({ method: 'GET', url: '/api/v1/analytics/chargeback?range=mtd', headers: iap(admin1.email) }),
        built.app.inject({ method: 'GET', url: '/api/v1/analytics/digest/preview?range=mtd', headers: iap(admin1.email) }),
        built.app.inject({ method: 'GET', url: '/api/v1/analytics/top-spenders?range=mtd', headers: iap(admin1.email) }),
        built.app.inject({ method: 'GET', url: '/api/v1/finops/commitments', headers: iap(admin1.email) }),
        built.app.inject({ method: 'GET', url: '/api/v1/finops/executive-report?range=mtd&format=json', headers: iap(admin1.email) }),
      ]);

    for (const res of [usageRes, usage12mRes, effRes, cbRes, digRes, topRes, comRes, execJsonRes]) {
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.degraded).toBe(true);
      expect(body.dataUnavailable).toBe(true);
      expect(body.dataUnavailableReason).toBe(DEFAULT_DATA_UNAVAILABLE_REASON);
      expect(body.dataUnavailableReason).not.toContain('secret-internal-proj-999');
      expect(body.sourceHealth?.some((s: { status: string }) => s.status === 'degraded')).toBe(true);
    }

    // Open-month exports, HTML executive report, digest send, and period lock all return 503
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const [focusCsv, usageCsv, topCsv, execHtml, lockRes, sendRes] = await Promise.all([
      built.app.inject({ method: 'GET', url: '/api/v1/analytics/focus/export.csv?range=mtd', headers: iap(admin1.email) }),
      built.app.inject({ method: 'GET', url: '/api/v1/analytics/usage/export.csv?range=mtd', headers: iap(admin1.email) }),
      built.app.inject({ method: 'GET', url: '/api/v1/analytics/top-spenders/export.csv?range=mtd', headers: iap(admin1.email) }),
      built.app.inject({ method: 'GET', url: '/api/v1/finops/executive-report?range=mtd&format=html', headers: iap(admin1.email) }),
      built.app.inject({
        method: 'POST',
        url: '/api/v1/finops/period-locks',
        headers: iap(admin1.email),
        payload: { billingMonth: '2026-12', status: 'locked' },
      }),
      built.app.inject({
        method: 'POST',
        url: '/api/v1/analytics/digest/send',
        headers: iap(admin1.email),
        payload: { target: 'slack', range: 'mtd' },
      }),
    ]);

    for (const res of [focusCsv, usageCsv, topCsv, execHtml, lockRes, sendRes]) {
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({
        error: DEFAULT_DATA_UNAVAILABLE_REASON,
        code: 'DATA_UNAVAILABLE',
      });
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // BigQuery recovers -> immediate retry (0 ms later!) succeeds without waiting for 45s TTL
    failBq = false;
    bucketsSpy.mockClear();
    const [usageOk, cbOk, effOk, focusOk, usageCsvOk] = await Promise.all([
      built.app.inject({ method: 'GET', url: '/api/v1/analytics/usage?range=mtd', headers: iap(admin1.email) }),
      built.app.inject({ method: 'GET', url: '/api/v1/analytics/chargeback?range=mtd', headers: iap(admin1.email) }),
      built.app.inject({ method: 'GET', url: '/api/v1/analytics/efficiency?range=mtd', headers: iap(admin1.email) }),
      built.app.inject({ method: 'GET', url: '/api/v1/analytics/focus/export.csv?range=mtd', headers: iap(admin1.email) }),
      built.app.inject({ method: 'GET', url: '/api/v1/analytics/usage/export.csv?range=mtd', headers: iap(admin1.email) }),
    ]);
    expect(usageOk.statusCode).toBe(200);
    expect(usageOk.json().dataUnavailable).toBe(false);
    expect(usageOk.json().degraded).toBe(false);
    expect(usageOk.json().summary.totalUsd).toBe(42);
    expect(cbOk.json().dataUnavailable).toBe(false);
    expect(cbOk.json().summary.totalActualSpendUsd).toBe(42);
    expect(effOk.json().dataUnavailable).toBe(false);
    expect(focusOk.statusCode).toBe(200);
    const focusLines = focusOk.body.trim().split('\n');
    expect(focusLines.length).toBeGreaterThan(1);
    const focusHeaders = focusLines[0]!.split(',');
    const effIdx = focusHeaders.indexOf('EffectiveCost');
    const focusSum = focusLines
      .slice(1)
      .reduce((acc, line) => acc + Number(line.split(',')[effIdx] ?? 0), 0);
    expect(focusSum).toBeCloseTo(42, 4);
    expect(usageCsvOk.statusCode).toBe(200);
    expect(usageCsvOk.body).toContain('42.000000');
  });
});

describe('Release 2 Item #34 & #45: closed chargeback month snapshots, locked FX, and orgRemainingUsd', () => {
  it('saves snapshot on close, freezes budgets/top-ups/units/FX rate, serves closed exports even when BQ is down, flags open past months, protects shared cost centers, and caps orgRemainingUsd', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-30T06:00:00.000Z'), toFake: ['Date'] });

    const built = await startTestApp({ withBigQuery: true });
    const { org, buEng, buRisk, teamEng, teamRisk, admin1, engBuAdmin, devEng, devRisk } =
      await seedFixture(built);

    // Configure THB @ 33 before closing November
    await built.services.repo.upsertOpsSettings({
      displayCurrency: 'THB',
      exchangeRateToUsd: 33,
      updatedBy: admin1.email,
    });

    let failBq = false;
    const bucketsSpy = vi
      .spyOn(built.services.bqTelemetry, 'getUsageAnalyticsBuckets')
      .mockImplementation(async (filter) => {
        if (failBq) throw new Error('BigQuery unavailable');
        const rows = [
          makeBucket({
            usageDate: '2026-11-12',
            orgId: org.orgId,
            buId: buEng.buId,
            teamId: teamEng.teamId,
            userId: devEng.userId,
            userEmail: devEng.email,
            estimatedUsd: 1818.88,
          }),
          makeBucket({
            usageDate: '2026-11-20',
            orgId: org.orgId,
            buId: buRisk.buId,
            teamId: teamRisk.teamId,
            userId: devRisk.userId,
            userEmail: devRisk.email,
            estimatedUsd: 913.75,
          }),
          makeBucket({
            usageDate: '2026-12-10',
            orgId: org.orgId,
            buId: buEng.buId,
            teamId: teamEng.teamId,
            userId: devEng.userId,
            userEmail: devEng.email,
            estimatedUsd: 2_000,
          }),
        ];
        return rows.filter((b) => {
          if (filter.buId && b.buId !== filter.buId) return false;
          if (filter.sinceIso && `${b.usageDate}T00:00:00.000Z` < filter.sinceIso) return false;
          if (filter.untilIso && `${b.usageDate}T00:00:00.000Z` >= filter.untilIso) return false;
          return true;
        });
      });

    // Open past month -> budgetsReflectCurrentConfig: true
    const openNov = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/chargeback?month=2026-11',
      headers: iap(admin1.email),
    });
    expect(openNov.statusCode).toBe(200);
    expect(openNov.json()).toMatchObject({
      snapshotUsed: false,
      isClosedSnapshot: false,
      budgetsReflectCurrentConfig: true,
      lockedDisplayCurrency: null,
      lockedExchangeRate: null,
    });

    // Open current month -> budgetsReflectCurrentConfig: false
    const openDec = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/chargeback?range=mtd',
      headers: iap(admin1.email),
    });
    expect(openDec.statusCode).toBe(200);
    expect(openDec.json().budgetsReflectCurrentConfig).toBe(false);

    // Close November 2026
    const lockRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/period-locks',
      headers: iap(admin1.email),
      payload: {
        billingMonth: '2026-11',
        status: 'locked',
        frozenCurrency: 'THB',
        frozenFxRate: 33,
      },
    });
    expect(lockRes.statusCode).toBe(200);
    const locked = lockRes.json();
    expect(BillingPeriodClosureSchema.safeParse(locked).success).toBe(true);
    expect(BillingPeriodClosureSnapshotSchema.safeParse(locked.snapshot).success).toBe(true);
    expect(locked.snapshot).toMatchObject({
      totalSpendUsd: 2732.63,
      totalBudgetUsd: 7000,
      totalAllocatedBudgetUsd: 7000,
      totalTopUpsGrantedUsd: 0,
      unattributedSpendUsd: 0,
      displayCurrency: 'THB',
      exchangeRateToUsd: 33,
      periodStart: '2026-11-01',
      periodEnd: '2026-11-30',
    });
    const originalSha = locked.exportSha256 as string;

    // Now mutate live state "today" (Dec 30):
    // 1) Lower Applied Risk cap to $900 (would make $913.75 look over budget!)
    await built.services.repo.upsertBudgetPolicy('bu', buRisk.buId, {
      monthlyUsdLimit: 900,
      monthlyUncapped: false,
      updatedBy: 'test',
    });
    // 2) Grant an active top-up on Core Engineering (+$500)
    await built.services.repo.upsertBudgetPolicy('bu', buEng.buId, {
      monthlyUsdLimit: 5_000,
      monthlyUncapped: false,
      tempTopupUsd: 500,
      tempTopupExpiresAt: '2027-01-05T00:00:00.000Z',
      updatedBy: 'test',
    });
    // 3) Add a brand-new BU CC-NEW ($5,000)
    const buNew = await built.services.repo.createBusinessUnit({
      orgId: org.orgId,
      name: 'Brand New Unit',
      costCenter: 'CC-NEW',
    });
    await built.services.repo.upsertBudgetPolicy('bu', buNew.buId, {
      monthlyUsdLimit: 5_000,
      monthlyUncapped: false,
      updatedBy: 'test',
    });
    // 4) Change display FX rate from 33 THB to 36 THB
    await built.services.repo.upsertOpsSettings({
      displayCurrency: 'THB',
      exchangeRateToUsd: 36,
      updatedBy: admin1.email,
    });
    // 5) Re-POST period-locks as locked with disputeNotes -> must preserve frozen snapshot & checksum
    const noteRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/period-locks',
      headers: iap(admin1.email),
      payload: {
        billingMonth: '2026-11',
        status: 'locked',
        disputeNotes: 'Verified with controller',
      },
    });
    expect(noteRes.statusCode).toBe(200);
    expect(noteRes.json().exportSha256).toBe(originalSha);
    expect(noteRes.json().snapshot.totalBudgetUsd).toBe(7000);
    expect(noteRes.json().frozenFxRate).toBe(33);

    // 6) Verify BigQuery is NOT even queried when viewing the closed November chargeback,
    //    AND all frozen values survive even when BigQuery is completely down!
    failBq = true;
    bucketsSpy.mockClear();
    const closedNov = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/chargeback?month=2026-11',
      headers: iap(admin1.email),
    });
    expect(closedNov.statusCode).toBe(200);
    expect(bucketsSpy).not.toHaveBeenCalled();
    const closedBody = closedNov.json();
    expect(closedBody).toMatchObject({
      snapshotUsed: true,
      isClosedSnapshot: true,
      budgetsReflectCurrentConfig: false,
      lockedDisplayCurrency: 'THB',
      lockedExchangeRate: 33,
      degraded: false,
      dataUnavailable: false,
      dataUnavailableReason: null,
    });
    expect(closedBody.summary.totalEffectiveBudgetUsd).toBe(7000);
    expect(closedBody.summary.totalAllocatedBudgetUsd).toBe(7000);
    expect(closedBody.summary.totalTopUpsGrantedUsd).toBe(0);
    expect(closedBody.summary.totalActualSpendUsd).toBeCloseTo(2732.63, 2);
    expect(closedBody.costCenterRows).toHaveLength(2);
    expect(
      closedBody.costCenterRows.find((r: { costCenter: string }) => r.costCenter === 'CC-NEW'),
    ).toBeUndefined();
    const riskRow = closedBody.costCenterRows.find(
      (r: { costCenter: string }) => r.costCenter === 'CC-RISK',
    );
    expect(riskRow.effectiveBudgetUsd).toBe(2000);
    expect(riskRow.allocationHealth).toBe('balanced');
    expect(riskRow.actualSpendUsd).toBeCloseTo(913.75, 2);

    // Single-BU closed snapshot read by bu_admin works even when BQ is down and never shows other BUs
    const closedNovEng = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/chargeback?month=2026-11',
      headers: iap(engBuAdmin.email),
    });
    expect(closedNovEng.statusCode).toBe(200);
    expect(closedNovEng.json()).toMatchObject({
      snapshotUsed: true,
      isClosedSnapshot: true,
      lockedDisplayCurrency: 'THB',
      lockedExchangeRate: 33,
      dataUnavailable: false,
    });
    expect(closedNovEng.json().costCenterRows).toHaveLength(1);
    expect(closedNovEng.json().costCenterRows[0].costCenter).toBe('CC-ENG');
    expect(closedNovEng.json().summary.totalEffectiveBudgetUsd).toBe(5000);
    expect(closedNovEng.json().summary.totalActualSpendUsd).toBeCloseTo(1818.88, 2);

    // Closed-month executive report also serves frozen BvA + locked FX + checksum even when BQ is down
    const execClosed = await built.app.inject({
      method: 'GET',
      url: '/api/v1/finops/executive-report?month=2026-11&format=json',
      headers: iap(admin1.email),
    });
    expect(execClosed.statusCode).toBe(200);
    expect(execClosed.json()).toMatchObject({
      snapshotUsed: true,
      isClosedSnapshot: true,
      budgetsReflectCurrentConfig: false,
      lockedDisplayCurrency: 'THB',
      lockedExchangeRate: 33,
    });
    expect(execClosed.json().bva.summary.totalEffectiveBudgetUsd).toBe(7000);
    expect(execClosed.json().bva.rows).toHaveLength(2);
    expect(execClosed.json().kpis.totalSpendUsd).toBeCloseTo(2732.63, 2);
    expect(execClosed.json().periodLock.exportSha256).toBe(originalSha);

    // Closed-month FOCUS 1.2 CSV and usage CSV succeed from saved snapshot even when BQ is down!
    const [focusClosed, usageCsvClosed] = await Promise.all([
      built.app.inject({
        method: 'GET',
        url: '/api/v1/analytics/focus/export.csv?month=2026-11',
        headers: iap(admin1.email),
      }),
      built.app.inject({
        method: 'GET',
        url: '/api/v1/analytics/usage/export.csv?month=2026-11',
        headers: iap(admin1.email),
      }),
    ]);
    expect(focusClosed.statusCode).toBe(200);
    expect(focusClosed.headers['x-agy-snapshot-used']).toBe('true');
    expect(focusClosed.body).toContain('CC-RISK');
    expect(focusClosed.body).toContain('913.75');
    expect(usageCsvClosed.statusCode).toBe(200);
    expect(usageCsvClosed.headers['x-agy-snapshot-used']).toBe('true');
    expect(usageCsvClosed.body).toContain('CC-ENG');
    expect(usageCsvClosed.body).toContain('1818.880000');

    // Unlocking November succeeds even while BigQuery is down and clears snapshot
    const unlockRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/period-locks',
      headers: iap(admin1.email),
      payload: { billingMonth: '2026-11', status: 'open' },
    });
    expect(unlockRes.statusCode).toBe(200);
    expect(unlockRes.json().status).toBe('open');
    expect(unlockRes.json().snapshot).toBeNull();

    // Shared cost-center RBAC check: bu_admin cannot receive a snapshot row combining 2 BUs
    await built.services.repo.upsertBillingPeriodClosure({
      billingMonth: '2026-10',
      status: 'locked',
      frozenCurrency: 'USD',
      frozenFxRate: 1,
      totalSpendUsd: 300,
      totalBudgetUsd: 1000,
      snapshot: {
        costCenters: [
          {
            costCenter: 'CC-SHARED',
            buIds: [buEng.buId, buRisk.buId],
            buNames: ['Core Engineering', 'Applied Risk'],
            allocatedBudgetUsd: 1000,
            effectiveBudgetUsd: 1000,
            actualSpendUsd: 300,
            varianceUsd: -700,
            utilizationPct: 30,
            allocationHealth: 'balanced',
          },
        ],
        totalSpendUsd: 300,
        totalBudgetUsd: 1000,
      },
    });
    const sharedExport = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/focus/export.csv?month=2026-10',
      headers: iap(engBuAdmin.email),
    });
    expect(sharedExport.statusCode).toBe(503);

    // Item #45: orgRemainingUsd caps displayed remaining org money at org cap when BUs over-allocate
    failBq = false;
    await built.services.repo.upsertBudgetPolicy('bu', buEng.buId, {
      monthlyUsdLimit: 15_000,
      monthlyUncapped: false,
      tempTopupUsd: 0,
      tempTopupExpiresAt: null,
      updatedBy: 'test',
    });
    await built.services.repo.upsertBudgetPolicy('bu', buRisk.buId, {
      monthlyUsdLimit: 6_500,
      monthlyUncapped: false,
      updatedBy: 'test',
    });
    // buNew is $5,000 -> BU sum = $26,500 > org cap $25,000; Dec spend = $2,000
    bumpFinopsCacheEpoch(built.services);
    const decOverAlloc = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/chargeback?range=mtd',
      headers: iap(admin1.email),
    });
    expect(decOverAlloc.statusCode).toBe(200);
    expect(decOverAlloc.json().summary.totalEffectiveBudgetUsd).toBe(26_500);
    expect(decOverAlloc.json().summary.orgCapUsd).toBe(25_000);
    expect(decOverAlloc.json().summary.orgRemainingUsd).toBe(23_000);

    // When org cap ($40,000) is higher than BU sum ($26,500), orgRemainingUsd equals BU remaining ($24,500)
    await built.services.repo.upsertBudgetPolicy('org', org.orgId, {
      monthlyUsdLimit: 40_000,
      monthlyUncapped: false,
      updatedBy: 'test',
    });
    bumpFinopsCacheEpoch(built.services);
    const decUnderAlloc = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/chargeback?range=mtd',
      headers: iap(admin1.email),
    });
    expect(decUnderAlloc.statusCode).toBe(200);
    expect(decUnderAlloc.json().summary.orgCapUsd).toBe(40_000);
    expect(decUnderAlloc.json().summary.orgRemainingUsd).toBe(24_500);
  });
});
