import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getRoleCapabilities,
  type CohortRetentionResponse,
  type ToolDeepDiveDiagnosticsResponse,
} from '@agy/shared';
import type { ExtendedTokenUsageAnalyticsResponse, ExtendedToolUsageAnalyticsResponse } from '../../../api/client';
import { RouterProvider } from '../../../router';
import { SessionContext, type Session } from '../../../session';
import type { DirectoryPerson } from '../../budgets/budgetsUtils';
import type { Request } from '../../finops/useRequest';
import { PeopleRiskQuadrantCard } from '../../people/PeopleRiskQuadrantCard';
import { PeopleTable, type ClientPosture } from '../../people/PeopleTable';
import { parsePeopleFilters, toPeopleQuery } from '../../people/peopleFilters';
import { CohortRetentionCard } from '../CohortRetentionCard';
import { DepthCard, type DepthFilter } from '../DepthCard';
import {
  ScopeTableCard,
  classifyScopeRowDepth,
  matchesDepthFilter,
  toServerChildSort,
} from '../ScopeTableCard';
import { SeatPriceCard } from '../SeatPriceCard';
import { TelemetryCoverageCard } from '../TelemetryCoverageCard';
import {
  McpReliabilityQuadrantCard,
  ModelToolMatrixCard,
  ProgrammingLanguageCard,
  SchemaBloatCard,
  ToolErrorParetoCard,
  ToolRetryLoopsCard,
  TurnTerminationCard,
  formatLanguageLabel,
  formatTerminationReasonLabel,
} from '../ToolDiagnosticsCards';
import { ToolTableCard } from '../ToolTableCard';

const noop = () => {};

const originalWindow = globalThis.window;

beforeEach(() => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: { pathname: '/adoption', search: '', hash: '' },
      history: { replaceState: noop, pushState: noop },
      addEventListener: noop,
      removeEventListener: noop,
      scrollTo: noop,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    },
  });
});

afterEach(() => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: originalWindow,
  });
});

function makeSession(role: Session['role'] = 'org_admin'): Session {
  const can = getRoleCapabilities(role);
  return {
    capabilities: {} as Session['capabilities'],
    whoAmI: {} as Session['whoAmI'],
    health: null,
    authMethods: null,
    authMethod: null,
    localAuthEnabled: false,
    role,
    can,
    access: { role, canTestModels: true },
    userId: 'user-admin',
    email: 'admin@example.com',
    teamId: 'team-1',
    buId: 'bu-1',
    tree: null,
    treeError: null,
    reloadTree: async () => {},
    inboxCounts: null,
    refreshInbox: noop,
    refresh: async () => {},
    setupFinished: true,
    openSetup: null,
    restartSetup: null,
  };
}

function renderWithApp(node: ReactNode, role: Session['role'] = 'org_admin'): string {
  return renderToStaticMarkup(
    createElement(
      RouterProvider,
      null,
      createElement(SessionContext.Provider, { value: makeSession(role) }, node),
    ),
  );
}

