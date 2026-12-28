import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { BudgetPolicy, BudgetRunwayResponse, BusinessUnitNode, OrgNode, TeamNode } from '@agy/shared';

vi.mock('../../../router', () => ({
  Link: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('a', { className, href: '#' }, children),
}));
import {
  describeRunwayFinding,
  runwaySummaryBuckets,
  toRunwayCountdownItems,
} from '../BudgetRunwayCard';
import {
  BudgetTable,
  computeDaysLeft,
  sortBudgetUnitRows,
  type UnitRow,
} from '../BudgetTable';
import { toCap, type BudgetForecasts } from '../budgetForecast';

function makePolicy(overrides: Partial<BudgetPolicy> = {}): BudgetPolicy {
  return {
    policyId: 'pol-1',
    scopeType: 'bu',
    scopeId: 'bu-1',
    monthlyUsdLimit: 1000,
    monthlyUncapped: false,
    dailyUsdLimit: null,
    alertPct1: 70,
    alertPct2: 85,
    downgradePct: 90,
    hardStopPct: 100,
    downgradeMap: {},
    tempTopupUsd: 0,
    tempTopupExpiresAt: null,
    resetTimezone: 'UTC',
    enforcementMode: 'enforce',
    updatedBy: null,
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function makeMetrics(spend: number, limit: number, policy: BudgetPolicy) {
  return {
    policy,
    monthlySpendUsd: spend,
    monthlySpendMicroUsd: Math.round(spend * 1_000_000),
    inflightUsd: 0,
    baseLimitUsd: limit,
    activeTopupUsd: 0,
    effectiveLimitUsd: limit,
    topupExpiresAt: null,
    dailySpendUsd: 0,
    dailyLimitUsd: policy.dailyUsdLimit,
    utilizationPct: limit > 0 ? (100 * spend) / limit : 0,
    dailyUtilizationPct: null,
    status: (spend >= limit ? 'blocked' : spend >= limit * 0.9 ? 'downgraded' : 'healthy') as TeamNode['status'],
    requestCount: 10,
    downgradedCount: 0,
    blockedCount: 0,
  };
}

function makeTeam(id: string, name: string, spend: number, limit: number, policyOverrides: Partial<BudgetPolicy> = {}): TeamNode {
  const policy = makePolicy({ scopeType: 'team', scopeId: id, monthlyUsdLimit: limit, ...policyOverrides });
  return {
    teamId: id,
    buId: 'bu-1',
    orgId: 'org-1',
    name,
    managerEmail: 'lead@example.com',
    litellmTeamId: null,
    expiresAt: null,
    active: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    userCount: 4,
    users: [],
    ...makeMetrics(spend, limit, policy),
  };
}

function makeBu(id: string, name: string, spend: number, limit: number, teams: TeamNode[], policyOverrides: Partial<BudgetPolicy> = {}): BusinessUnitNode {
  const policy = makePolicy({ scopeType: 'bu', scopeId: id, monthlyUsdLimit: limit, ...policyOverrides });
  return {
    buId: id,
    orgId: 'org-1',
    name,
    costCenter: `CC-${id}`,
    buAdminEmail: null,
    active: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    teamCount: teams.length,
    userCount: 10,
    teams,
    ...makeMetrics(spend, limit, policy),
  };
}

describe('BudgetRunwayCard helpers', () => {
  const response: BudgetRunwayResponse = {
    generatedAt: '2026-12-15T00:00:00Z',
    timezone: 'UTC',
    source: 'sql',
    billingMonth: '2026-12',
    daysElapsed: 15,
    daysRemaining: 16,
    daysInMonth: 31,
    scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Corp' },
    targetScopeType: 'team',
    summary: {
      totalScopes: 4,
      exhaustedCount: 1,
      criticalCount: 1,
      warningCount: 1,
      healthyCount: 1,
      uncappedCount: 0,
      totalMtdSpendUsd: 8400,
      totalEffectiveLimitUsd: 10000,
      totalProjectedEomUsd: 13200,
      totalProjectedOverrunUsd: 3200,
    },
    items: [
      {
        scopeType: 'team',
        scopeId: 'tm-1',
        scopeName: 'Payments Core',
        parentId: 'bu-1',
        parentName: 'Platform',
        costCenter: null,
        mtdSpendUsd: 4200,
        baseLimitUsd: 4000,
        activeTopupUsd: 0,
        effectiveLimitUsd: 4000,
        monthlyUncapped: false,
        utilizationPct: 105,
        downgradePct: 90,
        hardStopPct: 100,
        enforcementMode: 'enforce',
        status: 'blocked',
        risk: 'exhausted',
        dailyBurnRateUsd: 280,
        trailing7dBurnRateUsd: 310,
        remainingUsd: 0,
        projectedEomUsd: 9160,
        projectedOverrunUsd: 5160,
        daysToDowngrade: 0,
        daysToHardStop: 0,
        projectedDowngradeDate: '2026-12-15',
        projectedHardStopDate: '2026-12-15',
        activeUsersCount: 12,
        requestCount: 1400,
      },
      {
        scopeType: 'team',
        scopeId: 'tm-2',
        scopeName: 'Search Infra',
        parentId: 'bu-1',
        parentName: 'Platform',
        costCenter: null,
        mtdSpendUsd: 2600,
        baseLimitUsd: 3000,
        activeTopupUsd: 0,
        effectiveLimitUsd: 3000,
        monthlyUncapped: false,
        utilizationPct: 86.7,
        downgradePct: 90,
        hardStopPct: 100,
        enforcementMode: 'shadow',
        status: 'alert',
        risk: 'critical',
        dailyBurnRateUsd: 173,
        trailing7dBurnRateUsd: 200,
        remainingUsd: 400,
        projectedEomUsd: 5800,
        projectedOverrunUsd: 2800,
        daysToDowngrade: 0.5,
        daysToHardStop: 2,
        projectedDowngradeDate: '2026-12-16',
        projectedHardStopDate: '2026-12-17',
        activeUsersCount: 8,
        requestCount: 920,
      },
    ],
    total: 4,
    page: 1,
    pageSize: 12,
    totalPages: 1,
  };

  it('aggregates critical/warning/healthy counts and maps shadow subtitles cleanly', () => {
    expect(runwaySummaryBuckets(response)).toEqual({
      critical: 2,
      warning: 1,
      healthy: 1,
      uncapped: 0,
      total: 4,
    });
    const items = toRunwayCountdownItems(response.items);
    expect(items).toHaveLength(2);
    expect(items[0].label).toBe('Payments Core');
    expect(items[0].subtitle).toBe('Platform');
    expect(items[1].subtitle).toBe('Platform · Monitor only');
    expect(describeRunwayFinding(response, 'team')).toContain('2 teams');
    expect(describeRunwayFinding(response, 'team')).toContain('$3,200');
  });
});

describe('BudgetTable sorting and daily-cap / shadow pills', () => {
  const forecasts: BudgetForecasts = {
    days: ['2026-12-13', '2026-12-14', '2026-12-15'],
    timezone: 'UTC',
    generatedAt: '2026-12-15T10:00:00Z',
    byScope: new Map([
      ['unit:bu-a', { values: [100, 120, 130], projectedEndUsd: 2400, cheaperFrom: '2026-12-17', stopsOn: '2026-12-18' }],
      ['unit:bu-b', { values: [20, 25, 30], projectedEndUsd: 800, cheaperFrom: null, stopsOn: null }],
      ['team:tm-1', { values: [60, 70, 80], projectedEndUsd: 1600, cheaperFrom: '2026-12-16', stopsOn: '2026-12-17' }],
      ['team:tm-2', { values: [10, 10, 10], projectedEndUsd: 300, cheaperFrom: null, stopsOn: null }],
    ]),
  };

  const tm1 = makeTeam('tm-1', 'Zeta Core', 800, 1000, { dailyUsdLimit: 50 });
  const tm2 = makeTeam('tm-2', 'Alpha Labs', 200, 1000, { enforcementMode: 'shadow' });
  const buA = makeBu('bu-a', 'Retail Platform', 900, 1000, [tm1, tm2], { dailyUsdLimit: 120, enforcementMode: 'shadow' });
  const buB = makeBu('bu-b', 'Analytics', 400, 2000, []);
  const rows: UnitRow[] = [
    { bu: buA, teams: [tm1, tm2], open: true },
    { bu: buB, teams: [], open: true },
  ];

  const orgPolicy = makePolicy({ scopeType: 'org', scopeId: 'org-1', monthlyUsdLimit: 5000 });
  const org: OrgNode = {
    orgId: 'org-1',
    name: 'Acme Org',
    costCenter: 'CORP-001',
    active: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    buCount: 2,
    teamCount: 2,
    userCount: 20,
    businessUnits: [buA, buB],
    ...makeMetrics(1300, 5000, orgPolicy),
  };

  it('adds spend the daily figures leave out, so a forecast is never below what is spent', () => {
    // 350 of the 900 is in the daily figures; the other 550 comes from test runs.
    expect(toCap('unit', buA, forecasts).projectedEndUsd).toBe(2950);
    expect(toCap('unit', makeBu('bu-b', 'Analytics', 75, 2000, []), forecasts).projectedEndUsd).toBe(800);
    expect(toCap('org', org, forecasts).projectedEndUsd).toBeNull();
  });

  it('sorts units and nested teams across all 6 columns cleanly', () => {
    expect(sortBudgetUnitRows(rows, { key: 'name', dir: 'asc' }, forecasts).map((r) => r.bu.name)).toEqual([
      'Analytics',
      'Retail Platform',
    ]);
    expect(sortBudgetUnitRows(rows, { key: 'name', dir: 'asc' }, forecasts)[1].teams.map((t) => t.name)).toEqual([
      'Alpha Labs',
      'Zeta Core',
    ]);
    expect(sortBudgetUnitRows(rows, { key: 'cap', dir: 'desc' }, forecasts).map((r) => r.bu.name)).toEqual([
      'Analytics',
      'Retail Platform',
    ]);
    expect(sortBudgetUnitRows(rows, { key: 'spent', dir: 'desc' }, forecasts).map((r) => r.bu.name)).toEqual([
      'Retail Platform',
      'Analytics',
    ]);
    expect(sortBudgetUnitRows(rows, { key: 'utilization', dir: 'desc' }, forecasts).map((r) => r.bu.name)).toEqual([
      'Retail Platform',
      'Analytics',
    ]);
    expect(sortBudgetUnitRows(rows, { key: 'projected', dir: 'desc' }, forecasts).map((r) => r.bu.name)).toEqual([
      'Retail Platform',
      'Analytics',
    ]);
    expect(computeDaysLeft('unit', buA, forecasts)).toBe(3);
    expect(sortBudgetUnitRows(rows, { key: 'days_left', dir: 'asc' }, forecasts).map((r) => r.bu.name)).toEqual([
      'Retail Platform',
      'Analytics',
    ]);
  });

  it('renders sortable column headers and compact daily-cap / shadow pills', () => {
    const html = renderToStaticMarkup(
      createElement(BudgetTable, {
        org,
        rows,
        forecasts,
        failed: false,
        showArchived: false,
        onToggle: () => {},
        orgActions: { items: [] },
        unitActions: () => ({ items: [] }),
        teamActions: () => ({ items: [] }),
      }),
    );
    expect(html).toContain('Name');
    expect(html).toContain('Spent');
    expect(html).toContain('Utilization');
    expect(html).toContain('Cap');
    expect(html).toContain('Projected month-end');
    expect(html).toContain('Days left');
    expect(html).toContain('budget-pill-daily-cap');
    expect(html).toContain('$120/d');
    expect(html).toContain('Over (monitor only)');
    expect(html).toContain('Monitor only');
    expect(html).not.toContain('>Shadow<');
  });
});
