import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addDaysToDateKey,
  compareWithSeats,
  computeUsageCost,
  forecastMonthEnd,
  getBillingMonthBounds,
  getMonthFraction,
  resolveReportingWindow,
  usageCostUsd,
  type FinOpsEvent,
  type MonthEndForecastInput,
  type UpdateOpsSettingsInput,
  type UsageCostRow,
  type User,
} from '@agy/shared';
import { PgControlPlaneRepository } from '../db/pgRepository.js';
import {
  SqliteControlPlaneRepository,
  type ControlPlaneRepository,
  type UsageAnalyticsBucketRow,
} from '../db/repository.js';
import { BigQueryTelemetryService } from '../services/bigqueryTelemetry.js';
import { getMonthKey } from '../services/budgetEngine.js';
import { buildBrokerPersonalUsage } from '../services/personalUsageService.js';
import { buildApp } from '../server.js';

const ADMIN_EMAIL = 'org-admin@corp.example';
const headersFor = (email: string) => ({
  'x-goog-authenticated-user-email': `accounts.google.com:${email}`,
});

/** Tuesday 22 December 2026, late morning. */
const NOW = '2026-12-22T10:00:00.000Z';

const tempDirs: string[] = [];
function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-phase1-numbers-'));
  tempDirs.push(dir);
  return path.join(dir, 'control-plane.db');
}

let eventNumber = 0;
function usageEvent(overrides: Partial<FinOpsEvent>): FinOpsEvent {
  eventNumber += 1;
  const estimatedUsd = overrides.estimatedUsd ?? 0;
  return {
    eventId: `event-${eventNumber}`,
    requestId: `request-${eventNumber}`,
    traceId: `trace-${eventNumber}`,
    eventTs: NOW,
    orgId: 'org',
    buId: 'unit',
    teamId: 'team',
    userId: 'person',
    userEmail: 'person@corp.example',
    clientSurface: 'antigravity',
    requestedModel: 'gemini-4-hydrogen',
    servedModel: 'gemini-4-hydrogen',
    provider: 'google',
    budgetAction: 'ALLOW',
    triggeredScope: null,
    wasDowngraded: false,
    inputTokens: 1_000,
    cachedInputTokens: 0,
    outputTokens: 500,
    thinkingTokens: 100,
    costMicroUsd: Math.round(estimatedUsd * 1_000_000),
    cacheSavingsUsd: 0,
    latencyMs: 900,
    httpStatus: 200,
    ...overrides,
    estimatedUsd,
  };
}

// ---------------------------------------------------------------------------
// One small organization, used by every test that goes through the API
// ---------------------------------------------------------------------------

async function startOrganization(options: { now?: string; settings?: UpdateOpsSettingsInput } = {}) {
  vi.useFakeTimers({ now: new Date(options.now ?? NOW), toFake: ['Date'] });
  const dbPath = makeTempDb();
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
    bootstrapAdminEmail: ADMIN_EMAIL,
  });
  const { repo } = services;
  if (options.settings) await repo.upsertOpsSettings(options.settings);
  const [org] = await repo.listOrganizations();

  const addUnit = async (name: string, costCenter: string) =>
    repo.createBusinessUnit({ orgId: org.orgId, name, costCenter });
  const addTeam = async (buId: string, name: string, monthlyUsdLimit = 10_000) => {
    const team = await repo.createTeam({
      orgId: org.orgId,
      buId,
      name,
      managerEmail: `${name.toLowerCase()}-lead@corp.example`,
    });
    await repo.upsertBudgetPolicy('team', team.teamId, { monthlyUsdLimit });
    return team;
  };
  const addPerson = async (
    team: { buId: string; teamId: string },
    name: string,
    caps: { monthlyUsdLimit: number; dailyUsdLimit?: number | null } = { monthlyUsdLimit: 1_000 },
    role: User['role'] = 'developer',
  ) => {
    const user = await repo.createUser({
      email: `${name.toLowerCase()}@corp.example`,
      displayName: name,
      orgId: org.orgId,
      buId: team.buId,
      teamId: team.teamId,
      role,
      status: 'active',
    });
    await repo.upsertBudgetPolicy('user', user.userId, { dailyUsdLimit: null, ...caps });
    return user;
  };
  const events: FinOpsEvent[] = [];
  const record = async (person: User, details: Partial<FinOpsEvent>) => {
    const event = usageEvent({
      orgId: person.orgId,
      buId: person.buId,
      teamId: person.teamId,
      userId: person.userId,
      userEmail: person.email,
      ...details,
    });
    events.push(event);
    await repo.insertFinOpsEvent(event);
  };
  const request = async (url: string, email = ADMIN_EMAIL) => {
    const res = await app.inject({ method: 'GET', url, headers: headersFor(email) });
    expect(res.statusCode, `${url}: ${res.body.slice(0, 300)}`).toBe(200);
    return res;
  };
  const get = async (url: string, email?: string) => (await request(url, email)).json();
  const put = async (url: string, payload: Record<string, unknown>) => {
    const res = await app.inject({ method: 'PUT', url, headers: headersFor(ADMIN_EMAIL), payload });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };
  return { app, services, repo, org, dbPath, events, addUnit, addTeam, addPerson, record, request, get, put };
}

type TestOrganization = Awaited<ReturnType<typeof startOrganization>>;

/** Two units with a team each, and three people. */
async function addTwoUnits(o: TestOrganization) {
  const engineering = await o.addUnit('Engineering', 'CC-100');
  const research = await o.addUnit('Research', 'CC-200');
  const platform = await o.addTeam(engineering.buId, 'Platform');
  const vision = await o.addTeam(research.buId, 'Vision');
  const ana = await o.addPerson(platform, 'Ana');
  const ben = await o.addPerson(platform, 'Ben');
  const cleo = await o.addPerson(vision, 'Cleo');
  return { engineering, research, platform, vision, ana, ben, cleo };
}

const csvRows = (body: string): Array<Record<string, string>> => {
  const parse = (line: string) =>
    Array.from(line.matchAll(/("(?:[^"]|"")*"|[^,]*)(?:,|$)/g), (m) =>
      m[1].startsWith('"') ? m[1].slice(1, -1).replaceAll('""', '"') : m[1],
    );
  const [header, ...lines] = body.trim().split('\n').map(parse);
  return lines.map((cells) => Object.fromEntries(header.map((name, i) => [name, cells[i]])));
};

const sum = (values: Iterable<number>): number => {
  let total = 0;
  for (const v of values) total += v;
  return total;
};

/** The day an event falls on, worked out without any of the code under test. */
const localDay = (iso: string, timeZone: string): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' }).format(new Date(iso));

const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'AUTH_MODE',
  'SEED_MODE',
  'TRUST_IAP_HEADERS',
  'SESSION_SECRET',
  'DATABASE_URL',
  'REDIS_URL',
  'LITELLM_INTERNAL_URL',
  'BQ_FINOPS_TABLE',
] as const;

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.SESSION_SECRET = 'phase1-numbers-test-secret-0123456789abcdef';
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

// ===========================================================================
// 1. Settled cost
// ===========================================================================

describe('Cost of a usage row', () => {
  const row: UsageCostRow = {
    requestedModel: 'gemini-4-neon',
    servedModel: 'gemini-4-hydrogen',
    budgetAction: 'DOWNGRADE',
    inputTokens: 40_000,
    cachedInputTokens: 10_000,
    outputTokens: 5_000,
    thinkingTokens: 2_000,
    estimatedUsd: 0,
  };

  it('keeps a recorded cost of zero, and prices tokens only when no cost was recorded', () => {
    const listPrice = usageCostUsd({ ...row, hasSettledCost: false });
    expect(listPrice).toBeGreaterThan(0);

    expect(usageCostUsd({ ...row, hasSettledCost: true })).toBe(0);
    expect(usageCostUsd({ ...row, estimatedUsd: 0.25, hasSettledCost: true })).toBe(0.25);
    expect(usageCostUsd({ ...row, estimatedUsd: 0.25 })).toBe(0.25);
    expect(usageCostUsd(row)).toBe(listPrice);
  });

  it('splits the cost into parts that add up to it, and counts no savings on a free call', () => {
    for (const estimatedUsd of [0, 0.0123, 7.5]) {
      const cost = computeUsageCost({ ...row, estimatedUsd, hasSettledCost: true });
      expect(cost.totalUsd).toBe(estimatedUsd);
      expect(
        cost.inputCostUsd + cost.cachedInputCostUsd + cost.outputCostUsd + cost.thinkingCostUsd,
      ).toBeCloseTo(estimatedUsd, 9);
      expect(cost.totalTokens).toBe(47_000);
      expect(cost.cacheSavingsUsd > 0).toBe(estimatedUsd > 0);
      expect(cost.downgradeSavingsUsd > 0).toBe(estimatedUsd > 0);
    }
  });
});

