import { createElement } from 'react';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { FinOpsAnomaly, FinOpsEfficiencyResponse, WhatIfBaseline } from '@agy/shared';
import type { EnrichedCommitmentPool } from '../../../api/client';
import { RouterProvider } from '../../../router';
import { SessionContext, type Session } from '../../../session';
import { setActiveDisplayCurrency } from '../../../utils/format';
import { AnomalySpendTimelineCard } from '../AnomalySpendTimelineCard';
import { CommitmentBreakevenPanel } from '../CommitmentBreakevenPanel';
import { EfficiencyTrendCard } from '../EfficiencyTrendCard';
import { RecommendationCards, visibleRecommendations } from '../RecommendationCards';
import { SavingsOpportunitiesView } from '../SavingsOpportunitiesView';
import { SavingsPlannerView } from '../SavingsPlannerView';
import { ScenarioCompareCard } from '../ScenarioCompareCard';
import { SensitivityMatrixCard } from '../SensitivityMatrixCard';
import {
  CACHE_GRID_STEPS,
  SHIFT_GRID_STEPS,
  anomalyDateKey,
  buildPresetScenarios,
  buildSensitivityMatrix,
  buildSpendTimelineData,
  computeCommitmentBreakeven,
  computePearsonCorrelation,
  firstPlan,
  monthShape,
} from '../plan';

afterEach(() => {
  setActiveDisplayCurrency('USD', 1);
});

const SAMPLE_BASELINE: WhatIfBaseline = {
  periodDays: 30,
  monthlyMultiplier: 1,
  currentMonthlyRunRateUsd: 4200,
  currentCacheHitRatePct: 35,
  currentThinkingCostUsd: 900,
  currentFrontierUsd: 3200,
  activeUsersCount: 20,
  activeUserMonthlySpendsUsd: [520, 410, 340, 290, 240, 210, 180, 160, 150, 140],
  models: [
    {
      modelId: 'gemini-2.5-pro',
      displayName: 'Gemini 2.5 Pro',
      tier: 'frontier',
      requestCount: 4000,
      uncachedInputTokens: 200_000_000,
      cachedInputTokens: 100_000_000,
      outputTokens: 60_000_000,
      thinkingTokens: 40_000_000,
      inputCostUsd: 500,
      cachedInputCostUsd: 30,
      outputCostUsd: 900,
      thinkingCostUsd: 600,
      totalUsd: 3200,
      inputUsdPer1m: 2.5,
      cachedInputUsdPer1m: 0.3,
      outputUsdPer1m: 15,
      thinkingOutputUsdPer1m: 15,
    },
    {
      modelId: 'gemini-2.5-flash',
      displayName: 'Gemini 2.5 Flash',
      tier: 'flash',
      requestCount: 6000,
      uncachedInputTokens: 180_000_000,
      cachedInputTokens: 120_000_000,
      outputTokens: 80_000_000,
      thinkingTokens: 10_000_000,
      inputCostUsd: 54,
      cachedInputCostUsd: 3.6,
      outputCostUsd: 200,
      thinkingCostUsd: 25,
      totalUsd: 1000,
      inputUsdPer1m: 0.3,
      cachedInputUsdPer1m: 0.03,
      outputUsdPer1m: 2.5,
      thinkingOutputUsdPer1m: 2.5,
    },
  ],
  targetEconomyModels: [
    {
      modelId: 'gemini-2.5-flash',
      displayName: 'Gemini 2.5 Flash',
      inputUsdPer1m: 0.3,
      cachedInputUsdPer1m: 0.03,
      outputUsdPer1m: 2.5,
      thinkingOutputUsdPer1m: 2.5,
    },
  ],
};