const SAMPLE_COHORTS: CohortRetentionResponse = {
  generatedAt: '2026-12-25T00:00:00.000Z',
  timezone: 'UTC',
  source: 'sql',
  range: '90d',
  month: null,
  sinceIso: '2026-09-25T00:00:00.000Z',
  scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Engineering' },
  granularity: 'week',
  seatBenchmarkUsd: 30,
  summary: {
    provisionedUsers: 50,
    activeUsers: 40,
    avgDau: 22,
    avgWau: 34,
    mau: 40,
    stickinessPct: 55,
    usersBelowSeatBreakeven: 31,
    usersAboveSeatBreakeven: 9,
    paygVsSeatSavingsUsd: 420.5,
    medianRetentionPeriod1Pct: 78,
  },
  cohorts: [
    {
      cohortKey: '2026-W48',
      cohortLabel: 'Nov 23',
      cohortSize: 20,
      activeCounts: [20, 16, 14, 12],
      retentionPct: [100, 80, 70, 60],
      avgSpendUsd: 18.5,
      totalSpendUsd: 370,
    },
    {
      cohortKey: '2026-W49',
      cohortLabel: 'Nov 30',
      cohortSize: 15,
      activeCounts: [15, 11, 10],
      retentionPct: [100, 73.3, 66.7],
      avgSpendUsd: 21.0,
      totalSpendUsd: 315,
    },
  ],
  stickiness: [
    { date: '2026-12-22', dau: 20, wau: 32, mau: 38, dauMauRatioPct: 52.6, dauWauRatioPct: 62.5 },
    { date: '2026-12-23', dau: 24, wau: 35, mau: 40, dauMauRatioPct: 60, dauWauRatioPct: 68.6 },
  ],
  seatBreakevenBins: [
    { id: '0_half_seat', label: '$0 - $15', minUsd: 0, maxUsd: 15, userCount: 20, userSharePct: 50, totalSpendUsd: 140, isBelowSeatPrice: true },
    { id: 'half_to_seat', label: '$15 - $30', minUsd: 15, maxUsd: 30, userCount: 11, userSharePct: 27.5, totalSpendUsd: 240, isBelowSeatPrice: true },
    { id: 'seat_to_2x', label: '$30 - $60', minUsd: 30, maxUsd: 60, userCount: 7, userSharePct: 17.5, totalSpendUsd: 290, isBelowSeatPrice: false },
    { id: '2x_to_5x', label: '$60 - $150', minUsd: 60, maxUsd: 150, userCount: 2, userSharePct: 5, totalSpendUsd: 109.5, isBelowSeatPrice: false },
  ],
};

