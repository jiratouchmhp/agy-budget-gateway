import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  BudgetPolicy,
  BusinessUnitNode,
  HierarchyTreeResponse,
  LiveCapPoolEntry,
  OrgNode,
  PaginatedUsersResponse,
  PortalCacheHitPoint,
  TeamNode,
} from '@agy/shared';
import type { PortalMeResponse } from '../api/client';
import {
  ActiveCapsMonitorCard,
  buildConstrainedRows,
  computeCapBucketCounts,
  describeUserReason,
  filterConstrainedRows,
  resolveConstrainedPools,
  type LiveCapStatusData,
  type LiveCapUserWithScope,
} from '../components/budgets/ActiveCapsMonitorCard';
import { BudgetUserCapsView } from '../components/budgets/BudgetUserCapsView';
import type { DirectoryPerson } from '../components/budgets/budgetsUtils';
import { makeMyFormat } from '../components/me/format';
import { MyEfficiencyCard } from '../components/me/MyEfficiencyCard';
import { MyGauges } from '../components/me/MyGauges';
import { readMyLimits } from '../components/me/myLimits';
import { MyOutlook, resolvePersonalMonthRequests } from '../components/me/MyOutlook';
import { OrganizationStructureView } from '../components/organization/OrganizationStructureView';
import { ToastProvider } from '../components/ToastProvider';
import { PORTAL_COPY } from '../i18n/portalCopy';
import {
  computeElapsedDaysInBillingMonth,
  computeMonthDailyAvgUsd,
} from '../pages/DeveloperPortalPage';
import { SessionContext, type Session } from '../session';

vi.mock('../router', () => ({
  Link: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('a', { className, href: '#' }, children),
  useRoute: () => ({
    route: { page: 'budgets', view: 'allocations', params: {} },
    navigate: () => {},
    setParams: () => {},
  }),
}));

const EN_COPY = PORTAL_COPY.en;
const EN_FMT = makeMyFormat('en', 'UTC');

function makePolicy(overrides: Partial<BudgetPolicy> = {}): BudgetPolicy {
  return {
    policyId: 'pol-1',
    scopeType: 'user',
    scopeId: 'usr-1',
    monthlyUsdLimit: 0,
    monthlyUncapped: true,
    dailyUsdLimit: 25,
    allowanceSource: 'inherited',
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
    updatedAt: '2026-12-30T00:00:00Z',
    ...overrides,
  };
}

function wrapProviders(node: ReactNode): ReactNode {
  const session = {
    role: 'org_admin',
    userId: 'usr-admin',
    email: 'admin@acme.example',
    buId: 'bu-1',
    teamId: 'tm-1',
    can: {
      canEditMemberCaps: true,
      canIssueEmergencyTopUp: true,
      canManageOrgAndBus: true,
      canManageTeams: true,
      canManageSettingsAndGuardrails: true,
      canViewSettingsReadOnly: true,
      canManageIdentityAndSync: true,
    },
    capabilities: {
      authMode: 'dev_open',
      oidcSsoReady: false,
      activeIdpProvider: 'standalone_local',
      billingCycleStartDay: 1,
    },
    tree: null,
    refresh: async () => {},
    reloadTree: async () => {},
    refreshInbox: () => {},
  } as unknown as Session;

  return createElement(
    SessionContext.Provider,
    { value: session },
    createElement(ToastProvider, null, node),
  );
}

function makeCapUser(overrides: Partial<LiveCapUserWithScope> = {}): LiveCapUserWithScope {
  return {
    userId: 'usr-1',
    email: 'dev@acme.example',
    displayName: 'Alex Kim',
    role: 'developer',
    buId: 'bu-eng',
    buName: 'Engineering',
    teamId: 'tm-core',
    teamName: 'Core Payments',
    status: 'healthy',
    effectiveStatus: 'healthy',
    limitingScope: null,
    dailySpendUsd: 0,
    dailyInflightUsd: 0,
    dailyLimitUsd: 25,
    dailyUtilizationPct: 0,
    monthlySpendUsd: 2.2,
    monthlyLimitUsd: 0,
    monthlyUncapped: true,
    monthlyUtilizationPct: 0,
    activeTopupUsd: 0,
    topupExpiresAt: null,
    lastBlockAt: null,
    lastBlockErrorCode: null,
    lastBlockScope: null,
    lastBlockCategory: null,
    lastBlockReason: null,
    pendingRequestId: null,
    pendingRequestedUsd: null,
    ...overrides,
  };
}

