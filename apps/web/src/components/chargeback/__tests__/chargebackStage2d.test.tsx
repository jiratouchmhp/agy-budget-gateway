import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  ChargebackReportResponse,
  CompareScopesResponse,
  SeriesResponse,
} from '@agy/shared';

vi.mock('../../../router', () => ({
  Link: ({ children, className, to, ...rest }: { children?: ReactNode; className?: string; to?: { page?: string; view?: string }; [k: string]: unknown }) =>
    createElement(
      'a',
      {
        ...rest,
        className,
        href: to?.page ? `/${to.page}${to.view ? `/${to.view}` : ''}` : '#',
      },
      children,
    ),
}));
import { PAGES } from '../../../routes';
import type { EnrichedCommitmentPool, ListCommitmentsResponse } from '../../../api/client';
import { buildMonthlyChargebackHistory } from '../ChargebackHistoryCard';
import {
  DiscountCoverageCard,
  computeCommitmentCoverage,
  computeContractBurnDown,
  computeDiscountWaterfall,
} from '../ContractCards';
import {
  StatementCard,
  aggregateModelsForCostCentre,
  constituentTeamsForCostCentre,
  filterAndSortStatementRows,
} from '../StatementCard';
import type { CostCentre } from '../costCentres';

const sampleReport: ChargebackReportResponse = {
  generatedAt: '2026-12-15T00:00:00Z',
  timezone: 'UTC',
  billingPeriodStart: '2026-12-01T00:00:00Z',
  billingPeriodEnd: '2027-01-01T00:00:00Z',
  range: 'mtd',
  month: '2026-12',
  scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Corp' },
  summary: {
    totalAllocatedBudgetUsd: 20000,
    totalTopUpsGrantedUsd: 1000,
    totalEffectiveBudgetUsd: 21000,
    totalActualSpendUsd: 10000,
    netVarianceUsd: -11000,
    strandedBudgetUsd: 2000,
    underUtilizedCount: 1,
    constrainedCount: 0,
    unallocatedDirectVertexUsd: 0,
    totalFocusRows: 3,
  },
  costCenterRows: [
    {
      costCenter: 'CC-100',
      buIds: ['bu-eng'],
      buNames: ['Core Engineering'],
      provisionedUsers: 50,
      activeUsers: 42,
      allocatedBudgetUsd: 12000,
      topUpsGrantedUsd: 1000,
      effectiveBudgetUsd: 13000,
      actualSpendUsd: 7500,
      varianceUsd: -5500,
      variancePct: -42.3,
      utilizationPct: 57.7,
      allocationHealth: 'balanced',
      paygVsSeatsSavingsUsd: 1200,
      cacheSavingsUsd: 900,
      downgradeSavingsUsd: 300,
    },
    {
      costCenter: 'CC-200',
      buIds: ['bu-data'],
      buNames: ['Data Science'],
      provisionedUsers: 20,
      activeUsers: 12,
      allocatedBudgetUsd: 8000,
      topUpsGrantedUsd: 0,
      effectiveBudgetUsd: 8000,
      actualSpendUsd: 2500,
      varianceUsd: -5500,
      variancePct: -68.8,
      utilizationPct: 31.3,
      allocationHealth: 'under_utilized',
      paygVsSeatsSavingsUsd: 400,
      cacheSavingsUsd: 100,
      downgradeSavingsUsd: 50,
    },
  ],
  focusPreview: [
    {
      BillingPeriodStart: '2026-12-01T00:00:00Z',
      BillingPeriodEnd: '2027-01-01T00:00:00Z',
      ChargePeriodStart: '2026-12-10T00:00:00Z',
      ChargePeriodEnd: '2026-12-11T00:00:00Z',
      ChargeCategory: 'Usage',
      ChargeFrequency: 'Usage-Based',
      BillingAccountId: 'org-1',
      BillingAccountName: 'Acme Corp',
      SubAccountId: 'bu-eng',
      SubAccountName: 'Core Engineering',
      ProviderName: 'Google Cloud',
      PublisherName: 'Google',
      ServiceCategory: 'AI and Machine Learning',
      ServiceName: 'Vertex AI / Antigravity PAYG',
      SkuId: 'gemini-2.5-pro',
      SkuPriceId: 'gemini-2.5-pro:input_uncached',
      PricingCategory: 'Committed',
      PricingUnit: '1M Tokens',
      PricingQuantity: 100,
      ListUnitPrice: 2,
      ListCost: 5000,
      ContractedCost: 4250,
      EffectiveCost: 4250,
      BilledCost: 4250,
      BillingCurrency: 'USD',
      Tags: '{}',
    },
    {
      BillingPeriodStart: '2026-12-01T00:00:00Z',
      BillingPeriodEnd: '2027-01-01T00:00:00Z',
      ChargePeriodStart: '2026-12-10T00:00:00Z',
      ChargePeriodEnd: '2026-12-11T00:00:00Z',
      ChargeCategory: 'Usage',
      ChargeFrequency: 'Usage-Based',
      BillingAccountId: 'org-1',
      BillingAccountName: 'Acme Corp',
      SubAccountId: 'bu-eng',
      SubAccountName: 'Core Engineering',
      ProviderName: 'Google Cloud',
      PublisherName: 'Anthropic',
      ServiceCategory: 'AI and Machine Learning',
      ServiceName: 'Vertex AI / Antigravity PAYG',
      SkuId: 'claude-sonnet',
      SkuPriceId: 'claude-sonnet:output_visible',
      PricingCategory: 'Negotiated',
      PricingUnit: '1M Tokens',
      PricingQuantity: 50,
      ListUnitPrice: 15,
      ListCost: 3750,
      ContractedCost: 3250,
      EffectiveCost: 3250,
      BilledCost: 3250,
      BillingCurrency: 'USD',
      Tags: '{}',
    },
    {
      BillingPeriodStart: '2026-12-01T00:00:00Z',
      BillingPeriodEnd: '2027-01-01T00:00:00Z',
      ChargePeriodStart: '2026-12-10T00:00:00Z',
      ChargePeriodEnd: '2026-12-11T00:00:00Z',
      ChargeCategory: 'Usage',
      ChargeFrequency: 'Usage-Based',
      BillingAccountId: 'org-1',
      BillingAccountName: 'Acme Corp',
      SubAccountId: 'bu-data',
      SubAccountName: 'Data Science',
      ProviderName: 'Google Cloud',
      PublisherName: 'Google',
      ServiceCategory: 'AI and Machine Learning',
      ServiceName: 'Vertex AI / Antigravity PAYG',
      SkuId: 'gemini-2.5-flash',
      SkuPriceId: 'gemini-2.5-flash:input_uncached',
      PricingCategory: 'Standard',
      PricingUnit: '1M Tokens',
      PricingQuantity: 100,
      ListUnitPrice: 0.3,
      ListCost: 2500,
      ContractedCost: 2500,
      EffectiveCost: 2500,
      BilledCost: 2500,
      BillingCurrency: 'USD',
      Tags: '{}',
    },
  ],
};