const SAMPLE_TOOL_DIAGNOSTICS: ToolDeepDiveDiagnosticsResponse = {
  generatedAt: '2026-12-25T00:00:00.000Z',
  timezone: 'UTC',
  source: 'sql',
  range: '30d',
  month: null,
  sinceIso: '2026-11-25T00:00:00.000Z',
  scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Engineering' },
  coverage: {
    totalActiveToolUsers: 25,
    gatewayWireUsers: 25,
    clientOtlpUsers: 15,
    otlpUserCoveragePct: 60,
    gatewayWireEvents: 1420,
    clientOtlpEvents: 980,
    deduplicatedEvents: 810,
    coalesceOverlapPct: 57,
    bySurface: [
      {
        clientSurface: 'antigravity',
        clientVersion: '1.9.2',
        gatewayWireEvents: 920,
        clientOtlpEvents: 780,
        uniqueUsers: 18,
        otlpCoveragePct: 78,
      },
      {
        clientSurface: 'vscode',
        clientVersion: '1.96.0',
        gatewayWireEvents: 500,
        clientOtlpEvents: 200,
        uniqueUsers: 7,
        otlpCoveragePct: 28,
      },
    ],
  },
  mcpQuadrant: [
    {
      mcpServer: 'github-mcp',
      invocations: 420,
      uniqueUsers: 18,
      distinctTools: 6,
      errorCount: 8,
      errorRatePct: 1.9,
      p50DurationMs: 280,
      p95DurationMs: 820,
      avgResultEstTokens: 420,
      totalResultEstTokens: 176_400,
      attributedUsd: 12.4,
      quadrant: 'high_value',
    },
    {
      mcpServer: 'legacy-jira-mcp',
      invocations: 140,
      uniqueUsers: 9,
      distinctTools: 4,
      errorCount: 28,
      errorRatePct: 20,
      p50DurationMs: 1450,
      p95DurationMs: 4200,
      avgResultEstTokens: 1250,
      totalResultEstTokens: 175_000,
      attributedUsd: 9.8,
      quadrant: 'noisy_bottleneck',
    },
  ],
  toolErrorCodes: [
    {
      errorCode: 'RATE_LIMITED',
      toolName: 'search_issues',
      toolCategory: 'mcp',
      mcpServer: 'legacy-jira-mcp',
      status: 'ERROR',
      count: 19,
      sharePct: 52.8,
      uniqueUsers: 7,
      lastSeenAt: '2026-12-24T12:00:00.000Z',
    },
    {
      errorCode: 'PERMISSION_DENIED',
      toolName: 'run_shell',
      toolCategory: 'terminal',
      mcpServer: null,
      status: 'DENIED',
      count: 11,
      sharePct: 30.6,
      uniqueUsers: 4,
      lastSeenAt: '2026-12-24T10:30:00.000Z',
    },
  ],
  retryLoops: [
    {
      conversationId: 'conv-abc123456789xyz',
      userId: 'user-1',
      userEmail: 'alex@example.com',
      displayName: 'Alex Rivera',
      teamId: 'team-core',
      teamName: 'Core Platform',
      toolName: 'search_issues',
      mcpServer: 'legacy-jira-mcp',
      attempts: 5,
      errorCount: 4,
      errorRatePct: 80,
      firstTs: '2026-12-24T10:00:00.000Z',
      lastTs: '2026-12-24T10:04:00.000Z',
      attributedUsd: 1.85,
      resultEstTokens: 6400,
    },
  ],
  schemaBloat: [
    {
      groupKey: 'legacy-jira-mcp',
      label: 'legacy-jira-mcp',
      groupType: 'mcp_server',
      requestCount: 140,
      avgDeclaredTools: 28,
      maxDeclaredTools: 34,
      avgSchemaEstTokens: 4800,
      p95SchemaEstTokens: 6200,
      totalSchemaEstTokens: 672_000,
      estimatedSchemaTaxUsd: 2.02,
    },
    {
      groupKey: 'gemini-2.5-pro',
      label: 'Gemini 2.5 Pro',
      groupType: 'model',
      requestCount: 380,
      avgDeclaredTools: 16,
      maxDeclaredTools: 34,
      avgSchemaEstTokens: 3100,
      p95SchemaEstTokens: 5400,
      totalSchemaEstTokens: 1_178_000,
      estimatedSchemaTaxUsd: 3.53,
    },
  ],
  languageUsage: [
    {
      language: 'typescript',
      invocations: 620,
      sharePct: 58.5,
      uniqueUsers: 19,
      errorCount: 12,
      errorRatePct: 1.9,
      attributedUsd: 14.2,
      avgDurationMs: 240,
    },
    {
      language: 'python',
      invocations: 440,
      sharePct: 41.5,
      uniqueUsers: 14,
      errorCount: 9,
      errorRatePct: 2.0,
      attributedUsd: 9.6,
      avgDurationMs: 310,
    },
  ],
  terminationReasons: [
    {
      terminationReason: 'completed',
      turnCount: 310,
      sharePct: 81.6,
      uniqueUsers: 22,
      avgGeneratorInvocations: 2.4,
      avgDurationMs: 4200,
      attributedUsd: 42.1,
    },
    {
      terminationReason: 'max_turns',
      turnCount: 45,
      sharePct: 11.8,
      uniqueUsers: 9,
      avgGeneratorInvocations: 12.0,
      avgDurationMs: 18500,
      attributedUsd: 16.4,
    },
  ],
  modelToolMatrix: [
    {
      modelId: 'gemini-2.5-pro',
      displayName: 'Gemini 2.5 Pro',
      toolCategory: 'filesystem',
      invocations: 480,
      errorCount: 5,
      errorRatePct: 1.0,
      avgDurationMs: 190,
      attributedUsd: 15.2,
    },
    {
      modelId: 'gemini-2.5-pro',
      displayName: 'Gemini 2.5 Pro',
      toolCategory: 'mcp',
      invocations: 260,
      errorCount: 22,
      errorRatePct: 8.5,
      avgDurationMs: 1120,
      attributedUsd: 11.8,
    },
  ],
};

