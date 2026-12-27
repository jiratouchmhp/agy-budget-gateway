import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_OPS_SETTINGS,
  resolveEffectiveMemberAllowance,
  type BudgetPolicy,
  type LiveCapStatusResponse,
  type OpsSettings,
  type OrgNode,
  type PaginatedUsersResponse,
} from '@agy/shared';
import type { PortalMeResponse } from '../../../api/client';
import { PORTAL_COPY } from '../../../i18n/portalCopy';
import { SessionContext, type Session } from '../../../session';
import { ApprovalsCard } from '../../guardrails/ApprovalsCard';
import { BudgetSafetyCard } from '../../guardrails/BudgetSafetyCard';
import { makeMyFormat } from '../../me/format';
import { MyGauges } from '../../me/MyGauges';
import { readMyLimits } from '../../me/myLimits';
import { MyOutlook } from '../../me/MyOutlook';
import { MyRunningTotalCard } from '../../me/MyRunningTotalCard';
import { MyDaysCard } from '../../me/MySpendCards';
import { RecentRequestsCard, resolveRequestOutcomeDisplay, type RequestItem } from '../../me/RecentRequestsCard';
import { myTopUpTarget } from '../../me/topUpTargets';
import { PeopleRiskQuadrantCard } from '../../people/PeopleRiskQuadrantCard';
import { PolicyDrawer, type PolicyTarget } from '../../PolicyDrawer';
import { ToastProvider } from '../../ToastProvider';
import { ActiveCapsMonitorCard } from '../ActiveCapsMonitorCard';
import { BudgetUserCapsView } from '../BudgetUserCapsView';
import type { DirectoryPerson } from '../budgetsUtils';
import { DeveloperDefaultsCard, formatScopeOverrideSummary } from '../DeveloperDefaultsCard';
import { PolicyCap } from '../policy/PolicyCap';
import type { PolicyForm } from '../policy/usePolicyForm';

vi.mock('../../../router', () => ({
  Link: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('a', { className, href: '#' }, children),
  useRoute: () => ({
    route: { page: 'budgets', view: 'allocations', params: {} },
    navigate: () => {},
    setParams: () => {},
  }),
}));