describe('Month-to-date spend', () => {
  // The last hours of a month are where time zones disagree, so some calls are made right there.
  it.each(['UTC', 'Asia/Bangkok', 'America/New_York'])(
    'is the same on every screen and equals the ledger, with days in %s',
    async (timeZone) => {
      const o = await startOrganization({ settings: { defaultResetTimezone: timeZone } });
      try {
        const { ana, ben, cleo } = await addTwoUnits(o);
        await o.record(ana, { eventTs: '2026-11-30T16:30:00.000Z', estimatedUsd: 1.25 });
        await o.record(ana, { eventTs: '2026-11-30T19:30:00.000Z', estimatedUsd: 2.5 });
        await o.record(cleo, { eventTs: '2026-12-01T02:00:00.000Z', estimatedUsd: 4.75 });
        await o.record(cleo, { eventTs: '2026-12-01T06:00:00.000Z', estimatedUsd: 8.123456 });
        await o.record(ben, { eventTs: '2026-12-15T23:30:00.000Z', estimatedUsd: 16.4 });
        await o.record(ana, { eventTs: '2026-12-22T03:00:00.000Z', estimatedUsd: 32.000001 });
        // Many tokens and no cost: stopped by a budget, and failed at the provider.
        const large = { inputTokens: 900_000, cachedInputTokens: 200_000, outputTokens: 80_000 };
        await o.record(ana, { ...large, budgetAction: 'BLOCK', httpStatus: 429 });
        await o.record(ben, { ...large, httpStatus: 500 });
        // A check of a new model by an admin is not anyone's usage.
        await o.record(ana, {
          servedModel: '__agy_probe_ab12',
          requestedModel: '__agy_probe_ab12',
          clientSurface: 'ops-model-preflight',
          estimatedUsd: 0.5,
        });

        const inMonth = o.events.filter(
          (e) => localDay(e.eventTs, timeZone) >= '2026-12-01' && !e.servedModel.startsWith('__agy'),
        );
        const ledgerUsd = sum(inMonth.map((e) => e.estimatedUsd));
        const ledgerUsdOf = (person: User) =>
          sum(inMonth.filter((e) => e.userId === person.userId).map((e) => e.estimatedUsd));

        const [usage, chargeback, digest, report, overview, efficiency, spenders, tree] =
          await Promise.all([
            o.get('/api/v1/analytics/usage?range=mtd'),
            o.get('/api/v1/analytics/chargeback?range=mtd'),
            o.get('/api/v1/analytics/digest/preview?range=mtd'),
            o.get('/api/v1/finops/executive-report?range=mtd&format=json'),
            o.get('/api/v1/overview?range=mtd'),
            o.get('/api/v1/analytics/efficiency?range=mtd'),
            o.get('/api/v1/analytics/top-spenders?range=mtd'),
            o.get('/api/v1/hierarchy?includeUsers=false'),
          ]);
        const usageCsv = csvRows(
          (await o.request('/api/v1/analytics/usage/export.csv?range=mtd')).body,
        );
        const focusCsv = csvRows(
          (await o.request('/api/v1/analytics/focus/export.csv?range=mtd')).body,
        );
        const lock = await o.app.inject({
          method: 'POST',
          url: '/api/v1/finops/period-locks',
          headers: headersFor(ADMIN_EMAIL),
          payload: { billingMonth: '2026-12', status: 'locked' },
        });
        expect(lock.statusCode, lock.body).toBe(200);

        const totals: Record<string, number> = {
          dashboard: usage.forecast.mtdSpendUsd,
          'dashboard period total': usage.summary.totalUsd,
          'dashboard days': sum(usage.dailySeries.map((d: { totalUsd: number }) => d.totalUsd)),
          'dashboard models': sum(usage.byModel.map((m: { totalUsd: number }) => m.totalUsd)),
          'dashboard units': sum(usage.byChildScope.map((c: { totalUsd: number }) => c.totalUsd)),
          'usage CSV': sum(usageCsv.map((r) => Number(r.total_usd))),
          chargeback: chargeback.summary.totalActualSpendUsd,
          'chargeback cost centers': sum(
            chargeback.costCenterRows.map((r: { actualSpendUsd: number }) => r.actualSpendUsd),
          ),
          'FOCUS CSV': sum(focusCsv.map((r) => Number(r.EffectiveCost))),
          digest: digest.mtdSpendUsd,
          'executive report': report.kpis.totalSpendUsd,
          'executive report cost centers': report.bva.summary.totalActualSpendUsd,
          'period lock': lock.json().chargebackSummary.totalSpendUsd,
          overview: overview.kpis.monthlySpendUsd,
          'overview days': sum(overview.dailySeries.map((d: { totalUsd: number }) => d.totalUsd)),
          efficiency: sum(
            efficiency.modelEfficiency.map((m: { totalUsd: number }) => m.totalUsd),
          ),
          'top spenders': spenders.summary.totalSpendUsd,
          'budgets and sidebar': tree.organizations[0].monthlySpendUsd,
        };
        for (const [screen, usd] of Object.entries(totals)) {
          expect(Math.abs(usd - ledgerUsd), `${screen} shows ${usd}, ledger ${ledgerUsd}`).toBeLessThan(
            0.006,
          );
        }

        for (const person of [ana, ben, cleo]) {
          const expected = ledgerUsdOf(person);
          const portal = await o.get(`/api/v1/portal/me?userId=${person.userId}`);
          const ide = await buildBrokerPersonalUsage(o.services, person, null);
          const people = await o.get(`/api/v1/users?q=${encodeURIComponent(person.email)}`);
          expect(portal.user.monthlySpendUsd).toBeCloseTo(expected, 4);
          expect(ide.limits.monthly.spendUsd).toBeCloseTo(expected, 4);
          expect(ide.windows.month.spendUsd).toBeCloseTo(expected, 4);
          expect(people.items[0].monthlySpendUsd).toBeCloseTo(expected, 4);
          expect(ide.recentRequests.filter((r) => r.budgetAction === 'blocked').every((r) => r.costUsd === 0)).toBe(true);
        }
      } finally {
        await o.app.close();
      }
    },
  );

  it('adds usage that carries no cost, priced from its tokens', async () => {
    const o = await startOrganization();
    try {
      const { ana } = await addTwoUnits(o);
      await o.record(ana, { estimatedUsd: 3 });
      const direct: UsageAnalyticsBucketRow = {
        usageDate: '2026-12-20',
        orgId: ana.orgId,
        buId: ana.buId,
        teamId: ana.teamId,
        userId: ana.userId,
        userEmail: ana.email,
        clientSurface: 'antigravity-direct',
        requestedModel: 'gemini-4-hydrogen',
        servedModel: 'gemini-4-hydrogen',
        budgetAction: 'ALLOW',
        requestCount: 3,
        inputTokens: 2_000_000,
        cachedInputTokens: 0,
        outputTokens: 100_000,
        thinkingTokens: 0,
        estimatedUsd: 0,
        hasSettledCost: false,
        telemetrySource: 'antigravity_direct',
      };
      vi.spyOn(o.services.bqTelemetry, 'getDirectVertexPaygBuckets').mockResolvedValue({
        configured: true,
        mode: 'vertex_req_resp',
        targetTable: 'project.dataset.table',
        buckets: [direct],
        hourly: [],
        lastEventAt: null,
      });
      const listPrice = usageCostUsd(
        direct,
        new Map((await o.repo.listModels()).map((m) => [m.modelId, m])),
      );
      expect(listPrice).toBeGreaterThan(0.1);

      const usage = await o.get('/api/v1/analytics/usage?range=mtd');
      const chargeback = await o.get('/api/v1/analytics/chargeback?range=mtd');
      expect(usage.forecast.mtdSpendUsd).toBeCloseTo(3 + listPrice, 4);
      expect(chargeback.summary.totalActualSpendUsd).toBeCloseTo(3 + listPrice, 2);
    } finally {
      await o.app.close();
    }
  });

  it('takes a cost from BigQuery as settled, and prices direct Vertex AI calls from their tokens', async () => {
    const tokens = {
      req_count: '1',
      input_tokens: '1000000',
      cached_input_tokens: '0',
      output_tokens: '10000',
      thinking_tokens: '0',
    };
    const call = { usage_date: '2026-12-21', served_model: 'gemini-4-hydrogen', ...tokens };
    const answers: Record<string, Array<Record<string, string>>> = {
      'demo.usage.gateway': [
        { ...call, budget_action: 'ALLOW', estimated_usd: '2.5' },
        { ...call, budget_action: 'BLOCK', estimated_usd: '0' },
      ],
      'demo.usage.direct': [{ ...call, raw_model: 'gemini-4-hydrogen' }],
    };
    const bigQuery = new BigQueryTelemetryService(
      { bqFinopsTable: 'demo.usage.gateway', bqSocAuditTable: '', bqBillingExportTable: '' },
      {
        tokenFetcher: async () => 'token',
        fetchImpl: async (_url, init) => {
          const table = Object.keys(answers).find((name) => String(init?.body).includes(name))!;
          return Response.json({
            jobComplete: true,
            schema: { fields: Object.keys(answers[table][0]).map((name) => ({ name })) },
            rows: answers[table].map((row) => ({ f: Object.values(row).map((v) => ({ v })) })),
          });
        },
      },
    );
    const sinceIso = '2026-12-01T00:00:00.000Z';

    const recorded = await bigQuery.getUsageAnalyticsBuckets({ sinceIso }, 'UTC');
    expect(recorded.map((row) => usageCostUsd(row))).toEqual([2.5, 0]);

    const direct = await bigQuery.getDirectVertexPaygBuckets({
      sinceIso,
      timeZone: 'UTC',
      vertexDirectTable: 'demo.usage.direct',
      users: [],
      primaryOrgId: 'org',
      catalogById: new Map(),
    });
    expect(direct.buckets).toHaveLength(1);
    expect(direct.buckets[0].hasSettledCost).toBe(false);
    expect(usageCostUsd(direct.buckets[0])).toBeGreaterThan(0.1);
  });

  it('includes spend of a unit that no longer exists in the chargeback total', async () => {
    const o = await startOrganization();
    try {
      const { ana } = await addTwoUnits(o);
      await o.record(ana, { estimatedUsd: 5 });
      await o.record(ana, { buId: 'removed-unit', teamId: 'removed-team', estimatedUsd: 2 });
      const chargeback = await o.get('/api/v1/analytics/chargeback?range=mtd');
      const report = await o.get('/api/v1/finops/executive-report?range=mtd&format=json');
      expect(chargeback.summary.unallocatedDirectVertexUsd).toBe(2);
      expect(chargeback.summary.totalActualSpendUsd).toBe(7);
      expect(report.kpis.totalSpendUsd).toBe(7);
      expect(report.bva.summary.totalActualSpendUsd).toBe(7);
    } finally {
      await o.app.close();
    }
  });
});