function makePool(overrides: Partial<LiveCapPoolEntry> = {}): LiveCapPoolEntry {
  return {
    scopeType: 'team',
    scopeId: 'tm-core',
    scopeName: 'Core Payments',
    parentName: 'Engineering',
    status: 'alert',
    monthlySpendUsd: 2900,
    inflightUsd: 0,
    effectiveLimitUsd: 4000,
    monthlyUncapped: false,
    utilizationPct: 72.5,
    activeTopupUsd: 0,
    topupExpiresAt: null,
    affectedUserCount: 188,
    pendingRequestId: null,
    pendingRequestedUsd: null,
    ...overrides,
  };
}

function makePortalMe(overrides: Partial<PortalMeResponse> = {}): PortalMeResponse {
  return {
    user: {
      userId: 'usr-dev',
      email: 'dev@acme.example',
      displayName: 'Dev Patel',
      role: 'developer',
      orgId: 'org-1',
      buId: 'bu-1',
      teamId: 'tm-1',
      idpProvider: 'standalone_local',
      lastIdpSyncAt: '2026-12-30T00:00:00Z',
      idpSubject: 'sub-dev',
      userStatus: 'active',
      activeKeyCount: 0,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-12-30T00:00:00Z',
      policy: makePolicy({ dailyUsdLimit: null, monthlyUncapped: true, monthlyUsdLimit: 0 }),
      monthlySpendUsd: 3.13,
      monthlySpendMicroUsd: 3_130_000,
      inflightUsd: 0,
      baseLimitUsd: 0,
      activeTopupUsd: 0,
      effectiveLimitUsd: 0,
      monthlyUncapped: true,
      topupExpiresAt: null,
      dailySpendUsd: 0.4,
      dailyLimitUsd: null,
      utilizationPct: 0,
      dailyUtilizationPct: null,
      status: 'healthy',
      effectiveStatus: 'healthy',
      requestCount: 0,
      downgradedCount: 0,
      blockedCount: 0,
    },
    team: {
      teamId: 'tm-1',
      name: 'Core',
      managerEmail: 'lead@acme.example',
      monthlySpendUsd: 0,
      effectiveLimitUsd: 0,
      utilizationPct: 0,
      status: 'healthy',
      redacted: true,
    },
    bu: {
      buId: 'bu-1',
      name: 'Engineering',
      monthlySpendUsd: 0,
      effectiveLimitUsd: 0,
      utilizationPct: 0,
      status: 'healthy',
      redacted: true,
    },
    org: {
      orgId: 'org-1',
      name: 'Acme',
      monthlySpendUsd: 0,
      effectiveLimitUsd: 0,
      utilizationPct: 0,
      status: 'healthy',
      redacted: true,
    },
    keys: [],
    recentTopups: [],
    ...overrides,
  };
}

