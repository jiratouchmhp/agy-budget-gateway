import { createElement, type ReactNode } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getRoleCapabilities,
  type BillingPeriodClosure,
  type ChargebackReportResponse,
  type CohortRetentionResponse,
  type FinOpsEfficiencyResponse,
  type HierarchyTreeResponse,
  type HomeSummaryResponse,
} from '@agy/shared';
import type {
  ExtendedTokenUsageAnalyticsResponse,
  ListCommitmentsResponse,
} from '../api/client';
import type { Request } from '../components/finops/useRequest';

type MockRequestResolver = (key: string | null, loaderSource: string) => Request<unknown>;

let mockRequestResolver: MockRequestResolver | null = null;
let mockLoadState: {
  data: unknown;
  loading: boolean;
  error: string | null;
  reload: () => void;
} = {
  data: null,
  loading: true,
  error: null,
  reload: () => {},
};

vi.mock('../components/finops/useRequest', () => ({
  useRequest: (key: string | null, load: (signal: AbortSignal) => Promise<unknown>) => {
    if (mockRequestResolver) {
      return mockRequestResolver(key, load.toString());
    }
    return { data: null, loading: false, error: null, reload: () => {} };
  },
}));

vi.mock('../components/home/useLoad', () => ({
  useLoad: (key: string | null) => {
    if (key && key.startsWith('exec-traj')) return mockLoadState;
    return { data: null, loading: false, error: null, reload: () => {} };
  },
}));

import { RouterProvider } from '../router';
import { SessionContext, type Session } from '../session';
import { ToastProvider } from '../components/ToastProvider';
import { setActiveDisplayCurrency } from '../utils/format';
import {
  DEFAULT_USAGE_UNAVAILABLE_MESSAGE,
  downloadExportFile,
  getTelemetryUnavailableState,
  parseContentDispositionFilename,
} from '../components/costs/costsUtils';
import { ExportErrorBanner, UsageUnavailableBanner } from '../components/costs/parts';
import {
  ExecutiveCompareCard,
  buildTrajectoryMonths,
  computeTrajectoryMetrics,
  type UsageWithMonthlySeries,
} from '../components/home/ExecutiveCompareCard';
import {
  costCentresOf,
  formatChargebackExactMoney,
  formatChargebackMoney,
  formatChargebackUsdSubtitle,
  resolveChargebackCurrency,
  resolveChargebackRemaining,
  type ChargebackReportWithMeta,
} from '../components/chargeback/costCentres';
import { BudgetCard, ShareCard } from '../components/chargeback/BillCards';
import { CommitmentsCard, DiscountCoverageCard } from '../components/chargeback/ContractCards';
import { FocusCard, SummaryMessageCard } from '../components/chargeback/FinanceCards';
import { MonthEndSteps } from '../components/chargeback/MonthEndSteps';
import { StatementCard } from '../components/chargeback/StatementCard';
import { ChargebackHistoryCard } from '../components/chargeback/ChargebackHistoryCard';
import { SeatPriceCard } from '../components/adoption/SeatPriceCard';
import { ChargebackPage } from '../pages/ChargebackPage';
import { SavingsPage } from '../pages/SavingsPage';
import { AdoptionPage } from '../pages/AdoptionPage';

function makeTree(overrides?: { orgCapUsd?: number; orgUncapped?: boolean }): HierarchyTreeResponse {
  const orgCap = overrides?.orgCapUsd ?? 25000;
  const orgUncapped = overrides?.orgUncapped ?? false;
  return {
    billingMonth: '2026-12',
    generatedAt: '2026-12-15T12:00:00Z',
    organizations: [
      {
        orgId: 'org-1',
        name: 'Acme Corp',
        active: true,
        policy: { monthlyUncapped: orgUncapped, monthlyLimitUsd: orgCap },
        effectiveLimitUsd: orgCap,
        monthlySpendUsd: 16316,
        businessUnits: [
          {
            buId: 'bu-1',
            orgId: 'org-1',
            name: 'Core Platform',
            costCenter: 'CC-100',
            active: true,
            policy: { monthlyUncapped: false, monthlyLimitUsd: 16000 },
            effectiveLimitUsd: 16000,
            monthlySpendUsd: 10000,
            teams: [],
          },
          {
            buId: 'bu-2',
            orgId: 'org-1',
            name: 'Applied AI',
            costCenter: 'CC-200',
            active: true,
            policy: { monthlyUncapped: false, monthlyLimitUsd: 10500 },
            effectiveLimitUsd: 10500,
            monthlySpendUsd: 6316,
            teams: [],
          },
        ],
      },
    ],
  } as unknown as HierarchyTreeResponse;
}