// ===========================================================================
// 2. One forecast that follows the real pace
// ===========================================================================

const isWeekend = (day: string) => [0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay());

/** Forecasts December 2026 from daily spend given as a rule, and works out the true month end. */
function forecastDecember(
  spendOn: (day: string) => number,
  options: Partial<MonthEndForecastInput> & { todayKey: string; todayShare?: number },
) {
  const { todayShare = 0.4, ...input } = options;
  const dailySpend: Array<{ date: string; spendUsd: number }> = [];
  let trueMonthEndUsd = 0;
  for (let day = '2026-10-20'; day <= '2026-12-31'; day = addDaysToDateKey(day, 1)) {
    const usd = spendOn(day);
    if (day >= '2026-12-01') trueMonthEndUsd += usd;
    if (day < input.todayKey) dailySpend.push({ date: day, spendUsd: usd });
    if (day === input.todayKey) dailySpend.push({ date: day, spendUsd: usd * todayShare });
  }
  const forecast = forecastMonthEnd({
    dailySpend,
    monthStartDate: '2026-12-01',
    nextMonthStartDate: '2027-01-01',
    monthlyCapUsd: null,
    ...input,
  });
  return { forecast, trueMonthEndUsd, errorPct: (forecast.p50EomUsd / trueMonthEndUsd - 1) * 100 };
}

describe('Month-end forecast', () => {
  it('is exact when spend is flat', () => {
    for (const todayKey of ['2026-12-03', '2026-12-15', '2026-12-31']) {
      const { forecast } = forecastDecember(() => 100, { todayKey, monthlyCapUsd: 4_000 });
      expect(forecast.p50EomUsd).toBeCloseTo(3_100, 2);
      expect(forecast.projectedEomPct).toBe(77.5);
      expect(forecast.p10EomUsd).toBeLessThan(3_100);
      expect(forecast.p90EomUsd).toBeGreaterThan(3_100);
      expect(forecast.projectedHardStopDate).toBeNull();
    }
  });

  it('expects quiet weekends', () => {
    const { forecast, errorPct } = forecastDecember((d) => (isWeekend(d) ? 20 : 200), {
      todayKey: '2026-12-10',
    });
    expect(Math.abs(errorPct)).toBeLessThan(0.1);
    expect(forecast.weekdayAvgUsd).toBe(200);
    expect(forecast.weekendAvgUsd).toBe(20);
  });

  it.each([5, 6, 7, 9, 12])('follows a step up that has lasted %i days', (lasted) => {
    for (const todayKey of ['2026-12-15', '2026-12-22']) {
      const since = addDaysToDateKey(todayKey, -lasted);
      for (const factor of [1.5, 3, 8]) {
        const { errorPct } = forecastDecember(
          (d) => (isWeekend(d) ? 40 : 100) * (d >= since ? factor : 1),
          { todayKey },
        );
        expect(Math.abs(errorPct), `x${factor} on ${todayKey}`).toBeLessThan(10);
      }
    }
  });

  it('says a $25,000 cap will be passed when $16,225 is spent by the 22nd at $1,150 a day', () => {
    const before = (16_225 - 445 - 13 * 1_150) / 8;
    const { forecast } = forecastDecember((d) => (d >= '2026-12-09' ? 1_150 : before), {
      todayKey: '2026-12-22',
      todayShare: 445 / 1_150,
      monthlyCapUsd: 25_000,
      downgradePct: 90,
      hardStopPct: 100,
    });
    expect(forecast.monthToDateUsd).toBeCloseTo(16_225, 2);
    expect(forecast.p50EomUsd).toBeGreaterThan(26_500);
    expect(forecast.p50EomUsd).toBeLessThan(28_500);
    expect(forecast.projectedEomPct).toBeGreaterThan(105);
    expect(forecast.exhaustionProbabilityPct).toBeGreaterThan(90);
    // $16,930 at the end of today, then $1,150 a day: $22,680 on the 27th and $26,130 on the 30th
    expect(forecast.projectedDowngradeDate).toBe('2026-12-27');
    expect(forecast.projectedHardStopDate).toBe('2026-12-30');
  });

  it.each([5, 10, 20])('follows steady growth of %i dollars more each day', (step) => {
    const dayNumber = (d: string) =>
      (Date.parse(`${d}T00:00:00Z`) - Date.parse('2026-10-20T00:00:00Z')) / 86_400_000;
    for (const todayKey of ['2026-12-10', '2026-12-15', '2026-12-22']) {
      const spendOn = (d: string) => 300 + step * dayNumber(d);
      const { forecast, errorPct } = forecastDecember(spendOn, { todayKey });
      expect(Math.abs(errorPct), todayKey).toBeLessThan(5);
      const monthAverage = (forecast.monthToDateUsd / Number(todayKey.slice(8))) * 31;
      expect(forecast.p50EomUsd).toBeGreaterThan(monthAverage);
    }
  });

  it('is barely moved by a single unusual day', () => {
    const plain = (d: string) => (isWeekend(d) ? 40 : 100);
    const todayKey = '2026-12-16';
    const usual = forecastDecember(plain, { todayKey }).forecast.p50EomUsd;
    const withSpike = (day: string, factor: number) =>
      forecastDecember((d) => plain(d) * (d === day ? factor : 1), { todayKey }).forecast.p50EomUsd;

    // Four times a normal day, yesterday, last week or last month
    for (const day of ['2026-12-15', '2026-12-09', '2026-11-26']) {
      expect(Math.abs(withSpike(day, 4) / usual - 1), day).toBeLessThan(0.15);
    }
    // An extreme day last month is not part of this month, so it must not move it much either
    expect(Math.abs(withSpike('2026-11-26', 20) / usual - 1)).toBeLessThan(0.15);
    // This month the money itself counts, but the days to come are expected to stay normal
    const extra = 19 * 100;
    expect(Math.abs((withSpike('2026-12-09', 20) - extra) / usual - 1)).toBeLessThan(0.15);
  });

  it.each(['2026-12-01', '2026-12-02'])("uses last month's pace on %s", (todayKey) => {
    const { forecast, errorPct } = forecastDecember((d) => (isWeekend(d) ? 30 : 120), {
      todayKey,
      todayShare: 0.1,
      monthlyCapUsd: 1_500,
    });
    expect(Math.abs(errorPct)).toBeLessThan(0.1);
    expect(forecast.projectedHardStopDate).not.toBeNull();
    expect(forecast.p10EomUsd).toBeGreaterThan(forecast.monthToDateUsd);
  });

  it('says zero when there is no history, and starts from today when that is all there is', () => {
    const empty = {
      todayKey: '2026-12-10',
      monthStartDate: '2026-12-01',
      nextMonthStartDate: '2027-01-01',
      monthlyCapUsd: 500,
    };
    expect(forecastMonthEnd({ ...empty, dailySpend: [] })).toMatchObject({
      p10EomUsd: 0,
      p50EomUsd: 0,
      p90EomUsd: 0,
      projectedEomUsd: 0,
      projectedEomPct: 0,
      exhaustionProbabilityPct: 0,
      projectedDowngradeDate: null,
      projectedHardStopDate: null,
      avgDailyBurnUsd: 0,
    });
    const firstDay = forecastMonthEnd({
      ...empty,
      dailySpend: [{ date: '2026-12-10', spendUsd: 8 }],
    });
    expect(firstDay.p50EomUsd).toBeCloseTo(8 * 22, 2);
    expect(firstDay.p90EomUsd).toBeGreaterThan(firstDay.p50EomUsd);
  });

  it('leaves the unfinished day out of the pace', () => {
    const early = forecastDecember(() => 100, { todayKey: '2026-12-15', todayShare: 0.01 });
    const late = forecastDecember(() => 100, { todayKey: '2026-12-15', todayShare: 0.99 });
    expect(early.forecast.p50EomUsd).toBeCloseTo(3_100, 2);
    expect(late.forecast.p50EomUsd).toBeCloseTo(3_100, 2);
    // Money already spent today is never taken back
    const busy = forecastDecember(() => 100, { todayKey: '2026-12-15', todayShare: 3 });
    expect(busy.forecast.p50EomUsd).toBeCloseTo(3_300, 2);
  });

  it('gives one amount, and a share of the cap and dates that follow from it', () => {
    const { forecast } = forecastDecember((d) => (isWeekend(d) ? 25 : 90), {
      todayKey: '2026-12-08',
      monthlyCapUsd: 2_000,
      downgradePct: 80,
      hardStopPct: 100,
    });
    expect(forecast.projectedEomUsd).toBe(forecast.p50EomUsd);
    expect(forecast.projectedEomPct).toBeCloseTo((forecast.p50EomUsd / 2_000) * 100, 1);

    // Walk the days that are left with the two daily rates of the forecast
    let spent = forecast.monthToDateUsd - 0.4 * 90;
    const reached: Record<number, string> = {};
    for (let day = '2026-12-08'; day <= '2026-12-31'; day = addDaysToDateKey(day, 1)) {
      spent += isWeekend(day) ? forecast.weekendAvgUsd : forecast.weekdayAvgUsd;
      for (const usd of [1_600, 2_000]) if (spent >= usd) reached[usd] ??= day;
    }
    expect(spent).toBeCloseTo(forecast.p50EomUsd, 1);
    expect(forecast.projectedDowngradeDate).toBe(reached[1_600]);
    expect(forecast.projectedHardStopDate).toBe(reached[2_000]);
  });

  it('gives a wider range when days differ more and when more days are left', () => {
    const width = (todayKey: string, swing: number) => {
      const { forecast } = forecastDecember(
        (d) => 100 * (1 + (Number(d.slice(8)) % 2 ? swing : -swing)),
        { todayKey },
      );
      return forecast.p90EomUsd - forecast.p10EomUsd;
    };
    expect(width('2026-12-15', 0.4)).toBeGreaterThan(1.5 * width('2026-12-15', 0.05));
    expect(width('2026-12-08', 0.2)).toBeGreaterThan(1.5 * width('2026-12-24', 0.2));
  });

  it('puts the same forecast in the dashboard, digest, executive report, overview and portal', async () => {
    const o = await startOrganization();
    try {
      const { ana } = await addTwoUnits(o);
      await o.repo.upsertBudgetPolicy('org', o.org.orgId, { monthlyUsdLimit: 2_000 });
      await o.repo.upsertBudgetPolicy('user', ana.userId, { monthlyUsdLimit: 2_000 });
      for (let day = '2026-11-10'; day <= '2026-12-22'; day = addDaysToDateKey(day, 1)) {
        await o.record(ana, {
          eventTs: `${day}T09:00:00.000Z`,
          estimatedUsd: day < '2026-12-10' ? 20 : day === '2026-12-22' ? 30 : 110,
        });
      }
      const usage = await o.get('/api/v1/analytics/usage?range=7d');
      const digest = await o.get('/api/v1/analytics/digest/preview?range=7d');
      const report = await o.get('/api/v1/finops/executive-report?range=mtd&format=json');
      const overview = await o.get('/api/v1/overview?range=14d');
      const portal = await o.get(`/api/v1/portal/me?userId=${ana.userId}`);

      // 9 days at $20, 12 at $110, and 10 more at $110
      const expected = 9 * 20 + 12 * 110 + 10 * 110;
      expect(usage.forecast.projectedEomUsd).toBeCloseTo(expected, 0);
      expect(usage.forecast.p50EomUsd).toBe(usage.forecast.projectedEomUsd);
      expect(usage.forecast.statisticalForecast.p50EomUsd).toBe(usage.forecast.projectedEomUsd);
      for (const usd of [
        digest.projectedEomUsd,
        report.kpis.projectedEomUsd,
        report.kpis.statisticalForecast.p50EomUsd,
        overview.kpis.projectedMonthEndUsd,
        portal.coaching.projectedEomUsd,
      ]) {
        expect(usd).toBe(usage.forecast.projectedEomUsd);
      }
      expect(digest.projectedEomPct).toBe(usage.forecast.projectedEomPct);
      expect(report.kpis.statisticalForecast).toEqual(usage.forecast.statisticalForecast);
      expect(overview.kpis.projectedHardStopDate).toBe(usage.forecast.projectedHardStopDate);
      expect(portal.coaching.projectedCrossingDate).toBe(usage.forecast.projectedHardStopDate);
      expect(usage.forecast.projectedHardStopDate).toBe('2026-12-26');
    } finally {
      await o.app.close();
    }
  });
});

