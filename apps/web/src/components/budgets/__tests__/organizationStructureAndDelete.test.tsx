import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  BudgetPolicy,
  BusinessUnitNode,
  HierarchyTreeResponse,
  OrgNode,
  ScopeDeleteImpact,
  TeamNode,
  UserNode,
} from '@agy/shared';

vi.mock('../../../router', () => ({
  Link: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('a', { className, href: '#' }, children),
}));

vi.mock('../../ToastProvider', () => ({
  useToast: () => ({ pushToast: vi.fn() }),
}));

vi.mock('../../SlideOverDrawer', () => ({
  SlideOverDrawer: ({
    open,
    title,
    children,
    footer,
  }: {
    open: boolean;
    title: string;
    children?: ReactNode;
    footer?: ReactNode;
  }) =>
    open
      ? createElement(
          'div',
          { 'data-mock-drawer': title },
          createElement('h2', null, title),
          children,
          footer,
        )
      : null,
}));

import { AssignMembersDrawer } from '../../AssignMembersDrawer';
import { CreateEntityDrawer } from '../../CreateEntityDrawer';
import { doesScopeRequireReassignment, ScopeDeleteModal } from '../../ScopeDeleteModal';
import {
  formatBuDefaultAllowance,
  OrganizationStructureView,
} from '../OrganizationStructureView';

function makePolicy(overrides: Partial<BudgetPolicy> = {}): BudgetPolicy {
  return {
    policyId: 'pol-1',
    scopeType: 'bu',
    scopeId: 'bu-1',
    monthlyUsdLimit: 2000,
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
    requestCount: 12,
    downgradedCount: 0,
    blockedCount: 0,
  };
}

function makeTeam(
  id: string,
  buId: string,
  name: string,
  userCount: number,
  policyOverrides: Partial<BudgetPolicy> = {},
): TeamNode {
  const policy = makePolicy({
    scopeType: 'team',
    scopeId: id,
    monthlyUsdLimit: 1000,
    ...policyOverrides,
  });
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
    ...makeMetrics(300, 1000, policy),
  };
}

function makeBu(
  id: string,
  name: string,
  teams: TeamNode[],
  policyOverrides: Partial<BudgetPolicy> = {},
): BusinessUnitNode {
  const policy = makePolicy({
    scopeType: 'bu',
    scopeId: id,
    monthlyUsdLimit: 3000,
    ...policyOverrides,
  });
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
    ...makeMetrics(900, 3000, policy),
  };
}

function makeOrg(id: string, name: string, bus: BusinessUnitNode[]): OrgNode {
  const policy = makePolicy({ scopeType: 'org', scopeId: id, monthlyUsdLimit: 10000 });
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
    ...makeMetrics(1800, 10000, policy),
  };
}

function makeUser(overrides: Partial<UserNode> = {}): UserNode {
  const policy = makePolicy({
    scopeType: 'user',
    scopeId: 'usr-1',
    monthlyUsdLimit: 250,
    dailyUsdLimit: 25,
  });
  return {
    userId: 'usr-1',
    idpProvider: 'standalone_local',
    idpSubject: 'local:alex@example.com',
    email: 'alex@example.com',
    displayName: 'Alex Rivera',
    orgId: 'org-1',
    buId: 'bu-1',
    teamId: 'tm-1',
    role: 'developer',
    userStatus: 'active',
    activeKeyCount: 1,
    lastIdpSyncAt: '2026-12-01T00:00:00Z',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    secondaryTeamIds: ['tm-2'],
    memberships: [
      {
        membershipId: 'mem-1',
        userId: 'usr-1',
        orgId: 'org-1',
        buId: 'bu-1',
        teamId: 'tm-1',
        teamName: 'Payments Core',
        buName: 'Platform',
        membershipType: 'primary',
        source: 'manual',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
      },
      {
        membershipId: 'mem-2',
        userId: 'usr-1',
        orgId: 'org-1',
        buId: 'bu-2',
        teamId: 'tm-2',
        teamName: 'AI Research',
        buName: 'Applied AI',
        membershipType: 'secondary',
        source: 'manual',
        createdAt: '2026-06-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
      },
    ],
    ...makeMetrics(50, 250, policy),
    ...overrides,
  };
}

