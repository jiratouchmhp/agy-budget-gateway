import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  getRoleCapabilities,
  type DeepDiveReliabilityResponse,
  type ModelCatalogEntry,
  type SpendByModelDaySeries,
  type UserRole,
} from '@agy/shared';
import { parseHealthWindow } from '../../../pages/SystemHealthPage';
import { SessionContext, type Session } from '../../../session';
import type { SelectedPeriod, SelectedScope } from '../../ui/ScopeBar';
import {
  ModelDeepDiveSection,
  buildCostSpeedPoints,
  buildModelLatencyItems,
  buildModelMigrationSeries,
} from '../../models/catalog/ModelDeepDiveSection';
import { ModelTopologyCard, buildModelTopologyRows } from '../../models/catalog/ModelTopologyCard';
import type { ModelUsage, UsageByModel } from '../../models/catalog/useModelCatalog';
import {
  ReliabilityBreakdownCard,
  isVertexFirstPartyProvider,
  sortModelReliabilityRows,
  sortSurfaceReliabilityRows,
} from '../ReliabilityBreakdownCard';
import {
  AvailabilityBudgetCard,
  GatewayLatencyStackCard,
  decomposeGatewayLatencyStack,
  errorBudgetTone,
  formatAvailabilityPct,
} from '../ReliabilityDeepDiveCards';

const noop = () => {};