// ===========================================================================
// 3. Near-cap counts
// ===========================================================================

describe('Near-cap counts', () => {
  it('counts people by their own caps and teams by the team cap', async () => {
    const o = await startOrganization();
    try {
      const unit = await o.addUnit('Engineering', 'CC-100');
      const busy = await o.addTeam(unit.buId, 'Busy', 1_000);
      const calm = await o.addTeam(unit.buId, 'Calm', 5_000);
      const stopped = await o.addTeam(unit.buId, 'Stopped', 100);

      // The busy team is at 72% of its cap, but each member uses little of their own.
      const members: User[] = [];
      for (let i = 0; i < 6; i += 1) {
        const person = await o.addPerson(busy, `Busy${i}`, { monthlyUsdLimit: 1_000 });
        await o.record(person, { eventTs: '2026-12-10T09:00:00.000Z', estimatedUsd: 120 });
        members.push(person);
      }
      // Near their own monthly cap, and near their own daily cap
      const monthly = await o.addPerson(calm, 'Monthly', { monthlyUsdLimit: 200 });
      await o.record(monthly, { eventTs: '2026-12-10T09:00:00.000Z', estimatedUsd: 150 });
      const daily = await o.addPerson(calm, 'Daily', { monthlyUsdLimit: 1_000, dailyUsdLimit: 10 });
      await o.record(daily, { eventTs: '2026-12-22T08:00:00.000Z', estimatedUsd: 7.5 });
      const fine = await o.addPerson(calm, 'Fine', { monthlyUsdLimit: 1_000 });
      await o.record(fine, { eventTs: '2026-12-10T09:00:00.000Z', estimatedUsd: 5 });
      // The stopped team is over its cap, so its member is blocked while well below their own cap.
      const blocked = await o.addPerson(stopped, 'Blocked', { monthlyUsdLimit: 1_000 });
      await o.record(blocked, { eventTs: '2026-12-10T09:00:00.000Z', estimatedUsd: 105 });
      // Someone who left is not counted, even though they were near their cap.
      const left = await o.addPerson(calm, 'Left', { monthlyUsdLimit: 100 });
      await o.record(left, { eventTs: '2026-12-10T09:00:00.000Z', estimatedUsd: 80 });
      await o.repo.updateUser(left.userId, { status: 'offboarded' });

      const usage = await o.get('/api/v1/analytics/usage?range=mtd');
      expect(usage.guardrails).toMatchObject({
        nearCapPeopleCount: 2,
        nearCapCount: 2,
        nearCapTeamsCount: 2, // Busy at 72%, Stopped at 105%
        blockedCount: 1,
        downgradedCount: 0,
      });
      expect((await o.get('/api/v1/overview?range=mtd')).kpis.nearCapCount).toBe(2);
      const ofTeam = async (teamId: string) =>
        (await o.get(`/api/v1/analytics/usage?range=mtd&scopeType=team&scopeId=${teamId}`)).guardrails;
      expect(await ofTeam(busy.teamId)).toMatchObject({ nearCapPeopleCount: 0, nearCapTeamsCount: 1 });
      expect(await ofTeam(calm.teamId)).toMatchObject({ nearCapPeopleCount: 2, nearCapTeamsCount: 0 });

      // The people list: the count, what its filter returns, and the status shown are one rule
      const active = await o.get('/api/v1/users?userStatus=active&pageSize=100');
      expect(active.facets).toMatchObject({ alert: 2, blocked: 1, downgraded: 0 });
      for (const status of ['healthy', 'alert', 'downgraded', 'blocked'] as const) {
        for (const filter of ['userStatus=active&', '', 'userStatus=active&idpProvider=entra_id&']) {
          const list = await o.get(`/api/v1/users?${filter}budgetStatus=${status}&pageSize=100`);
          expect(list.items.every((u: { status: string }) => u.status === status)).toBe(true);
          if (!filter.includes('idpProvider')) expect(list.total).toBe(list.facets[status]);
        }
      }
      const alerts = await o.get('/api/v1/users?userStatus=active&budgetStatus=alert');
      expect(alerts.items.map((u: User) => u.displayName).sort()).toEqual(['Daily', 'Monthly']);

      // The screen can still say which team is near its cap
      const one = async (person: User) =>
        (await o.get(`/api/v1/users?q=${person.email}`)).items[0] as Record<string, unknown>;
      expect(await one(members[0])).toMatchObject({
        status: 'healthy',
        limitingScope: 'team_monthly',
        effectiveStatus: 'alert',
      });
      expect(await one(blocked)).toMatchObject({ status: 'blocked', limitingScope: 'team_monthly' });
      expect(await one(monthly)).toMatchObject({ status: 'alert', limitingScope: 'user_monthly' });
      expect(await one(daily)).toMatchObject({ status: 'alert', limitingScope: 'user_daily' });

      const csv = csvRows((await o.request('/api/v1/users/export.csv?userStatus=active')).body);
      expect(csv.filter((r) => r.budget_status === 'alert')).toHaveLength(2);
      expect(csv.find((r) => r.display_name === 'Busy0')).toMatchObject({
        budget_status: 'healthy',
        limiting_scope: 'team_monthly',
      });
    } finally {
      await o.app.close();
    }
  });
});