const samplePool: EnrichedCommitmentPool = {
  commitmentId: 'pool-1',
  name: 'Vertex AI 1yr CUD',
  provider: 'google',
  modelFamily: 'gemini',
  commitmentType: 'gcp_cud',
  monthlyCommitmentUsd: 6000,
  discountPct: 15,
  effectiveFrom: '2026-01-01',
  effectiveTo: '2026-12-31',
  status: 'active',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  realizedSpendUsd: 4250,
  utilizationPct: 70.8,
  burnRatioPct: 70.8,
  idleWasteUsd: 1750,
  overageUsd: 0,
  estimatedDiscountSavingsUsd: 637.5,
  matchedModelIds: ['gemini-2.5-pro'],
};

const sampleCommitments: ListCommitmentsResponse = {
  generatedAt: '2026-12-15T00:00:00Z',
  billingMonth: '2026-12',
  summary: {
    activePoolsCount: 1,
    totalMonthlyCommitmentUsd: 6000,
    totalRealizedSpendUsd: 4250,
    totalIdleWasteUsd: 1750,
    totalEstimatedDiscountSavingsUsd: 637.5,
    overallUtilizationPct: 70.8,
  },
  commitments: [samplePool],
  total: 1,
};

describe('ChargebackHistoryCard monthly aggregation', () => {
  it('buckets daily SQL series and monthly BQ series cleanly and computes MoM variance', () => {
    const dailyCompare: CompareScopesResponse = {
      generatedAt: '2026-12-15T00:00:00Z',
      timezone: 'UTC',
      source: 'sql',
      range: 'custom',
      month: null,
      sinceIso: '2026-10-01T00:00:00Z',
      days: ['2026-10-05', '2026-10-20', '2026-11-02', '2026-11-18', '2026-12-05'],
      scorecards: [
        {
          scopeType: 'bu',
          scopeId: 'bu-eng',
          scopeName: 'Core Engineering',
          costCenter: 'CC-100',
          totalUsd: 1500,
          effectiveLimitUsd: 5000,
          utilizationPct: 30,
          requestCount: 500,
          activeUsersCount: 20,
          provisionedUsersCount: 30,
          adoptionRatePct: 66.7,
          avgCostPerActiveUserUsd: 75,
          avgCostPerRequestUsd: 3,
          totalTokens: 1_000_000,
          blendedUsdPer1mTokens: 1.5,
          cacheHitRatePct: 40,
          cacheSavingsUsd: 200,
          thinkingCostSharePct: 10,
          frontierSharePct: 50,
          downgradedCount: 0,
          blockedCount: 0,
          errorRatePct: 0.2,
          p95LatencyMs: 900,
          topModel: 'gemini-2.5-pro',
        },
      ],
      series: [
        {
          scopeType: 'bu',
          scopeId: 'bu-eng',
          scopeName: 'Core Engineering',
          dailyUsd: [100, 150, 200, 300, 750],
          dailyRequests: [10, 15, 20, 30, 75],
          dailyActiveUsers: [5, 6, 8, 9, 12],
          dailyCacheHitPct: [30, 35, 40, 42, 45],
        },
      ],
    };

    const history = buildMonthlyChargebackHistory(dailyCompare, 6, { currentMonth: '2026-12' });
    expect(history.monthKeys).toEqual(['2026-10', '2026-11', '2026-12']);
    expect(history.series[0].values).toEqual([250, 500, 750]);
    expect(history.lastIsPartial).toBe(true);
    expect(history.overallMom?.deltaUsd).toBe(250);
    expect(history.overallMom?.deltaPct).toBeCloseTo(50, 4);
  });
});

