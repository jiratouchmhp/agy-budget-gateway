import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  CohortRetentionResponse,
  CompareScopeScorecard,
  CompareScopesResponse,
  HierarchyTreeResponse,
  HomeSummaryResponse,
  ModelCatalogEntry,
  OpsCapabilities,
} from '@agy/shared';
import { getRoleCapabilities } from '@agy/shared';
import { RouterProvider } from '../../../router';
import { SessionContext, type Session } from '../../../session';
import { ToastProvider } from '../../ToastProvider';
import { buildWorkstationRolloutPlan, LaptopsCard } from '../../setup/LaptopsCard';
import { SetupStepActivate, summarizeModelsReadiness } from '../../setup/SetupStepActivate';
import { SetupStepIdp } from '../../setup/SetupStepIdp';
import type { PeopleStep } from '../../setup/usePeopleStep';
import type { SignInStep } from '../../setup/useSignInStep';
import { ChangeCard, resolveChangeStepRoute } from '../ChangeCard';
import { SetupCard, setupSteps } from '../SetupCard';
import {
  ExecutiveCompareCard,
  assignDistinctCompareColors,
  buildCompareChartData,
  buildTrajectoryMonths,
  computeScorecardPace,
  computeTrajectoryMetrics,
  extractMonthlyActiveDevelopers,
  resolveCompareCandidates,
  type UsageWithMonthlySeries,
} from '../ExecutiveCompareCard';