describe('People who are already stopped or downgraded by their own cap', () => {
  it('count as past the first alert level', async () => {
    const o = await startOrganization();
    try {
      const unit = await o.addUnit('Engineering', 'CC-100');
      const team = await o.addTeam(unit.buId, 'Platform', 100_000);
      for (const [name, usd] of [
        ['Fine', 69],
        ['Alert', 71],
        ['Downgraded', 92],
        ['Stopped', 105],
      ] as const) {
        const person = await o.addPerson(team, name, { monthlyUsdLimit: 100 });
        await o.record(person, { eventTs: '2026-12-10T09:00:00.000Z', estimatedUsd: usd });
      }
      const { guardrails } = await o.get('/api/v1/analytics/usage?range=mtd');
      expect(guardrails).toMatchObject({
        nearCapPeopleCount: 3,
        nearCapCount: 3,
        nearCapTeamsCount: 0,
        downgradedCount: 1,
        blockedCount: 1,
      });
      expect((await o.get('/api/v1/overview?range=mtd')).kpis.nearCapCount).toBe(3);
    } finally {
      await o.app.close();
    }
  });
});

// ===========================================================================
// 4. Attribution over every request
// ===========================================================================

describe('Attribution and outcomes', () => {
  it('covers every request, however many there are', async () => {
    const o = await startOrganization();
    try {
      const { ana, ben } = await addTwoUnits(o);
      const total = 10_400;
      await o.repo.withTransaction(async () => {
        for (let i = 0; i < total; i += 1) {
          await o.record(i % 2 ? ana : ben, {
            // The oldest requests belong to a repository that a cut-off list would lose
            eventTs: new Date(Date.parse('2026-12-02T00:00:00Z') + i * 60_000).toISOString(),
            repoSlug: i < 300 ? 'corp/oldest' : i % 5 === 0 ? null : 'corp/main',
            projectTag: i % 4 === 0 ? 'alpha' : ' ',
            workflowType: i % 10 === 0 ? 'ci_agent' : null,
            conversationId: `conversation-${i % 50}`,
            servedModel: i % 8 === 0 ? 'claude-sonnet-5-5' : 'gemini-4-hydrogen',
            httpStatus: i % 100 === 0 ? 500 : 200,
            budgetAction: i % 100 === 1 ? 'BLOCK' : 'ALLOW',
            estimatedUsd: i % 100 <= 1 ? 0 : 0.01,
          });
        }
      });

      const usage = await o.get('/api/v1/analytics/usage?range=mtd');
      const errored = o.events.filter((e) => e.httpStatus !== 200 || e.budgetAction === 'BLOCK').length;
      expect(usage.summary.requestCount).toBe(total);
      expect(usage.aiCoeOutcomes).toMatchObject({
        completedRequests: total - errored,
        erroredRequests: errored,
        errorLoopWasteUsd: 0,
        successRatePct: 98,
      });
      const { byRepo, byProject, byWorkflow } = usage.attribution;
      const requests = (rows: Array<{ requestCount: number }>) => sum(rows.map((r) => r.requestCount));
      for (const rows of [byRepo, byProject, byWorkflow]) {
        expect(requests(rows)).toBe(total);
        expect(sum(rows.map((r: { totalUsd: number }) => r.totalUsd))).toBeCloseTo(
          usage.summary.totalUsd,
          4,
        );
      }
      expect(byRepo.find((r: { key: string }) => r.key === 'corp/oldest')).toMatchObject({
        requestCount: 300,
        activeUsersCount: 2,
        conversationCount: 50,
      });
      expect(byRepo.map((r: { label: string }) => r.label)).toContain('Unattributed');
      expect(byWorkflow.map((r: { label: string }) => r.label)).toEqual(['Interactive IDE', 'CI Agent']);

      // The model provider filter applies to attribution as well
      const claude = await o.get('/api/v1/analytics/usage?range=mtd&provider=anthropic');
      expect(claude.summary.requestCount).toBe(total / 8);
      expect(requests(claude.attribution.byRepo)).toBe(total / 8);
      const oneDay = await o.get('/api/v1/analytics/usage?range=custom&from=2026-12-03&to=2026-12-03');
      expect(oneDay.summary.requestCount).toBe(1_440);
      expect(requests(oneDay.attribution.byRepo)).toBe(1_440);
      const none = await o.get('/api/v1/analytics/usage?range=mtd&provider=xai');
      expect(none.attribution).toEqual({ byRepo: [], byProject: [], byWorkflow: [] });
      expect(none.aiCoeOutcomes.completedRequests).toBe(0);
    } finally {
      await o.app.close();
    }
  });
});

// ===========================================================================
// 5. Fiscal start day
// ===========================================================================