describe('Release 2 Item #43 (wm3): ActiveCapsMonitorCard counts own limits and shared pools once', () => {
  const baseHandlers = {
    canEditMemberCaps: true,
    canManageOrgAndBus: true,
    canManageTeamInBu: () => true,
    canIssueEmergencyTopUp: true,
    isOrgAdmin: true,
    isBuAdmin: false,
    isTeamManager: false,
    currentUserId: 'usr-admin',
    onBoostUser: () => {},
    onEditUserCap: () => {},
    onBoostPool: () => {},
    onEditPoolCap: () => {},
    onReviewRequests: () => {},
  };

  it('counts personalNearCapCount and sharedPools once instead of inflating with 380 pool members', () => {
    const teamPool = makePool({ scopeId: 'tm-core', scopeName: 'Core Payments', utilizationPct: 72.5, affectedUserCount: 188 });
    const data: LiveCapStatusData = {
      updatedAt: '2026-12-30T10:00:00Z',
      counts: {
        blockedUsers: 0,
        downgradedUsers: 0,
        nearCapUsers: 2,
        personalNearCapCount: 2,
        personalDowngradedCount: 0,
        personalAtCapCount: 0,
        sharedPoolsNearCapCount: 1,
        sharedPoolsDowngradedCount: 0,
        sharedPoolsAtCapCount: 0,
        constrainedPools: 1,
        pendingRequests: 0,
        totalActiveUsers: 400,
      },
      pools: [teamPool],
      sharedPools: [
        { ...teamPool, memberCount: 188 },
        { ...teamPool, memberCount: 188 },
      ],
      users: [
        makeCapUser({
          userId: 'u-own-1',
          displayName: 'Own Daily User',
          status: 'alert',
          personalStatus: 'alert',
          effectiveStatus: 'alert',
          limitingScope: 'user_daily',
          dailySpendUsd: 20,
          dailyLimitUsd: 25,
          dailyUtilizationPct: 80,
        }),
        makeCapUser({
          userId: 'u-own-2',
          displayName: 'Own Plus Pool User',
          status: 'alert',
          personalStatus: 'alert',
          effectiveStatus: 'alert',
          limitingScope: 'team_monthly',
          limitingScopeName: 'Core Payments',
          limitingScopePct: 72.5,
          dailySpendUsd: 18,
          dailyLimitUsd: 25,
          dailyUtilizationPct: 72,
        }),
        makeCapUser({
          userId: 'u-pool-only',
          displayName: 'Healthy Pool Member',
          status: 'healthy',
          personalStatus: 'healthy',
          effectiveStatus: 'alert',
          limitingScope: 'team_monthly',
          limitingScopePct: 72.5,
        }),
      ],
    };

    const pools = resolveConstrainedPools(data);
    expect(pools).toHaveLength(1);

    const counts = computeCapBucketCounts(data, pools);
    expect(counts.nearCap).toBe(3);
    expect(counts.nearPeople).toBe(2);
    expect(counts.nearPools).toBe(1);

    const rows = buildConstrainedRows(data, pools);
    expect(rows).toHaveLength(3);
    expect(rows[0].kind).toBe('pool');
    expect(rows.some((r) => r.kind === 'user' && r.user.userId === 'u-pool-only')).toBe(false);

    const html = renderToStaticMarkup(
      wrapProviders(createElement(ActiveCapsMonitorCard, { ...baseHandlers, initialData: data })),
    );
    expect(html).toContain('2 people, 1 pool');
    expect(html).not.toContain('384');
    expect(html).not.toContain('Healthy Pool Member');
    expect(html).toContain('Team pool at 73%');
    expect(html).toContain('Near daily allowance');
    expect(html.match(/data-testid="active-cap-pool-team-tm-core"/g)).toHaveLength(1);
  });

  it('uses personalAtCapCount and shows 1 team pool when only a shared pool is constrained', () => {
    const blockedPool = makePool({
      scopeId: 'tm-sre',
      scopeName: 'Platform SRE',
      status: 'blocked',
      utilizationPct: 102,
      monthlySpendUsd: 5100,
      effectiveLimitUsd: 5000,
      affectedUserCount: 50,
    });
    const data: LiveCapStatusData = {
      updatedAt: '2026-12-30T10:00:00Z',
      counts: {
        blockedUsers: 50,
        downgradedUsers: 0,
        nearCapUsers: 0,
        personalAtCapCount: 0,
        personalDowngradedCount: 0,
        personalNearCapCount: 1,
        sharedPoolsAtCapCount: 1,
        sharedPoolsDowngradedCount: 0,
        sharedPoolsNearCapCount: 0,
        constrainedPools: 1,
        pendingRequests: 0,
        totalActiveUsers: 50,
      },
      pools: [blockedPool],
      sharedPools: [{ ...blockedPool, memberCount: 50 }],
      users: [
        makeCapUser({
          userId: 'u-alert-blocked-by-pool',
          displayName: 'Sam Lee',
          teamId: 'tm-sre',
          teamName: 'Platform SRE',
          status: 'alert',
          personalStatus: 'alert',
          effectiveStatus: 'blocked',
          limitingScope: 'team_monthly',
          limitingScopePct: 102,
          lastBlockCategory: 'budget',
          lastBlockReason: 'Team pool reached',
        }),
      ],
    };

    const counts = computeCapBucketCounts(data);
    expect(counts.blocked).toBe(1);
    expect(counts.blockedPeople).toBe(0);
    expect(counts.blockedPools).toBe(1);
    expect(counts.nearCap).toBe(1);

    const rows = buildConstrainedRows(data);
    expect(filterConstrainedRows(rows, 'near_cap')).toHaveLength(1);

    const html = renderToStaticMarkup(
      wrapProviders(createElement(ActiveCapsMonitorCard, { ...baseHandlers, initialData: data })),
    );
    expect(html).toContain('1 team pool');
    expect(html).toContain('Team pool at 102%');
  });

  it('falls back to grouping limitingScope when server personal counts and sharedPools are absent', () => {
    const legacyUsers: LiveCapUserWithScope[] = [
      makeCapUser({
        userId: 'u-own',
        status: 'alert',
        effectiveStatus: 'alert',
        limitingScope: 'user_monthly',
      }),
      ...Array.from({ length: 12 }, (_, idx) =>
        makeCapUser({
          userId: `u-member-${idx}`,
          status: 'healthy',
          effectiveStatus: 'alert',
          limitingScope: 'team_monthly',
          limitingScopePct: 73,
          teamId: 'tm-alpha',
          teamName: 'Alpha',
        }),
      ),
    ];
    const legacy: LiveCapStatusData = {
      updatedAt: '2026-12-30T10:00:00Z',
      counts: {
        blockedUsers: 0,
        downgradedUsers: 0,
        nearCapUsers: 382,
        constrainedPools: 1,
        pendingRequests: 0,
        totalActiveUsers: 400,
      },
      pools: [],
      users: legacyUsers,
    };

    const pools = resolveConstrainedPools(legacy);
    expect(pools).toHaveLength(1);
    expect(pools[0].scopeId).toBe('tm-alpha');
    expect(pools[0].memberCount).toBe(12);

    const counts = computeCapBucketCounts(legacy, pools);
    expect(counts.nearPeople).toBe(1);
    expect(counts.nearPools).toBe(1);
    expect(counts.nearCap).toBe(2);

    const poolPctByKey = new Map<string, number>([
      ['bu:bu-eng', 78],
      ['org', 74],
    ]);
    expect(
      describeUserReason(
        makeCapUser({ effectiveStatus: 'alert', limitingScope: 'bu_monthly' }),
        poolPctByKey,
      ).label,
    ).toBe('Business unit pool at 78%');
    expect(
      describeUserReason(
        makeCapUser({ effectiveStatus: 'alert', limitingScope: 'org_monthly' }),
        poolPctByKey,
      ).label,
    ).toBe('Organization pool at 74%');
    expect(
      describeUserReason(
        makeCapUser({ effectiveStatus: 'alert', limitingScope: 'user_monthly' }),
      ).label,
    ).toBe('Near monthly allowance');
    expect(
      describeUserReason(
        makeCapUser({
          effectiveStatus: 'healthy',
          limitingScope: 'team_monthly',
          lastBlockCategory: 'rate_limit',
          lastBlockReason: 'Too many parallel calls',
        }),
      ).label,
    ).toBe('Too many parallel calls');
  });
});