describe('Discount waterfall, commitment coverage, and contract burn-down', () => {
  it('reconciles List → Contracted → Effective cost and coverage split strictly from live API records', () => {
    const wf = computeDiscountWaterfall(sampleReport, sampleCommitments);
    expect(wf.rateCardDiscountUsd).toBeCloseTo(500, 4);
    expect(wf.cacheSavingsUsd).toBeCloseTo(1000, 4);
    expect(wf.downgradeSavingsUsd).toBeCloseTo(350, 4);
    expect(wf.commitmentSavingsUsd).toBeCloseTo(637.5, 4);
    expect(wf.listCostUsd).toBeCloseTo(11850, 4);
    expect(wf.contractedCostUsd).toBeCloseTo(11350, 4);
    expect(wf.effectiveCostUsd).toBeCloseTo(9362.5, 4);
    expect(wf.steps.map((s) => s.id)).toEqual([
      'list',
      'rate-cards',
      'contracted',
      'cache',
      'downgrade',
      'commitments',
      'effective',
    ]);

    const cov = computeCommitmentCoverage(sampleReport, sampleCommitments, 'org');
    expect(cov.committedUsd).toBeCloseTo(4250, 2);
    expect(cov.negotiatedUsd).toBeCloseTo(3250, 2);
    expect(cov.onDemandUsd).toBeCloseTo(2500, 2);
    expect(cov.committedPct).toBeCloseTo(42.5, 1);

    const burn = computeContractBurnDown(samplePool, '2026-12-15');
    expect(burn.daysRemaining).toBe(16);
    expect(burn.tone).toBe('warn');
    expect(burn.termElapsedPct).toBeGreaterThan(90);

    const html = renderToStaticMarkup(
      createElement(DiscountCoverageCard, {
        report: sampleReport,
        commitments: { data: sampleCommitments, loading: false, error: null, reload: () => {} },
        scopeType: 'org',
      }),
    );
    expect(html).toContain('discount-coverage-card');
    expect(html).toContain('data-viz="StepsChart"');
    expect(html).toContain('data-viz="split-bar"');
    expect(html).toContain('Vertex AI 1yr CUD');
    expect(html).toContain('Ends December 31');
    expect(html).toMatch(/\d+d remaining|Ended/);
  });
});