describe('Billing months', () => {
  const windowOf = (
    range: Parameters<typeof resolveReportingWindow>[0]['range'],
    todayKey: string,
    billingCycleStartDay: number,
    month?: string,
  ) => {
    const { dayKeys, previousKeys } = resolveReportingWindow({
      range,
      month,
      todayKey,
      billingCycleStartDay,
      billingMonth: getMonthKey(new Date(`${todayKey}T00:00:00Z`), 'UTC', billingCycleStartDay),
    });
    const isMonthlyWindow = Boolean(month) || range === 'mtd' || range === 'last_month';
    if (isMonthlyWindow) {
      // Billing-month windows compare against matching days of the previous billing month
      // (or the entire previous billing month when the selected month is finished).
      expect(previousKeys.length).toBeGreaterThan(0);
      expect(previousKeys[previousKeys.length - 1] < dayKeys[0]).toBe(true);
    } else {
      expect(previousKeys).toHaveLength(dayKeys.length);
      expect(addDaysToDateKey(previousKeys[previousKeys.length - 1], 1)).toBe(dayKeys[0]);
    }
    return `${dayKeys[0]} to ${dayKeys[dayKeys.length - 1]}`;
  };

  it('are calendar months when the start day is 1', () => {
    const today = '2026-12-22';
    expect(windowOf('mtd', today, 1)).toBe('2026-12-01 to 2026-12-22');
    expect(windowOf('last_month', today, 1)).toBe('2026-11-01 to 2026-11-30');
    expect(windowOf('last_month', '2026-01-31', 1)).toBe('2025-12-01 to 2025-12-31');
    expect(windowOf('qtd', today, 1)).toBe('2026-10-01 to 2026-12-22');
    expect(windowOf('ytd', today, 1)).toBe('2026-01-01 to 2026-12-22');
    expect(windowOf('12m', '2026-03-05', 1)).toBe('2025-04-01 to 2026-03-05');
    expect(windowOf('mtd', today, 1, '2024-02')).toBe('2024-02-01 to 2024-02-29');
    expect(windowOf('mtd', today, 1, '2026-12')).toBe('2026-12-01 to 2026-12-22');
    expect(windowOf('7d', today, 1)).toBe('2026-12-16 to 2026-12-22');
  });

  it('start on the chosen day, and days before it belong to the month before', () => {
    expect(windowOf('mtd', '2026-12-22', 15)).toBe('2026-12-15 to 2026-12-22');
    expect(windowOf('mtd', '2026-12-10', 15)).toBe('2026-11-15 to 2026-12-10');
    expect(windowOf('last_month', '2026-12-10', 15)).toBe('2026-10-15 to 2026-11-14');
    expect(windowOf('mtd', '2026-12-10', 15, '2026-06')).toBe('2026-06-15 to 2026-07-14');
    expect(windowOf('7d', '2026-12-10', 15)).toBe('2026-12-04 to 2026-12-10');
    // Every day is inside the billing month that the gateway counts it in
    for (const startDay of [1, 2, 15, 28]) {
      for (let day = '2026-01-01'; day <= '2028-03-05'; day = addDaysToDateKey(day, 1)) {
        const month = getMonthKey(new Date(`${day}T12:00:00Z`), 'UTC', startDay);
        const bounds = getBillingMonthBounds(month, startDay);
        expect(bounds.startDate <= day && day < bounds.nextStartDate, `${day} from ${startDay}`).toBe(true);
      }
    }
  });

  it.each([
    { now: '2026-12-22T10:00:00.000Z', month: '2026-12', from: '2026-12-15', resets: '2027-01-15' },
    { now: '2026-12-10T10:00:00.000Z', month: '2026-11', from: '2026-11-15', resets: '2026-12-15' },
  ])('covers $from onwards in every report on $now when the month starts on day 15', async (c) => {
    const o = await startOrganization({
      now: c.now,
      settings: { billingCycleStartDay: 15, defaultResetTimezone: 'Asia/Bangkok' },
    });
    try {
      const { ana } = await addTwoUnits(o);
      const firstMoment = Date.parse(`${c.from}T00:00:00+07:00`);
      await o.record(ana, { eventTs: new Date(firstMoment - 1_000).toISOString(), estimatedUsd: 64 });
      await o.record(ana, { eventTs: new Date(firstMoment).toISOString(), estimatedUsd: 2 });
      await o.record(ana, { eventTs: new Date(Date.parse(c.now) - 3_600_000).toISOString(), estimatedUsd: 5 });
      const expected = 7;

      const usage = await o.get('/api/v1/analytics/usage?range=mtd');
      expect(usage.from).toBe(c.from);
      expect(usage.forecast).toMatchObject({ billingMonth: c.month, mtdSpendUsd: expected });
      expect(usage.summary.totalUsd).toBe(expected);
      expect(usage.monthlySeries).toHaveLength(1);
      expect(usage.monthlySeries[0]).toMatchObject({ month: c.month, date: c.from, totalUsd: expected });

      const chargeback = await o.get('/api/v1/analytics/chargeback?range=mtd');
      expect(chargeback.billingPeriodStart).toBe(`${c.from}T00:00:00Z`);
      expect(chargeback.summary.totalActualSpendUsd).toBe(expected);
      const byMonth = await o.get(`/api/v1/analytics/chargeback?month=${c.month}`);
      expect(byMonth.billingPeriodStart).toBe(`${c.from}T00:00:00Z`);
      expect(byMonth.summary.totalActualSpendUsd).toBe(expected);

      expect((await o.get('/api/v1/analytics/digest/preview?range=mtd')).mtdSpendUsd).toBe(expected);
      // The message for a finished month has the spend of that month, not of the running one.
      const [year, number] = c.month.split('-').map(Number);
      const finished = new Date(Date.UTC(year, number - 2, 1)).toISOString().slice(0, 7);
      expect(await o.get(`/api/v1/analytics/digest/preview?month=${finished}`)).toMatchObject({ mtdSpendUsd: 64, projectedEomUsd: 64 });

      const focus = csvRows((await o.request('/api/v1/analytics/focus/export.csv?range=mtd')).body);
      expect(focus.length).toBeGreaterThan(0);
      expect(focus.every((r) => Date.parse(r.ChargePeriodStart) >= firstMoment)).toBe(true);
      expect(focus.every((r) => r.BillingPeriodStart === `${c.from}T00:00:00Z`)).toBe(true);
      expect(sum(focus.map((r) => Number(r.EffectiveCost)))).toBeCloseTo(expected, 3);

      const report = await o.get('/api/v1/finops/executive-report?range=mtd&format=json');
      expect(report.period).toMatchObject({ from: c.from, billingMonth: c.month });
      expect(report.kpis.totalSpendUsd).toBe(expected);
      expect(report.bva.summary.totalActualSpendUsd).toBe(expected);

      const portal = await o.get(`/api/v1/portal/me?userId=${ana.userId}`);
      expect(portal.user.monthlySpendUsd).toBe(expected);
      const ide = await buildBrokerPersonalUsage(o.services, ana, null);
      expect(ide.limits.monthly.spendUsd).toBe(expected);
      expect(ide.windows.month.spendUsd).toBe(expected);
      expect(ide.limits.monthly.resetAtIso).toBe(
        new Date(`${c.resets}T00:00:00+07:00`).toISOString(),
      );

      const people = await o.get(`/api/v1/users?q=${ana.email}`);
      expect(people).toMatchObject({ billingMonth: c.month });
      expect(people.items[0].monthlySpendUsd).toBe(expected);
      const spenders = await o.get('/api/v1/analytics/top-spenders?range=mtd');
      expect(spenders.summary.totalSpendUsd).toBe(expected);
      const usageCsv = csvRows((await o.request('/api/v1/analytics/usage/export.csv?range=mtd')).body);
      expect(usageCsv[0].period_start).toBe(c.from);
      expect(sum(usageCsv.map((r) => Number(r.total_usd)))).toBe(expected);

      // Budgets, the sidebar, the overview and the tools report
      const budgets = await o.get('/api/v1/hierarchy?includeUsers=false');
      expect(budgets.billingMonth).toBe(c.month);
      expect(budgets.organizations[0].monthlySpendUsd).toBe(expected);
      const overview = await o.get('/api/v1/overview?range=mtd');
      expect(overview.billingMonth).toBe(c.month);
      expect(overview.kpis.monthlySpendUsd).toBe(expected);
      const tools = await o.get('/api/v1/analytics/tools?range=mtd');
      expect(tools.dailyTrend[0].date).toBe(c.from);
      expect(tools.dailyTrend).toHaveLength(usage.dailySeries.length);

      // What the gateway checks this person against
      const caps = await o.services.budgetEngine.getUserScopeSnapshots(ana);
      expect(caps.find((s) => s.scope === 'org_monthly')?.spendAfterUsd).toBe(expected);
    } finally {
      await o.app.close();
    }
  });
});

// ===========================================================================
// 6. Comparison with seats
// ===========================================================================

describe('Comparison with seats', () => {
  it('counts whole and partial months', () => {
    const base = { billingMonth: '2026-12', billingCycleStartDay: 1 };
    expect(getMonthFraction({ ...base, range: 'mtd', dayCount: 22 })).toBeCloseTo(22 / 31, 9);
    expect(getMonthFraction({ ...base, range: 'mtd', month: '2026-12', dayCount: 22 })).toBeCloseTo(22 / 31, 9);
    expect(getMonthFraction({ ...base, range: 'mtd', month: '2026-11', dayCount: 30 })).toBe(1);
    expect(getMonthFraction({ ...base, range: 'last_month', dayCount: 30 })).toBe(1);
    expect(getMonthFraction({ ...base, range: '30d', dayCount: 30 })).toBe(1);
    expect(getMonthFraction({ ...base, range: '90d', dayCount: 90 })).toBe(3);
    expect(
      compareWithSeats({ seatPriceConfirmed: true, seatPriceUsd: 0, activePeople: 5, monthFraction: 1, spendUsd: 1 }),
    ).toEqual({ equivalentSeatCostUsd: null, savingsUsd: null, savingsPct: null });
  });

  it('stays empty until the price is confirmed, then counts active people only', async () => {
    const o = await startOrganization();
    try {
      const { ana, ben } = await addTwoUnits(o); // Cleo does not use the tool this month
      await o.record(ana, { eventTs: '2026-12-10T09:00:00.000Z', estimatedUsd: 12 });
      await o.record(ben, { eventTs: '2026-12-11T09:00:00.000Z', estimatedUsd: 8 });

      const read = async () => {
        const usage = await o.get('/api/v1/analytics/usage?range=mtd');
        const chargeback = await o.get('/api/v1/analytics/chargeback?range=mtd');
        const digest = await o.get('/api/v1/analytics/digest/preview?range=mtd');
        const report = await o.get('/api/v1/finops/executive-report?range=mtd&format=json');
        const csv = csvRows((await o.request('/api/v1/analytics/usage/export.csv?range=mtd')).body);
        return {
          roi: usage.roi,
          units: usage.byChildScope.map((c: { paygVsSeatsSavingsUsd: number }) => c.paygVsSeatsSavingsUsd),
          costCenters: Object.fromEntries(
            chargeback.costCenterRows.map((r: { costCenter: string; paygVsSeatsSavingsUsd: number }) => [
              r.costCenter,
              r.paygVsSeatsSavingsUsd,
            ]),
          ),
          digest: digest.paygVsSeatsSavingsUsd,
          report: report.kpis.paygVsSeatsSavingsUsd,
          csv: csv.map((r) => r.payg_vs_seats_usd),
        };
      };

      expect((await o.repo.getOpsSettings()).seatPriceConfirmed).toBe(false);
      const before = await read();
      expect(before.roi).toMatchObject({
        equivalentSeatCostUsd: null,
        paygVsSeatsSavingsUsd: null,
        paygVsSeatsSavingsPct: null,
        idleSeatWasteAvoidedUsd: null,
      });
      expect(new Set([...before.units, ...Object.values(before.costCenters), before.digest, before.report])).toEqual(
        new Set([null]),
      );
      expect(new Set(before.csv)).toEqual(new Set(['']));

      const saved = await o.put('/api/v1/ops/settings', {
        seatBenchmarkUsdPerUser: 62,
        seatPriceConfirmed: true,
      });
      expect(saved.seatPriceConfirmed).toBe(true);
      // Two active people, $62 a month, 22 of 31 days
      const seats = 2 * 62 * (22 / 31);
      const after = await read();
      expect(after.roi.equivalentSeatCostUsd).toBeCloseTo(seats, 2);
      expect(after.roi.paygVsSeatsSavingsUsd).toBeCloseTo(seats - 20, 2);
      expect(after.costCenters['CC-100']).toBeCloseTo(seats - 20, 2);
      expect(after.costCenters['CC-200']).toBeCloseTo(0, 9);
      expect(after.digest).toBeCloseTo(seats - 20, 2);
      expect(after.report).toBeCloseTo(seats - 20, 2);
      expect(after.csv).toContain((seats - 20).toFixed(2));
    } finally {
      await o.app.close();
    }
  });

  it('adds the setting to a database made by an earlier version, turned off', async () => {
    const file = makeTempDb();
    const first = new SqliteControlPlaneRepository(file);
    await first.init();
    await first.upsertOpsSettings({ seatBenchmarkUsdPerUser: 45, cacheTargetPct: 60 });
    await first.close();
    const raw = new DatabaseSync(file);
    raw.exec('ALTER TABLE ops_settings DROP COLUMN seat_price_confirmed');
    raw.close();

    const repo = new SqliteControlPlaneRepository(file);
    try {
      await repo.init();
      await repo.init();
      expect(await repo.getOpsSettings()).toMatchObject({
        seatPriceConfirmed: false,
        seatBenchmarkUsdPerUser: 45,
        cacheTargetPct: 60,
      });
      await repo.upsertOpsSettings({ seatPriceConfirmed: true });
      await repo.upsertOpsSettings({ cacheTargetPct: 65 });
      expect(await repo.getOpsSettings()).toMatchObject({ seatPriceConfirmed: true, cacheTargetPct: 65 });
    } finally {
      await repo.close();
    }
  });
});