function makeHome(overrides: Partial<HomeSummaryResponse> = {}): HomeSummaryResponse {
  return {
    generatedAt: '2026-12-15T12:00:00Z',
    timezone: 'UTC',
    billingMonth: '2026-12',
    billingCycleStartDay: 1,
    isPastMonth: false,
    scope: {
      scopeType: 'org',
      scopeId: 'org-1',
      scopeName: 'Acme Corp',
      effectiveLimitUsd: 10000,
      monthlyUncapped: false,
      enforcementMode: 'enforce',
      budgetStatus: 'healthy',
      downgradePct: 90,
      hardStopPct: 100,
    },
    spend: { totalUsd: 4200, requestCount: 1500 },
    forecast: {
      daysElapsed: 15,
      daysInMonth: 30,
      historyDaysWithSpend: 15,
      projectedEndUsd: 8400,
      likelyLowUsd: 7800,
      likelyHighUsd: 9000,
      projectedCapDate: null,
      projectedDowngradeDate: null,
    },
    dailySeries: [
      { date: '2026-12-01', totalUsd: 300, savedUsd: 40, requestCount: 100, activeUsers: 20 },
      { date: '2026-12-15', totalUsd: 320, savedUsd: 45, requestCount: 110, activeUsers: 22 },
    ],
    previousDays: [
      { date: '2026-11-01', totalUsd: 250 },
      { date: '2026-11-15', totalUsd: 260 },
    ],
    saved: { totalUsd: 520, listUsd: 4720 },
    models: [
      { modelId: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', provider: 'google', totalUsd: 3000 },
    ],
    cache: { hitRatePct: 62, targetPct: 70 },
    changes: {
      totalDeltaUsd: 800,
      previousPeriodUsd: 3400,
      topDrivers: [
        { id: 'bu-eng', label: 'Engineering', currentUsd: 2800, previousUsd: 2100, deltaUsd: 700 },
        { id: 'bu-data', label: 'Data Science', currentUsd: 1400, previousUsd: 1300, deltaUsd: 100 },
      ],
    },
    savings: { totalMonthlyUsd: 450, items: [] },
    adoption: {
      provisionedUsersCount: 80,
      activeUsers7dCount: 44,
      activeUsersMonthCount: 52,
      avgSpendPerActiveUserUsd: 80.77,
      top10PctSpendShare: 38,
    },
    ...overrides,
  };
}

function makeTree(buCount: number, teamsPerBu = 2): HierarchyTreeResponse {
  const businessUnits = Array.from({ length: buCount }, (_, i) => ({
    buId: `bu-${i + 1}`,
    orgId: 'org-1',
    name: `Unit ${i + 1}`,
    costCenter: `CC-${100 + i}`,
    createdAt: `2026-01-0${i + 1}T00:00:00Z`,
    updatedAt: `2026-01-0${i + 1}T00:00:00Z`,
    monthlySpendUsd: (buCount - i) * 1000,
    monthlySpendMicroUsd: (buCount - i) * 1_000_000_000,
    inflightUsd: 0,
    baseLimitUsd: 5000,
    activeTopupUsd: 0,
    effectiveLimitUsd: 5000,
    topupExpiresAt: null,
    dailySpendUsd: 100,
    dailyLimitUsd: null,
    utilizationPct: 40,
    dailyUtilizationPct: null,
    status: 'healthy' as const,
    requestCount: 400,
    downgradedCount: 0,
    blockedCount: 0,
    teamCount: teamsPerBu,
    userCount: 20,
    teams: Array.from({ length: teamsPerBu }, (_, j) => ({
      teamId: `team-${i + 1}-${j + 1}`,
      orgId: 'org-1',
      buId: `bu-${i + 1}`,
      name: `Team ${i + 1}.${j + 1}`,
      createdAt: `2026-01-0${j + 1}T00:00:00Z`,
      updatedAt: `2026-01-0${j + 1}T00:00:00Z`,
      monthlySpendUsd: (teamsPerBu - j) * 400,
      monthlySpendMicroUsd: (teamsPerBu - j) * 400_000_000,
      inflightUsd: 0,
      baseLimitUsd: 2500,
      activeTopupUsd: 0,
      effectiveLimitUsd: 2500,
      topupExpiresAt: null,
      dailySpendUsd: 40,
      dailyLimitUsd: null,
      utilizationPct: 30,
      dailyUtilizationPct: null,
      status: 'healthy' as const,
      requestCount: 150,
      downgradedCount: 0,
      blockedCount: 0,
      userCount: 10,
      users: [],
    })),
  }));

  return {
    billingMonth: '2026-12',
    generatedAt: '2026-12-15T12:00:00Z',
    organizations: [
      {
        orgId: 'org-1',
        name: 'Acme Corp',
        costCenter: 'CC-000',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        monthlySpendUsd: 4200,
        monthlySpendMicroUsd: 4_200_000_000,
        inflightUsd: 0,
        baseLimitUsd: 10000,
        activeTopupUsd: 0,
        effectiveLimitUsd: 10000,
        topupExpiresAt: null,
        dailySpendUsd: 300,
        dailyLimitUsd: null,
        utilizationPct: 42,
        dailyUtilizationPct: null,
        status: 'healthy',
        requestCount: 1500,
        downgradedCount: 0,
        blockedCount: 0,
        buCount,
        teamCount: buCount * teamsPerBu,
        userCount: buCount * 20,
        businessUnits,
      },
    ],
    totals: {
      totalUsers: buCount * 20,
      activeUsers: buCount * 15,
      suspendedUsers: 0,
      offboardedUsers: 0,
      healthyCount: buCount * 20,
      alertCount: 0,
      downgradedCount: 0,
      blockedCount: 0,
    },
  } as unknown as HierarchyTreeResponse;
}

function makeFakeSession(tree: HierarchyTreeResponse | null): Session {
  return {
    tree,
    treeError: null,
    role: 'org_admin',
    capabilities: { displayCurrency: 'USD', exchangeRateToUsd: 1 },
  } as unknown as Session;
}

const originalWindow = (globalThis as { window?: unknown }).window;

beforeEach(() => {
  (globalThis as { window?: unknown }).window = {
    location: { pathname: '/home', search: '', hash: '' },
    history: { replaceState() {}, pushState() {} },
    addEventListener() {},
    removeEventListener() {},
    scrollTo() {},
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }),
  };
});