const SAMPLE_EFFICIENCY: FinOpsEfficiencyResponse = {
  generatedAt: '2026-12-20T00:00:00Z',
  timezone: 'UTC',
  source: 'sql',
  range: '30d',
  month: null,
  scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Corp' },
  thresholds: {
    cacheTargetPct: 70,
    runawayHourlyUsdThreshold: 25,
    runawayHourlyReqThreshold: 200,
  },
  kpis: {
    blendedUsdPer1mTokens: 4.2,
    previousBlendedUsdPer1mTokens: 4.8,
    thinkingTaxUsd: 900,
    thinkingCostSharePct: 28,
    thinkingToOutputRatio: 0.7,
    cacheHitRatePct: 35,
    missedCacheOpportunityUsd: 420,
    longContextCliffRequests: 120,
    longContextCliffUsd: 310,
    contextBloat100kRequests: 240,
    frictionEventsCount: 4,
    frictionBreakdown: {
      modelArmor400: 0,
      policy403: 0,
      budget429: 2,
      disconnect499: 1,
      upstream5xx: 1,
    },
  },
  modelEfficiency: [],
  effortBreakdown: [],
  unitEconomicsDaily: [
    {
      date: '2026-12-10',
      usdPer1mTokens: 5.1,
      cacheHitRatePct: 22,
      thinkingCostSharePct: 36,
      usdPerActiveDev: 18,
      usdPerRequest: 0.12,
      activeUsers: 12,
      totalUsd: 120,
      totalTokens: 23_500_000,
      requests: 1000,
    },
    {
      date: '2026-12-11',
      usdPer1mTokens: 4.4,
      cacheHitRatePct: 35,
      thinkingCostSharePct: 30,
      usdPerActiveDev: 16,
      usdPerRequest: 0.11,
      activeUsers: 13,
      totalUsd: 130,
      totalTokens: 29_500_000,
      requests: 1180,
    },
    {
      date: '2026-12-12',
      usdPer1mTokens: 3.6,
      cacheHitRatePct: 52,
      thinkingCostSharePct: 22,
      usdPerActiveDev: 14,
      usdPerRequest: 0.09,
      activeUsers: 14,
      totalUsd: 115,
      totalTokens: 31_900_000,
      requests: 1270,
    },
    {
      date: '2026-12-13',
      usdPer1mTokens: 2.9,
      cacheHitRatePct: 68,
      thinkingCostSharePct: 16,
      usdPerActiveDev: 28,
      usdPerRequest: 0.21,
      activeUsers: 15,
      totalUsd: 385,
      totalTokens: 132_000_000,
      requests: 1830,
    },
  ],
  concentration: {
    activeUsersCount: 20,
    top10PctUserCount: 2,
    top10PctSpendShare: 38,
    top20PctUserCount: 4,
    top20PctSpendShare: 56,
    giniCoefficient: 0.42,
    medianUserSpendUsd: 150,
    p90UserSpendUsd: 380,
    outlierThresholdUsd: 450,
    outlierUsersCount: 1,
    paretoCurve: [],
  },
  runawayBursts: [
    {
      userId: 'u-1',
      userEmail: 'alex@example.com',
      displayName: 'Alex Rivera',
      buId: 'bu-1',
      buName: 'Engineering',
      teamId: 'team-1',
      teamName: 'Core Platform',
      hourIso: '2026-12-12T15:00:00Z',
      requestCount: 260,
      spendUsd: 48.5,
      avgInputTokens: 64000,
      errorCount: 2,
      topModel: 'Gemini 2.5 Pro',
      triggerReasons: ['hourly_spend', 'hourly_requests'],
      sampleTraceId: 'trace-burst-9001',
    },
  ],
  varianceAttribution: {
    currentPeriodUsd: 4200,
    previousPeriodUsd: 3900,
    totalDeltaUsd: 300,
    totalDeltaPct: 7.7,
    topScopeDrivers: [],
    topModelDrivers: [],
    topOutlierUsers: [],
  },
  recommendations: [],
  whatIfBaseline: SAMPLE_BASELINE,
};

const SAMPLE_ANOMALIES: FinOpsAnomaly[] = [
  {
    anomalyId: 'anom-1',
    scopeType: 'org',
    scopeId: 'org-1',
    scopeName: 'Acme Corp',
    anomalyType: 'daily_spike',
    severity: 'critical',
    observedUsd: 385,
    baselineUsd: 122,
    zScore: 4.1,
    status: 'open',
    detailJson: JSON.stringify({ date: '2026-12-13' }),
    detectedAt: '2026-12-14T00:05:00Z',
    updatedBy: null,
    updatedAt: '2026-12-14T00:05:00Z',
  },
  {
    anomalyId: 'anom-fp',
    scopeType: 'org',
    scopeId: 'org-1',
    scopeName: 'Acme Corp',
    anomalyType: 'daily_spike',
    severity: 'warning',
    observedUsd: 130,
    baselineUsd: 120,
    zScore: 2.1,
    status: 'false_positive',
    detailJson: JSON.stringify({ date: '2026-12-11' }),
    detectedAt: '2026-12-12T00:05:00Z',
    updatedBy: 'admin@example.com',
    updatedAt: '2026-12-12T01:00:00Z',
  },
];