// ===========================================================================
// 7. Top-ups whose window has ended
// ===========================================================================

async function checkTopUpExpiry(repo: ControlPlaneRepository): Promise<void> {
  const org = await repo.createOrganization({ name: 'Top-up check' });
  const unit = await repo.createBusinessUnit({ orgId: org.orgId, name: 'Unit' });
  const team = await repo.createTeam({
    orgId: org.orgId,
    buId: unit.buId,
    name: 'Team',
    managerEmail: 'lead@corp.example',
  });
  const person = await repo.createUser({
    email: 'top-up@corp.example',
    displayName: 'Top Up',
    orgId: org.orgId,
    buId: unit.buId,
    teamId: team.teamId,
  });
  const create = async (status: 'approved' | 'pending' | 'rejected', expiresAt: string | null) =>
    (
      await repo.createTopUpRequest({
        requesterUserId: person.userId,
        scopeType: 'user',
        scopeId: person.userId,
        requestedUsd: 5,
        durationDays: 7,
        justification: 'Release week',
        status,
        expiresAt,
      })
    ).requestId;
  const now = new Date(NOW);
  const ended = await create('approved', '2026-12-22T09:59:59.000Z');
  const endsNow = await create('approved', NOW);
  const running = await create('approved', '2026-12-22T10:00:01.000Z');
  const noEnd = await create('approved', null);
  const pending = await create('pending', '2026-12-01T00:00:00.000Z');
  const rejected = await create('rejected', '2026-12-01T00:00:00.000Z');

  expect(await repo.expireApprovedTopUps(now)).toBe(2);
  expect(await repo.expireApprovedTopUps(now)).toBe(0);
  // Read as the list reads it, long before any of the windows end
  vi.useFakeTimers({ now: new Date('2026-11-01T00:00:00.000Z'), toFake: ['Date'] });
  const status = async (id: string) => (await repo.getTopUpRequest(id))?.status;
  expect(await Promise.all([ended, endsNow, running, noEnd, pending, rejected].map(status))).toEqual([
    'expired',
    'expired',
    'approved',
    'approved',
    'pending',
    'rejected',
  ]);
}

describe('Top-ups whose window has ended', () => {
  it('are marked as expired once, and nothing else changes', async () => {
    const repo = new SqliteControlPlaneRepository(makeTempDb());
    await repo.init();
    try {
      await checkTopUpExpiry(repo);
    } finally {
      await repo.close();
    }
  });

  it('still count when a scope needed several top-ups in a month', async () => {
    const o = await startOrganization();
    try {
      const { ana } = await addTwoUnits(o);
      await o.record(ana, { estimatedUsd: 1 });
      for (const day of ['2026-12-02', '2026-12-09']) {
        await o.repo.createTopUpRequest({
          requesterUserId: ana.userId,
          scopeType: 'user',
          scopeId: ana.userId,
          requestedUsd: 40,
          durationDays: 3,
          justification: 'Release week',
          status: 'approved',
          createdAt: `${day}T08:00:00.000Z`,
          expiresAt: `${addDaysToDateKey(day, 3)}T08:00:00.000Z`,
        });
      }
      const suggestion = async () =>
        (await o.get('/api/v1/analytics/efficiency?range=mtd')).recommendations.find(
          (r: { category: string }) => r.category === 'chronic_topups',
        );
      const before = await suggestion();
      expect(before.title).toContain('needed 2 approved extra budget requests in 30 days');
      expect(await o.repo.expireApprovedTopUps(new Date(NOW))).toBe(2);
      expect(await suggestion()).toEqual(before);
    } finally {
      await o.app.close();
    }
  });
});

// ===========================================================================
// Reports stay inside the reader's unit
// ===========================================================================

describe('Executive report for one team', () => {
  it("shows the cost center of the team's own unit only", async () => {
    const o = await startOrganization();
    try {
      const { platform, ana, cleo } = await addTwoUnits(o);
      const lead = await o.addPerson(platform, 'Lead', undefined, 'bu_admin');
      await o.record(ana, { estimatedUsd: 3 });
      await o.record(cleo, { estimatedUsd: 9 });
      const report = await o.get(
        `/api/v1/finops/executive-report?range=mtd&format=json&scopeType=team&scopeId=${platform.teamId}`,
        lead.email,
      );
      expect(report.bva.rows.map((r: { costCenter: string }) => r.costCenter)).toEqual(['CC-100']);
      expect(report.bva.summary.totalActualSpendUsd).toBe(3);
    } finally {
      await o.app.close();
    }
  });
});

// ===========================================================================
// The same queries on PostgreSQL. Set TEST_POSTGRES_URL to run them.
// ===========================================================================

const postgresUrl = process.env.TEST_POSTGRES_URL?.trim() ?? '';

describe.skipIf(!postgresUrl)('PostgreSQL gives the same answers as SQLite', () => {
  it('for usage by local day, attribution, spend totals, the seat setting and top-ups', async () => {
    // Everything happens in a schema of its own, which is removed at the end
    const schema = `phase1_${crypto.randomBytes(4).toString('hex')}`;
    const raw = new pg.Client({ connectionString: postgresUrl });
    await raw.connect();
    await raw.query(`CREATE SCHEMA ${schema}`);
    await raw.query(`SET search_path TO ${schema}`);
    const url = new URL(postgresUrl);
    url.searchParams.set('options', `-c search_path=${schema},public`);
    const postgres = new PgControlPlaneRepository(url.toString());
    const sqlite = new SqliteControlPlaneRepository(makeTempDb());
    try {
      await postgres.init();
      await postgres.upsertOpsSettings({ seatBenchmarkUsdPerUser: 45 });
      await raw.query('ALTER TABLE ops_settings DROP COLUMN seat_price_confirmed');
      await postgres.init({ skipIfVersionMatches: false });
      expect(await postgres.getOpsSettings()).toMatchObject({
        seatPriceConfirmed: false,
        seatBenchmarkUsdPerUser: 45,
      });
      expect((await postgres.upsertOpsSettings({ seatPriceConfirmed: true })).seatPriceConfirmed).toBe(true);
      expect((await postgres.upsertOpsSettings({ cacheTargetPct: 61 })).seatPriceConfirmed).toBe(true);

      await sqlite.init();
      const repos = [sqlite, postgres] as const;
      for (let i = 0; i < 700; i += 1) {
        const event = usageEvent({
          eventTs: new Date(Date.parse('2026-02-20T03:20:00Z') + i * 37_000_000).toISOString(),
          teamId: `team-${i % 3}`,
          userId: `person-${i % 7}`,
          servedModel: i % 50 === 0 ? '__agy_probe_ab12' : i % 3 ? 'gemini-4-hydrogen' : "o'brien-model",
          budgetAction: i % 11 === 0 ? 'BLOCK' : 'ALLOW',
          httpStatus: i % 13 === 0 ? 500 : 200,
          estimatedUsd: i % 11 === 0 ? 0 : i / 1_000,
          repoSlug: ['corp/a', 'corp/b', ' ', null][i % 4],
          conversationId: i % 5 ? `conversation-${i % 9}` : null,
        });
        for (const repo of repos) await repo.insertFinOpsEvent(event);
      }

      const sinceIso = '2026-02-20T00:00:00.000Z';
      const rounded = (value: unknown) =>
        JSON.parse(
          JSON.stringify(value, (_key, v) => (typeof v === 'number' ? Number(v.toFixed(6)) : v)),
        );
      const sorted = (rows: UsageAnalyticsBucketRow[]) =>
        rows.map((r) => JSON.stringify(rounded(r))).sort();
      for (const timeZone of [undefined, 'Asia/Bangkok', 'America/New_York', 'Pacific/Auckland']) {
        const [a, b] = await Promise.all(
          repos.map((r) => r.getUsageAnalyticsBuckets({ sinceIso }, timeZone)),
        );
        expect(sorted(b)).toEqual(sorted(a));
        const [hoursA, hoursB] = await Promise.all(
          repos.map((r) => r.getHourlyDemandSeries({ sinceIso }, timeZone)),
        );
        expect(hoursB).toEqual(hoursA);
      }
      for (const filter of [
        { sinceIso },
        { sinceIso, untilIso: '2026-08-01T00:00:00.000Z', teamId: 'team-1' },
      ]) {
        for (const only of [undefined, (model: string) => model.includes('brien'), () => false]) {
          const [a, b] = await Promise.all(repos.map((r) => r.getAttributionAndOutcomes(filter, only)));
          expect(rounded(b)).toEqual(rounded(a));
        }
      }
      const [a, b] = await Promise.all(
        repos.map((r) => r.getSingleScopeSpendMicroUsd('team_monthly', 'team-0', sinceIso)),
      );
      expect(b).toBe(a);
      await checkTopUpExpiry(postgres);
    } finally {
      await postgres.close();
      await sqlite.close();
      await raw.query(`DROP SCHEMA ${schema} CASCADE`);
      await raw.end();
    }
  });
});