function makeSession(role: UserRole = 'org_admin'): Session {
  const can = getRoleCapabilities(role);
  return {
    capabilities: {
      modelGardenMaasOnly: true,
      allowManagedVaultApiKeys: false,
      gcpProjectId: 'demo-gcp-project',
      billingCycleStartDay: 1,
      orgTimeZone: 'UTC',
    } as Session['capabilities'],
    whoAmI: {
      authenticated: true,
      role,
      email: `${role}@example.com`,
      displayName: role,
    } as unknown as Session['whoAmI'],
    health: null,
    authMethods: null,
    authMethod: null,
    localAuthEnabled: false,
    role,
    can,
    access: { role, canTestModels: true, modelGardenMaasOnly: true },
    userId: 'user-1',
    email: `${role}@example.com`,
    teamId: role === 'team_manager' ? 'team-alpha' : null,
    buId: role === 'bu_admin' ? 'bu-eng' : null,
    tree: {
      billingMonth: '2026-12',
      organizations: [
        {
          orgId: 'org-1',
          name: 'Acme Enterprise',
          policy: {
            alertPct1: 70,
            alertPct2: 85,
            downgradePct: 90,
            hardStopPct: 100,
            resetTimezone: 'UTC',
          },
          businessUnits: [
            {
              buId: 'bu-eng',
              name: 'Engineering',
              createdAt: '2026-01-01T00:00:00Z',
              policy: { downgradePct: 90, hardStopPct: 100 },
              teams: [
                {
                  teamId: 'team-alpha',
                  name: 'Platform',
                  active: true,
                  createdAt: '2026-01-01T00:00:00Z',
                },
              ],
            },
          ],
        },
      ],
    } as unknown as Session['tree'],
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

function makeModel(overrides: Partial<ModelCatalogEntry> = {}): ModelCatalogEntry {
  return {
    modelId: 'gemini-2.5-pro',
    displayName: 'Gemini 2.5 Pro',
    provider: 'google',
    tier: 'pro',
    enabled: true,
    inputUsdPer1m: 1.25,
    outputUsdPer1m: 10.0,
    cachedInputUsdPer1m: 0.31,
    thinkingOutputUsdPer1m: 10.0,
    longContextThreshold: 200_000,
    longContextMultiplier: 2,
    downgradeTargetModelId: 'gemini-2.5-flash',
    fallbackModelIds: ['claude-sonnet-4', 'gemini-2.5-flash'],
    lifecycleStatus: 'active',
    lastLiveTestStatus: 'passed',
    routeSyncStatus: 'synced',
    ...overrides,
  };
}

const SAMPLE_MODELS: ModelCatalogEntry[] = [
  makeModel({
    modelId: 'claude-opus-4',
    displayName: 'Claude Opus 4',
    provider: 'anthropic',
    tier: 'frontier',
    inputUsdPer1m: 15,
    outputUsdPer1m: 75,
    downgradeTargetModelId: 'claude-sonnet-4',
    fallbackModelIds: ['gemini-2.5-pro'],
  }),
  makeModel({
    modelId: 'gemini-2.5-pro',
    displayName: 'Gemini 2.5 Pro',
    provider: 'google',
    tier: 'pro',
    inputUsdPer1m: 1.25,
    outputUsdPer1m: 10,
    downgradeTargetModelId: 'gemini-2.5-flash',
    fallbackModelIds: ['claude-sonnet-4', 'gemini-2.5-flash'],
  }),
  makeModel({
    modelId: 'claude-sonnet-4',
    displayName: 'Claude Sonnet 4',
    provider: 'anthropic',
    tier: 'pro',
    inputUsdPer1m: 3,
    outputUsdPer1m: 15,
    downgradeTargetModelId: null,
    fallbackModelIds: [],
  }),
  makeModel({
    modelId: 'gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash',
    provider: 'google',
    tier: 'flash',
    inputUsdPer1m: 0.15,
    outputUsdPer1m: 0.6,
    downgradeTargetModelId: null,
    fallbackModelIds: [],
  }),
  makeModel({
    modelId: 'legacy-off-model',
    displayName: 'Legacy Off Model',
    provider: 'openai',
    tier: 'pro',
    enabled: false,
    downgradeTargetModelId: null,
    fallbackModelIds: [],
  }),
];

const SAMPLE_USAGE: UsageByModel = new Map<string, ModelUsage>([
  [
    'gemini-2.5-pro',
    {
      spendUsd: 420,
      requests: 1400,
      totalTokens: 120_000_000,
      effectiveUsdPer1mTokens: 3.5,
      spendPct: 50,
      requestPct: 40,
      cachePct: 45,
      costs: { input: 160, cached: 30, output: 180, thinking: 50 },
    },
  ],
  [
    'claude-sonnet-4',
    {
      spendUsd: 300,
      requests: 900,
      totalTokens: 40_000_000,
      effectiveUsdPer1mTokens: 7.5,
      spendPct: 35.7,
      requestPct: 25.7,
      cachePct: 22,
      costs: { input: 120, cached: 10, output: 150, thinking: 20 },
    },
  ],
  [
    'gemini-2.5-flash',
    {
      spendUsd: 120,
      requests: 1200,
      totalTokens: 300_000_000,
      effectiveUsdPer1mTokens: 0.4,
      spendPct: 14.3,
      requestPct: 34.3,
      cachePct: 60,
      costs: { input: 50, cached: 15, output: 55, thinking: 0 },
    },
  ],
]);

const SAMPLE_RELIABILITY: DeepDiveReliabilityResponse = {
  generatedAt: '2026-12-25T04:00:00Z',
  timezone: 'UTC',
  source: 'sql',
  range: '7d',
  month: null,
  sinceIso: '2026-12-18T00:00:00Z',
  untilIso: '2026-12-25T04:00:00Z',
  scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Enterprise' },
  sloTargetPct: 99.9,
  summary: {
    totalRequests: 3500,
    successCount: 3490,
    error4xxCount: 6,
    error5xxCount: 4,
    availabilityPct: 99.89,
    errorRatePct: 0.11,
    errorBudgetRemainingPct: 42.5,
    p50LatencyMs: 1250,
    p95LatencyMs: 3600,
    p99LatencyMs: 6400,
    p50TtftMs: 320,
    p95TtftMs: 880,
    avgBudgetCheckMs: 9,
    p95BudgetCheckMs: 18,
    avgModelArmorMs: 42,
    p95ModelArmorMs: 95,
  },
  sloDaily: [
    {
      date: '2026-12-21',
      totalRequests: 800,
      successCount: 800,
      clientErrorCount: 0,
      serverErrorCount: 0,
      availabilityPct: 100,
      errorRatePct: 0,
      p50LatencyMs: 1100,
      p95LatencyMs: 3100,
      p99LatencyMs: 5200,
      p50TtftMs: 280,
      p95TtftMs: 740,
      avgBudgetCheckMs: 8,
      avgModelArmorMs: 38,
    },
    {
      date: '2026-12-22',
      totalRequests: 950,
      successCount: 947,
      clientErrorCount: 1,
      serverErrorCount: 2,
      availabilityPct: 99.79,
      errorRatePct: 0.21,
      p50LatencyMs: 1320,
      p95LatencyMs: 3900,
      p99LatencyMs: 6800,
      p50TtftMs: 340,
      p95TtftMs: 920,
      avgBudgetCheckMs: 10,
      avgModelArmorMs: 44,
    },
    {
      date: '2026-12-23',
      totalRequests: 1000,
      successCount: 998,
      clientErrorCount: 2,
      serverErrorCount: 0,
      availabilityPct: 100,
      errorRatePct: 0,
      p50LatencyMs: 1200,
      p95LatencyMs: 3400,
      p99LatencyMs: 5900,
      p50TtftMs: 310,
      p95TtftMs: 810,
      avgBudgetCheckMs: 9,
      avgModelArmorMs: 40,
    },
    {
      date: '2026-12-24',
      totalRequests: 750,
      successCount: 745,
      clientErrorCount: 3,
      serverErrorCount: 2,
      availabilityPct: 99.73,
      errorRatePct: 0.27,
      p50LatencyMs: 1380,
      p95LatencyMs: 4100,
      p99LatencyMs: 7200,
      p50TtftMs: 360,
      p95TtftMs: 980,
      avgBudgetCheckMs: 11,
      avgModelArmorMs: 46,
    },
  ],
  byModel: [
    {
      modelId: 'gemini-2.5-pro',
      displayName: 'Gemini 2.5 Pro',
      provider: 'google',
      requestCount: 1400,
      successCount: 1399,
      error4xxCount: 1,
      error5xxCount: 0,
      availabilityPct: 100,
      errorRatePct: 0,
      p50LatencyMs: 1450,
      p95LatencyMs: 3800,
      p99LatencyMs: 5900,
      p50TtftMs: 350,
      p95TtftMs: 890,
      totalUsd: 420,
    },
    {
      modelId: 'claude-sonnet-4',
      displayName: 'Claude Sonnet 4',
      provider: 'anthropic',
      requestCount: 900,
      successCount: 892,
      error4xxCount: 4,
      error5xxCount: 4,
      availabilityPct: 99.56,
      errorRatePct: 0.44,
      p50LatencyMs: 1950,
      p95LatencyMs: 4900,
      p99LatencyMs: 11200,
      p50TtftMs: 510,
      p95TtftMs: 1250,
      totalUsd: 300,
    },
    {
      modelId: 'gemini-2.5-flash',
      displayName: 'Gemini 2.5 Flash',
      provider: 'google',
      requestCount: 1200,
      successCount: 1199,
      error4xxCount: 1,
      error5xxCount: 0,
      availabilityPct: 100,
      errorRatePct: 0,
      p50LatencyMs: 480,
      p95LatencyMs: 1150,
      p99LatencyMs: 1980,
      p50TtftMs: 140,
      p95TtftMs: 320,
      totalUsd: 120,
    },
  ],
  bySurface: [
    {
      clientSurface: 'antigravity_ide',
      requestCount: 2400,
      uniqueUsers: 48,
      availabilityPct: 99.92,
      errorRatePct: 0.08,
      p50LatencyMs: 1200,
      p95LatencyMs: 3500,
      p99LatencyMs: 6100,
      p50TtftMs: 310,
      p95TtftMs: 820,
      totalUsd: 620,
    },
    {
      clientSurface: 'gemini_cli',
      requestCount: 1100,
      uniqueUsers: 19,
      availabilityPct: 99.73,
      errorRatePct: 0.27,
      p50LatencyMs: 1420,
      p95LatencyMs: 4200,
      p99LatencyMs: 8900,
      p50TtftMs: 390,
      p95TtftMs: 1050,
      totalUsd: 220,
    },
  ],
};

const SAMPLE_SPEND_BY_MODEL_DAY: SpendByModelDaySeries = {
  days: ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24'],
  models: [
    {
      modelId: 'gemini-2.5-pro',
      displayName: 'Gemini 2.5 Pro',
      provider: 'google',
      totalUsd: 420,
      dailyUsd: [120, 110, 100, 90],
    },
    {
      modelId: 'claude-sonnet-4',
      displayName: 'Claude Sonnet 4',
      provider: 'anthropic',
      totalUsd: 300,
      dailyUsd: [50, 70, 85, 95],
    },
    {
      modelId: 'gemini-2.5-flash',
      displayName: 'Gemini 2.5 Flash',
      provider: 'google',
      totalUsd: 120,
      dailyUsd: [30, 30, 30, 30],
    },
  ],
};

const SAMPLE_SCOPE: SelectedScope = {
  scopeType: 'org',
  scopeId: 'org-1',
  label: 'Acme Enterprise',
  isDefault: true,
};

const SAMPLE_PERIOD: SelectedPeriod = {
  range: '7d',
  month: null,
  from: null,
  to: null,
  isCustomRange: false,
  label: 'Last 7 days',
};

describe('ModelsPage deep-dive analytics & routing topology', () => {
  it('builds horizontal latency items for both total latency and first-response metrics', () => {
    const totalItems = buildModelLatencyItems(SAMPLE_RELIABILITY.byModel, 'total');
    expect(totalItems.map((i) => i.id)).toEqual([
      'claude-sonnet-4',
      'gemini-2.5-pro',
      'gemini-2.5-flash',
    ]);
    expect(totalItems[0].p99).toBe(11200);

    const ttftItems = buildModelLatencyItems(SAMPLE_RELIABILITY.byModel, 'ttft');
    expect(ttftItems.map((i) => i.id)).toEqual([
      'claude-sonnet-4',
      'gemini-2.5-pro',
      'gemini-2.5-flash',
    ]);
    expect(ttftItems[0].p50).toBe(510);
    expect(ttftItems[0].p95).toBe(1250);
    expect(ttftItems[0].p99).toBeNull();
  });

  it('builds cost-vs-speed frontier scatter points with effective $/1M tokens and catalog fallback', () => {
    const points = buildCostSpeedPoints(SAMPLE_RELIABILITY.byModel, SAMPLE_MODELS, SAMPLE_USAGE);
    expect(points).toHaveLength(3);
    const pro = points.find((p) => p.id === 'gemini-2.5-pro');
    expect(pro?.x).toBe(3800);
    expect(pro?.y).toBe(3.5);
    expect(pro?.size).toBe(1400);

    // Without usage token counts, falls back cleanly to catalog blended rate
    const fallbackPoints = buildCostSpeedPoints(SAMPLE_RELIABILITY.byModel, SAMPLE_MODELS, null);
    const flash = fallbackPoints.find((p) => p.id === 'gemini-2.5-flash');
    expect(flash?.y).toBeCloseTo(0.15 * 0.75 + 0.6 * 0.25, 4);
  });

  it('aggregates model spend migration series and detects share shifts', () => {
    const migration = buildModelMigrationSeries(SAMPLE_SPEND_BY_MODEL_DAY);
    expect(migration.labels).toHaveLength(4);
    expect(migration.series).toHaveLength(3);
    expect(migration.topModelName).toBe('Gemini 2.5 Pro');
    expect(migration.biggestShift).not.toBeNull();
    expect(migration.biggestShift?.name).toBe('Claude Sonnet 4');
    expect(migration.biggestShift!.toPct).toBeGreaterThan(migration.biggestShift!.fromPct);
  });

  it('maps active frontier/pro models to downgrade targets with cost savings and failover chains', () => {
    const rows = buildModelTopologyRows(SAMPLE_MODELS, SAMPLE_USAGE);
    // Excludes disabled legacy model and unrouted flash model
    expect(rows.map((r) => r.model.modelId)).toEqual([
      'claude-opus-4',
      'gemini-2.5-pro',
      'claude-sonnet-4',
    ]);
    const proRow = rows.find((r) => r.model.modelId === 'gemini-2.5-pro')!;
    expect(proRow.downgrade?.modelId).toBe('gemini-2.5-flash');
    expect(proRow.downgrade?.savingsPct).toBe(94);
    expect(proRow.fallbacks.map((f) => f.modelId)).toEqual(['claude-sonnet-4', 'gemini-2.5-flash']);

    const uncovered = rows.find((r) => r.model.modelId === 'claude-sonnet-4')!;
    expect(uncovered.downgrade).toBeNull();
    expect(uncovered.fallbacks).toHaveLength(0);
  });

  it('renders ModelDeepDiveSection and ModelTopologyCard cleanly with all pure-SVG charts and respects RBAC', () => {
    const names = new Map(SAMPLE_MODELS.map((m) => [m.modelId, m.displayName]));
    const adminHtml = renderToStaticMarkup(
      createElement(
        SessionContext.Provider,
        { value: makeSession('org_admin') },
        createElement(ModelDeepDiveSection, {
          models: SAMPLE_MODELS,
          usage: SAMPLE_USAGE,
          modelNames: names,
          scope: SAMPLE_SCOPE,
          period: SAMPLE_PERIOD,
          onOpenModel: vi.fn(),
          initialReliability: SAMPLE_RELIABILITY,
          initialSpendByModelDay: SAMPLE_SPEND_BY_MODEL_DAY,
        }),
      ),
    );
    expect(adminHtml).toContain('data-testid="model-latency-comparison-card"');
    expect(adminHtml).toContain('data-viz="PercentileBandChart"');
    expect(adminHtml).toContain('Total latency');
    expect(adminHtml).toContain('First response');
    expect(adminHtml).toContain('data-testid="model-cost-speed-frontier-card"');
    expect(adminHtml).toContain('data-viz="QuadrantScatterChart"');
    expect(adminHtml).toContain('data-testid="model-spend-migration-card"');
    expect(adminHtml).toContain('data-viz="StackedAreaChart"');
    expect(adminHtml).toContain('% share');
    expect(adminHtml).toContain('data-testid="model-topology-card"');
    expect(adminHtml).toContain('At 90% cap');
    expect(adminHtml).toContain('−94% cost');
    expect(adminHtml).toContain('data-testid="topology-target-gemini-2.5-flash"');

    // Developer role must never mount org analytics cards (preventing 403 storms)
    const devHtml = renderToStaticMarkup(
      createElement(
        SessionContext.Provider,
        { value: makeSession('developer') },
        createElement(ModelDeepDiveSection, {
          models: SAMPLE_MODELS,
          usage: SAMPLE_USAGE,
          modelNames: names,
          scope: null,
          period: SAMPLE_PERIOD,
          onOpenModel: vi.fn(),
        }),
      ),
    );
    expect(devHtml).not.toContain('data-testid="model-latency-comparison-card"');
    expect(devHtml).not.toContain('data-testid="model-spend-migration-card"');
    expect(devHtml).toContain('data-testid="model-topology-card"');

    // Standalone topology card renders cleanly for empty models
    const emptyTopology = renderToStaticMarkup(
      createElement(ModelTopologyCard, {
        models: [],
        usage: null,
        onOpenModel: noop,
      }),
    );
    expect(emptyTopology).toContain('No active routing paths');
  });
});

describe('SystemHealthPage reliability deep-dive cards & breakdown table', () => {
  it('parses availability time windows safely', () => {
    expect(parseHealthWindow(undefined)).toBe('1d');
    expect(parseHealthWindow('7d')).toBe('7d');
    expect(parseHealthWindow('30d')).toBe('30d');
    expect(parseHealthWindow('90d')).toBe('1d');
  });

  it('decomposes daily gateway latency into non-negative stack layers and percentile bands', () => {
    const result = decomposeGatewayLatencyStack(SAMPLE_RELIABILITY.sloDaily);
    expect(result.hasStackData).toBe(true);
    expect(result.hasPercentileData).toBe(true);
    expect(result.stackSeries.map((s) => s.id)).toEqual([
      'budget_check',
      'model_armor',
      'first_response',
      'upstream',
    ]);
    // Sum of all 4 stack layers on day 0 equals day 0 typical latency (1100 ms)
    const day0Sum = result.stackSeries.reduce((sum, s) => sum + s.values[0], 0);
    expect(day0Sum).toBe(1100);
    expect(result.percentilePoints[1]).toMatchObject({
      p50: 1320,
      p95: 3900,
      p99: 6800,
    });
  });

  it('formats availability and classifies error budget tones accurately', () => {
    expect(formatAvailabilityPct(100)).toBe('100%');
    expect(formatAvailabilityPct(99.89)).toBe('99.89%');
    expect(formatAvailabilityPct(97.4)).toBe('97.4%');
    expect(errorBudgetTone(80)).toBe('good');
    expect(errorBudgetTone(35)).toBe('warn');
    expect(errorBudgetTone(10)).toBe('bad');
  });

  it('renders AvailabilityBudgetCard and GatewayLatencyStackCard with target, uptime strip, and stack charts', () => {
    const availHtml = renderToStaticMarkup(
      createElement(AvailabilityBudgetCard, {
        reliability: SAMPLE_RELIABILITY,
        loading: false,
        error: null,
        onRetry: noop,
        windowLabel: 'last 7 days',
        where: ' (business unit)',
      }),
    );
    expect(availHtml).toContain('Availability &amp; error budget (business unit)');
    expect(availHtml).toContain('data-testid="health-error-budget-badge"');
    expect(availHtml).toContain('42.5% remaining');
    expect(availHtml).toContain('data-viz="TrendChart"');
    expect(availHtml).toContain('data-testid="health-uptime-strip"');
    expect(availHtml).toContain('2 of 4 active days met target');

    const stackHtml = renderToStaticMarkup(
      createElement(GatewayLatencyStackCard, {
        reliability: SAMPLE_RELIABILITY,
        loading: false,
        error: null,
        onRetry: noop,
        windowLabel: 'last 7 days',
        where: '',
      }),
    );
    expect(stackHtml).toContain('data-testid="health-latency-stack-card"');
    expect(stackHtml).toContain('data-viz="StackedAreaChart"');
    expect(stackHtml).toContain('Latency stack');
    expect(stackHtml).toContain('Response spread');
    expect(stackHtml).toContain('Budget check');
    expect(stackHtml).toContain('Prompt protection');
    expect(stackHtml).toContain('First response');
    expect(stackHtml).toContain('Upstream generation');
  });

  it('isolates Google Vertex vs partner outages and sorts per-model & per-surface breakdown rows', () => {
    expect(isVertexFirstPartyProvider('google')).toBe(true);
    expect(isVertexFirstPartyProvider('anthropic')).toBe(false);

    const byErr = sortModelReliabilityRows(SAMPLE_RELIABILITY.byModel, 'errors', 'desc');
    expect(byErr[0].modelId).toBe('claude-sonnet-4');

    const byP99Asc = sortModelReliabilityRows(SAMPLE_RELIABILITY.byModel, 'p99', 'asc');
    expect(byP99Asc[0].modelId).toBe('gemini-2.5-flash');

    const surfacesByErr = sortSurfaceReliabilityRows(SAMPLE_RELIABILITY.bySurface, 'errors', 'desc');
    expect(surfacesByErr[0].clientSurface).toBe('gemini_cli');

    const breakdownHtml = renderToStaticMarkup(
      createElement(ReliabilityBreakdownCard, {
        reliability: SAMPLE_RELIABILITY,
        loading: false,
        error: null,
        onRetry: noop,
        windowLabel: 'last 7 days',
        where: '',
      }),
    );
    expect(breakdownHtml).toContain('data-testid="health-reliability-breakdown-card"');
    expect(breakdownHtml).toContain('data-testid="health-reliability-origin-filter"');
    expect(breakdownHtml).toContain('Google Vertex');
    expect(breakdownHtml).toContain('Partner');
    expect(breakdownHtml).toContain('Claude Sonnet 4');
    expect(breakdownHtml).toContain('4 server');
    expect(breakdownHtml).toContain('Slowest 1%');
    expect(breakdownHtml).toContain('By client app');
  });
});

describe('Track 2 typography, copy, color, and hygiene guardrails', () => {
  const OWNED_FILES = [
    'apps/web/src/pages/ModelsPage.tsx',
    'apps/web/src/components/models/ModelCatalog.tsx',
    'apps/web/src/components/models/catalog/useModelCatalog.ts',
    'apps/web/src/components/models/catalog/CatalogCharts.tsx',
    'apps/web/src/components/models/catalog/ModelTopologyCard.tsx',
    'apps/web/src/components/models/catalog/ModelDeepDiveSection.tsx',
    'apps/web/src/pages/SystemHealthPage.tsx',
    'apps/web/src/components/health/ReliabilityDeepDiveCards.tsx',
    'apps/web/src/components/health/ReliabilityBreakdownCard.tsx',
  ];

  it('uses only Preline typography tokens, zero raw hex colors, zero PlotReveal, and plain-language labels', () => {
    const repoRoot = resolve(__dirname, '../../../../../..');
    for (const rel of OWNED_FILES) {
      const src = readFileSync(resolve(repoRoot, rel), 'utf8');
      expect(src, `${rel} must not contain PlotReveal`).not.toContain('PlotReveal');
      expect(src, `${rel} must not use raw text-xs/sm/base/lg/xl classes`).not.toMatch(
        /(?<![\w-])text-(xs|sm|base|lg|xl|[2-9]xl|\[\d+px\])(?![\w-])/,
      );
      expect(src, `${rel} must not use CSS uppercase`).not.toMatch(/\buppercase\b/);
      expect(src, `${rel} must not hardcode raw hex colors`).not.toMatch(
        /['"`]#[0-9a-fA-F]{3,8}['"`]/,
      );
      // Verify no banned acronyms appear as standalone visible JSX text
      expect(src, `${rel} must not render banned jargon acronyms in JSX text`).not.toMatch(
        />\s*(?:[^<]*\b(?:EOM|MTD|P50|P95|P99|SLO|TTFT|DAU|WAU|MAU|MTTT)\b[^<]*)\s*</,
      );
    }
  });
});