function makeSession(overrides?: {
  currency?: 'USD' | 'THB' | 'SGD' | 'IDR' | 'JPY' | 'AUD';
  rate?: number;
  role?: Session['role'];
  tree?: HierarchyTreeResponse | null;
}): Session {
  const role = overrides?.role ?? 'org_admin';
  return {
    capabilities: {
      authMode: 'local_pilot',
      billingCycleStartDay: 1,
      orgTimeZone: 'UTC',
      displayCurrency: overrides?.currency ?? 'USD',
      exchangeRateToUsd: overrides?.rate ?? 1,
      onboardingCompleted: true,
    } as Session['capabilities'],
    whoAmI: { authenticated: true, onboardingCompleted: true } as Session['whoAmI'],
    health: null,
    authMethods: null,
    authMethod: 'password',
    localAuthEnabled: true,
    role,
    can: getRoleCapabilities(role ?? 'org_admin'),
    access: { role: role ?? 'org_admin', canTestModels: true },
    userId: 'user-1',
    email: 'admin@example.com',
    teamId: 'team-1',
    buId: 'bu-1',
    tree: overrides?.tree === undefined ? makeTree() : overrides.tree,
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

function setMockWindow(urlPath = '/chargeback', search = '') {
  (globalThis as { window?: unknown }).window = {
    location: { pathname: urlPath, search, hash: '' },
    history: { replaceState() {}, pushState() {} },
    addEventListener() {},
    removeEventListener() {},
    scrollTo() {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }),
  };
}

function renderWithProviders(node: ReactNode, session = makeSession(), path = '/chargeback', search = ''): string {
  setMockWindow(path, search);
  return renderToStaticMarkup(
    createElement(
      RouterProvider,
      null,
      createElement(
        SessionContext.Provider,
        { value: session },
        createElement(ToastProvider, null, node),
      ),
    ),
  );
}

function makeHome(overrides: Partial<HomeSummaryResponse> = {}): HomeSummaryResponse {
  return {
    generatedAt: '2026-12-03T12:00:00Z',
    timezone: 'UTC',
    billingMonth: '2026-11',
    billingCycleStartDay: 1,
    isPastMonth: true,
    scope: {
      scopeType: 'org',
      scopeId: 'org-1',
      scopeName: 'Acme Corp',
      effectiveLimitUsd: 25000,
      monthlyUncapped: false,
      enforcementMode: 'enforce',
      budgetStatus: 'healthy',
      downgradePct: 90,
      hardStopPct: 100,
    },
    spend: { totalUsd: 2732.63, requestCount: 1200 },
    forecast: {
      daysElapsed: 30,
      daysInMonth: 30,
      historyDaysWithSpend: 30,
      projectedEndUsd: 2732.63,
      likelyLowUsd: 2732.63,
      likelyHighUsd: 2732.63,
      projectedCapDate: null,
      projectedDowngradeDate: null,
    },
    dailySeries: [],
    previousDays: [],
    saved: { totalUsd: 100, listUsd: 2832.63 },
    models: [],
    cache: { hitRatePct: 50, targetPct: 70 },
    changes: { totalDeltaUsd: 0, previousPeriodUsd: 0, topDrivers: [] },
    savings: { totalMonthlyUsd: 0, items: [] },
    adoption: {
      provisionedUsersCount: 100,
      activeUsers7dCount: 50,
      activeUsersMonthCount: 60,
      avgSpendPerActiveUserUsd: 45.54,
      top10PctSpendShare: 30,
    },
    ...overrides,
  };
}

function makeChargebackReport(
  overrides: Partial<ChargebackReportWithMeta> = {},
): ChargebackReportWithMeta {
  const base: ChargebackReportWithMeta = {
    generatedAt: '2026-12-15T00:00:00Z',
    timezone: 'UTC',
    billingPeriodStart: '2026-11-01T00:00:00Z',
    billingPeriodEnd: '2026-12-01T00:00:00Z',
    range: 'mtd',
    month: '2026-11',
    scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Corp' },
    summary: {
      totalAllocatedBudgetUsd: 10000,
      totalTopUpsGrantedUsd: 0,
      totalEffectiveBudgetUsd: 10000,
      totalActualSpendUsd: 2732.63,
      netVarianceUsd: -7267.37,
      strandedBudgetUsd: 0,
      underUtilizedCount: 0,
      constrainedCount: 0,
      unallocatedDirectVertexUsd: 0,
      totalFocusRows: 1,
      orgCapUsd: null,
      orgRemainingUsd: null,
    },
    costCenterRows: [
      {
        costCenter: 'CC-100',
        buIds: ['bu-1'],
        buNames: ['Core Platform'],
        provisionedUsers: 50,
        activeUsers: 40,
        allocatedBudgetUsd: 10000,
        topUpsGrantedUsd: 0,
        effectiveBudgetUsd: 10000,
        actualSpendUsd: 2732.63,
        varianceUsd: -7267.37,
        variancePct: -72.7,
        utilizationPct: 27.3,
        allocationHealth: 'balanced',
        paygVsSeatsSavingsUsd: 200,
        cacheSavingsUsd: 100,
        downgradeSavingsUsd: 50,
      },
    ],
    focusPreview: [
      {
        BillingPeriodStart: '2026-11-01T00:00:00Z',
        BillingPeriodEnd: '2026-12-01T00:00:00Z',
        ChargePeriodStart: '2026-11-10T00:00:00Z',
        ChargePeriodEnd: '2026-11-11T00:00:00Z',
        ChargeCategory: 'Usage',
        ChargeFrequency: 'Usage-Based',
        BillingAccountId: 'org-1',
        BillingAccountName: 'Acme Corp',
        SubAccountId: 'bu-1',
        SubAccountName: 'Core Platform',
        ProviderName: 'Google Cloud',
        PublisherName: 'Google',
        ServiceCategory: 'AI and Machine Learning',
        ServiceName: 'Vertex AI / Antigravity PAYG',
        SkuId: 'gemini-2.5-pro',
        SkuPriceId: 'gemini-2.5-pro:input_uncached',
        PricingCategory: 'Standard',
        PricingUnit: '1M Tokens',
        PricingQuantity: 10,
        ListUnitPrice: 2,
        ListCost: 2732.63,
        ContractedCost: 2732.63,
        EffectiveCost: 2732.63,
        BilledCost: 2732.63,
        BillingCurrency: 'USD',
        Tags: '{}',
      },
    ],
    lockedDisplayCurrency: null,
    lockedExchangeRate: null,
    snapshotUsed: false,
    isClosedSnapshot: false,
    budgetsReflectCurrentConfig: false,
    degraded: false,
    dataUnavailable: false,
    dataUnavailableReason: null,
  };
  return {
    ...base,
    ...overrides,
    summary: { ...base.summary, ...(overrides.summary ?? {}) },
  };
}

const originalWindow = (globalThis as { window?: unknown }).window;
const originalDocument = (globalThis as { document?: unknown }).document;
const originalFetch = globalThis.fetch;
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

beforeEach(() => {
  mockRequestResolver = null;
  mockLoadState = { data: null, loading: true, error: null, reload: () => {} };
  setActiveDisplayCurrency('USD', 1);
  setMockWindow();
});

afterEach(() => {
  setActiveDisplayCurrency('USD', 1);
  globalThis.fetch = originalFetch;
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
  if (originalDocument === undefined) {
    delete (globalThis as { document?: unknown }).document;
  } else {
    (globalThis as { document?: unknown }).document = originalDocument;
  }
});

describe('Item #30: Unavailable and degraded telemetry states and export errors', () => {
  it('classifies primary outages, partial degradation, and optional proxy failures accurately', () => {
    expect(getTelemetryUnavailableState(null)).toMatchObject({ unavailable: false, partial: false });
    expect(getTelemetryUnavailableState({ dataUnavailable: true, degraded: true })).toMatchObject({
      unavailable: true,
      partial: false,
      title: DEFAULT_USAGE_UNAVAILABLE_MESSAGE,
    });
    expect(getTelemetryUnavailableState({ degraded: true })).toMatchObject({
      unavailable: true,
      partial: false,
      title: DEFAULT_USAGE_UNAVAILABLE_MESSAGE,
    });
    expect(getTelemetryUnavailableState({ dataUnavailable: false, degraded: true })).toMatchObject({
      unavailable: false,
      partial: true,
      title: DEFAULT_USAGE_UNAVAILABLE_MESSAGE,
    });
    expect(getTelemetryUnavailableState({ sourceHealth: 'degraded' })).toMatchObject({
      unavailable: true,
      partial: false,
    });
    expect(
      getTelemetryUnavailableState({
        activeSource: 'all',
        sourceHealth: [
          { source: 'custom_logs', status: 'degraded', label: '', shortLabel: '', billingModel: 'vertex_payg', requests: 0, totalTokens: 0, spendUsd: 0, lastEventAt: null },
        ],
      }),
    ).toMatchObject({ unavailable: true, partial: false });
    // Optional proxy failure when gateway logs succeed and source is "all" must not hide real totals.
    expect(
      getTelemetryUnavailableState({
        activeSource: 'all',
        sourceHealth: [
          { source: 'custom_logs', status: 'live', label: '', shortLabel: '', billingModel: 'vertex_payg', requests: 10, totalTokens: 100, spendUsd: 1, lastEventAt: null },
          { source: 'litellm', status: 'degraded', label: '', shortLabel: '', billingModel: 'vertex_payg', requests: 0, totalTokens: 0, spendUsd: 0, lastEventAt: null },
        ],
      }),
    ).toMatchObject({ unavailable: false, partial: false });
  });

  it('renders plain-English warning banners with Try again and Dismiss actions', () => {
    const html = renderToStaticMarkup(
      createElement(UsageUnavailableBanner, { onRetry: () => {} }),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('Usage numbers could not be loaded right now.');
    expect(html).toContain('Try again');
    expect(html).not.toMatch(/[—!]/);

    const errHtml = renderToStaticMarkup(
      createElement(ExportErrorBanner, {
        message: 'Usage numbers could not be loaded right now. Please try again.',
        onDismiss: () => {},
      }),
    );
    expect(errHtml).toContain('role="alert"');
    expect(errHtml).toContain('Export could not be downloaded.');
    expect(errHtml).toContain('Usage numbers could not be loaded right now. Please try again.');
    expect(errHtml).toContain('Dismiss');
  });

  it('hides misleading $0 totals on ChargebackPage, SavingsPage, AdoptionPage, ExecutiveCompareCard, and cards when unavailable', () => {
    const unavailableChargeback = makeChargebackReport({
      dataUnavailable: true,
      degraded: true,
      dataUnavailableReason: 'Usage numbers could not be loaded right now. Please try again.',
      summary: {
        totalAllocatedBudgetUsd: 26500,
        totalTopUpsGrantedUsd: 0,
        totalEffectiveBudgetUsd: 26500,
        totalActualSpendUsd: 0,
        netVarianceUsd: -26500,
        strandedBudgetUsd: 0,
        underUtilizedCount: 0,
        constrainedCount: 0,
        unallocatedDirectVertexUsd: 0,
        totalFocusRows: 0,
      },
    });
    mockRequestResolver = (_key, src) => {
      if (src.includes('getFinOpsChargeback')) {
        return { data: unavailableChargeback, loading: false, error: null, reload: () => {} };
      }
      if (src.includes('listPeriodLocks')) {
        return { data: [], loading: false, error: null, reload: () => {} };
      }
      return { data: null, loading: false, error: null, reload: () => {} };
    };
    const cbHtml = renderWithProviders(createElement(ChargebackPage), makeSession(), '/chargeback');
    expect(cbHtml).toContain('chargeback-usage-unavailable');
    expect(cbHtml).toContain('Usage numbers could not be loaded right now.');
    expect(cbHtml).toContain('Try again');
    expect(cbHtml).not.toContain('chargeback-month-total');
    expect(cbHtml).not.toContain('remaining');
    expect(cbHtml).not.toContain('btn-close-month');

    const unavailableEfficiency = {
      scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Corp' },
      range: 'mtd',
      month: '2026-12',
      dataUnavailable: true,
      degraded: true,
      dataUnavailableReason: 'Usage numbers could not be loaded right now. Please try again.',
      kpis: { totalSpendUsd: 0 },
      recommendations: [],
      runawayBursts: [],
      unitEconomicsDaily: [],
      concentration: { activeUsersCount: 0 },
      thresholds: { cacheTargetPct: 70 },
      whatIfBaseline: {},
    } as unknown as FinOpsEfficiencyResponse;
    mockRequestResolver = (_key, src) => {
      if (src.includes('getFinOpsEfficiency')) {
        return { data: unavailableEfficiency, loading: false, error: null, reload: () => {} };
      }
      return { data: null, loading: false, error: null, reload: () => {} };
    };
    const savingsHtml = renderWithProviders(createElement(SavingsPage), makeSession(), '/savings');
    expect(savingsHtml).toContain('savings-usage-unavailable');
    expect(savingsHtml).toContain('Usage numbers could not be loaded right now.');
    expect(savingsHtml).toContain('Try again');
    expect(savingsHtml).not.toContain('savings-opportunities-view');

    const unavailableUsage = {
      scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Corp' },
      summary: { totalUsd: 0, requestCount: 0, activeUsersCount: 0 },
      dataUnavailable: true,
      degraded: true,
    } as unknown as ExtendedTokenUsageAnalyticsResponse;
    mockRequestResolver = (_key, src) => {
      if (src.includes('getUsageAnalytics')) {
        return { data: unavailableUsage, loading: false, error: null, reload: () => {} };
      }
      return { data: null, loading: false, error: null, reload: () => {} };
    };
    const adoptionHtml = renderWithProviders(createElement(AdoptionPage), makeSession(), '/adoption');
    expect(adoptionHtml).toContain('adoption-usage-unavailable');
    expect(adoptionHtml).toContain('Usage numbers could not be loaded right now.');
    expect(adoptionHtml).toContain('Try again');

    mockLoadState = {
      data: { usage: { ...unavailableUsage, monthlySeries: [], dailySeries: [] }, cohorts: null },
      loading: false,
      error: null,
      reload: () => {},
    };
    const execHtml = renderWithProviders(
      createElement(ExecutiveCompareCard, { home: makeHome() }),
      makeSession(),
      '/home',
    );
    expect(execHtml).toContain('exec-trajectory-unavailable');
    expect(execHtml).toContain('Usage numbers could not be loaded right now.');
    expect(execHtml).not.toContain('No multi-month history yet');

    const commitHtml = renderWithProviders(
      createElement(CommitmentsCard, {
        request: {
          data: {
            generatedAt: '',
            billingMonth: '2026-12',
            summary: { activePoolsCount: 0, totalMonthlyCommitmentUsd: 0, totalRealizedSpendUsd: 0, totalIdleWasteUsd: 0, totalEstimatedDiscountSavingsUsd: 0, overallUtilizationPct: 0 },
            commitments: [],
            total: 0,
            dataUnavailable: true,
          } as unknown as ListCommitmentsResponse,
          loading: false,
          error: null,
          reload: () => {},
        },
        mayEdit: false,
        onAdd: () => {},
        onRemove: () => {},
      }),
    );
    expect(commitHtml).toContain('chargeback-commitments-unavailable');
    expect(commitHtml).not.toContain('No commitments yet');

    const digestHtml = renderWithProviders(
      createElement(SummaryMessageCard, {
        request: {
          data: {
            mtdSpendUsd: 0,
            cacheSavingsUsd: 0,
            downgradeSavingsUsd: 0,
            slackConfigured: true,
            teamsConfigured: false,
            dataUnavailable: true,
          } as unknown as Request<import('@agy/shared').FinOpsDigestPayload>['data'],
          loading: false,
          error: null,
          reload: () => {},
        },
        report: makeChargebackReport(),
        maySend: true,
        target: { scopeType: 'org', scopeId: 'org-1' },
        month: '2026-12',
        finished: false,
      }),
    );
    expect(digestHtml).toContain('chargeback-digest-unavailable');
    expect(digestHtml).not.toContain('btn-send-finops-digest');

    mockRequestResolver = () => ({
      data: { days: [], series: [], scorecards: [], dataUnavailable: true },
      loading: false,
      error: null,
      reload: () => {},
    });
    const historyHtml = renderWithProviders(
      createElement(ChargebackHistoryCard, {
        target: { scopeType: 'org', scopeId: 'org-1' },
        tree: makeTree(),
        rows: [],
        currentMonth: '2026-12',
      }),
    );
    expect(historyHtml).toContain('chargeback-history-unavailable');
    expect(historyHtml).not.toContain('No multi-month spend history yet');

    // Verify CostsOverviewView and CostsPeopleView gate misleading $0 grids on telemetry.unavailable.
    const overviewSrc = readFileSync(
      resolve(import.meta.dirname, '../components/costs/CostsOverviewView.tsx'),
      'utf8',
    );
    expect(overviewSrc).toContain('getTelemetryUnavailableState(data)');
    expect(overviewSrc).toContain('telemetry.unavailable');
    expect(overviewSrc).toContain('costs-usage-unavailable');
    expect(overviewSrc).toContain('UsageUnavailableBanner');

    const peopleSrc = readFileSync(
      resolve(import.meta.dirname, '../components/costs/CostsPeopleView.tsx'),
      'utf8',
    );
    expect(peopleSrc).toContain('getTelemetryUnavailableState');
    expect(peopleSrc).toContain('costs-people-unavailable');
    expect(peopleSrc).toContain('UsageUnavailableBanner');
  });

  it('returns structured errors on HTTP 503, JSON bodies, empty responses, and triggers downloads on valid CSV', async () => {
    const createUrlSpy = vi.fn(() => 'blob:mock-1');
    const revokeUrlSpy = vi.fn();
    URL.createObjectURL = createUrlSpy;
    URL.revokeObjectURL = revokeUrlSpy;

    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          error: 'Usage numbers could not be loaded right now. Please try again.',
          code: 'DATA_UNAVAILABLE',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as typeof fetch;

    const failed = await downloadExportFile('/api/v1/analytics/focus/export.csv', 'focus.csv');
    expect(failed).toEqual({
      ok: false,
      error: 'Usage numbers could not be loaded right now. Please try again.',
    });
    expect(createUrlSpy).not.toHaveBeenCalled();

    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: 'Unexpected error' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as typeof fetch;
    expect(await downloadExportFile('/api/v1/analytics/usage/export.csv', 'usage.csv')).toEqual({
      ok: false,
      error: 'Unexpected error',
    });

    globalThis.fetch = vi.fn(async () =>
      new Response('', { status: 200, headers: { 'Content-Type': 'text/csv' } }),
    ) as typeof fetch;
    expect(await downloadExportFile('/api/v1/analytics/usage/export.csv', 'usage.csv')).toMatchObject({
      ok: false,
    });

    globalThis.fetch = vi.fn(async () => {
      throw new Error('network down');
    }) as typeof fetch;
    expect(await downloadExportFile('/api/v1/analytics/usage/export.csv', 'usage.csv')).toMatchObject({
      ok: false,
    });

    const createdAnchor = {
      href: '',
      download: '',
      target: '',
      rel: '',
      style: { display: '' },
      click: vi.fn(),
      remove: vi.fn(),
    };
    (globalThis as { document?: unknown }).document = {
      createElement: vi.fn(() => createdAnchor),
      body: { appendChild: vi.fn() },
    };

    globalThis.fetch = vi.fn(async () =>
      new Response('col1,col2\na,1\n', {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="agy-focus-1.2-org-2026-11.csv"',
        },
      }),
    ) as typeof fetch;
    expect(await downloadExportFile('/api/v1/analytics/focus/export.csv', 'focus.csv')).toEqual({
      ok: true,
    });
    expect(createdAnchor.download).toBe('agy-focus-1.2-org-2026-11.csv');
    expect(createdAnchor.target).toBe('');
    expect(createdAnchor.click).toHaveBeenCalledTimes(1);

    // Printable HTML report opens in a new tab without forcing download attribute.
    createdAnchor.download = '';
    createdAnchor.target = '';
    globalThis.fetch = vi.fn(async () =>
      new Response('<html><body>Report</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }),
    ) as typeof fetch;
    expect(
      await downloadExportFile('/api/v1/finops/executive-report', 'report.html', {
        openInNewTab: true,
      }),
    ).toEqual({ ok: true });
    expect(createdAnchor.target).toBe('_blank');
    expect(createdAnchor.download).toBe('');

    expect(parseContentDispositionFilename('attachment; filename="dir/file.csv"', 'fallback.csv')).toBe('dirfile.csv');
    expect(parseContentDispositionFilename(null, 'fallback.csv')).toBe('fallback.csv');
  });
});

describe('Item #34: Closed chargeback months use locked exchange rate and past open months label budget', () => {
  it('formats closed-month figures with the locked rate instead of current Settings rate', () => {
    setActiveDisplayCurrency('THB', 36);
    const closedReport = makeChargebackReport({
      lockedDisplayCurrency: 'THB',
      lockedExchangeRate: 33,
      snapshotUsed: true,
      isClosedSnapshot: true,
      budgetsReflectCurrentConfig: false,
    });
    const lock: BillingPeriodClosure = {
      billingMonth: '2026-11',
      status: 'locked',
      frozenCurrency: 'THB',
      frozenFxRate: 33,
      totalSpendUsd: 2732.63,
      totalBudgetUsd: 10000,
      disputeNotes: null,
      exportSha256: '80376fb0f194abcdef',
      lockedBy: 'admin@example.com',
      lockedAt: '2026-12-01T01:00:00Z',
      updatedAt: '2026-12-01T01:00:00Z',
    };

    const override = resolveChargebackCurrency(closedReport, lock);
    expect(override).toEqual({ currency: 'THB', rate: 33 });
    expect(formatChargebackExactMoney(2732.63, override, 'THB', 36)).toBe('฿90,176.79');
    expect(formatChargebackMoney(10000, override)).toBe('฿330,000');
    expect(formatChargebackUsdSubtitle(2732.63, override, 2)).toBe('$2,732.63 USD');

    // Closed in USD while Settings later switched to THB keeps USD formatting.
    const usdClosed = resolveChargebackCurrency({
      lockedDisplayCurrency: 'USD',
      lockedExchangeRate: 1,
    });
    expect(usdClosed).toEqual({ currency: 'USD', rate: 1 });
    expect(formatChargebackMoney(1000, usdClosed)).toBe('$1,000');
    expect(formatChargebackUsdSubtitle(1000, usdClosed, 2)).toBeNull();

    // Full ChargebackPage renders locked 33 THB values, never 36 THB values.
    mockRequestResolver = (_key, src) => {
      if (src.includes('getFinOpsChargeback')) {
        return { data: closedReport, loading: false, error: null, reload: () => {} };
      }
      if (src.includes('listPeriodLocks')) {
        return { data: [lock], loading: false, error: null, reload: () => {} };
      }
      return { data: null, loading: false, error: null, reload: () => {} };
    };
    const html = renderWithProviders(
      createElement(ChargebackPage),
      makeSession({ currency: 'THB', rate: 36 }),
      '/chargeback',
      '?month=2026-11',
    );
    expect(html).toContain('฿90,176.79');
    expect(html).not.toContain('฿98,374');
    expect(html).toContain('฿330,000');
    expect(html).not.toContain('฿360,000');
    expect(html).toContain('Exchange rate locked (THB at 33).');
    expect(html).not.toContain('Budget (as set today)');

    // Individual components respect currencyOverride as well.
    const rows = costCentresOf(closedReport, { scopeType: 'org', scopeId: 'org-1' }, null, null);
    const shareHtml = renderWithProviders(
      createElement(ShareCard, {
        rows,
        report: closedReport,
        series: { data: null, loading: false, error: null, reload: () => {} },
        scopeType: 'org',
        monthName: 'November',
        currencyOverride: override,
      }),
    );
    expect(shareHtml).toContain('฿90,177');
    expect(shareHtml).not.toContain('฿98,375');

    const stepsHtml = renderWithProviders(
      createElement(MonthEndSteps, {
        step: 'closed',
        month: '2026-11',
        startDay: 1,
        endsOn: '2026-12-01',
        today: '2026-12-15',
        lock,
        lockedCurrency: override,
        timezone: 'UTC',
      }),
    );
    expect(stepsHtml).toContain('Exchange rate locked (THB at 33).');

    const discountHtml = renderWithProviders(
      createElement(DiscountCoverageCard, {
        report: closedReport,
        commitments: { data: null, loading: false, error: null, reload: () => {} },
        scopeType: 'org',
        currencyOverride: override,
      }),
    );
    expect(discountHtml).toContain('฿90,177');
    expect(discountHtml).not.toContain('฿98,375');

    const focusHtml = renderWithProviders(
      createElement(FocusCard, { report: closedReport, currencyOverride: override }),
    );
    expect(focusHtml).toContain('focus-preview-section');
  });

  it('labels the budget column and figure as "Budget (as set today)" for past open months', () => {
    const pastOpenReport = makeChargebackReport({
      budgetsReflectCurrentConfig: true,
      isClosedSnapshot: false,
      snapshotUsed: false,
    });
    const rows = costCentresOf(pastOpenReport, { scopeType: 'org', scopeId: 'org-1' }, null, null);

    const stmtHtml = renderWithProviders(
      createElement(StatementCard, {
        rows,
        report: pastOpenReport,
        finished: true,
        mayAdjust: false,
      }),
    );
    expect(stmtHtml).toContain('Budget (as set today)');

    const budgetHtml = renderWithProviders(
      createElement(BudgetCard, {
        rows,
        report: pastOpenReport,
        finished: true,
        loading: false,
      }),
    );
    expect(budgetHtml).toContain('Budget (as set today)');

    const closedReport: ChargebackReportResponse = makeChargebackReport({
      budgetsReflectCurrentConfig: false,
      isClosedSnapshot: true,
      snapshotUsed: true,
    });
    const closedStmtHtml = renderWithProviders(
      createElement(StatementCard, {
        rows,
        report: closedReport,
        finished: true,
        mayAdjust: false,
      }),
    );
    expect(closedStmtHtml).not.toContain('Budget (as set today)');
  });
});

describe('Item #44: Home trajectory ends at the selected month', () => {
  it('drops months strictly after the selected month before slicing to 6 or 12 months', () => {
    const monthlySeries = [
      { month: '2026-01', date: '2026-01-01', totalUsd: 1000, requestCount: 100 },
      { month: '2026-02', date: '2026-02-01', totalUsd: 1100, requestCount: 110 },
      { month: '2026-03', date: '2026-03-01', totalUsd: 1200, requestCount: 120 },
      { month: '2026-04', date: '2026-04-01', totalUsd: 1300, requestCount: 130 },
      { month: '2026-05', date: '2026-05-01', totalUsd: 1400, requestCount: 140 },
      { month: '2026-06', date: '2026-06-01', totalUsd: 1500, requestCount: 150 },
      { month: '2026-07', date: '2026-07-01', totalUsd: 1600, requestCount: 160 },
      { month: '2026-08', date: '2026-08-01', totalUsd: 1700, requestCount: 170 },
      { month: '2026-09', date: '2026-09-01', totalUsd: 1800, requestCount: 180 },
      { month: '2026-10', date: '2026-10-01', totalUsd: 2000, requestCount: 200 },
      { month: '2026-11', date: '2026-11-01', totalUsd: 2732.63, requestCount: 270 },
      { month: '2026-12', date: '2026-12-01', totalUsd: 390.47, requestCount: 40 },
    ];
    const usage = { dailySeries: [], monthlySeries } as unknown as UsageWithMonthlySeries;
    const novHome = makeHome({ billingMonth: '2026-11', isPastMonth: true });

    const points6 = buildTrajectoryMonths(usage, null, novHome, 6);
    expect(points6.map((p) => p.month)).toEqual([
      '2026-06',
      '2026-07',
      '2026-08',
      '2026-09',
      '2026-10',
      '2026-11',
    ]);
    expect(points6.every((p) => !p.isCurrentPartial)).toBe(true);

    const points12 = buildTrajectoryMonths(usage, null, novHome, 12);
    expect(points12[points12.length - 1]?.month).toBe('2026-11');
    expect(points12.some((p) => p.month === '2026-12')).toBe(false);

    const metrics = computeTrajectoryMetrics(points6, novHome, false);
    expect(metrics.annualizedRunRateUsd).toBeCloseTo(2732.63 * 12, 2);
    expect(metrics.runRateBasis).toBe('Nov × 12');
    expect(metrics.momDeltaPct).toBeCloseTo(((2732.63 - 2000) / 2000) * 100, 4);
    expect(metrics.momBasis).toBe('vs Oct');
  });

  it('also drops future months when aggregating from dailySeries fallback', () => {
    const usage = {
      dailySeries: [
        { date: '2026-10-15', totalUsd: 500, requestCount: 50 },
        { date: '2026-11-15', totalUsd: 1000, requestCount: 100 },
        { date: '2026-12-01', totalUsd: 20, requestCount: 2 },
      ],
    } as unknown as UsageWithMonthlySeries;
    const points = buildTrajectoryMonths(usage, null, makeHome({ billingMonth: '2026-11', isPastMonth: true }), 6);
    expect(points.map((p) => p.month)).toEqual(['2026-10', '2026-11']);
  });
});

describe('Item #45: Consistent figures across Home, Chargeback, and Adoption', () => {
  it('averages only months with spend > 0 on Home trajectory and labels Avg. active month', () => {
    const home = makeHome({ billingMonth: '2026-12', isPastMonth: false });
    const usage = {
      dailySeries: [],
      monthlySeries: [
        { month: '2026-07', date: '2026-07-01', totalUsd: 0, requestCount: 0 },
        { month: '2026-08', date: '2026-08-01', totalUsd: 0, requestCount: 0 },
        { month: '2026-09', date: '2026-09-01', totalUsd: 5440, requestCount: 100 },
        { month: '2026-10', date: '2026-10-01', totalUsd: 5440, requestCount: 100 },
        { month: '2026-11', date: '2026-11-01', totalUsd: 5440, requestCount: 100 },
        { month: '2026-12', date: '2026-12-01', totalUsd: 5440, requestCount: 100 },
      ],
    } as unknown as UsageWithMonthlySeries;
    const points = buildTrajectoryMonths(usage, null, home, 6);
    const metrics = computeTrajectoryMetrics(points, home, false);
    expect(metrics.avgMonthlyUsd).toBe(5440);

    const zeroMetrics = computeTrajectoryMetrics(
      points.map((p) => ({ ...p, spendUsd: 0 })),
      home,
      false,
    );
    expect(zeroMetrics.avgMonthlyUsd).toBe(0);

    mockLoadState = { data: { usage, cohorts: null }, loading: false, error: null, reload: () => {} };
    const html = renderWithProviders(
      createElement(ExecutiveCompareCard, { home }),
      makeSession(),
      '/home',
    );
    expect(html).toContain('Avg. active month $5,440');
    expect(html).not.toContain('$3,627');
  });

  it('caps Chargeback remaining at the organization cap and shows a muted note when BU caps exceed it', () => {
    const liveReport = makeChargebackReport({
      month: '2026-12',
      billingPeriodStart: '2026-12-01T00:00:00Z',
      billingPeriodEnd: '2027-01-01T00:00:00Z',
      summary: {
        totalAllocatedBudgetUsd: 26500,
        totalTopUpsGrantedUsd: 0,
        totalEffectiveBudgetUsd: 26500,
        totalActualSpendUsd: 16316,
        netVarianceUsd: -10184,
        strandedBudgetUsd: 0,
        underUtilizedCount: 0,
        constrainedCount: 0,
        unallocatedDirectVertexUsd: 0,
        totalFocusRows: 1,
        orgCapUsd: 25000,
        orgRemainingUsd: 8684,
      },
    });
    const summary = resolveChargebackRemaining(liveReport, 'org', makeTree());
    expect(summary).toEqual({
      hasRemaining: true,
      remainingUsd: 8684,
      orgCapUsd: 25000,
      buCapsExceedOrgCap: true,
      overOrgCapByUsd: 1500,
    });

    // Closed snapshots must ignore today's org cap from the hierarchy tree.
    const snapshotSummary = resolveChargebackRemaining(
      {
        ...liveReport,
        isClosedSnapshot: true,
        snapshotUsed: true,
        summary: { ...liveReport.summary, orgCapUsd: null, orgRemainingUsd: null },
      },
      'org',
      makeTree({ orgCapUsd: 25000 }),
    );
    expect(snapshotSummary).toEqual({
      hasRemaining: true,
      remainingUsd: 10184,
      orgCapUsd: null,
      buCapsExceedOrgCap: false,
      overOrgCapByUsd: 0,
    });

    // BU scope uses its own remaining, not org cap.
    const buSummary = resolveChargebackRemaining(liveReport, 'bu', makeTree());
    expect(buSummary.remainingUsd).toBe(10184);
    expect(buSummary.buCapsExceedOrgCap).toBe(false);

    // Spend above org cap (while still below BU cap sum) reports over budget.
    const overOrgSummary = resolveChargebackRemaining(
      {
        ...liveReport,
        summary: {
          ...liveReport.summary,
          totalActualSpendUsd: 25500,
          netVarianceUsd: -1000,
          orgCapUsd: 25000,
          orgRemainingUsd: -500,
        },
      },
      'org',
      makeTree({ orgCapUsd: 25000 }),
    );
    expect(overOrgSummary.remainingUsd).toBe(-500);

    mockRequestResolver = (_key, src) => {
      if (src.includes('getFinOpsChargeback')) {
        return { data: liveReport, loading: false, error: null, reload: () => {} };
      }
      if (src.includes('listPeriodLocks')) {
        return { data: [], loading: false, error: null, reload: () => {} };
      }
      return { data: null, loading: false, error: null, reload: () => {} };
    };
    const html = renderWithProviders(
      createElement(ChargebackPage),
      makeSession({ tree: makeTree({ orgCapUsd: 25000 }) }),
      '/chargeback',
      '?month=2026-12',
    );
    expect(html).toContain('chargeback-month-remaining');
    expect(html).toContain('$8,684');
    expect(html).not.toContain('$10,184');
    expect(html).toContain('chargeback-org-cap-note');
    expect(html).toContain(
      'Business unit caps add up to $26,500, which is $1,500 more than the $25,000 organization cap.',
    );
    expect(html).toContain('Capped by $25,000 organization cap');
  });

  it('shows share of spend in SeatPriceCard "Spend by band" instead of user share', () => {
    const usage = {
      summary: { totalUsd: 16227, requestCount: 50000, activeUsersCount: 1197 },
      adoption: { activeUsersCount: 1197, provisionedUsersCount: 1200 },
      roi: {
        seatBenchmarkUsdPerUser: 30,
        equivalentSeatCostUsd: 35910,
        paygVsSeatsSavingsUsd: 19683,
      },
    } as unknown as ExtendedTokenUsageAnalyticsResponse;
    const cohorts: CohortRetentionResponse = {
      generatedAt: '2026-12-15T00:00:00Z',
      timezone: 'UTC',
      granularity: 'month',
      seatBenchmarkUsd: 30,
      cohorts: [],
      stickiness: [],
      summary: {
        activeUsers: 1197,
        usersBelowSeatBreakeven: 1185,
        usersAboveSeatBreakeven: 12,
        paygVsSeatSavingsUsd: 19683,
      },
      seatBreakevenBins: [
        {
          id: '0_15',
          label: '$0 - $15',
          minUsd: 0,
          maxUsd: 15,
          userCount: 1185,
          userSharePct: 99.0,
          totalSpendUsd: 2451,
          isBelowSeatPrice: true,
        },
        {
          id: 'gt_150',
          label: '> $150',
          minUsd: 150,
          maxUsd: null,
          userCount: 12,
          userSharePct: 0.9,
          totalSpendUsd: 13776,
          isBelowSeatPrice: false,
        },
      ],
    } as unknown as CohortRetentionResponse;

    const html = renderWithProviders(
      createElement(SeatPriceCard, {
        data: usage,
        cohorts: { data: cohorts, loading: false, error: null, reload: () => {} },
      }),
    );
    const spendByBandIdx = html.indexOf('Spend by band');
    expect(spendByBandIdx).toBeGreaterThan(-1);
    const section = html.slice(spendByBandIdx);
    expect(section).toContain('$2,451');
    expect(section).toContain('15% of spend');
    expect(section).toContain('$13,776');
    expect(section).toContain('85% of spend');
    expect(section).not.toContain('&lt;1%');
    expect(section).not.toContain('99%');
  });
});