describe('Adoption People deep-dive visualizations', () => {
  it('renders CohortRetentionCard with weekly/monthly toggle, MatrixHeatmap, DualAxisChart, and plain labels', () => {
    const req: Request<CohortRetentionResponse> = {
      data: SAMPLE_COHORTS,
      loading: false,
      error: null,
      reload: noop,
    };
    const html = renderToStaticMarkup(
      createElement(CohortRetentionCard, {
        request: req,
        granularity: 'week',
        onGranularity: noop,
      }),
    );
    expect(html).toContain('Cohort retention and stickiness');
    expect(html).toContain('Weekly');
    expect(html).toContain('Monthly');
    expect(html).toContain('Daily active');
    expect(html).toContain('Weekly active');
    expect(html).toContain('Monthly active');
    expect(html).toContain('Return stickiness');
    expect(html).toContain('data-viz="MatrixHeatmap"');
    expect(html).toContain('data-viz="DualAxisChart"');
    expect(html).toContain('78%');
    expect(html).not.toMatch(/\b(DAU|WAU|MAU)\b/);
  });

  it('renders interactive SeatPriceCard with breakeven slider, distribution, and savings delta', () => {
    const usage = {
      summary: { totalUsd: 779.5, requestCount: 1200, activeUsersCount: 40 },
      adoption: { activeUsersCount: 40, provisionedUsersCount: 50 },
      roi: {
        seatBenchmarkUsdPerUser: 30,
        equivalentSeatCostUsd: 1200,
        paygVsSeatsSavingsUsd: 420.5,
      },
    } as unknown as ExtendedTokenUsageAnalyticsResponse;
    const req: Request<CohortRetentionResponse> = {
      data: SAMPLE_COHORTS,
      loading: false,
      error: null,
      reload: noop,
    };
    const html = renderWithApp(
      createElement(SeatPriceCard, {
        data: usage,
        cohorts: req,
        seatPriceUsd: null,
        onSeatPriceChange: noop,
      }),
    );
    expect(html).toContain('seat-benchmark-slider');
    expect(html).toContain('seat-breakeven-chart');
    expect(html).toContain('data-viz="ColumnChart"');
    expect(html).toContain('Cheaper on pay-as-you-go');
    expect(html).toContain('Above seat price');
    expect(html).toContain('$0 - $15');
    expect(html).toContain('31 of 40 active people');
  });

  it('maps ScopeTableCard client-side sorts safely and filters rows by DepthCard spend band', () => {
    expect(toServerChildSort('adoption_desc')).toBe('spend_desc');
    expect(toServerChildSort('spend_per_active_desc')).toBe('spend_desc');
    expect(toServerChildSort('requests_desc')).toBe('requests_desc');

    const dormantRow = {
      scopeId: 'team-dormant',
      scopeType: 'team',
      scopeName: 'Dormant Squad',
      totalUsd: 0,
      requestCount: 0,
      activeUsersCount: 0,
      provisionedUsersCount: 10,
      avgSpendPerActiveUserUsd: 0,
    } as unknown as NonNullable<ExtendedTokenUsageAnalyticsResponse['byChildScope']>[number];
    const regularRow = {
      scopeId: 'team-regular',
      scopeType: 'team',
      scopeName: 'Core AI',
      totalUsd: 420,
      requestCount: 900,
      activeUsersCount: 10,
      provisionedUsersCount: 12,
      avgSpendPerActiveUserUsd: 42,
    } as unknown as NonNullable<ExtendedTokenUsageAnalyticsResponse['byChildScope']>[number];

    expect(classifyScopeRowDepth(dormantRow, true)).toBe('dormant');
    expect(classifyScopeRowDepth(regularRow, true)).toBe('regular');

    const dormantFilter: DepthFilter = { kind: 'group', group: 'dormant', label: 'Not active yet' };
    expect(matchesDepthFilter(dormantRow, true, dormantFilter)).toBe(true);
    expect(matchesDepthFilter(regularRow, true, dormantFilter)).toBe(false);

    const usage = {
      childScopeType: 'team',
      byChildScope: [dormantRow, regularRow],
      adoption: {
        spendDistribution: [
          { id: 'zero', label: '$0', minUsd: 0, maxUsd: 0, userCount: 10, sharePct: 45, isPeak: false },
          { id: '10_50', label: '$10-$50', minUsd: 10, maxUsd: 50, userCount: 12, sharePct: 55, isPeak: true },
        ],
      },
    } as unknown as ExtendedTokenUsageAnalyticsResponse;

    const depthHtml = renderWithApp(
      createElement(DepthCard, {
        data: usage,
        span: 12,
        depthFilter: dormantFilter,
        onSelectFilter: noop,
      }),
    );
    expect(depthHtml).toContain('Show all bands');

    const tableHtml = renderWithApp(
      createElement(ScopeTableCard, {
        data: usage,
        span: 12,
        depthFilter: dormantFilter,
        onClearDepthFilter: noop,
        table: {
          search: '',
          onSearch: noop,
          sort: 'adoption_desc',
          onSort: noop,
          page: 1,
          pageSize: 25,
          onPage: noop,
          onPageSize: noop,
        },
      }),
    );
    expect(tableHtml).toContain('Adoption %');
    expect(tableHtml).toContain('$/Active dev');
    expect(tableHtml).toContain('Dormant Squad');
    expect(tableHtml).not.toContain('Core AI');
  });
});