const SAMPLE_COMMITMENTS: EnrichedCommitmentPool[] = [
  {
    commitmentId: 'cud-1',
    name: 'Vertex AI 1Y CUD',
    provider: 'google',
    modelFamily: 'gemini',
    commitmentType: 'gcp_cud',
    monthlyCommitmentUsd: 3000,
    discountPct: 30,
    effectiveFrom: '2026-01-01',
    effectiveTo: '2026-12-31',
    status: 'active',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    realizedSpendUsd: 2600,
    utilizationPct: 86.7,
    burnRatioPct: 86.7,
    idleWasteUsd: 400,
    overageUsd: 0,
    estimatedDiscountSavingsUsd: 780,
    matchedModelIds: ['gemini-2.5-pro', 'gemini-2.5-flash'],
  },
];

function withRouterAndSession(
  node: React.ReactElement,
  role: Session['role'] = 'org_admin',
  accessOverrides: Partial<Session['access']> = {},
): string {
  const fakeSession = {
    role,
    access: {
      role,
      canTestModels: true,
      allowPhase1StaticKeys: false,
      activePhase1KeyCount: 0,
      ...accessOverrides,
    },
    tree: null,
    can: {
      canEditMemberCaps: role === 'org_admin' || role === 'bu_admin' || role === 'team_manager',
      canViewFinopsAndToolAudit: true,
      canManageDevicesAndKeys: role === 'org_admin' || role === 'bu_admin',
    },
  } as unknown as Session;
  const hadWindow = 'window' in globalThis;
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { pathname: '/savings/plan', search: '', hash: '' },
    history: { replaceState: () => {}, pushState: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    scrollTo: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  };
  try {
    return renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(SessionContext.Provider, { value: fakeSession }, node),
      ),
    );
  } finally {
    if (hadWindow) (globalThis as { window?: unknown }).window = prevWindow;
    else delete (globalThis as { window?: unknown }).window;
  }
}

describe('Stage 2C: EfficiencyTrendCard dual-axis correlation', () => {
  it('computes Pearson r accurately for inverse cache-cost and positive reasoning-cost links', () => {
    const cacheVsRate = computePearsonCorrelation([22, 35, 52, 68], [5.1, 4.4, 3.6, 2.9]);
    expect(cacheVsRate).not.toBeNull();
    expect(cacheVsRate!.r).toBeLessThan(-0.95);

    const reasoningVsRate = computePearsonCorrelation([36, 30, 22, 16], [5.1, 4.4, 3.6, 2.9]);
    expect(reasoningVsRate).not.toBeNull();
    expect(reasoningVsRate!.r).toBeGreaterThan(0.95);

    expect(computePearsonCorrelation([50, 50, 50], [2, 3, 4])).toBeNull();
    expect(computePearsonCorrelation([10, 20], [5, 4])).toBeNull();
  });

  it('renders Single metric | Correlate toggle alongside all four KPI tabs', () => {
    const html = renderToStaticMarkup(createElement(EfficiencyTrendCard, { efficiency: SAMPLE_EFFICIENCY }));
    expect(html).toContain('data-testid="unit-economics-trend"');
    expect(html).toContain('data-testid="efficiency-mode-single"');
    expect(html).toContain('data-testid="efficiency-mode-correlate"');
    expect(html).toContain('Single metric');
    expect(html).toContain('Correlate');
    expect(html).toContain('Per 1M tokens');
    expect(html).toContain('Cache hit rate');
    expect(html).toContain('Reasoning share');
    expect(html).toContain('Cost per user / day');
  });
});