describe('doesScopeRequireReassignment (409 BU_NOT_EMPTY / TEAM_NOT_EMPTY guard)', () => {
  const emptyImpact: ScopeDeleteImpact = {
    scopeType: 'bu',
    scopeId: 'bu-1',
    name: 'Platform',
    childTeamCount: 0,
    userCount: 0,
    activeUserCount: 0,
    offboardedUserCount: 0,
    secondaryMembershipCount: 0,
    idpMappingCount: 0,
    serviceAccountCount: 0,
    pendingTopupCount: 0,
    requiresReassignment: false,
    isLastProtected: false,
  };

  it('returns false only when zero dependents exist', () => {
    expect(doesScopeRequireReassignment(emptyImpact)).toBe(false);
  });

  it('requires reassignment when only IdP mappings, service accounts, or secondary memberships exist', () => {
    expect(doesScopeRequireReassignment({ ...emptyImpact, idpMappingCount: 2 })).toBe(true);
    expect(doesScopeRequireReassignment({ ...emptyImpact, serviceAccountCount: 1 })).toBe(true);
    expect(doesScopeRequireReassignment({ ...emptyImpact, secondaryMembershipCount: 3 })).toBe(true);
    expect(doesScopeRequireReassignment({ ...emptyImpact, childTeamCount: 1 })).toBe(true);
    expect(doesScopeRequireReassignment({ ...emptyImpact, userCount: 1 })).toBe(true);
    expect(doesScopeRequireReassignment({ ...emptyImpact, requiresReassignment: true })).toBe(true);
  });
});

describe('formatBuDefaultAllowance', () => {
  it('formats daily/monthly defaults and falls back when inherited', () => {
    const buWithBoth = makeBu('bu-1', 'Platform', [], {
      defaultMemberDailyUsdLimit: 25,
      defaultMemberMonthlyUsdLimit: 300,
    });
    expect(formatBuDefaultAllowance(buWithBoth)).toBe('$25/day · $300/mo');

    const buUncapped = makeBu('bu-2', 'Research', [], {
      defaultMemberDailyUsdLimit: 50,
      defaultMemberMonthlyUncapped: true,
    });
    expect(formatBuDefaultAllowance(buUncapped)).toBe('$50/day · uncapped monthly');

    const buInherited = makeBu('bu-3', 'Ops', []);
    expect(formatBuDefaultAllowance(buInherited)).toBe('Inherits organization default');
  });
});

