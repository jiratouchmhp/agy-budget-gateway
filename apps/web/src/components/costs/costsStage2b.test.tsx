import { createElement } from 'react';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  DeepDiveAttributionResponse,
  DeepDiveGovernanceResponse,
  DeepDiveSessionsResponse,
  SeriesResponse,
} from '@agy/shared';
import type { ExtendedTokenUsageAnalyticsResponse } from '../../api/client';
import { PAGES, activeView, allowedViews, normalizeRoute, parseRoute, routeHref } from '../../routes';
import type { SelectedPeriod } from '../ui/ScopeBar';
import { CostChartCard, parseCostChart } from './CostChartCard';
import { DeepDiveAttributionSection } from './DeepDiveAttributionSection';
import { DeepDiveGovernanceSection } from './DeepDiveGovernanceSection';
import { DeepDiveSessionsSection } from './DeepDiveSessionsSection';
import { HoursCard } from './OverviewCards';
import { computePeriodIsoBounds, periodQueryParams } from './costsUtils';
import type { SeriesState } from './hooks';
import { endsToday, isThisMonth } from './periods';

const noop = () => {};

const SAMPLE_PERIOD: SelectedPeriod = {
  range: '30d',
  month: null,
  from: null,
  to: null,
  isCustomRange: false,
  label: 'Last 30 days',
};

const CUSTOM_PERIOD: SelectedPeriod = {
  range: 'custom',
  month: null,
  from: '2026-11-01',
  to: '2026-11-15',
  isCustomRange: true,
  label: 'Nov 1 – Nov 15',
};

describe('Stage 2B routes and period helpers', () => {
  it('registers the 5th Costs sub-tab deep-dive and round-trips cleanly', () => {
    expect(PAGES.costs.views.map((v) => v.id)).toEqual([
      'overview',
      'people',
      'deep-dive',
      'requests',
      'tools',
    ]);
    const parsed = parseRoute('/costs/deep-dive', '?range=30d');
    expect(parsed).toEqual(
      normalizeRoute({ page: 'costs', view: 'deep-dive', params: { range: '30d' } }),
    );
    expect(activeView(parsed!)).toBe('deep-dive');
    expect(routeHref(parsed!)).toBe('/costs/deep-dive?range=30d');
    expect(
      allowedViews('costs', { role: 'org_admin', canTestModels: true }).some(
        (v) => v.id === 'deep-dive',
      ),
    ).toBe(true);
  });

  it('handles custom date ranges in periodQueryParams, computePeriodIsoBounds, and period flags', () => {
    expect(periodQueryParams(CUSTOM_PERIOD)).toEqual({
      range: 'custom',
      from: '2026-11-01',
      to: '2026-11-15',
    });
    expect(isThisMonth(CUSTOM_PERIOD)).toBe(false);
    expect(endsToday(CUSTOM_PERIOD)).toBe(false);
    const bounds = computePeriodIsoBounds(CUSTOM_PERIOD, '2026-12-25', {
      billingCycleStartDay: 1,
      timeZone: 'UTC',
    });
    expect(bounds.from).toBe('2026-11-01T00:00:00.000Z');
    expect(bounds.to).toBe('2026-11-15T23:59:59.999Z');
  });
});