describe('Release 2 Item #46 (wm6): sticky User caps actions and stacked Units & teams mobile layout', () => {
  it('renders sticky right-0 action column with solid theme background and overflow-x-auto container in BudgetUserCapsView', () => {
    const person: DirectoryPerson = {
      userId: 'usr-1',
      email: 'alice@acme.example',
      displayName: 'Alice Rivera',
      role: 'developer',
      orgId: 'org-1',
      buId: 'bu-1',
      buName: 'Engineering',
      teamId: 'tm-1',
      teamName: 'Core Payments',
      idpProvider: 'standalone_local',
      lastIdpSyncAt: '2026-12-30T00:00:00Z',
      idpSubject: 'sub-1',
      userStatus: 'active',
      activeKeyCount: 0,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-12-30T00:00:00Z',
      policy: makePolicy(),
      monthlySpendUsd: 40,
      monthlySpendMicroUsd: 40_000_000,
      inflightUsd: 0,
      baseLimitUsd: 0,
      activeTopupUsd: 0,
      effectiveLimitUsd: 0,
      monthlyUncapped: true,
      topupExpiresAt: null,
      dailySpendUsd: 22,
      dailyLimitUsd: 25,
      utilizationPct: 0,
      dailyUtilizationPct: 88,
      status: 'alert',
      effectiveStatus: 'alert',
      limitingScope: 'user_daily',
      requestCount: 14,
      downgradedCount: 0,
      blockedCount: 0,
    };
    const initialData: PaginatedUsersResponse = {
      billingMonth: '2026-12',
      generatedAt: '2026-12-30T10:00:00Z',
      items: [person],
      total: 1,
      page: 1,
      pageSize: 25,
      totalPages: 1,
      facets: {
        total: 1,
        active: 1,
        suspended: 0,
        offboarded: 0,
        healthy: 0,
        alert: 1,
        downgraded: 0,
        blocked: 0,
        customCapCount: 0,
      },
    };

    const html = renderToStaticMarkup(
      wrapProviders(
        createElement(BudgetUserCapsView, {
          units: [],
          teams: [],
          version: 0,
          initialData,
          onEditCap: () => {},
          onTopUp: () => {},
          onBulkCaps: () => {},
        }),
      ),
    );

    expect(html).toContain('overflow-x-auto');
    expect(html).toMatch(/<th[^>]*sticky right-0[^>]*bg-head[^>]*>/);
    expect(html).toMatch(/<tr[^>]*data-testid="budget-user-row-usr-1"[^>]*class="group"/);
    expect(html).toMatch(
      /<td[^>]*data-testid="budget-user-actions-usr-1"[^>]*sticky right-0[^>]*bg-card[^>]*group-hover:bg-row-hover[^>]*>/,
    );
    expect(html).toContain('btn-edit-user-cap-usr-1');
    expect(html).toContain('btn-boost-user-usr-1');
  });

  it('stacks org, business unit, and team actions below full-width names on mobile in OrganizationStructureView', () => {
    const team: TeamNode = {
      teamId: 'tm-1',
      buId: 'bu-1',
      orgId: 'org-1',
      name: 'Cloud Infrastructure & SRE',
      managerEmail: 'lead@acme.example',
      active: true,
      expiresAt: null,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-12-30T00:00:00Z',
      policy: makePolicy({ scopeType: 'team', scopeId: 'tm-1' }),
      userCount: 12,
      users: [],
      litellmTeamId: null,
      dailySpendUsd: 0,
      dailyLimitUsd: null,
      dailyUtilizationPct: null,
      monthlySpendUsd: 0,
      monthlySpendMicroUsd: 0,
      inflightUsd: 0,
      baseLimitUsd: 0,
      activeTopupUsd: 0,
      effectiveLimitUsd: 0,
      monthlyUncapped: false,
      topupExpiresAt: null,
      utilizationPct: 0,
      status: 'healthy',
      requestCount: 0,
      downgradedCount: 0,
      blockedCount: 0,
    };
    const bu: BusinessUnitNode = {
      buId: 'bu-1',
      orgId: 'org-1',
      name: 'Core Platform Engineering',
      costCenter: 'CC-100',
      buAdminEmail: 'vp@acme.example',
      active: true,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-12-30T00:00:00Z',
      policy: makePolicy({ scopeType: 'bu', scopeId: 'bu-1' }),
      teamCount: 1,
      userCount: 12,
      dailySpendUsd: 0,
      dailyLimitUsd: null,
      dailyUtilizationPct: null,
      monthlySpendUsd: 0,
      monthlySpendMicroUsd: 0,
      inflightUsd: 0,
      baseLimitUsd: 0,
      activeTopupUsd: 0,
      effectiveLimitUsd: 0,
      monthlyUncapped: false,
      topupExpiresAt: null,
      utilizationPct: 0,
      status: 'healthy',
      requestCount: 0,
      downgradedCount: 0,
      blockedCount: 0,
      teams: [team],
    };
    const org: OrgNode = {
      orgId: 'org-1',
      name: 'Acme Global Financial',
      costCenter: 'CC-001',
      active: true,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-12-30T00:00:00Z',
      policy: makePolicy({ scopeType: 'org', scopeId: 'org-1' }),
      buCount: 1,
      teamCount: 1,
      userCount: 12,
      dailySpendUsd: 0,
      dailyLimitUsd: null,
      dailyUtilizationPct: null,
      monthlySpendUsd: 0,
      monthlySpendMicroUsd: 0,
      inflightUsd: 0,
      baseLimitUsd: 0,
      activeTopupUsd: 0,
      effectiveLimitUsd: 0,
      monthlyUncapped: false,
      topupExpiresAt: null,
      utilizationPct: 0,
      status: 'healthy',
      requestCount: 0,
      downgradedCount: 0,
      blockedCount: 0,
      businessUnits: [bu],
    };
    const tree: HierarchyTreeResponse = {
      billingMonth: '2026-12',
      generatedAt: '2026-12-30T10:00:00Z',
      organizations: [org],
      totals: {
        totalUsers: 12,
        activeUsers: 12,
        suspendedUsers: 0,
        offboardedUsers: 0,
        healthyCount: 12,
        alertCount: 0,
        downgradedCount: 0,
        blockedCount: 0,
      },
    };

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
        onToggleShowArchived: () => {},
        onOpenEntityDrawer: () => {},
        onOpenDeleteModal: () => {},
        onOpenAssignMembers: () => {},
      }),
    );

    expect(html).toContain('Acme Global Financial');
    expect(html).toContain('Core Platform Engineering');
    expect(html).toContain('flex-col gap-3 px-4 py-4 sm:flex-row sm:items-start');
    expect(html).toContain('flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center');
    expect(html).toContain('w-full shrink-0 flex-wrap items-center gap-1.5 sm:w-auto');
    expect(html).toContain('min-w-0 max-w-full break-words');

    // Team rows expand inside useEffect on the client; verify the team row layout directly as well.
    const src = readFileSync(
      resolve(import.meta.dirname, '../components/organization/OrganizationStructureView.tsx'),
      'utf8',
    );
    expect(src).toContain('flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between');
    expect(src).toContain('w-full min-w-0 sm:w-auto sm:min-w-[200px] sm:flex-1');
  });
});