// ===========================================================================
// 8. Settings that decide these numbers
// ===========================================================================

describe('Settings that decide these numbers', () => {
  const settings = {
    seatBenchmarkUsdPerUser: 39,
    seatPriceConfirmed: true,
    billingCycleStartDay: 15,
    cacheTargetPct: 55,
  };

  it('reach the screens, the settings export and the audit log', async () => {
    const o = await startOrganization();
    try {
      await o.put('/api/v1/ops/settings', settings);

      const immediate = {
        seatBenchmarkUsdPerUser: 39,
        seatPriceConfirmed: true,
        billingCycleStartDay: 1,
        cacheTargetPct: 55,
      };
      expect(await o.get('/api/v1/analytics/usage?range=mtd')).toMatchObject({ cacheTargetPct: 55 });
      // Changing billingCycleStartDay schedules the switch for the next cycle rather than mid-period.
      expect(await o.get('/api/v1/ops/capabilities')).toMatchObject({ billingCycleStartDay: 1 });
      expect(await o.get('/api/v1/ops/settings')).toMatchObject({
        ...immediate,
        pendingBillingCycleStartDay: 15,
        pendingBillingCycleEffectiveAt: expect.any(String),
      });
      const copy = await o.get('/api/v1/ops/export-config');
      expect(copy.opsSettings).toMatchObject(immediate);
      const { events } = await o.repo.listAdminAuditEvents({ action: 'ops.settings_update', limit: 1 });
      expect(JSON.parse(events[0].beforeJson ?? '{}')).toMatchObject({
        seatPriceConfirmed: false,
        pendingBillingCycleStartDay: null,
      });
      expect(JSON.parse(events[0].afterJson ?? '{}')).toMatchObject({
        seatBenchmarkUsdPerUser: 39,
        seatPriceConfirmed: true,
        cacheTargetPct: 55,
        pendingBillingCycleStartDay: 15,
        pendingBillingCycleEffectiveAt: expect.any(String),
      });
    } finally {
      await o.app.close();
    }
  });
});

// ===========================================================================
// 9. Tools report
// ===========================================================================

describe('Requests that were refused', () => {
  it('are counted once on the Efficiency page and in System Health', async () => {
    const { get, addUnit, addTeam, addPerson, record } = await startOrganization();
    const unit = await addUnit('Platform', 'CC-1');
    const person = await addPerson(await addTeam(unit.buId, 'Core'), 'Alice');
    const at = '2026-12-22T09:00:00.000Z';
    for (const [httpStatus, budgetAction] of [
      [200, 'ALLOW'],
      [200, 'DOWNGRADE'],
      [429, 'BLOCK'],
      [429, 'BLOCK'],
      // The gateway marks these refusals as BLOCK too, although no budget was involved.
      [403, 'BLOCK'],
      [400, 'BLOCK'],
      [503, 'BLOCK'],
      [500, 'ALLOW'],
    ] as const) {
      await record(person, { eventTs: at, httpStatus, budgetAction });
    }

    const { kpis } = await get('/api/v1/analytics/efficiency?range=7d');
    expect(kpis.frictionBreakdown).toEqual({
      modelArmor400: 1,
      policy403: 1,
      budget429: 2,
      disconnect499: 0,
      upstream5xx: 2,
    });
    expect(kpis.frictionEventsCount).toBe(6);
    const usage = await get('/api/v1/analytics/usage?range=7d');
    expect(usage.aiCoeOutcomes.erroredRequests).toBe(6);

    const { slo24h } = await get('/api/v1/ops/health-summary');
    expect(slo24h).toMatchObject({
      totalRequests: 8,
      budgetBlock429Count: 2,
      policyBlock403Count: 1,
      modelArmorBlock400Count: 1,
      governanceBlocksCount: 4,
      error5xxCount: 2,
    });
  });
});

describe('Top spenders', () => {
  it('adds up exact amounts, not the rounded ones in the rows', async () => {
    const { get, addUnit, addTeam, addPerson, record } = await startOrganization();
    const unit = await addUnit('Platform', 'CC-1');
    const team = await addTeam(unit.buId, 'Core');
    for (const name of ['Alice', 'Bob', 'Carol']) {
      await record(await addPerson(team, name), { estimatedUsd: 0.00004 });
    }
    const spenders = await get('/api/v1/analytics/top-spenders?range=mtd');
    expect(spenders.items.every((row: { spendUsd: number }) => row.spendUsd === 0)).toBe(true);
    expect(spenders.summary.totalSpendUsd).toBe(0.0001);
  });
});

describe('My workspace of someone without a cap', () => {
  it('shows no limit and no warning, like the People directory', async () => {
    const { repo, get, addUnit, addTeam, addPerson, record } = await startOrganization();
    const unit = await addUnit('Platform', 'CC-1');
    const team = await addTeam(unit.buId, 'Core');
    const withoutDailyCap = await addPerson(team, 'Alice', { monthlyUsdLimit: 100, dailyUsdLimit: null });
    const withoutAnyPolicy = await repo.createUser({
      email: 'bob@corp.example',
      displayName: 'Bob',
      orgId: unit.orgId,
      buId: unit.buId,
      teamId: team.teamId,
      role: 'developer',
      status: 'active',
    });
    for (const person of [withoutDailyCap, withoutAnyPolicy]) {
      await record(person, { estimatedUsd: 8 });
    }

    const alice = (await get(`/api/v1/portal/me?userId=${withoutDailyCap.userId}`)).user;
    expect(alice).toMatchObject({ dailySpendUsd: 8, dailyLimitUsd: null, dailyUtilizationPct: null });
    expect(alice).toMatchObject({ utilizationPct: 8, status: 'healthy' });

    const bob = (await get(`/api/v1/portal/me?userId=${withoutAnyPolicy.userId}`)).user;
    expect(bob).toMatchObject({ monthlySpendUsd: 8, dailyLimitUsd: null, utilizationPct: 0 });
    const directory = await get('/api/v1/users?userStatus=active&pageSize=100');
    const row = directory.items.find((u: { userId: string }) => u.userId === withoutAnyPolicy.userId);
    expect(bob.status).toBe('healthy');
    expect(row.status).toBe('healthy');
  });
});

describe('Tools report', () => {
  it('covers the chosen period, also the long and the custom ones', async () => {
    const o = await startOrganization();
    try {
      const windowOf = async (query: string) => {
        const { dailyTrend } = await o.get(`/api/v1/analytics/tools?${query}`);
        return `${dailyTrend[0].date} to ${dailyTrend[dailyTrend.length - 1].date}`;
      };
      expect(await windowOf('range=mtd')).toBe('2026-12-01 to 2026-12-22');
      expect(await windowOf('range=last_month')).toBe('2026-11-01 to 2026-11-30');
      expect(await windowOf('month=2026-10')).toBe('2026-10-01 to 2026-10-31');
      expect(await windowOf('range=qtd')).toBe('2026-10-01 to 2026-12-22');
      expect(await windowOf('range=90d')).toBe('2026-09-24 to 2026-12-22');
      expect(await windowOf('range=custom&from=2026-12-03&to=2026-12-05')).toBe('2026-12-03 to 2026-12-05');
    } finally {
      await o.app.close();
    }
  });
});

// ===========================================================================
// 10. Wording of the forecast
// ===========================================================================

describe('The executive report page', () => {
  it('names the forecast as the console does', async () => {
    const o = await startOrganization();
    try {
      const { ana } = await addTwoUnits(o);
      for (let day = 1; day <= 21; day += 1) {
        const date = `2026-12-${String(day).padStart(2, '0')}`;
        await o.record(ana, { eventTs: `${date}T09:00:00.000Z`, estimatedUsd: 10 + (day % 4) });
      }
      const url = '/api/v1/finops/executive-report?range=mtd';
      const { kpis } = await o.get(`${url}&format=json`);
      const page = (await o.request(`${url}&format=html`)).body;
      const usd = (value: number) => `$${Math.round(value).toLocaleString('en-US')}`;
      expect(page).toContain('Month-end forecast');
      expect(page).toContain(usd(kpis.projectedEomUsd));
      expect(page).toContain(
        `Likely ${usd(kpis.statisticalForecast.p10EomUsd)} to ${usd(kpis.statisticalForecast.p90EomUsd)}`,
      );
      expect(page).not.toMatch(/P10|P50|P90|EOM/);
    } finally {
      await o.app.close();
    }
  });
});