describe('StatementCard search, sorting, and constituent teams/models drill-down', () => {
  const rows: CostCentre[] = [
    {
      id: 'CC-100',
      code: 'CC-100',
      name: 'Core Engineering',
      color: 'var(--viz-1)',
      spentUsd: 7500,
      budgetUsd: 13000,
      likelyUsd: 15200,
      runsOutOn: '2026-12-26',
      row: sampleReport.costCenterRows[0],
    },
    {
      id: 'CC-200',
      code: 'CC-200',
      name: 'Data Science',
      color: 'var(--viz-2)',
      spentUsd: 2500,
      budgetUsd: 8000,
      likelyUsd: 5000,
      runsOutOn: null,
      row: sampleReport.costCenterRows[1],
    },
  ];

  const series: SeriesResponse = {
    generatedAt: '2026-12-15T00:00:00Z',
    timezone: 'UTC',
    billingMonth: '2026-12',
    scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Corp' },
    days: ['2026-12-15'],
    spendByChild: [
      {
        scopeType: 'team',
        scopeId: 'tm-plat',
        scopeName: 'Platform API',
        parentId: 'bu-eng',
        values: [5000],
        totalUsd: 5000,
        capUsd: 7000,
        projectedEndUsd: 9800,
        cheaperFrom: null,
        stopsOn: null,
      },
      {
        scopeType: 'team',
        scopeId: 'tm-web',
        scopeName: 'Web Studio',
        parentId: 'bu-eng',
        values: [2500],
        totalUsd: 2500,
        capUsd: 6000,
        projectedEndUsd: 5400,
        cheaperFrom: null,
        stopsOn: null,
      },
    ],
    unavailable: [],
  };

  it('filters by cost center, unit, or team name and sorts across all 5 columns', () => {
    const teamMap = new Map([['bu-eng', ['Platform API', 'Web Studio']]]);
    expect(filterAndSortStatementRows(rows, 'platform api', null, teamMap).map((r) => r.id)).toEqual(['CC-100']);
    expect(filterAndSortStatementRows(rows, '', { key: 'cost_center', dir: 'desc' }).map((r) => r.id)).toEqual([
      'CC-200',
      'CC-100',
    ]);
    expect(filterAndSortStatementRows(rows, '', { key: 'spent', dir: 'asc' }).map((r) => r.id)).toEqual([
      'CC-200',
      'CC-100',
    ]);
    expect(filterAndSortStatementRows(rows, '', { key: 'projected', dir: 'desc' }).map((r) => r.id)).toEqual([
      'CC-100',
      'CC-200',
    ]);
  });

  it('extracts constituent teams and models cleanly and renders search & expandable controls', () => {
    const teams = constituentTeamsForCostCentre(rows[0], series, null);
    expect(teams.map((t) => t.name)).toEqual(['Platform API', 'Web Studio']);

    const models = aggregateModelsForCostCentre(undefined, sampleReport.focusPreview, ['bu-eng']);
    expect(models.map((m) => m.modelId)).toEqual(['gemini-2.5-pro', 'claude-sonnet']);

    const html = renderToStaticMarkup(
      createElement(StatementCard, {
        rows,
        report: sampleReport,
        finished: false,
        mayAdjust: true,
        canRebalance: true,
        series,
      }),
    );
    expect(html).toContain('statement-search-input');
    expect(html).toContain('statement-expand-CC-100');
    expect(html).toContain('Projected month-end');
    expect(html).toContain('Variance');
    expect(html).toContain('Rebalance in Budgets');
    expect(html).toContain('href="/budgets"');
    expect(html).toContain('href="/organization"');
    expect(html).not.toContain('btn-open-rebalance-modal');
    expect(PAGES.chargeback.views.map((v) => v.id)).toEqual(['close', 'contracts', 'history']);
  });
});