afterEach(() => {
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

describe('ChangeCard clickable waterfall routing', () => {
  it('routes BU/Team drivers to /home and Person/Model drivers to /costs', () => {
    const orgHome = makeHome();
    expect(resolveChangeStepRoute(orgHome, 'bu-eng')).toEqual({
      page: 'home',
      params: { scopeType: 'bu', scopeId: 'bu-eng' },
    });
    expect(resolveChangeStepRoute(orgHome, 'before')).toEqual({
      page: 'home',
      params: { scopeType: 'org', scopeId: 'org-1', month: '2026-11' },
    });
    expect(resolveChangeStepRoute(orgHome, 'now')).toEqual({
      page: 'costs',
      params: { scopeType: 'org', scopeId: 'org-1' },
    });
    expect(resolveChangeStepRoute(orgHome, 'unknown-step')).toBeNull();

    const buHome = makeHome({
      scope: { ...makeHome().scope, scopeType: 'bu', scopeId: 'bu-1', scopeName: 'Unit 1' },
      changes: {
        totalDeltaUsd: 400,
        previousPeriodUsd: 1200,
        topDrivers: [{ id: 'team-1-1', label: 'Core', currentUsd: 900, previousUsd: 500, deltaUsd: 400 }],
      },
    });
    expect(resolveChangeStepRoute(buHome, 'team-1-1')).toEqual({
      page: 'home',
      params: { scopeType: 'team', scopeId: 'team-1-1' },
    });

    const teamHome = makeHome({
      scope: { ...makeHome().scope, scopeType: 'team', scopeId: 'team-1-1', scopeName: 'Core' },
      changes: {
        totalDeltaUsd: 150,
        previousPeriodUsd: 300,
        topDrivers: [{ id: 'user-42', label: 'Alex', currentUsd: 250, previousUsd: 100, deltaUsd: 150 }],
      },
    });
    expect(resolveChangeStepRoute(teamHome, 'user-42')).toEqual({
      page: 'costs',
      params: { scopeType: 'user', scopeId: 'user-42' },
    });

    const userHome = makeHome({
      scope: { ...makeHome().scope, scopeType: 'user', scopeId: 'user-42', scopeName: 'Alex' },
      changes: {
        totalDeltaUsd: 90,
        previousPeriodUsd: 110,
        topDrivers: [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', currentUsd: 160, previousUsd: 70, deltaUsd: 90 }],
      },
    });
    expect(resolveChangeStepRoute(userHome, 'gemini-2.5-pro')).toEqual({
      page: 'costs',
      params: { scopeType: 'user', scopeId: 'user-42', scope: 'model' },
    });
  });

  it('renders ChangeCard with StepsChart intact', () => {
    const html = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: makeFakeSession(makeTree(3)) },
          createElement(ChangeCard, { home: makeHome() }),
        ),
      ),
    );
    expect(html).toContain('home-change-card');
    expect(html).toContain('data-viz="StepsChart"');
    expect(html).toContain('Change vs. November');
  });
});

