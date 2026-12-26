import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { describeMonth, type MonthSummaryInput } from '@agy/shared';
import { SEED_BU_IDS, SEED_ORG_ID, SEED_TEAM_IDS, SEED_USER_IDS } from '../db/seed.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';
import { buildApp, type BuiltApp } from '../server.js';
import type { HomeSummaryResponse } from '@agy/shared';

function baseInput(overrides: Partial<MonthSummaryInput> = {}): MonthSummaryInput {
  return {
    billingMonth: '2026-12',
    billingCycleStartDay: 1,
    isPastMonth: false,
    spentUsd: 16_225,
    capUsd: 25_000,
    monthlyUncapped: false,
    enforcementMode: 'enforce',
    budgetStatus: 'healthy',
    daysElapsed: 22,
    daysInMonth: 31,
    historyDaysWithSpend: 21,
    projectedEndUsd: 22_972,
    likelyLowUsd: 21_510,
    likelyHighUsd: 24_480,
    projectedCapDate: null,
    projectedDowngradeDate: null,
    currency: 'USD',
    exchangeRateToUsd: 1,
    ...overrides,
  };
}

const JARGON_RE = /\b(MTD|EOM|P10|P50|P90|Plane [ABC]|Redis|OTLP|DPoP)\b/;

describe('describeMonth', () => {
  it('describes a month on track to finish under budget and rounds forecasts without rounding actual spend', () => {
    const res = describeMonth(baseInput());
    expect(res.tone).toBe('good');
    expect(res.headline).toBe('On track to finish December under budget');
    expect(res.subline).toBe(
      '$16,225 spent of $25,000. At the current pace, projected spend is $23,000 (likely range: $21,500–$24,500).',
    );
    expect(res.spentFormatted).toBe('$16,225');
    expect(res.capFormatted).toBe('$25,000');
    expect(res.forecastFormatted).toBe('$23,000');
    expect(res.likelyRangeFormatted).toEqual(['$21,500', '$24,500']);
    expect(res.headline).not.toMatch(JARGON_RE);
    expect(res.subline).not.toMatch(JARGON_RE);
  });

  it('never rounds small actual spend under $100 while rounding the forecast', () => {
    const res = describeMonth(
      baseInput({
        spentUsd: 42.37,
        capUsd: 200,
        projectedEndUsd: 134,
        likelyLowUsd: 112,
        likelyHighUsd: 158,
      }),
    );
    expect(res.tone).toBe('good');
    expect(res.spentFormatted).toBe('$42.37');
    expect(res.subline).toContain('$42.37 spent of $200');
    expect(res.subline).toContain('projected spend is $130');
    expect(res.subline).toContain('$110–$160');
  });

  it('flags when the likely range crosses the cap (may go over)', () => {
    const res = describeMonth(
      baseInput({
        spentUsd: 18_120,
        capUsd: 25_000,
        projectedEndUsd: 24_200,
        likelyLowUsd: 22_300,
        likelyHighUsd: 26_100,
      }),
    );
    expect(res.tone).toBe('watch');
    expect(res.headline).toBe('December may finish over budget');
    expect(res.subline).toContain('$18,120 spent of $25,000');
    expect(res.subline).toContain('projected spend is $24,000');
    expect(res.subline).toContain('$22,500–$26,000');
  });

  it('flags heading over budget with the projected runout date', () => {
    const res = describeMonth(
      baseInput({
        spentUsd: 20_410,
        capUsd: 25_000,
        projectedEndUsd: 29_100,
        likelyLowUsd: 27_400,
        likelyHighUsd: 30_800,
        projectedCapDate: '2026-12-27',
      }),
    );
    expect(res.tone).toBe('bad');
    expect(res.headline).toBe('Projected to exceed December budget on December 27');
    expect(res.subline).toContain('$20,410 spent of $25,000');
    expect(res.subline).toContain('projected spend is $29,000');
  });

  it('flags projected overrun calmly even when no cap date is provided', () => {
    const res = describeMonth(
      baseInput({
        spentUsd: 20_410,
        capUsd: 25_000,
        projectedEndUsd: 28_600,
        likelyLowUsd: 26_900,
        likelyHighUsd: 30_200,
        projectedCapDate: null,
      }),
    );
    expect(res.tone).toBe('bad');
    expect(res.headline).toBe('Projected to exceed December budget');
  });

  it('describes fallback models already active (downgraded)', () => {
    const res = describeMonth(
      baseInput({
        spentUsd: 23_145,
        capUsd: 25_000,
        budgetStatus: 'downgraded',
        projectedEndUsd: 26_400,
        likelyLowUsd: 25_200,
        likelyHighUsd: 27_600,
        projectedCapDate: '2026-12-29',
      }),
    );
    expect(res.tone).toBe('watch');
    expect(res.headline).toBe('Fallback models active for December');
    expect(res.subline).toBe(
      '$23,145 spent of $25,000. At the current pace, spend is projected to reach the cap on December 29.',
    );
  });

  it('describes budget cap reached and requests being blocked at 100%', () => {
    const res = describeMonth(
      baseInput({
        spentUsd: 25_000,
        capUsd: 25_000,
        budgetStatus: 'blocked',
        projectedEndUsd: 28_000,
      }),
    );
    expect(res.tone).toBe('bad');
    expect(res.headline).toBe('December budget cap reached — new requests are blocked');
    expect(res.subline).toBe(
      '$25,000 spent of $25,000. Raise the cap to resume requests.',
    );
  });

  it('describes a cap set below what was already spent', () => {
    const res = describeMonth(
      baseInput({
        spentUsd: 14_350,
        capUsd: 12_000,
        budgetStatus: 'blocked',
      }),
    );
    expect(res.tone).toBe('bad');
    expect(res.headline).toBe('December budget cap reached — new requests are blocked');
    expect(res.subline).toContain('$14,350 spent against a $12,000 cap ($2,350 over)');
    expect(res.subline).toContain('Raise the cap to resume requests.');
  });

  it('describes uncapped scopes without inventing a budget verdict', () => {
    const res = describeMonth(
      baseInput({
        spentUsd: 16_225,
        capUsd: null,
        monthlyUncapped: true,
        projectedEndUsd: 22_972,
        likelyLowUsd: 21_510,
        likelyHighUsd: 24_480,
      }),
    );
    expect(res.tone).toBe('plain');
    expect(res.headline).toBe('No monthly cap is set for December');
    expect(res.subline).toContain('$16,225 spent so far');
    expect(res.subline).toContain('projected spend is $23,000');
    expect(res.capFormatted).toBeNull();
  });

  it('describes shadow mode accurately (monitor-only mode)', () => {
    const underShadow = describeMonth(
      baseInput({
        enforcementMode: 'shadow',
        spentUsd: 16_225,
        capUsd: 25_000,
        projectedEndUsd: 22_972,
      }),
    );
    expect(underShadow.tone).toBe('plain');
    expect(underShadow.headline).toBe('On track to finish December under budget (monitor only)');
    expect(underShadow.subline).toContain('Enforcement is in monitor-only mode.');

    const overShadow = describeMonth(
      baseInput({
        enforcementMode: 'shadow',
        spentUsd: 26_450,
        capUsd: 25_000,
        budgetStatus: 'blocked',
      }),
    );
    expect(overShadow.tone).toBe('watch');
    expect(overShadow.headline).toBe('December spend exceeds its cap (monitor only)');
    expect(overShadow.subline).toContain('$26,450 spent of $25,000 ($1,450 over)');
    expect(overShadow.subline).toContain('Requests continue');
    expect(overShadow.headline).not.toContain('blocked');
  });

  it('describes zero spend (empty month) without fabricating a forecast', () => {
    const res = describeMonth(
      baseInput({
        spentUsd: 0,
        capUsd: 25_000,
        projectedEndUsd: 0,
        likelyLowUsd: 0,
        likelyHighUsd: 0,
      }),
    );
    expect(res.tone).toBe('plain');
    expect(res.headline).toBe('No spend yet in December');
    expect(res.subline).toContain('$0 spent of $25,000');
    expect(res.forecastFormatted).toBeNull();
  });

  it('refuses to forecast when it is too early (day 1, day 2, or <2 days of history)', () => {
    const day1 = describeMonth(
      baseInput({
        spentUsd: 480,
        capUsd: 25_000,
        daysElapsed: 1,
        daysInMonth: 31,
        historyDaysWithSpend: 0,
        projectedEndUsd: 14_880,
      }),
    );
    expect(day1.tone).toBe('plain');
    expect(day1.headline).toBe('Too early to forecast December');
    expect(day1.subline).toBe(
      '$480 spent of $25,000 (day 1 of 31). Forecasts appear after 2 full days of usage.',
    );
    expect(day1.forecastFormatted).toBeNull();

    const day2 = describeMonth(
      baseInput({
        spentUsd: 920,
        capUsd: 25_000,
        daysElapsed: 2,
        daysInMonth: 31,
        historyDaysWithSpend: 1,
      }),
    );
    expect(day2.tone).toBe('plain');
    expect(day2.headline).toBe('Too early to forecast December');
    expect(day2.subline).toContain('(day 2 of 31)');

    const sparseHistory = describeMonth(
      baseInput({
        spentUsd: 350,
        capUsd: 25_000,
        daysElapsed: 10,
        daysInMonth: 31,
        historyDaysWithSpend: 1,
      }),
    );
    expect(sparseHistory.tone).toBe('plain');
    expect(sparseHistory.headline).toBe('Too early to forecast December');
  });

  it('handles the last day of the month cleanly', () => {
    const res = describeMonth(
      baseInput({
        spentUsd: 22_900,
        capUsd: 25_000,
        daysElapsed: 31,
        daysInMonth: 31,
        projectedEndUsd: 23_100,
        likelyLowUsd: 22_950,
        likelyHighUsd: 23_300,
      }),
    );
    expect(res.tone).toBe('good');
    expect(res.headline).toBe('December ends today under budget');
    expect(res.subline).toBe('$22,900 spent of $25,000 ($2,100 remaining) on the final day.');
  });

  it('handles past months under budget, over budget, right on budget, uncapped, and empty', () => {
    const under = describeMonth(
      baseInput({
        billingMonth: '2026-11',
        isPastMonth: true,
        spentUsd: 22_900,
        capUsd: 25_000,
      }),
    );
    expect(under.tone).toBe('good');
    expect(under.headline).toBe('November finished $2,100 under budget');
    expect(under.subline).toBe('$22,900 spent of $25,000.');

    const over = describeMonth(
      baseInput({
        billingMonth: '2026-11',
        isPastMonth: true,
        spentUsd: 25_450,
        capUsd: 25_000,
      }),
    );
    expect(over.tone).toBe('bad');
    expect(over.headline).toBe('November finished $450 over budget');
    expect(over.subline).toBe('$25,450 spent of $25,000.');

    const exact = describeMonth(
      baseInput({
        billingMonth: '2026-11',
        isPastMonth: true,
        spentUsd: 25_000,
        capUsd: 25_000,
      }),
    );
    expect(exact.tone).toBe('good');
    expect(exact.headline).toBe('November finished on budget');

    const uncapped = describeMonth(
      baseInput({
        billingMonth: '2026-11',
        isPastMonth: true,
        spentUsd: 18_420,
        capUsd: null,
        monthlyUncapped: true,
      }),
    );
    expect(uncapped.tone).toBe('plain');
    expect(uncapped.headline).toBe('November finished at $18,420');
    expect(uncapped.subline).toBe('No monthly cap was set.');

    const emptyPast = describeMonth(
      baseInput({
        billingMonth: '2026-11',
        isPastMonth: true,
        spentUsd: 0,
        capUsd: 25_000,
      }),
    );
    expect(emptyPast.tone).toBe('plain');
    expect(emptyPast.headline).toBe('No spend in November');
  });

  it('handles a zero cap cleanly in enforced and shadow modes', () => {
    const enforcedEmpty = describeMonth(
      baseInput({
        spentUsd: 0,
        capUsd: 0,
        monthlyUncapped: false,
      }),
    );
    expect(enforcedEmpty.tone).toBe('watch');
    expect(enforcedEmpty.headline).toBe('December budget is paused ($0 cap)');
    expect(enforcedEmpty.subline).toContain('blocked until the monthly cap is raised above $0');

    const enforcedWithSpend = describeMonth(
      baseInput({
        spentUsd: 120,
        capUsd: 0,
        monthlyUncapped: false,
      }),
    );
    expect(enforcedWithSpend.tone).toBe('bad');
    expect(enforcedWithSpend.headline).toBe('New requests are blocked — December has a $0 cap');
    expect(enforcedWithSpend.subline).toContain('$120 spent against a $0 cap');

    const shadowZero = describeMonth(
      baseInput({
        spentUsd: 45.5,
        capUsd: 0,
        monthlyUncapped: false,
        enforcementMode: 'shadow',
      }),
    );
    expect(shadowZero.tone).toBe('watch');
    expect(shadowZero.headline).toBe('December spend exceeds its $0 cap (monitor only)');
    expect(shadowZero.subline).toContain('$45.50 spent against a $0 cap');
  });

  it('formats non-USD currencies (THB and JPY) cleanly and rounds forecasts in display units', () => {
    const thb = describeMonth(
      baseInput({
        spentUsd: 1000, // ฿35,000 exact
        capUsd: 2000, // ฿70,000 exact
        projectedEndUsd: 1492, // ฿52,220 -> rounds to ฿52,000
        likelyLowUsd: 1380, // ฿48,300 -> rounds to ฿48,500
        likelyHighUsd: 1610, // ฿56,350 -> rounds to ฿56,500
        currency: 'THB',
        exchangeRateToUsd: 35,
      }),
    );
    expect(thb.tone).toBe('good');
    expect(thb.spentFormatted).toBe('฿35,000');
    expect(thb.capFormatted).toBe('฿70,000');
    expect(thb.forecastFormatted).toBe('฿52,000');
    expect(thb.subline).toContain('฿35,000 spent of ฿70,000');
    expect(thb.subline).toContain('projected spend is ฿52,000');

    const jpy = describeMonth(
      baseInput({
        billingMonth: '2026-11',
        isPastMonth: true,
        spentUsd: 1200, // ¥180,000
        capUsd: 1500, // ¥225,000 -> ¥45,000 under
        currency: 'JPY',
        exchangeRateToUsd: 150,
      }),
    );
    expect(jpy.tone).toBe('good');
    expect(jpy.headline).toBe('November finished ¥45,000 under budget');
    expect(jpy.subline).toBe('¥180,000 spent of ¥225,000.');
  });

  it('handles custom billingCycleStartDay (e.g. 15th) for current and past cycles', () => {
    const current = describeMonth(
      baseInput({
        billingMonth: '2026-12',
        billingCycleStartDay: 15,
        daysElapsed: 12,
        daysInMonth: 31,
        historyDaysWithSpend: 11,
      }),
    );
    expect(current.periodName).toBe('Dec 15–Jan 14');
    expect(current.headline).toBe('On track to finish the Dec 15–Jan 14 billing cycle under budget');
    expect(current.subline).toContain('At the current pace, projected spend is $23,000');

    const past = describeMonth(
      baseInput({
        billingMonth: '2026-11',
        billingCycleStartDay: 15,
        isPastMonth: true,
        spentUsd: 22_900,
        capUsd: 25_000,
      }),
    );
    expect(past.periodName).toBe('Nov 15–Dec 14');
    expect(past.headline).toBe('The Nov 15–Dec 14 billing cycle finished $2,100 under budget');
  });
});