describe('Release 2 Item #47 (wa3): My usage request totals, daily average, cache hit rate, and reset copy', () => {
  it('shows personalReqsMtd instead of summing top 3 models and omits Resets at midnight without a daily cap', () => {
    const me = makePortalMe({
      personalReqsMtd: 11,
      coaching: {
        projectedEomUsd: 10.4,
        projectedCrossingDate: null,
        projectedCrossingKind: null,
        personalCacheHitRatePct: 60,
        teamAvgCacheHitPct: 55,
        thinkingCostSharePct: 10,
        longContextRequests: 0,
        dailyBurn14d: [{ date: '2026-12-30', spendUsd: 0.4, requests: 2 }],
        topModels: [
          { modelId: 'm1', displayName: 'Model A', provider: 'google', spendUsd: 1.5, spendSharePct: 48, requestSharePct: 18, requests: 2 },
          { modelId: 'm2', displayName: 'Model B', provider: 'google', spendUsd: 1.0, spendSharePct: 32, requestSharePct: 18, requests: 2 },
          { modelId: 'm3', displayName: 'Model C', provider: 'google', spendUsd: 0.4, spendSharePct: 13, requestSharePct: 9, requests: 1 },
        ],
        tips: [],
      },
    });

    expect(resolvePersonalMonthRequests(me)).toBe(11);

    const uncappedHtml = renderToStaticMarkup(
      createElement(MyOutlook, {
        me,
        limits: readMyLimits(me),
        sharedPoolNotice: null,
        reset: { dateLabel: 'Jan 1', timeZone: 'UTC' },
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(uncappedHtml).toContain('You used $3.13 this month');
    expect(uncappedHtml).toContain('11 requests');
    expect(uncappedHtml).not.toContain('5 requests');
    expect(uncappedHtml).not.toContain('Resets at midnight');
    expect(uncappedHtml).toContain('Resets Jan 1 (UTC)');

    // Monthly cap only also keeps monthly reset wording (no midnight note).
    const monthlyOnly = makePortalMe({
      user: {
        ...me.user,
        monthlyUncapped: false,
        effectiveLimitUsd: 100,
        monthlySpendUsd: 0.5,
        policy: makePolicy({ dailyUsdLimit: null, monthlyUncapped: false, monthlyUsdLimit: 100 }),
      },
      personalReqsMtd: 11,
      coaching: me.coaching,
    });
    const monthlyHtml = renderToStaticMarkup(
      createElement(MyOutlook, {
        me: monthlyOnly,
        limits: readMyLimits(monthlyOnly),
        sharedPoolNotice: null,
        reset: { dateLabel: 'Jan 1', timeZone: 'UTC' },
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(monthlyHtml).toContain('left this month');
    expect(monthlyHtml).toContain('11 requests');
    expect(monthlyHtml).not.toContain('Resets at midnight');
    expect(monthlyHtml).toContain('Resets Jan 1 (UTC)');

    // Daily cap only keeps Resets at midnight.
    const dailyOnly = makePortalMe({
      user: {
        ...me.user,
        dailyLimitUsd: 25,
        dailySpendUsd: 5,
        policy: makePolicy({ dailyUsdLimit: 25, monthlyUncapped: true }),
      },
      personalReqsMtd: 11,
      coaching: me.coaching,
    });
    const dailyHtml = renderToStaticMarkup(
      createElement(MyOutlook, {
        me: dailyOnly,
        limits: readMyLimits(dailyOnly),
        sharedPoolNotice: null,
        reset: { dateLabel: 'Jan 1', timeZone: 'UTC' },
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(dailyHtml).toContain('$20 left today');
    expect(dailyHtml).toContain('Resets at midnight (UTC)');
    expect(dailyHtml).toContain('11 requests');
  });

  it('falls back to MTD cacheHitSeries request sum when personalReqsMtd is absent, and honors explicit zero', () => {
    const withZero = makePortalMe({ personalReqsMtd: 0 });
    expect(resolvePersonalMonthRequests(withZero)).toBe(0);

    const mtdFallback = makePortalMe({
      periodRange: 'mtd',
      cacheHitSeries: [
        { day: '2026-12-01', cacheHitPct: 50, requests: 6 },
        { day: '2026-12-02', cacheHitPct: 70, requests: 5 },
      ],
      coaching: {
        projectedEomUsd: 0,
        projectedCrossingDate: null,
        projectedCrossingKind: null,
        personalCacheHitRatePct: 60,
        teamAvgCacheHitPct: null,
        thinkingCostSharePct: 0,
        longContextRequests: 0,
        dailyBurn14d: [],
        topModels: [
          { modelId: 'm1', displayName: 'Model A', provider: 'google', spendUsd: 1, spendSharePct: 100, requestSharePct: 45, requests: 5 },
        ],
        tips: [],
      },
    });
    expect(resolvePersonalMonthRequests(mtdFallback)).toBe(11);

    const rolling7d = makePortalMe({
      ...mtdFallback,
      periodRange: '7d',
      cacheHitSeries: [{ day: '2026-12-30', cacheHitPct: 60, requests: 99 }],
    });
    expect(resolvePersonalMonthRequests(rolling7d)).toBe(5);
  });

  it('computes the month card daily average from elapsed days in the billing month', () => {
    expect(
      computeElapsedDaysInBillingMonth('UTC', 1, new Date('2026-12-09T12:00:00Z')),
    ).toBe(9);
    expect(
      computeElapsedDaysInBillingMonth('UTC', 15, new Date('2027-01-05T12:00:00Z')),
    ).toBe(22);

    const avg = computeMonthDailyAvgUsd({ monthlySpendUsd: 3.13, elapsedDays: 9 });
    expect(avg).not.toBeNull();
    expect(avg!).toBeCloseTo(3.13 / 9, 5);
    expect(computeMonthDailyAvgUsd({ monthlySpendUsd: 0, elapsedDays: 9 })).toBeNull();
    expect(
      computeMonthDailyAvgUsd({ monthlySpendUsd: 0, elapsedDays: 9, hasUsage: true }),
    ).toBe(0);

    const me = makePortalMe();
    const html = renderToStaticMarkup(
      createElement(MyGauges, {
        limits: readMyLimits(me),
        reset: { dateLabel: 'Jan 1', timeZone: 'UTC' },
        dailyAvgUsd: avg,
        cacheHitRatePct: 60,
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(html).toContain('$0.35/d');
    expect(html).toContain('60%');
  });

  it('uses authoritative personalCacheHitRatePct in MyEfficiencyCard so it matches MyGauges and MyTokensCard', () => {
    // Request-weighted average is (40*1 + 60*9) / 10 = 58%, while token-weighted server rate is 60%.
    const series: PortalCacheHitPoint[] = [
      { day: '2026-12-28', cacheHitPct: 40, requests: 1 },
      { day: '2026-12-29', cacheHitPct: 60, requests: 9 },
    ];
    const html = renderToStaticMarkup(
      createElement(MyEfficiencyCard, {
        cacheHitSeries: series,
        teamAvgCacheHitPct: 55,
        personalCacheHitRatePct: 60,
        byRepo: [],
        byWorkflow: [],
        isCurrentPeriod: true,
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(html).toContain('60%');
    expect(html).not.toContain('(58%)');
    expect(html).toContain('+5% vs team');

    // Falls back to request-weighted series average when personalCacheHitRatePct is omitted.
    const fallbackHtml = renderToStaticMarkup(
      createElement(MyEfficiencyCard, {
        cacheHitSeries: series,
        teamAvgCacheHitPct: 55,
        personalCacheHitRatePct: undefined,
        byRepo: [],
        byWorkflow: [],
        isCurrentPeriod: true,
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(fallbackHtml).toContain('58%');
  });
});