describe('OrganizationStructureView', () => {
  const tm1 = makeTeam('tm-1', 'bu-1', 'Payments Core', 6);
  const tm2 = makeTeam('tm-2', 'bu-2', 'AI Research', 4);
  const bu1 = makeBu('bu-1', 'Platform', [tm1], {
    defaultMemberDailyUsdLimit: 25,
    defaultMemberMonthlyUsdLimit: 300,
  });
  const bu2 = makeBu('bu-2', 'Applied AI', [tm2]);
  const org1 = makeOrg('org-1', 'Acme Engineering', [bu1, bu2]);

  const tree: HierarchyTreeResponse = {
    billingMonth: '2026-12',
    generatedAt: '2026-12-15T10:00:00Z',
    organizations: [org1],
    totals: {
      totalUsers: 10,
      activeUsers: 9,
      suspendedUsers: 0,
      offboardedUsers: 1,
      healthyCount: 10,
      alertCount: 0,
      downgradedCount: 0,
      blockedCount: 0,
    },
  };

  it('renders org card, expandable BU cards, direct action buttons, and single-org delete tooltip', () => {
    const html = renderToStaticMarkup(
      createElement(OrganizationStructureView, {
        tree,
        role: 'org_admin',
        currentBuId: null,
        currentTeamId: null,
        canManageOrgAndBus: true,
        canManageTeams: true,
        canManageUsers: true,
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
    expect(html).toContain('Edit organization');
    expect(html).toContain('Add business unit');
    expect(html).toContain('Add team');
    expect(html).toContain('Add person');
    expect(html).toContain('Add organization');
    expect(html).toContain('At least one active organization is required');
    expect(html).toContain('Platform');
    expect(html).toContain('CC-BU-1');
    expect(html).toContain('bu-1-admin@example.com');
    expect(html).toContain('$25/day · $300/mo');
    expect(html).toContain('Applied AI');
    expect(html).toContain('Inherits organization default');
    expect(html).toContain('View in People');
    expect(html).toContain('data-testid="bu-edit-btn-bu-1"');
    expect(html).toContain('data-testid="bu-delete-btn-bu-1"');
    expect(html).toContain('data-testid="bu-add-team-btn-bu-1"');
  });

  it('supports multiple organizations and enables delete on an empty secondary organization', () => {
    const emptyOrg2 = makeOrg('org-2', 'Sandbox Division', []);
    const multiOrgTree: HierarchyTreeResponse = {
      ...tree,
      organizations: [org1, emptyOrg2],
    };
    const html = renderToStaticMarkup(
      createElement(OrganizationStructureView, {
        tree: multiOrgTree,
        role: 'org_admin',
        currentBuId: null,
        currentTeamId: null,
        canManageOrgAndBus: true,
        canManageTeams: true,
        canManageUsers: true,
        showArchived: false,
        archivedCount: 0,
        version: 1,
        onToggleShowArchived: vi.fn(),
        onOpenEntityDrawer: vi.fn(),
        onOpenDeleteModal: vi.fn(),
        onOpenAssignMembers: vi.fn(),
      }),
    );

    expect(html).toContain('Sandbox Division');
    expect(html).toContain('Delete this empty organization');
  });
});

describe('ScopeDeleteModal, CreateEntityDrawer & AssignMembersDrawer', () => {
  const tm1 = makeTeam('tm-1', 'bu-1', 'Payments Core', 6);
  const tm2 = makeTeam('tm-2', 'bu-2', 'AI Research', 4);
  const bu1 = makeBu('bu-1', 'Platform', [tm1]);
  const bu2 = makeBu('bu-2', 'Applied AI', [tm2]);
  const org1 = makeOrg('org-1', 'Acme Engineering', [bu1, bu2]);

  it('renders ScopeDeleteModal for org, bu, and team with preservation and service-account safety copy', () => {
    const emptyOrg = makeOrg('org-2', 'Sandbox Division', []);
    const orgHtml = renderToStaticMarkup(
      createElement(ScopeDeleteModal, {
        target: { kind: 'org', org: emptyOrg, totalOrgs: 2, activeOrgsCount: 2 },
        onClose: vi.fn(),
        onDeleted: vi.fn(),
      }),
    );
    expect(orgHtml).toContain('Delete organization &quot;Sandbox Division&quot;?');
    expect(orgHtml).toContain('Delete organization');

    const buHtml = renderToStaticMarkup(
      createElement(ScopeDeleteModal, {
        target: { kind: 'bu', bu: bu1, alternateBus: [bu2] },
        onClose: vi.fn(),
        onDeleted: vi.fn(),
      }),
    );
    expect(buHtml).toContain('Historical spend and chargeback reports are preserved');
    expect(buHtml).toContain('Workload service accounts will move safely to the destination');
    expect(buHtml).toContain('Move teams, people, rules, and service accounts to');
  });

  it('renders Danger zone in CreateEntityDrawer and secondary teams + offboard warning in EntityPerson', () => {
    const offboardedUser = makeUser({ userStatus: 'offboarded' });
    const html = renderToStaticMarkup(
      createElement(CreateEntityDrawer, {
        state: { kind: 'edit-user', user: offboardedUser },
        organizations: [org1],
        actorRole: 'org_admin',
        isOrgAdmin: true,
        currentUserId: 'usr-admin',
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );

    expect(html).toContain('Primary home team (billing &amp; daily allowance)');
    expect(html).toContain('Additional teams (secondary access)');
    expect(html).toContain('AI Research (Applied AI)');
    expect(html).toContain(
      'Secondary memberships grant pilot model access and team visibility without doubling personal daily caps.',
    );
    expect(html).toContain('entity-offboard-warning-banner');
    expect(html).toContain('Danger zone');
    expect(html).toContain('Delete person');

    const buDrawerHtml = renderToStaticMarkup(
      createElement(CreateEntityDrawer, {
        state: { kind: 'edit-bu', bu: bu1 },
        organizations: [org1],
        actorRole: 'org_admin',
        isOrgAdmin: true,
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );
    expect(buDrawerHtml).toContain('Danger zone');
    expect(buDrawerHtml).toContain('Delete business unit');
  });

  it('renders AssignMembersDrawer with Move primary team vs Add as secondary member toggle', () => {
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
    expect(html).toContain('assign-mode-primary');
    expect(html).toContain('assign-mode-secondary');
  });
});