describe('Tools & Agents deep-dive diagnostics', () => {
  it('renders TelemetryCoverageCard with /setup guidance when coverage is partial and no OTLP jargon', () => {
    const html = renderWithApp(
      createElement(TelemetryCoverageCard, {
        coverage: SAMPLE_TOOL_DIAGNOSTICS.coverage,
      }),
      'finops_viewer',
    );
    expect(html).toContain('Client telemetry fleet coverage');
    expect(html).toContain('href="/setup"');
    expect(html).toContain('Gateway wire');
    expect(html).toContain('Editor telemetry');
    expect(html).toContain('60%');
    expect(html).not.toMatch(/\bOTLP\b/);
  });

  it('renders MCP Quadrant, Error Pareto, Retry Loops, Schema Bloat, Languages, Termination, and Model-Tool Matrix', () => {
    const quadHtml = renderToStaticMarkup(
      createElement(McpReliabilityQuadrantCard, { points: SAMPLE_TOOL_DIAGNOSTICS.mcpQuadrant }),
    );
    expect(quadHtml).toContain('MCP server reliability vs latency');
    expect(quadHtml).toContain('data-viz="QuadrantScatterChart"');
    expect(quadHtml).toContain('bottleneck zone');
    expect(quadHtml).not.toMatch(/\bP95\b/);

    const errHtml = renderToStaticMarkup(
      createElement(ToolErrorParetoCard, { rows: SAMPLE_TOOL_DIAGNOSTICS.toolErrorCodes }),
    );
    expect(errHtml).toContain('RATE_LIMITED');
    expect(errHtml).toContain('PERMISSION_DENIED');

    const retryHtml = renderToStaticMarkup(
      createElement(ToolRetryLoopsCard, {
        rows: SAMPLE_TOOL_DIAGNOSTICS.retryLoops,
        onInspectLoop: noop,
      }),
    );
    expect(retryHtml).toContain('Consecutive retry loops');
    expect(retryHtml).toContain('Alex Rivera');
    expect(retryHtml).toContain('Timeline');

    const bloatHtml = renderToStaticMarkup(
      createElement(SchemaBloatCard, {
        schemaBloat: SAMPLE_TOOL_DIAGNOSTICS.schemaBloat,
        mcpQuadrant: SAMPLE_TOOL_DIAGNOSTICS.mcpQuadrant,
      }),
    );
    expect(bloatHtml).toContain('Schema and result token footprint');
    expect(bloatHtml).toContain('legacy-jira-mcp');

    const langHtml = renderToStaticMarkup(
      createElement(ProgrammingLanguageCard, {
        rows: [...SAMPLE_TOOL_DIAGNOSTICS.languageUsage].reverse(),
      }),
    );
    expect(langHtml).toContain('TypeScript');
    expect(langHtml).toContain('Python');
    expect(langHtml).toContain('TypeScript</strong> leads detected code activity');
    expect(formatLanguageLabel('ts')).toBe('TypeScript');

    const termHtml = renderToStaticMarkup(
      createElement(TurnTerminationCard, { rows: SAMPLE_TOOL_DIAGNOSTICS.terminationReasons }),
    );
    expect(termHtml).toContain('Completed normally');
    expect(termHtml).toContain('Turn limit reached');
    expect(formatTerminationReasonLabel('user_canceled')).toBe('Canceled by developer');

    const matHtml = renderToStaticMarkup(
      createElement(ModelToolMatrixCard, { cells: SAMPLE_TOOL_DIAGNOSTICS.modelToolMatrix }),
    );
    expect(matHtml).toContain('Models by tool category');
    expect(matHtml).toContain('data-viz="MatrixHeatmap"');
    expect(matHtml).toContain('2</strong> tool categories');
  });

  it('renders ToolTableCard cleanly with server pagination and MCP/scope tab counts', () => {
    const toolData = {
      scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme' },
      topTools: [],
      mcpServers: [
        {
          mcpServer: 'github-mcp',
          toolCount: 4,
          topTools: ['get_pr'],
          invocations: 120,
          shareOfMcpPct: 100,
          errorRatePct: 1.2,
          p95DurationMs: 420,
          attributedUsd: 3.2,
          resultEstTokens: 48_000,
          uniqueUsers: 12,
        },
      ],
      byScope: [
        {
          scopeId: 'bu-1',
          scopeName: 'Platform',
          subtitle: null,
          topTool: 'get_pr',
          invocations: 120,
          mcpInvocations: 120,
          errorRatePct: 1.2,
          attributedUsd: 3.2,
          uniqueUsers: 12,
        },
      ],
      tablePagination: { page: 1, pageSize: 25, totalTools: 0, totalPages: 1 },
    } as unknown as ExtendedToolUsageAnalyticsResponse;

    const html = renderWithApp(
      createElement(ToolTableCard, {
        data: toolData,
        category: 'all',
        source: 'all',
        search: '',
        onFilter: noop,
        sort: 'invocations_desc',
        onSort: noop,
        page: 1,
        pageSize: 25,
        onPage: noop,
        onPageSize: noop,
      }),
    );
    expect(html).toContain('tools-all-figures-card');
    expect(html).toContain('MCP servers');
  });
});