vi.mock('../../SlideOverDrawer', () => ({
  SlideOverDrawer: ({ open, children }: { open: boolean; children?: ReactNode }) =>
    open ? createElement('div', { 'data-testid': 'mock-drawer' }, children) : null,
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
    updatedAt: '2026-12-27T00:00:00Z',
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

describe('Phase 4 — ActiveCapsMonitorCard live cap visibility', () => {
  const liveSnapshot: LiveCapStatusResponse = {
    updatedAt: '2026-12-27T10:15:00Z',
    counts: {
      blockedUsers: 1,
      downgradedUsers: 1,
      nearCapUsers: 1,
      constrainedPools: 1,
      pendingRequests: 2,
      totalActiveUsers: 24,
    },
    pools: [
      {
        scopeType: 'team',
        scopeId: 'tm-core',
        scopeName: 'Payments Core',
        parentName: 'Engineering',
        status: 'blocked',
        monthlySpendUsd: 4050,
        inflightUsd: 0,
        effectiveLimitUsd: 4000,
        monthlyUncapped: false,
        utilizationPct: 101.25,
        activeTopupUsd: 0,
        topupExpiresAt: null,
        affectedUserCount: 9,
        pendingRequestId: 'req-pool-1',
        pendingRequestedUsd: 1000,
      },
    ],
    users: [
      {
        userId: 'usr-alice',
        email: 'alice@acme.example',
        displayName: 'Alice Rivera',
        role: 'developer',
        buId: 'bu-1',
        buName: 'Engineering',
        teamId: 'tm-core',
        teamName: 'Payments Core',
        status: 'blocked',
        effectiveStatus: 'blocked',
        limitingScope: 'user_daily',
        dailySpendUsd: 25,
        dailyInflightUsd: 0,
        dailyLimitUsd: 25,
        dailyUtilizationPct: 100,
        monthlySpendUsd: 64.5,
        monthlyLimitUsd: 0,
        monthlyUncapped: true,
        monthlyUtilizationPct: 0,
        activeTopupUsd: 0,
        topupExpiresAt: null,
        lastBlockAt: '2026-12-27T10:12:00Z',
        lastBlockErrorCode: 'BUDGET_EXCEEDED',
        lastBlockScope: 'user_daily',
        lastBlockCategory: 'budget',
        lastBlockReason: 'Daily allowance reached',
        pendingRequestId: 'req-user-1',
        pendingRequestedUsd: 25,
      },
      {
        userId: 'usr-bob',
        email: 'bob@acme.example',
        displayName: 'Bob Lin',
        role: 'developer',
        buId: 'bu-1',
        buName: 'Engineering',
        teamId: 'tm-sre',
        teamName: 'Platform SRE',
        status: 'healthy',
        effectiveStatus: 'healthy',
        limitingScope: null,
        dailySpendUsd: 3.2,
        dailyInflightUsd: 0,
        dailyLimitUsd: 25,
        dailyUtilizationPct: 12.8,
        monthlySpendUsd: 18,
        monthlyLimitUsd: 0,
        monthlyUncapped: true,
        monthlyUtilizationPct: 0,
        activeTopupUsd: 0,
        topupExpiresAt: null,
        lastBlockAt: '2026-12-27T10:10:00Z',
        lastBlockErrorCode: 'RATE_LIMIT_CONCURRENCY',
        lastBlockScope: 'user_daily',
        lastBlockCategory: 'rate_limit',
        lastBlockReason: 'Too many parallel calls (retry in 5s)',
        pendingRequestId: null,
        pendingRequestedUsd: null,
      },
    ],
  };

  it('renders 4 KPI tabs, blocked users and pools with exact reasons, and 1-click boost/edit/review actions', () => {
    const html = renderToStaticMarkup(
      wrapProviders(
        createElement(ActiveCapsMonitorCard, {
          initialData: liveSnapshot,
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
        }),
      ),
    );

    expect(html).toContain('active-caps-monitor-card');
    expect(html).toContain('Blocked now');
    expect(html).toContain('Auto-downgraded');
    expect(html).toContain('Near cap (≥70%)');
    expect(html).toContain('Pending approvals');
    expect(html).toContain('Alice Rivera');
    expect(html).toContain('$25 / $25 today');
    expect(html).toContain('Daily allowance reached');
    expect(html).toContain('Too many parallel calls (retry in 5s)');
    expect(html).toContain('Payments Core');
    expect(html).toContain('Boost today');
    expect(html).toContain('Boost pool');
    expect(html).toContain('Review request');
    expect(html).toContain('Edit cap');
  });

  it('renders a compact green status strip when 0 users and 0 pools are constrained', () => {
    const healthySnapshot: LiveCapStatusResponse = {
      updatedAt: '2026-12-27T10:15:00Z',
      counts: {
        blockedUsers: 0,
        downgradedUsers: 0,
        nearCapUsers: 0,
        constrainedPools: 0,
        pendingRequests: 0,
        totalActiveUsers: 18,
      },
      pools: [],
      users: [],
    };
    const html = renderToStaticMarkup(
      wrapProviders(
        createElement(ActiveCapsMonitorCard, {
          initialData: healthySnapshot,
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
        }),
      ),
    );

    expect(html).toContain('active-caps-healthy-strip');
    expect(html).toContain('All 18 active developers are within their daily allowances');
    expect(html).not.toContain('active-caps-table');
  });
});

describe('Phase 4 — Dead-simple admin setup, self-approval toggle & max parallel requests', () => {
  it('DeveloperDefaultsCard leads cleanly with $25 / day without $200 / month noise when monthlyUncapped is true', () => {
    const html = renderToStaticMarkup(
      wrapProviders(
        createElement(DeveloperDefaultsCard, {
          canEdit: true,
          initialData: {
            orgId: 'org-1',
            orgName: 'Acme',
            dailyUsdLimit: 25,
            monthlyUsdLimit: 0,
            monthlyUncapped: true,
            totalActiveUsers: 10,
            inheritingCompanyCount: 9,
            inheritingScopeOverrideCount: 1,
            customOverrideCount: 0,
            scopeOverrides: [
              {
                scopeType: 'team',
                scopeId: 'tm-sre',
                scopeName: 'Platform SRE',
                dailyUsdLimit: 50,
                monthlyUsdLimit: 0,
                monthlyUncapped: true,
                activeUserCount: 3,
                inheritingUserCount: 1,
              },
            ],
          },
        }),
      ),
    );

    expect(html).toContain('$25 / day');
    expect(html).not.toContain('$200 / month');
    expect(html).not.toContain('Uncapped monthly');
    expect(
      formatScopeOverrideSummary({
        scopeType: 'team',
        scopeId: 'tm-sre',
        scopeName: 'Platform SRE',
        dailyUsdLimit: 50,
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
        activeUserCount: 3,
        inheritingUserCount: 1,
      }),
    ).toBe('Platform SRE: $50/d');
  });

  it('PolicyCap puts Daily allowance front and center and tucks optional monthly ceiling in collapsed details', () => {
    const inherited = resolveEffectiveMemberAllowance({
      orgPolicy: { defaultMemberDailyUsdLimit: 25, defaultMemberMonthlyUncapped: true },
      scopeNames: { orgName: 'Acme' },
    });
    const form = {
      monthlyUsdLimit: '0',
      setMonthlyUsdLimit: () => {},
      monthlyUncapped: true,
      setMonthlyUncapped: () => {},
      dailyUsdLimit: '25',
      setDailyUsdLimit: () => {},
      allowanceSource: 'custom',
      selectUserAllowanceMode: () => {},
      resetUserAllowanceToDefault: () => {},
      inheritedAllowance: inherited,
      memberDefaultMode: 'inherit',
      selectMemberDefaultMode: () => {},
      memberDailyUsdLimit: '25',
      setMemberDailyUsdLimit: () => {},
      memberMonthlyUsdLimit: '',
      setMemberMonthlyUsdLimit: () => {},
      memberMonthlyUncapped: true,
      setMemberMonthlyUncapped: () => {},
      exceedsParent: false,
    } as unknown as PolicyForm;

    const target: PolicyTarget = {
      scopeType: 'user',
      scopeId: 'usr-1',
      scopeName: 'Alice Rivera',
      policy: makePolicy({ allowanceSource: 'custom' }),
      monthlySpendUsd: 14,
      dailySpendUsd: 8,
      activeTopupUsd: 0,
    };
    const html = renderToStaticMarkup(createElement(PolicyCap, { form, target }));
    expect(html).toContain('Daily allowance (USD)');
    expect(html).toContain('policy-optional-monthly-ceiling');
    expect(html).toContain('Optional monthly personal ceiling');
    expect(html).toContain('Follow default ($25/d)');
  });

  it('ApprovalsCard renders Allow org admins to approve own budget requests toggle and BudgetSafetyCard renders Max parallel requests', () => {
    const settings: OpsSettings = {
      ...DEFAULT_OPS_SETTINGS,
      allowOrgAdminSelfApproval: true,
      updatedAt: '2026-12-27T00:00:00Z',
    };
    const approvalsHtml = renderToStaticMarkup(
      wrapProviders(
        createElement(ApprovalsCard, {
          settings,
          canEdit: true,
          onSaved: () => {},
          onStale: async () => {},
        }),
      ),
    );
    expect(approvalsHtml).toContain('Allow org admins to approve own budget requests');
    expect(approvalsHtml).toContain('ops-allow-org-admin-self-approval');
    expect(approvalsHtml).toContain('audit log');

    const orgPolicy = makePolicy({
      scopeType: 'org',
      scopeId: 'org-1',
      monthlyUsdLimit: 25000,
      monthlyUncapped: false,
      maxParallelRequests: null,
    });
    const org: OrgNode = {
      orgId: 'org-1',
      name: 'Acme',
      costCenter: null,
      active: true,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-12-27T00:00:00Z',
      buCount: 1,
      teamCount: 1,
      userCount: 5,
      businessUnits: [],
      policy: orgPolicy,
      monthlySpendUsd: 100,
      monthlySpendMicroUsd: 100_000_000,
      inflightUsd: 0,
      baseLimitUsd: 25000,
      activeTopupUsd: 0,
      effectiveLimitUsd: 25000,
      topupExpiresAt: null,
      dailySpendUsd: 0,
      dailyLimitUsd: null,
      utilizationPct: 0.4,
      dailyUtilizationPct: null,
      status: 'healthy',
      requestCount: 5,
      downgradedCount: 0,
      blockedCount: 0,
    };
    const safetyHtml = renderToStaticMarkup(
      wrapProviders(
        createElement(BudgetSafetyCard, {
          settings,
          canEdit: true,
          onSaved: () => {},
          onStale: async () => {},
          org,
          models: [],
        }),
      ),
    );
    expect(safetyHtml).toContain('Max parallel requests per user');
    expect(safetyHtml).toContain('budget-safety-max-parallel');
    expect(safetyHtml).toContain('Default (12)');
  });
});

describe('Phase 4 — Daily-first User caps, PeopleRiskQuadrantCard & PolicyDrawer', () => {
  const dailyOnlyUser: DirectoryPerson = {
    userId: 'usr-alice',
    email: 'alice@acme.example',
    displayName: 'Alice Rivera',
    role: 'developer',
    orgId: 'org-1',
    buId: 'bu-1',
    buName: 'Engineering',
    teamId: 'tm-1',
    teamName: 'Core',
    idpProvider: 'standalone_local',
    lastIdpSyncAt: '2026-12-27T00:00:00Z',
    idpSubject: 'sub-alice',
    userStatus: 'active',
    activeKeyCount: 0,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-27T00:00:00Z',
    policy: makePolicy({ dailyUsdLimit: 25, monthlyUncapped: true, monthlyUsdLimit: 0 }),
    monthlySpendUsd: 42.5,
    monthlySpendMicroUsd: 42_500_000,
    inflightUsd: 0,
    baseLimitUsd: 0,
    activeTopupUsd: 0,
    effectiveLimitUsd: 0,
    monthlyUncapped: true,
    topupExpiresAt: null,
    dailySpendUsd: 25,
    dailyLimitUsd: 25,
    utilizationPct: 0,
    dailyUtilizationPct: 100,
    status: 'blocked',
    effectiveStatus: 'blocked',
    limitingScope: 'user_daily',
    requestCount: 30,
    downgradedCount: 2,
    blockedCount: 1,
  };

  it('PeopleRiskQuadrantCard plots daily-only users (monthlyUncapped: true) instead of dropping them', () => {
    const html = renderToStaticMarkup(
      createElement(PeopleRiskQuadrantCard, {
        people: [dailyOnlyUser],
        onSelectPerson: () => {},
      }),
    );
    expect(html).toContain('Today’s spend vs. daily allowance');
    expect(html).not.toContain('No capped users in this view');
    expect(html).toContain('data-viz="QuadrantScatterChart"');
    expect(html).toContain('near or above the warning threshold today');
  });

  it('BudgetUserCapsView shows daily allowance column, informational Spent this month, and direct Boost today CTA', () => {
    const initialData: PaginatedUsersResponse = {
      billingMonth: '2026-12',
      generatedAt: '2026-12-27T10:00:00Z',
      items: [dailyOnlyUser],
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
        alert: 0,
        downgraded: 0,
        blocked: 1,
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
    expect(html).toContain('Spent this month');
    expect(html).toContain('Daily allowance');
    expect(html).toContain('$25');
    expect(html).toContain('/ $25/d');
    expect(html).toContain('btn-boost-user-usr-alice');
    expect(html).toContain('Boost today');
  });

  it('PolicyDrawer CapPicture leads with today spend vs daily allowance for user scope', () => {
    const target: PolicyTarget = {
      scopeType: 'user',
      scopeId: 'usr-alice',
      scopeName: 'Alice Rivera',
      policy: dailyOnlyUser.policy,
      monthlySpendUsd: 42.5,
      dailySpendUsd: 12,
      activeTopupUsd: 0,
    };
    const html = renderToStaticMarkup(
      wrapProviders(
        createElement(PolicyDrawer, {
          target,
          models: [],
          onClose: () => {},
          onSaved: () => {},
        }),
      ),
    );
    expect(html).toContain('of $25 today');
    expect(html).toContain('Spent this month:');
    expect(html).toContain('$42.50');
  });
});

describe('Phase 4 — Daily-only My usage (/me) gauges, outlook, chart, honest block reasons & topUpTargets', () => {
  const dailyPortalMe: PortalMeResponse = {
    user: {
      userId: 'usr-dev',
      email: 'dev@acme.example',
      displayName: 'Dev Patel',
      role: 'org_admin',
      orgId: 'org-1',
      buId: 'bu-1',
      teamId: 'tm-1',
      idpProvider: 'standalone_local',
      lastIdpSyncAt: '2026-12-27T00:00:00Z',
      idpSubject: 'sub-dev',
      userStatus: 'active',
      activeKeyCount: 0,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-12-27T00:00:00Z',
      policy: makePolicy({ dailyUsdLimit: 25, monthlyUncapped: true, monthlyUsdLimit: 0 }),
      monthlySpendUsd: 1.35,
      monthlySpendMicroUsd: 1_350_000,
      inflightUsd: 0,
      baseLimitUsd: 0,
      activeTopupUsd: 0,
      effectiveLimitUsd: 0,
      monthlyUncapped: true,
      topupExpiresAt: null,
      dailySpendUsd: 0,
      dailyLimitUsd: 25,
      utilizationPct: 0,
      dailyUtilizationPct: 0,
      status: 'healthy',
      effectiveStatus: 'healthy',
      requestCount: 8,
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
  };

  it('MyGauges renders daily allowance gauge on Card 1 and informational Spent this month (no monthly quota bar) on Card 2', () => {
    const limits = readMyLimits(dailyPortalMe);
    expect(limits[0].capUsd).toBe(25);
    expect(limits[1].capUsd).toBeNull();

    const html = renderToStaticMarkup(
      createElement(MyGauges, {
        limits,
        reset: { dateLabel: 'Jan 1', timeZone: 'UTC' },
        dailyAvgUsd: 0.45,
        cacheSavingsUsd: 0.62,
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );

    expect(html).toContain('Today’s allowance');
    expect(html).toContain('Spent this month');
    expect(html).toContain('$1.35');
    expect(html).toContain('Info only');
    expect(html).toContain('$0.45/d');
    expect(html).toContain('$0.62');
    expect(html).not.toContain('portal-optional-monthly-ceiling');
    expect(html).not.toContain('$200');
  });

  it('MyOutlook speaks strictly about today allowance when monthlyUncapped is true', () => {
    const html = renderToStaticMarkup(
      createElement(MyOutlook, {
        me: dailyPortalMe,
        limits: readMyLimits(dailyPortalMe),
        sharedPoolNotice: null,
        reset: { dateLabel: 'Jan 1', timeZone: 'UTC' },
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(html).toContain('$25 left today');
    expect(html).toContain('Resets at midnight (UTC)');
    expect(html).not.toContain('left this month');
  });

  it('MyRunningTotalCard switches to Daily spend vs daily allowance ColumnChart when monthlyUncapped is true, and MyDaysCard omits Safe daily pace', () => {
    const runningHtml = renderToStaticMarkup(
      createElement(MyRunningTotalCard, {
        runningTotal: {
          days: ['2026-12-25', '2026-12-26', '2026-12-27'],
          dailyUsd: [4, 8, 2],
          cumulativeUsd: [4, 12, 14],
          projectedEomUsd: 50,
          monthlyCapUsd: 0,
          downgradeUsd: 0,
        },
        periodRange: '14d',
        periodLabel: 'Last 14 days',
        policy: dailyPortalMe.user.policy,
        dailyLimitUsd: 25,
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(runningHtml).toContain('Daily spend vs. daily allowance');
    expect(runningHtml).toContain('data-viz="ColumnChart"');
    expect(runningHtml).toContain('Daily allowance');
    expect(runningHtml).not.toContain('Monthly limit');

    const daysHtml = renderToStaticMarkup(
      createElement(MyDaysCard, {
        days: [{ date: '2026-12-27', spendUsd: 5, requests: 3 }],
        dailyLimitUsd: 25,
        todaySpendUsd: 5,
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(daysHtml).toContain('Left today');
    expect(daysHtml).toContain('$20');
    expect(daysHtml).not.toContain('Safe daily pace');
  });

  it('RecentRequestsCard renders exact block reasons instead of mislabeling concurrency or Model Armor as budget caps', () => {
    const concurrencyReq: RequestItem = {
      requestId: 'req-c1',
      timestamp: '2026-12-27T09:39:17Z',
      requestedModel: 'gemini-4-neon',
      servedModel: 'gemini-4-neon',
      budgetAction: 'blocked',
      errorCode: 'RATE_LIMIT_CONCURRENCY',
      triggeredScope: 'user_daily',
      httpStatus: 429,
      blockCategory: 'rate_limit',
      blockReasonLabel: 'Too many parallel calls (retry in 5s)',
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      costUsd: 0,
      latencyMs: 14,
      tokensPerSec: 0,
      clientSurface: 'vscode',
      traceId: 't1',
    };
    const modelNotAllowedReq: RequestItem = {
      requestId: 'req-m1',
      timestamp: '2026-12-27T09:40:00Z',
      requestedModel: 'claude-opus-5-6',
      servedModel: 'claude-opus-5-6',
      budgetAction: 'blocked',
      errorCode: 'MODEL_NOT_ALLOWED',
      httpStatus: 403,
      blockCategory: 'model_policy',
      blockReasonLabel: 'Model not allowed',
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      costUsd: 0,
      latencyMs: 9,
      tokensPerSec: 0,
      clientSurface: 'vscode',
      traceId: 't2',
    };

    const disp = resolveRequestOutcomeDisplay(concurrencyReq, 'stopped', EN_COPY.portal);
    expect(disp.label).toBe('Too many parallel calls (retry in 5s)');
    expect(disp.tone).toBe('warn');

    const html = renderToStaticMarkup(
      createElement(RecentRequestsCard, {
        requests: [concurrencyReq, modelNotAllowedReq],
        names: new Map(),
        role: 'developer',
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(html).toContain('Too many parallel calls (retry in 5s)');
    expect(html).toContain('Model not allowed');
    expect(html).not.toContain('were blocked by a budget cap');
  });

  it('myTopUpTarget passes dailySpendUsd, dailyLimitUsd, targetPeriod: daily, and isOrgAdmin', () => {
    const target = myTopUpTarget(dailyPortalMe, 'user', { isOrgAdmin: true });
    expect(target.targetPeriod).toBe('daily');
    expect(target.dailySpendUsd).toBe(0);
    expect(target.dailyLimitUsd).toBe(25);
    expect(target.isOrgAdmin).toBe(true);
  });
});