describe('Stage 2B Overview chart upgrades', () => {
  it('supports By model stacked area chart with $ vs % share toggle even when filtered', () => {
    expect(parseCostChart('by_model')).toBe('by_model');
    expect(parseCostChart('unknown')).toBe('cost');

    const usageData = {
      scope: {
        scopeType: 'org',
        scopeId: 'org-1',
        scopeName: 'Acme Corp',
        effectiveLimitUsd: 5000,
        monthlyUncapped: false,
      },
      summary: {
        totalUsd: 420,
        totalTokens: 12_000_000,
        requestCount: 350,
        activeUsersCount: 18,
        avgCostPerActiveUserUsd: 23.33,
        avgCostPerRequestUsd: 1.2,
        uncachedInputTokens: 6_000_000,
        cachedInputTokens: 4_000_000,
        outputTokens: 1_500_000,
        thinkingTokens: 500_000,
        inputCostUsd: 180,
        cachedInputCostUsd: 20,
        outputCostUsd: 160,
        thinkingCostUsd: 60,
        cacheSavingsUsd: 80,
        downgradeSavingsUsd: 15,
        downgradedCount: 12,
        blockedCount: 3,
      },
      dailySeries: [
        { date: '2026-12-20', totalUsd: 200, totalTokens: 6_000_000, requestCount: 170, inputCostUsd: 90, cachedInputCostUsd: 10, outputCostUsd: 70, thinkingCostUsd: 30, cacheSavingsUsd: 40, downgradeSavingsUsd: 8 },
        { date: '2026-12-21', totalUsd: 220, totalTokens: 6_000_000, requestCount: 180, inputCostUsd: 90, cachedInputCostUsd: 10, outputCostUsd: 90, thinkingCostUsd: 30, cacheSavingsUsd: 40, downgradeSavingsUsd: 7 },
      ],
    } as unknown as ExtendedTokenUsageAnalyticsResponse;

    const seriesData: SeriesResponse = {
      generatedAt: '2026-12-25T00:00:00Z',
      timezone: 'UTC',
      billingMonth: '2026-12',
      scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Corp' },
      days: ['2026-12-20', '2026-12-21'],
      spendByModelDay: {
        days: ['2026-12-20', '2026-12-21'],
        models: [
          { modelId: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', provider: 'google', totalUsd: 260, dailyUsd: [120, 140] },
          { modelId: 'claude-sonnet-4', displayName: 'Claude Sonnet 4', provider: 'anthropic', totalUsd: 160, dailyUsd: [80, 80] },
        ],
      },
      weekHours: {
        timezone: 'UTC',
        grid: Array.from({ length: 7 }, () => Array.from({ length: 24 }, (_, h) => (h === 10 ? 25 : 0))),
        costGrid: Array.from({ length: 7 }, () => Array.from({ length: 24 }, (_, h) => (h === 10 ? 12.5 : 0))),
        tokensGrid: Array.from({ length: 7 }, () => Array.from({ length: 24 }, (_, h) => (h === 10 ? 120_000 : 0))),
        p95LatencyGrid: Array.from({ length: 7 }, () => Array.from({ length: 24 }, (_, h) => (h === 10 ? 1850 : 0))),
      },
      unavailable: [],
    };
    const extra: SeriesState = { data: seriesData, error: null, retry: noop };

    const chartHtml = renderToStaticMarkup(
      createElement(CostChartCard, {
        data: usageData,
        period: SAMPLE_PERIOD,
        filtered: true,
        limits: { warn: 70, cheaper: 90, stop: 100 },
        chart: 'by_model',
        onChart: noop,
        extra,
        onClearFilters: noop,
      }),
    );
    expect(chartHtml).toContain('By model');
    expect(chartHtml).toContain('data-viz="StackedAreaChart"');
    expect(chartHtml).toContain('Share (%)');
    expect(chartHtml).toContain('Gemini 2.5 Pro');
    expect(chartHtml).toContain('Claude Sonnet 4');
    // Per user chart is deduplicated to /costs/people
    expect(chartHtml).not.toContain('>Per user</button>');

    const hoursHtml = renderToStaticMarkup(
      createElement(HoursCard, {
        state: extra,
        filtered: true,
        hourly: [],
        timezone: 'UTC',
      }),
    );
    expect(hoursHtml).toContain('data-testid="costs-hours-metric"');
    expect(hoursHtml).toContain('Requests');
    expect(hoursHtml).toContain('Spend');
    expect(hoursHtml).toContain('Tokens');
    expect(hoursHtml).toContain('Slowest 5%');
    expect(hoursHtml).toContain('data-viz="HourGrid"');
  });
});

describe('Stage 2B Deep dive sections SSR integrity', () => {
  const modelNames = new Map([
    ['gemini-2.5-pro', 'Gemini 2.5 Pro'],
    ['gemini-2.5-flash', 'Gemini 2.5 Flash'],
  ]);

  const sessionsRes: DeepDiveSessionsResponse = {
    generatedAt: '2026-12-25T00:00:00Z',
    timezone: 'UTC',
    source: 'sql',
    range: '30d',
    month: null,
    sinceIso: '2026-11-25T00:00:00Z',
    untilIso: '2026-12-25T00:00:00Z',
    scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Corp' },
    summary: {
      totalSessions: 2,
      totalTurns: 14,
      totalSpendUsd: 9.4,
      totalTokens: 540_000,
      avgCostPerSessionUsd: 4.7,
      avgTurnsPerSession: 7,
      medianCostPerSessionUsd: 4.7,
      p95CostPerSessionUsd: 8.2,
    },
    items: [
      {
        conversationId: 'conv-runaway-001',
        userId: 'u-1',
        userEmail: 'alice@example.com',
        displayName: 'Alice',
        orgId: 'org-1',
        buId: 'bu-1',
        buName: 'Platform',
        teamId: 'team-1',
        teamName: 'Core Infra',
        startedAt: '2026-12-24T10:00:00Z',
        lastEventAt: '2026-12-24T10:15:00Z',
        durationSec: 900,
        turnsCount: 11,
        toolCallCount: 6,
        totalUsd: 8.2,
        cacheSavingsUsd: 1.4,
        inputTokens: 320_000,
        cachedInputTokens: 140_000,
        outputTokens: 60_000,
        thinkingTokens: 20_000,
        totalTokens: 400_000,
        cacheHitRatePct: 43.7,
        avgLatencyMs: 2100,
        p95LatencyMs: 4200,
        downgradedCount: 1,
        blockedCount: 0,
        errorCount: 2,
        primaryModel: 'gemini-2.5-pro',
        modelsUsed: ['gemini-2.5-pro', 'gemini-2.5-flash'],
        clientSurface: 'vscode',
        repoSlug: 'acme/core-api',
        projectTag: 'payments',
        workflowType: 'interactive_ide',
        sampleTraceId: 'trace-001',
      },
    ],
    total: 1,
    page: 1,
    pageSize: 15,
    totalPages: 1,
  };

  const attrRes: DeepDiveAttributionResponse = {
    generatedAt: '2026-12-25T00:00:00Z',
    timezone: 'UTC',
    source: 'sql',
    range: '30d',
    month: null,
    sinceIso: '2026-11-25T00:00:00Z',
    untilIso: '2026-12-25T00:00:00Z',
    scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Corp' },
    dimension: 'repo',
    coverage: {
      totalRequests: 100,
      totalSpendUsd: 250,
      repoTaggedRequests: 84,
      repoTaggedSpendUsd: 210,
      repoCoveragePct: 84,
      projectTaggedRequests: 62,
      projectTaggedSpendUsd: 155,
      projectCoveragePct: 62,
      workflowTaggedRequests: 92,
      workflowTaggedSpendUsd: 230,
      workflowCoveragePct: 92,
    },
    byRepo: [
      {
        dimension: 'repo',
        key: 'acme/core-api',
        label: 'acme/core-api',
        isUnattributed: false,
        totalUsd: 210,
        sharePct: 84,
        requestCount: 84,
        sessionCount: 12,
        activeUsersCount: 6,
        inputTokens: 420_000,
        cachedInputTokens: 200_000,
        outputTokens: 80_000,
        thinkingTokens: 10_000,
        totalTokens: 510_000,
        cacheHitRatePct: 47.6,
        cacheSavingsUsd: 28,
        downgradedCount: 3,
        blockedCount: 1,
        avgCostPerRequestUsd: 2.5,
        topModel: 'gemini-2.5-pro',
        topTeamName: 'Core Infra',
      },
    ],
    byProject: [],
    byWorkflow: [
      {
        dimension: 'workflow',
        key: 'interactive_ide',
        label: 'Interactive IDE',
        isUnattributed: false,
        totalUsd: 200,
        sharePct: 80,
        requestCount: 80,
        sessionCount: 10,
        activeUsersCount: 6,
        inputTokens: 400_000,
        cachedInputTokens: 180_000,
        outputTokens: 70_000,
        thinkingTokens: 10_000,
        totalTokens: 480_000,
        cacheHitRatePct: 45,
        cacheSavingsUsd: 24,
        downgradedCount: 2,
        blockedCount: 1,
        avgCostPerRequestUsd: 2.5,
        topModel: 'gemini-2.5-pro',
      },
    ],
    workflowTrend: [
      { date: '2026-12-23', totalUsd: 110, interactiveIdeUsd: 90, ciAgentUsd: 20, backgroundSubagentUsd: 0, apiUsd: 0, unattributedUsd: 0, totalRequests: 45 },
      { date: '2026-12-24', totalUsd: 140, interactiveIdeUsd: 110, ciAgentUsd: 30, backgroundSubagentUsd: 0, apiUsd: 0, unattributedUsd: 0, totalRequests: 55 },
    ],
    items: [
      {
        dimension: 'repo',
        key: 'acme/core-api',
        label: 'acme/core-api',
        isUnattributed: false,
        totalUsd: 210,
        sharePct: 84,
        requestCount: 84,
        sessionCount: 12,
        activeUsersCount: 6,
        inputTokens: 420_000,
        cachedInputTokens: 200_000,
        outputTokens: 80_000,
        thinkingTokens: 10_000,
        totalTokens: 510_000,
        cacheHitRatePct: 47.6,
        cacheSavingsUsd: 28,
        downgradedCount: 3,
        blockedCount: 1,
        avgCostPerRequestUsd: 2.5,
        topModel: 'gemini-2.5-pro',
        topTeamName: 'Core Infra',
      },
    ],
    total: 1,
    page: 1,
    pageSize: 15,
    totalPages: 1,
  };

  const govRes: DeepDiveGovernanceResponse = {
    generatedAt: '2026-12-25T00:00:00Z',
    timezone: 'UTC',
    source: 'sql',
    range: '30d',
    month: null,
    sinceIso: '2026-11-25T00:00:00Z',
    untilIso: '2026-12-25T00:00:00Z',
    scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Corp' },
    summary: {
      totalRequests: 100,
      allowCount: 88,
      downgradeCount: 9,
      blockCount: 3,
      errorCount: 4,
      downgradeRatePct: 9,
      blockRatePct: 3,
      estimatedDowngradeSavingsUsd: 42.5,
      longContextRequests: 14,
      longContextSurchargeUsd: 19.25,
    },
    downgradeTransitions: [
      {
        requestedModel: 'gemini-2.5-pro',
        requestedDisplayName: 'Gemini 2.5 Pro',
        servedModel: 'gemini-2.5-flash',
        servedDisplayName: 'Gemini 2.5 Flash',
        requestCount: 9,
        sharePct: 100,
        uniqueUsers: 4,
        actualUsd: 6.5,
        estimatedSavingsUsd: 42.5,
        triggeredScope: 'user_monthly',
      },
    ],
    scopeActions: [
      { triggeredScope: 'user_monthly', budgetAction: 'DOWNGRADE', requestCount: 9, sharePct: 9, uniqueUsers: 4, totalUsd: 6.5 },
      { triggeredScope: 'team_monthly', budgetAction: 'BLOCK', requestCount: 3, sharePct: 3, uniqueUsers: 2, totalUsd: 0 },
    ],
    errorCodePareto: [
      { errorCode: 'BUDGET_HARD_STOP', httpStatus: 429, count: 3, sharePct: 75, cumulativePct: 75, uniqueUsers: 2, topModel: 'gemini-2.5-pro' },
      { errorCode: 'UPSTREAM_TIMEOUT', httpStatus: 504, count: 1, sharePct: 25, cumulativePct: 100, uniqueUsers: 1, topModel: 'gemini-2.5-pro' },
    ],
    longContextOffenders: [
      {
        userId: 'u-1',
        userEmail: 'alice@example.com',
        displayName: 'Alice',
        buId: 'bu-1',
        buName: 'Platform',
        teamId: 'team-1',
        teamName: 'Core Infra',
        longContextRequests: 14,
        over200kRequests: 5,
        over272kRequests: 2,
        maxInputTokens: 310_000,
        avgInputTokens: 195_000,
        totalUsd: 64,
        estimatedSurchargeUsd: 19.25,
        topModel: 'gemini-2.5-pro',
        sampleTraceId: 'trace-001',
      },
    ],
  };

  const promptState: SeriesState = {
    data: {
      generatedAt: '2026-12-25T00:00:00Z',
      timezone: 'UTC',
      billingMonth: '2026-12',
      scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Corp' },
      days: ['2026-12-23', '2026-12-24'],
      promptLengths: {
        buckets: [],
        pastPriceStep: { requests: 14, costUsd: 64 },
        granularBuckets: [
          { id: 'le_100k', label: '<=100k', requests: 86, costUsd: 186, surchargeUsd: 0 },
          { id: '100k_200k', label: '100k-200k', requests: 9, costUsd: 32, surchargeUsd: 6.25 },
          { id: '200k_272k', label: '200k-272k', requests: 3, costUsd: 18, surchargeUsd: 7 },
          { id: 'gt_272k', label: '>272k', requests: 2, costUsd: 14, surchargeUsd: 6 },
        ],
      },
      unavailable: [],
    },
    error: null,
    retry: noop,
  };

  it('renders Sessions, Attribution, Long-Context Cliff, and Downgrade/Governance sections cleanly', () => {
    const sessionsHtml = renderToStaticMarkup(
      createElement(DeepDiveSessionsSection, {
        topSessions: sessionsRes,
        topError: null,
        onRetryTop: noop,
        lengths: {
          data: {
            buckets: ['1 turn', '2 to 5'],
            rows: [
              { modelId: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', bucket: 0, sessions: 10, totalTurns: 10, totalUsd: 1 },
              { modelId: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', bucket: 1, sessions: 5, totalTurns: 20, totalUsd: 3 },
            ],
          },
          loading: false,
          error: null,
          reload: noop,
        },
        tableData: sessionsRes,
        tableLoading: false,
        tableError: null,
        onRetryTable: noop,
        search: '',
        onSearch: noop,
        sortBy: 'totalUsd',
        onSortBy: noop,
        page: 1,
        pageSize: 15,
        onPageChange: noop,
        onPageSizeChange: noop,
        modelNames,
        longContextRequestsCount: 14,
        onOpenTrace: noop,
        onFilterRepo: noop,
      }),
    );
    expect(sessionsHtml).toContain('data-viz="SeriesPathChart"');
    expect(sessionsHtml).not.toContain('data-viz="QuadrantScatterChart"');
    expect(sessionsHtml).toContain('Avg cost / session');
    expect(sessionsHtml).toContain('Top 5% cost / session');
    expect(sessionsHtml).toContain('conv-run');
    expect(sessionsHtml).toContain('acme/core-api');
    expect(sessionsHtml).not.toMatch(/NaN|Infinity/);

    const attrHtml = renderToStaticMarkup(
      createElement(DeepDiveAttributionSection, {
        data: attrRes,
        loading: false,
        error: null,
        onRetry: noop,
        period: SAMPLE_PERIOD,
        dimension: 'repo',
        onDimensionChange: noop,
        search: '',
        onSearch: noop,
        sortBy: 'totalUsd',
        onSortBy: noop,
        page: 1,
        pageSize: 15,
        onPageChange: noop,
        onPageSizeChange: noop,
        modelNames,
        sessionsForSparklines: sessionsRes.items,
        selectedRepo: null,
        selectedProject: null,
        selectedWorkflow: null,
        onSelectRepo: noop,
        onSelectProject: noop,
        onSelectWorkflow: noop,
      }),
    );
    expect(attrHtml).toContain('data-viz="StackedAreaChart"');
    expect(attrHtml).toContain('acme/core-api');
    expect(attrHtml).toContain('data-viz="Sparkline"');
    expect(attrHtml).not.toMatch(/NaN|Infinity/);

    const govHtml = renderToStaticMarkup(
      createElement(DeepDiveGovernanceSection, {
        governance: govRes,
        governanceLoading: false,
        governanceError: null,
        onRetryGovernance: noop,
        promptSeries: promptState,
        sessions: sessionsRes.items,
        modelNames,
        onOpenTrace: noop,
        onFilterRepo: noop,
      }),
    );
    expect(govHtml).toContain('data-viz="ColumnChart"');
    expect(govHtml).toContain('data-viz="MatrixHeatmap"');
    expect(govHtml).toContain('Budget limit reached');
    expect(govHtml).toContain('200k–272k');
    expect(govHtml).toContain('costs-deep-dive-error-pareto-card');
    expect(govHtml).not.toContain('costs-deep-dive-scope-actions-card');
    expect(govHtml).not.toMatch(/NaN|Infinity/);
  });

  it('enforces strict Preline v5 Pro typography tokens across all Costs files', () => {
    const disallowed = /(^|[^a-zA-Z0-9-])text-(xs|sm|base|lg|xl|2xl|3xl|4xl|\[[0-9][^]]*\])($|[^a-zA-Z0-9-])/;
    const costsDir = resolve(import.meta.dirname);
    const files = [
      resolve(costsDir, '../../pages/CostsPage.tsx'),
      ...readdirSync(costsDir)
        .filter((f) => (f.endsWith('.ts') || f.endsWith('.tsx')) && !f.endsWith('.test.tsx'))
        .map((f) => resolve(costsDir, f)),
    ];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(content, `Disallowed raw Tailwind text size in ${file}`).not.toMatch(disallowed);
    }
  });
});