describe('GET /api/v1/home', () => {
  const apps: Array<{ built: BuiltApp; tmpDir: string }> = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const entry = apps.pop()!;
      await entry.built.app.close();
      fs.rmSync(entry.tmpDir, { recursive: true, force: true });
    }
  });

  async function bootDemoApp() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-home-test-'));
    const dbPath = path.join(tmpDir, 'test.sqlite');
    const built = await buildApp({
      authMode: 'local_pilot',
      seedMode: 'demo',
      sqlitePath: dbPath,
      databaseUrl: '',
      redisUrl: '',
      logLevel: 'silent',
    });
    await built.app.ready();
    apps.push({ built, tmpDir });
    return built;
  }

  async function cookieFor(built: BuiltApp, userId: string): Promise<string> {
    const user = await built.services.repo.getUser(userId);
    if (!user) throw new Error(`Seed user not found: ${userId}`);
    const token = await createSessionToken(user, built.services.sessionSecret);
    return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
  }

  it('matches /api/v1/analytics/usage month total, enforces RBAC, and includes negative deltas (falls)', async () => {
    const built = await bootDemoApp();
    const adminCookie = await cookieFor(built, SEED_USER_IDS.priya);

    const [homeRes, usageRes] = await Promise.all([
      built.app.inject({ method: 'GET', url: '/api/v1/home', headers: { cookie: adminCookie } }),
      built.app.inject({
        method: 'GET',
        url: '/api/v1/analytics/usage?range=mtd',
        headers: { cookie: adminCookie },
      }),
    ]);

    expect(homeRes.statusCode).toBe(200);
    expect(usageRes.statusCode).toBe(200);
    const home = homeRes.json<HomeSummaryResponse>();
    const usage = usageRes.json<{ summary: { totalUsd: number }; forecast: { projectedEomUsd: number } }>();

    expect(Math.abs(home.spend.totalUsd - usage.summary.totalUsd)).toBeLessThan(0.005);
    expect(home.forecast.projectedEndUsd).toBe(usage.forecast.projectedEomUsd);
    expect(home.adoption.provisionedUsersCount).toBeGreaterThan(0);
    expect(home.savings.items.length).toBeLessThanOrEqual(2);

    // The figures behind the other charts come from the same pass and add up to the same total.
    const sum = (values: number[]) => values.reduce((n, v) => n + v, 0);
    expect(sum(home.dailySeries.map((d) => d.totalUsd))).toBeCloseTo(home.spend.totalUsd, 3);
    expect(sum(home.dailySeries.map((d) => d.savedUsd))).toBeCloseTo(home.saved.totalUsd, 3);
    expect(sum(home.dailySeries.map((d) => d.requestCount))).toBe(home.spend.requestCount);
    expect(sum(home.models.map((m) => m.totalUsd))).toBeCloseTo(home.spend.totalUsd, 1);
    expect(sum(home.previousDays.map((d) => d.totalUsd))).toBeCloseTo(home.changes.previousPeriodUsd, 3);
    // The month before is compared on the same days: from its first day, never more days than this month has so far.
    expect(home.previousDays[0].date.slice(8)).toBe('01');
    expect(home.previousDays.length).toBeLessThanOrEqual(home.dailySeries.length);
    expect(home.previousDays[0].date < home.dailySeries[0].date).toBe(true);
    expect(home.saved.listUsd).toBeCloseTo(home.spend.totalUsd + home.saved.totalUsd, 5);
    expect(Math.max(...home.dailySeries.map((d) => d.activeUsers))).toBeLessThanOrEqual(home.adoption.activeUsersMonthCount);

    // Developer cannot access /api/v1/home
    const devRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/home',
      headers: { cookie: await cookieFor(built, SEED_USER_IDS.alex) },
    });
    expect(devRes.statusCode).toBe(403);

    // Team manager is automatically scoped to their own team
    const tmRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/home',
      headers: { cookie: await cookieFor(built, SEED_USER_IDS.sophia) },
    });
    expect(tmRes.statusCode).toBe(200);
    const tmHome = tmRes.json<HomeSummaryResponse>();
    expect(tmHome.scope.scopeType).toBe('team');
    expect(tmHome.scope.scopeId).toBe(SEED_TEAM_IDS.webChannels);

    // BU admin is automatically scoped to their own unit
    const buRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/home',
      headers: { cookie: await cookieFor(built, SEED_USER_IDS.elena) },
    });
    expect(buRes.statusCode).toBe(200);
    const buHome = buRes.json<HomeSummaryResponse>();
    expect(buHome.scope.scopeType).toBe('bu');
    expect(buHome.scope.scopeId).toBe(SEED_BU_IDS.platform);

    // Verify falls (negative deltas) are returned when a unit spent heavily in the prior window
    const now = new Date();
    const prevDate = `${home.previousDays[0].date}T12:00:00.000Z`;
    await built.services.repo.insertFinOpsEvent({
      eventId: 'evt-fall-test-1',
      requestId: 'req-fall-test-1',
      traceId: 'trace-fall-test-1',
      eventTs: prevDate,
      orgId: SEED_ORG_ID,
      buId: SEED_BU_IDS.aiRisk,
      teamId: SEED_TEAM_IDS.fraudMl,
      userId: SEED_USER_IDS.david,
      userEmail: 'david.chen@acme-fin.internal',
      clientSurface: 'antigravity-ide',
      requestedModel: 'gemini-4-hydrogen',
      servedModel: 'gemini-4-hydrogen',
      provider: 'google',
      budgetAction: 'ALLOW',
      triggeredScope: null,
      wasDowngraded: false,
      inputTokens: 100_000,
      cachedInputTokens: 0,
      outputTokens: 50_000,
      thinkingTokens: 0,
      costMicroUsd: 9_999_000_000,
      estimatedUsd: 9_999,
      cacheSavingsUsd: 0,
      latencyMs: 500,
      httpStatus: 200,
    });

    const afterFallRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/home',
      headers: { cookie: adminCookie },
    });
    expect(afterFallRes.statusCode).toBe(200);
    const afterFall = afterFallRes.json<HomeSummaryResponse>();
    expect(afterFall.changes.topDrivers.some((d) => d.id === SEED_BU_IDS.aiRisk && d.deltaUsd < 0)).toBe(true);
  });
});
