import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  BudgetPolicy,
  BusinessUnitNode,
  HierarchyTreeResponse,
  OrgNode,
  PaginatedUsersFacets,
  TeamNode,
} from '@agy/shared';

vi.mock('../../router', () => ({
  Link: ({
    children,
    className,
    to,
    ...rest
  }: {
    children?: ReactNode;
    className?: string;
    to?: { page: string; view?: string };
    [key: string]: unknown;
  }) =>
    createElement(
      'a',
      {
        className,
        href: to ? `/${to.page}${to.view ? `/${to.view}` : ''}` : '#',
        'data-testid': rest['data-testid'],
      },
      children,
    ),
}));

vi.mock('../ToastProvider', () => ({
  useToast: () => ({ pushToast: vi.fn() }),
}));

vi.mock('../SlideOverDrawer', () => ({
  SlideOverDrawer: ({
    open,
    title,
    subtitle,
    children,
    footer,
  }: {
    open: boolean;
    title: string;
    subtitle?: string;
    children?: ReactNode;
    footer?: ReactNode;
  }) =>
    open
      ? createElement(
          'div',
          { 'data-mock-drawer': title },
          createElement('h2', null, title),
          subtitle ? createElement('p', null, subtitle) : null,
          children,
          footer,
        )
      : null,
}));

import { AssignMembersDrawer } from '../AssignMembersDrawer';
import { OrganizationEntityDrawer } from './OrganizationEntityDrawer';
import { OrganizationStructureView } from './OrganizationStructureView';
import { OrganizationSummaryCharts } from './OrganizationSummaryCharts';

function makePolicy(overrides: Partial<BudgetPolicy> = {}): BudgetPolicy {
  return {
    policyId: 'pol-1',
    scopeType: 'bu',
    scopeId: 'bu-1',
    monthlyUsdLimit: 3000,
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
    status: 'healthy' as const,
    requestCount: 10,
    downgradedCount: 0,
    blockedCount: 0,
  };
}

function makeTeam(
  id: string,
  buId: string,
  name: string,
  userCount: number,
  overrides: Partial<TeamNode> = {},
): TeamNode {
  const policy = makePolicy({ scopeType: 'team', scopeId: id, monthlyUsdLimit: 1000 });
  return {
    teamId: id,
    buId,
    orgId: 'org-1',
    name,
    managerEmail: `${id}-lead@example.com`,
    litellmTeamId: null,
    expiresAt: null,
    active: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    userCount,
    users: [],
    ...makeMetrics(250, 1000, policy),
    ...overrides,
  };
}

function makeBu(
  id: string,
  name: string,
  teams: TeamNode[],
  overrides: Partial<BusinessUnitNode> = {},
): BusinessUnitNode {
  const policy = makePolicy({ scopeType: 'bu', scopeId: id, monthlyUsdLimit: 3500 });
  return {
    buId: id,
    orgId: 'org-1',
    name,
    costCenter: `CC-${id.toUpperCase()}`,
    buAdminEmail: `${id}-admin@example.com`,
    active: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    teamCount: teams.length,
    userCount: teams.reduce((n, t) => n + t.userCount, 0),
    teams,
    ...makeMetrics(900, 3500, policy),
    ...overrides,
  };
}

function makeOrg(id: string, name: string, bus: BusinessUnitNode[]): OrgNode {
  const policy = makePolicy({ scopeType: 'org', scopeId: id, monthlyUsdLimit: 12000 });
  return {
    orgId: id,
    name,
    costCenter: `CORP-${id}`,
    active: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    buCount: bus.length,
    teamCount: bus.reduce((n, b) => n + b.teamCount, 0),
    userCount: bus.reduce((n, b) => n + b.userCount, 0),
    businessUnits: bus,
    ...makeMetrics(1800, 12000, policy),
  };
}