describe('ExecutiveCompareCard trajectory and compare data logic', () => {
  it('derives exact monthly active developers from disjoint cohorts and computes run-rate and MoM pace', () => {
    const cohorts = {
      granularity: 'month',
      cohorts: [
        { cohortKey: '2026-07', cohortLabel: 'Jul 2026', cohortSize: 10, activeCounts: [10, 8, 7, 7, 6, 5], retentionPct: [], avgSpendUsd: 0, totalSpendUsd: 0 },
        { cohortKey: '2026-08', cohortLabel: 'Aug 2026', cohortSize: 4, activeCounts: [4, 4, 3, 3, 2], retentionPct: [], avgSpendUsd: 0, totalSpendUsd: 0 },
        { cohortKey: '2026-10', cohortLabel: 'Oct 2026', cohortSize: 6, activeCounts: [6, 5, 5], retentionPct: [], avgSpendUsd: 0, totalSpendUsd: 0 },
      ],
      stickiness: [],
    } as unknown as CohortRetentionResponse;

    const map = extractMonthlyActiveDevelopers(cohorts);
    expect(map.get('2026-07')).toBe(10);
    expect(map.get('2026-08')).toBe(12);
    expect(map.get('2026-09')).toBe(11);
    expect(map.get('2026-10')).toBe(16);
    expect(map.get('2026-11')).toBe(14);
    expect(map.get('2026-12')).toBe(12);

    const usage = {
      dailySeries: [
        { date: '2026-12-01', totalUsd: 400, requestCount: 100 },
        { date: '2026-12-02', totalUsd: 420, requestCount: 110 },
      ],
      monthlySeries: [
        { month: '2026-07', date: '2026-07-01', totalUsd: 5000, requestCount: 1000 },
        { month: '2026-08', date: '2026-08-01', totalUsd: 5600, requestCount: 1150 },
        { month: '2026-09', date: '2026-09-01', totalUsd: 6200, requestCount: 1300 },
        { month: '2026-10', date: '2026-10-01', totalUsd: 7000, requestCount: 1500 },
        { month: '2026-11', date: '2026-11-01', totalUsd: 7500, requestCount: 1650 },
        { month: '2026-12', date: '2026-12-01', totalUsd: 4200, requestCount: 950 },
      ],
    } as unknown as UsageWithMonthlySeries;

    const home = makeHome(); // projectedEndUsd = 8400
    const points = buildTrajectoryMonths(usage, cohorts, home, 6);
    expect(points).toHaveLength(6);
    expect(points[5].isCurrentPartial).toBe(true);
    expect(points[5].activeDevelopers).toBe(12);
    expect(points[5].fullLabel).toContain('(month to date)');

    const metrics = computeTrajectoryMetrics(points, home, false);
    // Annualized run rate = projectedEndUsd (8400) * 12 = 100,800
    expect(metrics.annualizedRunRateUsd).toBe(100800);
    // Projected MoM pace = (8400 - 7500) / 7500 * 100 = +12%
    expect(metrics.momDeltaPct).toBeCloseTo(12, 5);
    expect(metrics.windowTotalUsd).toBe(35500);
    expect(metrics.latestActiveCount).toBe(12);
  });

  it('normalizes both SQLite daily and BigQuery monthly compare responses cleanly', () => {
    const colors = assignDistinctCompareColors(['bu-1', 'bu-2'], 'unit');
    expect(colors.get('bu-1')).not.toBe(colors.get('bu-2'));

    // SQLite daily buckets aggregated to months for 6m compare
    const sqlCompare: CompareScopesResponse = {
      generatedAt: '2026-12-15T00:00:00Z',
      timezone: 'UTC',
      source: 'sql',
      range: 'custom',
      month: null,
      sinceIso: '2026-11-01T00:00:00Z',
      days: ['2026-11-01', '2026-11-02', '2026-12-01', '2026-12-02'],
      scorecards: [],
      series: [
        { scopeType: 'bu', scopeId: 'bu-1', scopeName: 'Unit 1', dailyUsd: [100, 150, 200, 250], dailyRequests: [10, 10, 10, 10], dailyActiveUsers: [5, 5, 6, 6], dailyCacheHitPct: [50, 50, 60, 60] },
        { scopeType: 'bu', scopeId: 'bu-2', scopeName: 'Unit 2', dailyUsd: [50, 50, 80, 70], dailyRequests: [5, 5, 8, 7], dailyActiveUsers: [2, 2, 3, 3], dailyCacheHitPct: [40, 40, 45, 45] },
      ],
    };
    const monthlyChart = buildCompareChartData(sqlCompare, '6m', colors);
    expect(monthlyChart.isMonthly).toBe(true);
    expect(monthlyChart.x).toEqual(['Nov', 'Dec']);
    expect(monthlyChart.series[0].values).toEqual([250, 450]);
    expect(monthlyChart.series[1].values).toEqual([100, 150]);

    // BigQuery already-monthly buckets (YYYY-MM)
    const bqCompare: CompareScopesResponse = {
      ...sqlCompare,
      source: 'bigquery',
      days: ['2026-11', '2026-12'],
      series: [
        { scopeType: 'bu', scopeId: 'bu-1', scopeName: 'Unit 1', dailyUsd: [250, 450], dailyRequests: [20, 20], dailyActiveUsers: [6, 8], dailyCacheHitPct: [50, 60] },
      ],
    };
    const bqChart = buildCompareChartData(bqCompare, '6m', colors);
    expect(bqChart.isMonthly).toBe(true);
    expect(bqChart.x).toEqual(['Nov', 'Dec']);
    expect(bqChart.series[0].values).toEqual([250, 450]);
  });

  it('computes accurate Budget % and Pace Ratio across MTD, multi-month, and uncapped scopes', () => {
    const home = makeHome(); // day 15 of 30 => 50% elapsed
    const cappedCard: CompareScopeScorecard = {
      scopeType: 'bu',
      scopeId: 'bu-1',
      scopeName: 'Engineering',
      costCenter: 'CC-100',
      totalUsd: 6000,
      effectiveLimitUsd: 10000,
      monthlyUncapped: false,
      utilizationPct: 60,
      requestCount: 1000,
      activeUsersCount: 40,
      provisionedUsersCount: 50,
      adoptionRatePct: 80,
      avgCostPerActiveUserUsd: 150,
      avgCostPerRequestUsd: 6,
      totalTokens: 1_000_000,
      blendedUsdPer1mTokens: 6,
      cacheHitRatePct: 72,
      cacheSavingsUsd: 400,
      thinkingCostSharePct: 12,
      frontierSharePct: 45,
      downgradedCount: 0,
      blockedCount: 0,
      errorRatePct: 0.4,
      p95LatencyMs: 980,
      topModel: 'gemini-2.5-pro',
    };
    const mtdPace = computeScorecardPace(cappedCard, 'mtd', home);
    expect(mtdPace.budgetPct).toBe(60);
    // 60% used at 50% of month elapsed => 1.20x pace ratio (bad tone)
    expect(mtdPace.paceRatio).toBeCloseTo(1.2, 4);
    expect(mtdPace.paceTone).toBe('bad');

    const uncappedPace = computeScorecardPace(
      { ...cappedCard, effectiveLimitUsd: null, monthlyUncapped: true, utilizationPct: null },
      'mtd',
      home,
    );
    expect(uncappedPace.budgetPct).toBeNull();
    expect(uncappedPace.paceRatio).toBeNull();
  });

  it('handles single-BU orgs gracefully with honest note and hides compare toggle until >=2 units exist', () => {
    const singleBuTree = makeTree(1, 2);
    const home = makeHome();
    expect(resolveCompareCandidates(home, singleBuTree).candidates).toHaveLength(1);

    const html = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: makeFakeSession(singleBuTree) },
          createElement(ExecutiveCompareCard, { home }),
        ),
      ),
    );
    expect(html).toContain('home-executive-compare-card');
    expect(html).toContain('exec-mode-6m');
    expect(html).toContain('exec-mode-12m');
    expect(html).not.toContain('exec-mode-compare');
    expect(html).toContain('exec-single-scope-note');
    expect(html).toContain('add a second business unit');

    // Multi-BU org renders the Compare units toggle cleanly
    const multiBuHtml = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: makeFakeSession(makeTree(3, 2)) },
          createElement(ExecutiveCompareCard, { home }),
        ),
      ),
    );
    expect(multiBuHtml).toContain('exec-mode-compare');
    expect(multiBuHtml).toContain('Compare business units');
    expect(multiBuHtml).not.toContain('exec-single-scope-note');
  });
});