describe('PeoplePage Risk Quadrant, Dormant ($0) filter, and Client Posture badges', () => {
  it('parses and queries the Dormant ($0) filter with exclusive server upper bound', () => {
    const filters = parsePeopleFilters({ spend: 'dormant' });
    expect(filters.dormant).toBe(true);
    expect(filters.spend).toBeNull();

    const query = toPeopleQuery(filters, { buId: 'bu-1' });
    expect(query.minSpendUsd).toBe(0);
    expect(query.maxSpendUsd).toBeGreaterThan(0);
    expect(query.maxSpendUsd).toBeLessThan(0.000001);
  });

  it('renders PeopleRiskQuadrantCard and inline client posture badges on PeopleTable', () => {
    const people = [
      {
        userId: 'u-1',
        email: 'maya@example.com',
        displayName: 'Maya Chen',
        orgId: 'org-1',
        buId: 'bu-1',
        buName: 'Platform',
        teamId: 'team-1',
        teamName: 'Core',
        role: 'developer',
        userStatus: 'active',
        status: 'alert',
        effectiveStatus: 'alert',
        monthlySpendUsd: 88,
        effectiveLimitUsd: 100,
        utilizationPct: 88,
        requestCount: 340,
        activeKeyCount: 1,
        policy: { monthlyUncapped: false, alertPct1: 70, downgradePct: 90, hardStopPct: 100 },
      },
      {
        userId: 'u-2',
        email: 'liam@example.com',
        displayName: 'Liam Park',
        orgId: 'org-1',
        buId: 'bu-1',
        buName: 'Platform',
        teamId: 'team-1',
        teamName: 'Core',
        role: 'developer',
        userStatus: 'active',
        status: 'healthy',
        effectiveStatus: 'healthy',
        monthlySpendUsd: 12,
        effectiveLimitUsd: 100,
        utilizationPct: 12,
        requestCount: 45,
        activeKeyCount: 0,
        policy: { monthlyUncapped: false, alertPct1: 70, downgradePct: 90, hardStopPct: 100 },
      },
    ] as unknown as DirectoryPerson[];

    const quadrantHtml = renderToStaticMarkup(
      createElement(PeopleRiskQuadrantCard, {
        people,
        onSelectPerson: noop,
      }),
    );
    expect(quadrantHtml).toContain('Spend vs cap utilization risk');
    expect(quadrantHtml).toContain('data-viz="QuadrantScatterChart"');
    expect(quadrantHtml).toContain('1</strong> of 2 capped people');

    const postureByUserId = new Map<string, ClientPosture>([
      ['u-1', 'device'],
      ['u-2', 'mtls'],
    ]);
    const tableHtml = renderToStaticMarkup(
      createElement(PeopleTable, {
        people,
        version: 1,
        capUsageByScopeId: new Map(),
        postureByUserId,
        sort: 'spend_desc',
        onSort: noop,
        actions: () => ({ items: [] }),
      }),
    );
    expect(tableHtml).toContain('Device proof');
    expect(tableHtml).toContain('mTLS');
    expect(tableHtml).not.toMatch(/\bDPoP\b/);
  });
});