describe('Organization (Units & teams) components', () => {
  const tm1 = makeTeam('tm-1', 'bu-1', 'Payments Core', 8);
  const tm2 = makeTeam('tm-2', 'bu-2', 'AI Pilot', 4, {
    expiresAt: '2027-01-15T23:59:59Z',
    managerEmail: '',
  });
  const bu1 = makeBu('bu-1', 'Platform', [tm1]);
  const bu2 = makeBu('bu-2', 'Applied AI', [tm2], { costCenter: null });
  const org1 = makeOrg('org-1', 'Acme Engineering', [bu1, bu2]);

  const tree: HierarchyTreeResponse = {
    billingMonth: '2026-12',
    generatedAt: '2026-12-27T05:00:00Z',
    organizations: [org1],
    totals: {
      totalUsers: 12,
      activeUsers: 11,
      suspendedUsers: 0,
      offboardedUsers: 1,
      healthyCount: 11,
      alertCount: 0,
      downgradedCount: 0,
      blockedCount: 0,
    },
  };

  const facets: PaginatedUsersFacets = {
    total: 12,
    active: 11,
    suspended: 0,
    offboarded: 1,
    healthy: 11,
    alert: 0,
    downgraded: 0,
    blocked: 0,
    byBu: [
      { buId: 'bu-1', buName: 'Platform', activeCount: 7, totalCount: 8 },
      { buId: 'bu-2', buName: 'Applied AI', activeCount: 4, totalCount: 4 },
    ],
  };

  it('renders OrganizationSummaryCharts with BU headcount bars and structure coverage KPIs', () => {
    const html = renderToStaticMarkup(
      createElement(OrganizationSummaryCharts, {
        tree,
        facets,
        role: 'org_admin',
        currentBuId: null,
        currentTeamId: null,
        serviceAccountCount: 3,
        secondaryByBuId: new Map([['bu-2', 2]]),
        onSelectBu: vi.fn(),
      }),
    );

    expect(html).toContain('Headcount by business unit');
    expect(html).toContain('org-headcount-bar-bu-1');
    expect(html).toContain('org-headcount-bar-bu-2');
    expect(html).toContain('+2 secondary');
    expect(html).toContain('Structure coverage');
    expect(html).toContain('Cost centers assigned');
    expect(html).toContain('Teams with manager');
    expect(html).toContain('org-kpi-active-orgs');
    expect(html).toContain('org-kpi-service-accounts');
    expect(html).toContain('org-kpi-expiring-teams');
    expect(html).toContain('Next Jan 15');

    const buScopedHtml = renderToStaticMarkup(
      createElement(OrganizationSummaryCharts, {
        tree,
        facets,
        role: 'bu_admin',
        currentBuId: 'bu-1',
        currentTeamId: null,
        serviceAccountCount: 1,
        onSelectBu: vi.fn(),
      }),
    );
    expect(buScopedHtml).toContain('Headcount by team');
    expect(buScopedHtml).toContain('Payments Core');
  });

  it('renders OrganizationStructureView without budget clutter or Add person CTA', () => {
    const html = renderToStaticMarkup(
      createElement(OrganizationStructureView, {
        tree,
        role: 'org_admin',
        currentBuId: null,
        currentTeamId: null,
        canManageOrgAndBus: true,
        canManageTeams: true,
        showArchived: false,
        archivedCount: 0,
        version: 1,
        onToggleShowArchived: vi.fn(),
        onOpenEntityDrawer: vi.fn(),
        onOpenDeleteModal: vi.fn(),
        onOpenAssignMembers: vi.fn(),
      }),
    );

    expect(html).toContain('Acme Engineering');
    expect(html).toContain('CC-BU-1');
    expect(html).toContain('No cost center');
    expect(html).toContain('bu-1-admin@example.com');
    expect(html).toContain('View in People');
    expect(html).toContain('View budget');
    expect(html).toContain('Add business unit');
    expect(html).toContain('Add team');

    // Verify all FinOps / People-creation clutter is absent
    expect(html).not.toContain('Monthly cap');
    expect(html).not.toContain('Business unit pool distribution');
    expect(html).not.toContain('Pool:');
    expect(html).not.toContain('Default allowance:');
    expect(html).not.toContain('Add person');
  });

  it('renders OrganizationEntityDrawer with structure-only fields and zero budget inputs', () => {
    const createBuHtml = renderToStaticMarkup(
      createElement(OrganizationEntityDrawer, {
        state: { kind: 'bu', defaultOrgId: 'org-1' },
        organizations: [org1],
        actorRole: 'org_admin',
        isOrgAdmin: true,
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );
    expect(createBuHtml).toContain('Add business unit');
    expect(createBuHtml).toContain('Cost center code (optional)');
    expect(createBuHtml).not.toContain('Starting budget cap');
    expect(createBuHtml).not.toContain('Monthly cap (USD)');

    const editTeamHtml = renderToStaticMarkup(
      createElement(OrganizationEntityDrawer, {
        state: { kind: 'edit-team', team: tm2 },
        organizations: [org1],
        actorRole: 'org_admin',
        isOrgAdmin: true,
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );
    expect(editTeamHtml).toContain('Edit team');
    expect(editTeamHtml).toContain('Expiration date (optional)');
    expect(editTeamHtml).toContain('Danger zone');
    expect(editTeamHtml).toContain('Delete team');
    expect(editTeamHtml).not.toContain('this month');
  });

  it('keeps AssignMembersDrawer strictly Primary vs Secondary without the role dropdown', () => {
    const html = renderToStaticMarkup(
      createElement(AssignMembersDrawer, {
        target: { team: tm1, buName: 'Platform' },
        isOrgAdmin: true,
        onClose: vi.fn(),
        onAssigned: vi.fn(),
      }),
    );

    expect(html).toContain('Move primary team');
    expect(html).toContain('Add as secondary member');
    expect(html).not.toContain('Also change role');
    expect(html).not.toContain('assign-members-role-select');
  });
});