describe('Stage 2C: Anomaly-Annotated Spend Timeline', () => {
  it('maps anomalies and bursts onto daily spend dates, excluding false positives', () => {
    expect(anomalyDateKey(SAMPLE_ANOMALIES[0], 'UTC')).toBe('2026-12-13');
    const timeline = buildSpendTimelineData(
      SAMPLE_EFFICIENCY.unitEconomicsDaily,
      SAMPLE_ANOMALIES,
      SAMPLE_EFFICIENCY.runawayBursts,
      'UTC',
    );
    expect(timeline.spendValues).toEqual([120, 130, 115, 385]);
    expect(timeline.rollingBaseline[0]).toBeNull();
    expect(timeline.rollingBaseline[3]).toBeCloseTo((120 + 130 + 115) / 3, 2);
    expect(timeline.spikeDays).toHaveLength(2);
    expect(timeline.spikeDays[0].date).toBe('2026-12-12');
    expect(timeline.spikeDays[0].severity).toBe('burst');
    expect(timeline.spikeDays[0].sampleTraceId).toBe('trace-burst-9001');
    expect(timeline.spikeDays[1].date).toBe('2026-12-13');
    expect(timeline.spikeDays[1].severity).toBe('critical');
    expect(timeline.spikeDays[1].primaryAnomaly?.anomalyId).toBe('anom-1');
  });

  it('renders TrendChart timeline, spike chips, and direct trace inspection trigger', () => {
    const html = renderToStaticMarkup(
      createElement(AnomalySpendTimelineCard, {
        efficiency: SAMPLE_EFFICIENCY,
        anomalies: SAMPLE_ANOMALIES,
      }),
    );
    expect(html).toContain('data-testid="savings-anomaly-timeline"');
    expect(html).toContain('data-viz="TrendChart"');
    expect(html).toContain('timeline-spike-chip-2026-12-13');
    expect(html).toContain('timeline-spike-chip-2026-12-12');
    expect(html).toContain('timeline-spike-trace-2026-12-12');
    expect(html).toContain('View trace');
  });
});