describe('SetupCard checklist and Track 3 onboarding alignment', () => {
  function makeChecklistSession(
    capOverrides: Partial<OpsCapabilities> = {},
    options: { canTestModels?: boolean; tree?: HierarchyTreeResponse | null } = {},
  ): Session {
    return {
      capabilities: {
        authMode: 'local_pilot',
        authPosture: 'platform_only',
        seedMode: 'none',
        enableGatewaySimulator: true,
        liveGatewayConnected: true,
        telemetrySource: 'sql',
        socViewerEnabled: false,
        billingExportConfigured: false,
        selfServeInviteRequired: true,
        onboardingCompleted: true,
        activeIdpProvider: 'standalone_local',
        oidcSsoReady: false,
        oidcProviderLabel: 'Platform',
        unmappedUserPolicy: 'deny',
        allowLocalSelfRegistration: false,
        bootstrapAdminRetired: false,
        primaryDistributionChannel: 'ide_extension',
        activeEnrolledDeviceCount: 0,
        activePhase1KeyCount: 0,
        displayCurrency: 'USD',
        exchangeRateToUsd: 1,
        ...capOverrides,
      },
      whoAmI: { authenticated: true, onboardingCompleted: true } as Session['whoAmI'],
      health: null,
      authMethods: null,
      authMethod: 'password',
      localAuthEnabled: true,
      role: 'org_admin',
      can: getRoleCapabilities('org_admin'),
      access: { role: 'org_admin', canTestModels: options.canTestModels ?? true },
      userId: 'u-admin',
      email: 'admin@example.com',
      teamId: 'team-1',
      buId: 'bu-1',
      tree: options.tree ?? makeTree(1, 1),
      treeError: null,
      reloadTree: async () => {},
      inboxCounts: null,
      refreshInbox: () => {},
      refresh: async () => {},
      setupFinished: true,
      openSetup: () => {},
      restartSetup: async () => {},
    };
  }

  it('aligns SetupCard connect and first-request steps with IDE extension vs desktop installer rollout', () => {
    const ideSteps = setupSteps(makeChecklistSession({ primaryDistributionChannel: 'ide_extension' }), 0);
    const ideConnect = ideSteps.find((s) => s.id === 'laptop');
    expect(ideConnect).toMatchObject({
      title: 'Connect your IDE or CLI',
      detail: 'Install the pre-configured IDE extension and connect from My usage',
      done: false,
      to: { page: 'me', params: { connect: 'ide' } },
      action: 'My usage',
    });

    const ideRequest = ideSteps.find((s) => s.id === 'request');
    expect(ideRequest).toMatchObject({
      title: 'Send your first request',
      done: false,
      to: { page: 'models', view: 'test' },
      action: 'Model test',
    });
    expect(ideRequest?.detail).toContain('Connect your IDE or CLI first');

    const noModelTestSteps = setupSteps(
      makeChecklistSession({ primaryDistributionChannel: 'ide_extension' }, { canTestModels: false }),
      0,
    );
    expect(noModelTestSteps.find((s) => s.id === 'request')).toMatchObject({
      title: 'Send your first request',
      to: { page: 'me', params: { connect: 'ide' } },
      action: 'My usage',
    });

    const desktopSteps = setupSteps(makeChecklistSession({ primaryDistributionChannel: 'desktop_installer' }), 0);
    expect(desktopSteps.find((s) => s.id === 'laptop')).toMatchObject({
      title: 'Connect your IDE or CLI',
      detail: 'Download the desktop installer from My usage',
      done: false,
      to: { page: 'me', params: { connect: 'desktop' } },
      action: 'My usage',
    });

    const connectedSteps = setupSteps(
      makeChecklistSession({ primaryDistributionChannel: 'ide_extension', activeEnrolledDeviceCount: 2 }),
      0,
    );
    expect(connectedSteps.find((s) => s.id === 'laptop')).toMatchObject({
      title: 'IDE or CLI connected',
      done: true,
    });
    expect(connectedSteps.find((s) => s.id === 'request')).toMatchObject({
      title: 'Send your first request',
      done: false,
      to: { page: 'me' },
      action: 'My usage',
    });
    expect(connectedSteps.find((s) => s.id === 'request')?.detail).toContain('verify live usage');

    const html = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: makeChecklistSession({ primaryDistributionChannel: 'ide_extension' }) },
          createElement(SetupCard, { steps: ideSteps, primary: true }),
        ),
      ),
    );
    expect(html).toContain('home-setup-card');
    expect(html).toContain('Connect your IDE or CLI');
    expect(html).toContain('Send your first request');
  });

  it('builds real rollout guides without fake bash comments or nonexistent setup_laptop paths', () => {
    const portal = 'https://console.example.com/me';
    const gateway = 'https://gateway.example.com';
    const broker = 'https://console.example.com/api/v1/broker';

    const idePlan = buildWorkstationRolloutPlan({
      app: 'ide_extension',
      signIn: 'zero_exposure',
      os: 'macos',
      gateway,
      broker,
      portal,
      sampleModelId: 'gemini-2.5-flash',
    });
    expect(idePlan.steps).toHaveLength(3);
    expect(idePlan.steps[0].title).toBe(`Open ${portal}`);
    expect(idePlan.steps[1].title).toBe('Connect editor');
    expect(idePlan.steps[2].title).toBe('Start coding');
    expect(idePlan.copyLabel).toBe('Copy onboarding message');
    expect(idePlan.snippetKind).toBe('message');
    expect(idePlan.snippet).not.toMatch(/^#/m);
    expect(idePlan.snippet).toContain(portal);
    expect(idePlan.snippet).toContain('agy-connect.vsix');

    const desktopPlan = buildWorkstationRolloutPlan({
      app: 'desktop_installer',
      signIn: 'zero_exposure',
      os: 'macos',
      gateway,
      broker,
      portal,
      sampleModelId: 'gemini-2.5-flash',
    });
    expect(desktopPlan.steps).toHaveLength(3);
    expect(desktopPlan.snippet).not.toMatch(/^#/m);
    expect(desktopPlan.snippet).toContain(`agy-connect login --broker-url "${broker}" --gateway-url "${gateway}"`);
    expect(desktopPlan.snippet).toContain('agy-connect doctor');

    for (const signIn of ['mtls', 'phase1'] as const) {
      for (const os of ['macos', 'linux', 'windows'] as const) {
        const plan = buildWorkstationRolloutPlan({
          app: 'ide_extension',
          signIn,
          os,
          gateway,
          broker,
          portal,
          sampleModelId: 'gemini-2.5-flash',
        });
        expect(plan.snippet).not.toContain('setup_laptop_unix.sh');
        expect(plan.snippet).not.toContain('setup_laptop_windows.ps1');
        expect(plan.snippet).toContain('agy models && agy --model gemini-2.5-flash -p "Hello"');
      }
    }
  });

  it('computes AI models readiness and keeps shareLink pointing to /me on SetupStepActivate', () => {
    const model = (overrides: Partial<ModelCatalogEntry>): ModelCatalogEntry =>
      ({
        modelId: 'gemini-2.5-flash',
        enabled: true,
        lifecycleStatus: 'active',
        lastLiveTestStatus: 'passed',
        routeSyncStatus: 'synced',
        ...overrides,
      }) as ModelCatalogEntry;

    expect(summarizeModelsReadiness([])).toEqual({ enabledCount: 0, readyCount: 0, isReady: false });
    expect(
      summarizeModelsReadiness([
        model({ modelId: 'm1', enabled: true, lifecycleStatus: 'draft' }),
        model({ modelId: 'm2', enabled: true, lastLiveTestStatus: 'failed' }),
        model({ modelId: 'm3', enabled: false }),
      ]),
    ).toEqual({ enabledCount: 2, readyCount: 0, isReady: false });
    expect(
      summarizeModelsReadiness([
        model({ modelId: 'm1', enabled: true, lifecycleStatus: 'active', routeSyncStatus: 'synced' }),
        model({ modelId: 'm2', enabled: true, routeSyncStatus: 'drift_missing_in_gateway' }),
        model({ modelId: 'm3', enabled: false }),
      ]),
    ).toEqual({ enabledCount: 2, readyCount: 1, isReady: true });

    const fakePeople = {
      syncing: false,
      syncResult: null,
      sync: async () => {},
      people: null,
      search: '',
      setSearch: () => {},
      showLeft: false,
      toggleLeft: () => {},
      page: 1,
      setPage: () => {},
      rows: [],
      addRow: () => {},
      changeRow: () => {},
      removeRow: () => {},
      savingRows: false,
      saveRows: async () => {},
      adminPassword: '',
      setAdminPassword: () => {},
      retirePassword: false,
      setRetirePassword: () => {},
      laptopApp: 'ide_extension' as const,
      setLaptopApp: () => {},
      laptopSignIn: 'zero_exposure' as const,
      setLaptopSignIn: () => {},
      finishing: false,
      finish: async () => true,
      load: () => {},
    } satisfies PeopleStep;

    const activateHtml = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          ToastProvider,
          null,
          createElement(SetupStepActivate, {
            people: fakePeople,
            provider: 'entra_id',
            citizen: false,
            ruleCount: 2,
            summary: undefined,
            canRetirePassword: true,
            verifiedAt: null,
            verifiedEmail: null,
            addresses: {
              gateway: 'https://gateway.example.com',
              broker: 'https://console.example.com/api/v1/broker',
              portal: 'https://console.example.com/me',
              home: 'https://console.example.com/',
            },
          }),
        ),
      ),
    );
    expect(activateHtml).toContain('onboarding-models-readiness-card');
    expect(activateHtml).toContain('Open models');
    expect(activateHtml).toContain('href="/models"');
    expect(activateHtml).toMatch(/data-testid="onboarding-portal-url"[^>]*>https:\/\/console\.example\.com\/me<\/code>/);
    expect(activateHtml).not.toMatch(/data-testid="onboarding-portal-url"[^>]*>https:\/\/console\.example\.com\/<\/code>/);
    expect(activateHtml).toContain('User onboarding portal URL');
    expect(activateHtml).toContain('Copy onboarding message');

    const laptopsHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(LaptopsCard, {
          people: fakePeople,
          citizen: false,
          gateway: 'https://gateway.example.com',
          broker: 'https://console.example.com/api/v1/broker',
          portal: 'https://console.example.com/me',
          shareLink: 'https://console.example.com/me',
          models: [],
        }),
      ),
    );
    expect(laptopsHtml).toContain('id="btn-copy-cli-setup"');
    expect(laptopsHtml).toContain('data-testid="onboarding-cli-snippet"');
  });

  it('keeps ThaID preset out of the Step 1 card header while preserving its test selector below choices', () => {
    const fakeSignIn = {
      form: {
        deploymentProfile: 'enterprise',
        activeProvider: 'standalone_local',
        gcpDomain: '',
        gcpCustomerId: '',
        gcpClientId: '',
        entraTenantId: '',
        entraClientId: '',
        entraIssuerUrl: '',
        oidcIssuerUrl: '',
        oidcClientId: '',
        oidcGroupsClaim: 'groups',
        oidcScopes: 'openid email profile',
        oidcAcrValues: '',
        oidcCitizenIdClaim: '',
        samlEntityId: '',
        samlSsoUrl: '',
        samlCertificatePem: '',
        samlMetadataUrl: '',
        samlAllowIdpInitiated: false,
        allowLocalSelfRegistration: false,
        syncIntervalMinutes: '15',
        autoOffboardEnabled: true,
      },
      change: () => {},
      load: () => {},
      applyCitizenPreset: () => {},
      chooseProvider: () => {},
      testing: false,
      testResult: null,
      test: async () => {},
      saving: false,
      save: async () => null,
    } satisfies SignInStep;

    const html = renderToStaticMarkup(
      createElement(SetupStepIdp, {
        formId: 'setup-form',
        authMode: 'local_pilot',
        localAuthEnabled: true,
        iapProtected: false,
        signIn: fakeSignIn,
        onCitizenPreset: () => {},
        serviceAccountEmail: null,
        redirectUri: 'https://console.example.com/api/v1/auth/oidc/callback',
        origin: 'https://console.example.com',
        allowedDomains: [],
        onSave: () => {},
      }),
    );

    const choicesPos = html.indexOf('onboarding-profile-gov-citizen');
    const thaidBtnPos = html.indexOf('data-testid="btn-onboarding-thaid-preset"');
    expect(choicesPos).toBeGreaterThan(-1);
    expect(thaidBtnPos).toBeGreaterThan(choicesPos);
    expect(html).toContain('id="btn-onboarding-thaid-preset"');
  });
});

describe('Typography guard on Stage 2A owned Home files', () => {
  it('uses only valid design-system text sizes (no Tailwind default text-xs/sm/base/lg/xl/2xl or arbitrary text-[...])', () => {
    const forbidden = /\btext-(?:xs|sm|base|lg|xl|[2-9]xl|\[[^\]]+px\])\b/g;
    const files = [
      resolve(import.meta.dirname, '../ChangeCard.tsx'),
      resolve(import.meta.dirname, '../ExecutiveCompareCard.tsx'),
      resolve(import.meta.dirname, '../SetupCard.tsx'),
      resolve(import.meta.dirname, '../../setup/LaptopsCard.tsx'),
      resolve(import.meta.dirname, '../../setup/SetupStepActivate.tsx'),
      resolve(import.meta.dirname, '../../setup/SetupStepIdp.tsx'),
      resolve(import.meta.dirname, '../../../pages/HomePage.tsx'),
    ];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(content.match(forbidden), `Forbidden typography token found in ${file}`).toBeNull();
    }
  });
});