describe('Stage 2C: Planner Scenario Compare, 2D Sensitivity Matrix & Commitment Breakeven', () => {
  it('evaluates 5x5 sensitivity matrix over real simulateWhatIfScenario cleanly', () => {
    const plan = firstPlan(SAMPLE_BASELINE);
    const matrix = buildSensitivityMatrix(SAMPLE_BASELINE, plan);
    expect(matrix.cells).toHaveLength(SHIFT_GRID_STEPS.length * CACHE_GRID_STEPS.length);
    expect(matrix.cells).toHaveLength(25);
    expect(matrix.best).not.toBeNull();
    expect(matrix.maxSavingsUsd).toBeGreaterThan(0);

    const zeroCell = matrix.cells.find((c) => c.shiftPct === 0 && c.cachePct === 20)!;
    const highCell = matrix.cells.find((c) => c.shiftPct === 75 && c.cachePct === 90)!;
    expect(highCell.result.monthlySavingsUsd).toBeGreaterThan(zeroCell.result.monthlySavingsUsd);

    const html = renderToStaticMarkup(
      createElement(SensitivityMatrixCard, {
        baseline: SAMPLE_BASELINE,
        plan,
        onPickCombo: () => {},
      }),
    );
    expect(html).toContain('data-testid="savings-sensitivity-matrix"');
    expect(html).toContain('data-viz="MatrixHeatmap"');
    expect(html).not.toMatch(/NaN|Infinity/);
  });

  it('builds and renders 3 side-by-side preset scenarios with comparison table and multi-line TrendChart', () => {
    const plan = firstPlan(SAMPLE_BASELINE);
    const scenarios = buildPresetScenarios(SAMPLE_BASELINE, plan.targetModelId, plan.capUsd);
    expect(scenarios.map((s) => s.slot)).toEqual(['A', 'B', 'C']);

    const shape = monthShape(SAMPLE_EFFICIENCY.unitEconomicsDaily, '2026-12-20');
    const html = renderToStaticMarkup(
      createElement(ScenarioCompareCard, {
        baseline: SAMPLE_BASELINE,
        currentPlan: plan,
        days: shape.days,
        share: shape.share,
        scenarios,
        onSaveSlot: () => {},
        onRenameSlot: () => {},
        onLoadScenario: () => {},
        onRemoveSlot: () => {},
        onComparePresets: () => {},
      }),
    );
    expect(html).toContain('data-testid="savings-scenario-compare"');
    expect(html).toContain('data-testid="scenario-compare-table"');
    expect(html).toContain('data-testid="scenario-compare-chart"');
    expect(html).toContain('Conservative');
    expect(html).toContain('Balanced');
    expect(html).toContain('Aggressive');
    expect(html).not.toMatch(/NaN|Infinity/);
  });

  it('computes CUD/GSU breakeven utilization, net savings, and hides cleanly when empty', () => {
    // 30% discount on $3,000 commit -> breakeven utilization = 70% ($2,100 floor)
    const optimal = computeCommitmentBreakeven(SAMPLE_COMMITMENTS, 4200, 3200, 'org');
    expect(optimal).not.toBeNull();
    expect(optimal!.breakevenUtilizationPct).toBe(70);
    expect(optimal!.breakevenSpendUsd).toBeCloseTo(2100, 2);
    expect(optimal!.status).toBe('optimal');
    expect(optimal!.simulatedNetSavingsUsd).toBeCloseTo(900, 2);

    // Simulated run-rate drops to $1,800 (< $2,100 breakeven floor) -> below_breakeven (-$300 net)
    const below = computeCommitmentBreakeven(SAMPLE_COMMITMENTS, 4200, 1800, 'org');
    expect(below!.status).toBe('below_breakeven');
    expect(below!.simulatedNetSavingsUsd).toBeCloseTo(-300, 2);

    // Empty commitments -> null & panel renders nothing
    expect(computeCommitmentBreakeven([], 4200, 3000, 'org')).toBeNull();
    const emptyHtml = withRouterAndSession(
      createElement(CommitmentBreakevenPanel, {
        commitments: [],
        baselineMonthlyUsd: 4200,
        simulatedMonthlyUsd: 3000,
        scopeType: 'org',
      }),
    );
    expect(emptyHtml).toBe('');

    const panelHtml = withRouterAndSession(
      createElement(CommitmentBreakevenPanel, {
        commitments: SAMPLE_COMMITMENTS,
        baselineMonthlyUsd: 4200,
        simulatedMonthlyUsd: 1800,
        scopeType: 'org',
      }),
    );
    expect(panelHtml).toContain('data-testid="savings-commitment-breakeven"');
    expect(panelHtml).toContain('70%');
    expect(panelHtml).toContain('Vertex AI 1Y CUD');

    // End-to-end SavingsPlannerView keeps all 4 levers, presets, waterfall, split bar, plus Stage 2C additions
    const fullPlannerHtml = withRouterAndSession(
      createElement(SavingsPlannerView, {
        efficiency: SAMPLE_EFFICIENCY,
        commitments: {
          data: {
            generatedAt: '2026-12-20T00:00:00Z',
            billingMonth: '2026-12',
            summary: {
              activePoolsCount: 1,
              totalMonthlyCommitmentUsd: 3000,
              totalRealizedSpendUsd: 2600,
              totalIdleWasteUsd: 400,
              totalEstimatedDiscountSavingsUsd: 780,
              overallUtilizationPct: 86.7,
            },
            commitments: SAMPLE_COMMITMENTS,
            total: 1,
          },
          loading: false,
          error: null,
          reload: () => {},
        },
        onPolicyApplied: () => {},
      }),
    );
    expect(fullPlannerHtml).toContain('plan-frontier-shift');
    expect(fullPlannerHtml).toContain('plan-cache-target');
    expect(fullPlannerHtml).toContain('plan-thinking-cut');
    // The control simulates and applies `monthlyUsdLimit`, so its label must say monthly.
    expect(fullPlannerHtml).toContain('Monthly limit per user');
    expect(fullPlannerHtml).not.toContain('Daily limit per user');
    expect(fullPlannerHtml).toContain('data-testid="savings-scenario-compare"');
    expect(fullPlannerHtml).toContain('data-testid="savings-sensitivity-matrix"');
    expect(fullPlannerHtml).toContain('data-testid="savings-commitment-breakeven"');
    expect(fullPlannerHtml).toContain('Apply simulated user cap');

    // RBAC defense-in-depth: team_manager & security_auditor cannot view commitment pools (avoids 403)
    const commitmentsProp = {
      data: {
        generatedAt: '2026-12-20T00:00:00Z',
        billingMonth: '2026-12',
        summary: {
          activePoolsCount: 1,
          totalMonthlyCommitmentUsd: 3000,
          totalRealizedSpendUsd: 2600,
          totalIdleWasteUsd: 400,
          totalEstimatedDiscountSavingsUsd: 780,
          overallUtilizationPct: 86.7,
        },
        commitments: SAMPLE_COMMITMENTS,
        total: 1,
      },
      loading: false,
      error: null,
      reload: () => {},
    };
    const tmHtml = withRouterAndSession(
      createElement(SavingsPlannerView, {
        efficiency: SAMPLE_EFFICIENCY,
        commitments: commitmentsProp,
        onPolicyApplied: () => {},
      }),
      'team_manager',
    );
    expect(tmHtml).not.toContain('data-testid="savings-commitment-breakeven"');

    const finopsHtml = withRouterAndSession(
      createElement(SavingsPlannerView, {
        efficiency: SAMPLE_EFFICIENCY,
        commitments: commitmentsProp,
        onPolicyApplied: () => {},
      }),
      'finops_viewer',
    );
    expect(finopsHtml).toContain('data-testid="savings-commitment-breakeven"');
  });

  it('keeps SavingsOpportunitiesView focused on proactive savings and routes recommendation CTAs canonically', () => {
    const recs: FinOpsEfficiencyResponse['recommendations'] = [
      {
        id: 'rec-long-ctx',
        category: 'long_context',
        severity: 'high',
        scopeType: 'org',
        scopeId: 'org-1',
        scopeName: 'Acme Corp',
        title: 'Trim long prompts',
        detail: 'Reduce prompts over 100k tokens.',
        estimatedMonthlySavingsUsd: 240,
        actionLabel: 'Inspect long prompts',
        actionTarget: 'audit_logs',
      },
      {
        id: 'rec-rightsize',
        category: 'budget_rightsize',
        severity: 'medium',
        scopeType: 'bu',
        scopeId: 'bu-1',
        scopeName: 'Platform',
        title: 'Underutilized budget',
        detail: 'Reallocate unused pool.',
        estimatedMonthlySavingsUsd: null,
        actionLabel: 'Rebalance budget',
        actionTarget: 'policy_drawer',
      },
      {
        id: 'rec-runaway-1',
        category: 'model_routing',
        severity: 'high',
        scopeType: 'org',
        scopeId: 'org-1',
        scopeName: 'Acme Corp',
        title: 'Runaway spend',
        detail: 'Configure budget guardrails.',
        estimatedMonthlySavingsUsd: null,
        actionLabel: 'Configure limits',
        actionTarget: 'policy_drawer',
      },
      {
        id: 'rec-idle-keys',
        category: 'idle_keys',
        severity: 'info',
        scopeType: 'org',
        scopeId: 'org-1',
        scopeName: 'Acme Corp',
        title: 'Unused static keys',
        detail: 'Revoke idle keys.',
        estimatedMonthlySavingsUsd: null,
        actionLabel: 'Review keys',
        actionTarget: 'active_keys',
      },
    ];
    const effWithRecs: FinOpsEfficiencyResponse = {
      ...SAMPLE_EFFICIENCY,
      recommendations: recs,
    };

    expect(
      visibleRecommendations(recs, { role: 'org_admin', canTestModels: true, allowPhase1StaticKeys: false, activePhase1KeyCount: 0 }).map((r) => r.id),
    ).toEqual(['rec-long-ctx', 'rec-rightsize', 'rec-runaway-1']);
    expect(
      visibleRecommendations(recs, { role: 'org_admin', canTestModels: true, allowPhase1StaticKeys: false, activePhase1KeyCount: 2 }).map((r) => r.id),
    ).toEqual(['rec-long-ctx', 'rec-rightsize', 'rec-runaway-1', 'rec-idle-keys']);

    const emptyLengths = { data: null, loading: false, error: null, reload: () => {} };
    const recsHtml = withRouterAndSession(
      createElement(RecommendationCards, {
        efficiency: effWithRecs,
        lengths: emptyLengths,
      }),
    );
    expect(recsHtml).toContain('href="/costs/deep-dive"');
    expect(recsHtml).toContain('href="/budgets"');
    expect(recsHtml).toContain('href="/budgets/policies"');
    expect(recsHtml).not.toContain('Remove unused keys');

    const oppsHtml = withRouterAndSession(
      createElement(SavingsOpportunitiesView, {
        efficiency: effWithRecs,
        usage: { data: null, loading: false, error: null, reload: () => {} },
        lengths: emptyLengths,
      }),
    );
    expect(oppsHtml).toContain('savings-opportunities-view');
    expect(oppsHtml).not.toContain('savings-anomaly-timeline');
    expect(oppsHtml).not.toContain('savings-burst-watch-section');
    expect(oppsHtml).not.toContain('savings-anomalies-section');
  });
});

describe('Stage 2C: Typography token & public hygiene compliance across Savings files', () => {
  it('uses strictly allowed typography tokens and contains zero internal references', () => {
    const savingsDir = resolve(import.meta.dirname, '..');
    const files = [
      resolve(import.meta.dirname, '../../../pages/SavingsPage.tsx'),
      ...readdirSync(savingsDir)
        .filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'))
        .map((f) => resolve(savingsDir, f)),
    ];
    const forbiddenTextClass = /\btext-(xs|sm|base|lg|xl|2xl|3xl|4xl|\[[^\]]+\])\b/g;
    const forbiddenInternal = /\bgo\/[a-z0-9_-]+|@google\.com\b/i;

    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(content.match(forbiddenTextClass), `Forbidden text size class in ${file}`).toBeNull();
      expect(content.match(forbiddenInternal), `Forbidden internal reference in ${file}`).toBeNull();
    }
  });
});
