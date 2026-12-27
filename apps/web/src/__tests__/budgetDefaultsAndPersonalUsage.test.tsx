import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../components/SlideOverDrawer', () => ({
  SlideOverDrawer: ({
    open,
    title,
    children,
    footer,
  }: {
    open: boolean;
    title?: ReactNode;
    children?: ReactNode;
    footer?: ReactNode;
  }) =>
    open
      ? createElement(
          'div',
          { 'data-testid': 'mock-slide-over-drawer' },
          title ? createElement('h2', null, title) : null,
          children,
          footer,
        )
      : null,
}));
import {
  getRoleCapabilities,
  resolveEffectiveMemberAllowance,
  type BudgetPolicy,
  type BusinessUnitNode,
  type DeveloperAllowanceDefaultsResponse,
  type OrgNode,
  type PaginatedUsersResponse,
  type PortalMeResponse,
  type TeamNode,
  type UpdateDeveloperAllowanceDefaultsResponse,
} from '@agy/shared';
import {
  getDeveloperAllowanceDefaults,
  updateDeveloperAllowanceDefaults,
} from '../api/budgetLimits';
import { BudgetTable, type UnitRow } from '../components/budgets/BudgetTable';
import { BudgetUserCapsView } from '../components/budgets/BudgetUserCapsView';
import { BulkApplyCapDrawer } from '../components/budgets/BulkApplyCapDrawer';
import {
  DeveloperDefaultsCard,
  buildAllowanceCoverageParts,
  describeImpactPreview,
  formatScopeOverrideSummary,
} from '../components/budgets/DeveloperDefaultsCard';
import type { DirectoryPerson } from '../components/budgets/budgetsUtils';
import { PolicyCap } from '../components/budgets/policy/PolicyCap';
import type { PolicyForm, PolicyTarget } from '../components/budgets/policy/usePolicyForm';
import { makeMyFormat } from '../components/me/format';
import { MyGauges } from '../components/me/MyGauges';
import {
  readMyLimits,
  readSharedPoolNotice,
  resolvePersonalAllowanceMeta,
} from '../components/me/myLimits';
import { MyOutlook } from '../components/me/MyOutlook';
import { MyDaysCard, buildMyDaysChartOptions } from '../components/me/MySpendCards';
import { limitingBudget, myTopUpScopes } from '../components/me/topUpTargets';
import { PeopleTable } from '../components/people/PeopleTable';
import { SettingsGeneralView } from '../components/settings/SettingsGeneralView';
import { SettingsProvider } from '../components/settings/settingsStore';
import { ToastProvider } from '../components/ToastProvider';
import { buildColumnChartDrawing } from '../components/viz/ColumnChart';
import { PORTAL_COPY } from '../i18n/portalCopy';
import { RouterProvider } from '../router';
import { SessionContext, type Session } from '../session';

const EN_COPY = PORTAL_COPY.en;
const TH_COPY = PORTAL_COPY.th;
const EN_FMT = makeMyFormat('en', 'UTC');
const TH_FMT = makeMyFormat('th', 'Asia/Bangkok');

const originalWindow = (globalThis as { window?: unknown }).window;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  (globalThis as { window?: unknown }).window = {
    location: { pathname: '/budgets', search: '', hash: '' },
    history: { replaceState() {}, pushState() {} },
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }),
  };
});

afterEach(() => {
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function makePolicy(overrides: Partial<BudgetPolicy> = {}): BudgetPolicy {
  return {
    policyId: 'pol-1',
    scopeType: 'user',
    scopeId: 'usr-1',
    monthlyUsdLimit: 200,
    monthlyUncapped: false,
    dailyUsdLimit: 25,
    alertPct1: 70,
    alertPct2: 85,
    downgradePct: 90,
    hardStopPct: 100,
    downgradeMap: {},
    tempTopupUsd: 0,
    tempTopupExpiresAt: null,
    resetTimezone: 'UTC',
    enforcementMode: 'enforce',
    allowanceSource: 'inherited',
    updatedBy: 'admin@acme.example',
    updatedAt: '2026-12-20T00:00:00Z',
    ...overrides,
  };
}

function makePortalMe(overrides: Partial<PortalMeResponse> = {}): PortalMeResponse {
  const userPolicy = makePolicy({ scopeType: 'user', scopeId: 'usr-alice' });
  return {
    user: {
      userId: 'usr-alice',
      idpProvider: 'generic_oidc',
      idpSubject: 'sub-alice',
      email: 'alice@acme.example',
      displayName: 'Alice Rivera',
      orgId: 'org-acme',
      buId: 'bu-eng',
      teamId: 'tm-platform',
      role: 'developer',
      userStatus: 'active',
      activeKeyCount: 0,
      lastIdpSyncAt: '2026-12-20T00:00:00Z',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-12-20T00:00:00Z',
      policy: userPolicy,
      monthlySpendUsd: 75,
      monthlySpendMicroUsd: 75_000_000,
      inflightUsd: 0,
      baseLimitUsd: 200,
      activeTopupUsd: 0,
      effectiveLimitUsd: 200,
      topupExpiresAt: null,
      dailySpendUsd: 12,
      dailyLimitUsd: 25,
      utilizationPct: 37.5,
      dailyUtilizationPct: 48,
      status: 'healthy',
      requestCount: 42,
      downgradedCount: 0,
      blockedCount: 0,
    },
    team: {
      teamId: 'tm-platform',
      name: 'Platform Core',
      managerEmail: 'lead@acme.example',
      monthlySpendUsd: 0,
      effectiveLimitUsd: 0,
      utilizationPct: 0,
      status: 'healthy',
      redacted: true,
    },
    bu: {
      buId: 'bu-eng',
      name: 'Engineering',
      monthlySpendUsd: 0,
      effectiveLimitUsd: 0,
      utilizationPct: 0,
      status: 'healthy',
      redacted: true,
    },
    org: {
      orgId: 'org-acme',
      name: 'Acme AI',
      monthlySpendUsd: 0,
      effectiveLimitUsd: 0,
      utilizationPct: 0,
      status: 'healthy',
      redacted: true,
    },
    sharedPoolNotice: null,
    allowanceMeta: {
      source: 'org',
      sourceScopeName: 'Acme AI',
      safeDailyPaceUsd: 12.5,
      daysRemainingInPeriod: 10,
    },
    keys: [],
    recentTopups: [],
    ...overrides,
  };
}

function makeSession(role: Session['role'] = 'org_admin'): Session {
  return {
    capabilities: {
      authMode: 'local_pilot',
      deploymentProfile: 'enterprise',
      billingCycleStartDay: 1,
      zeroExposureBrokerEnabled: true,
      allowPhase1StaticKeys: false,
    } as Session['capabilities'],
    whoAmI: {
      authenticated: true,
      role: role ?? 'org_admin',
      userId: 'usr-admin',
      email: 'admin@acme.example',
      displayName: 'Admin User',
      orgId: 'org-acme',
      buId: 'bu-eng',
      teamId: 'tm-platform',
    } as unknown as Session['whoAmI'],
    health: null,
    authMethods: null,
    authMethod: 'password',
    localAuthEnabled: true,
    role,
    can: getRoleCapabilities(role ?? 'org_admin'),
    access: {
      role,
      can: getRoleCapabilities(role ?? 'org_admin'),
      capabilities: {} as Session['capabilities'],
      canTestModels: true,
    } as unknown as Session['access'],
    userId: 'usr-admin',
    email: 'admin@acme.example',
    teamId: 'tm-platform',
    buId: 'bu-eng',
    tree: null,
    treeError: null,
    reloadTree: async () => {},
    inboxCounts: null,
    refreshInbox: () => {},
    refresh: async () => {},
    setupFinished: true,
    openSetup: null,
    restartSetup: null,
  };
}

function wrapProviders(node: ReactNode, role: Session['role'] = 'org_admin'): ReactNode {
  return createElement(
    SessionContext.Provider,
    { value: makeSession(role) },
    createElement(RouterProvider, null, createElement(ToastProvider, null, node)),
  );
}

describe('Developer allowance defaults API client helpers', () => {
  it('calls GET and PUT /api/v1/budgets/developer-defaults with exact payloads', async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    const sampleResponse: UpdateDeveloperAllowanceDefaultsResponse = {
      orgId: 'org-acme',
      orgName: 'Acme AI',
      dailyUsdLimit: 25,
      monthlyUsdLimit: 200,
      monthlyUncapped: false,
      totalActiveUsers: 40,
      inheritingCompanyCount: 30,
      inheritingScopeOverrideCount: 6,
      customOverrideCount: 4,
      scopeOverrides: [],
      dryRun: true,
      affectedCount: 30,
      preservedCustomCount: 4,
      preservedLowerOverrideCount: 6,
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : null,
      });
      return new Response(JSON.stringify(sampleResponse), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const fetched = await getDeveloperAllowanceDefaults();
    expect(fetched.dailyUsdLimit).toBe(25);

    const preview = await updateDeveloperAllowanceDefaults({
      dailyUsdLimit: 30,
      monthlyUsdLimit: 250,
      monthlyUncapped: false,
      dryRun: true,
      resetCustomOverrides: false,
    });
    expect(preview.affectedCount).toBe(30);

    expect(calls).toEqual([
      { url: '/api/v1/budgets/developer-defaults', method: 'GET', body: null },
      {
        url: '/api/v1/budgets/developer-defaults',
        method: 'PUT',
        body: JSON.stringify({
          dailyUsdLimit: 30,
          monthlyUsdLimit: 250,
          monthlyUncapped: false,
          dryRun: true,
          resetCustomOverrides: false,
        }),
      },
    ]);
  });
});

describe('ColumnChart referenceLine and barColor enhancements', () => {
  it('renders dashed reference line with right-aligned label and per-column colors', () => {
    const drawing = buildColumnChartDrawing(
      {
        x: ['Dec 1', 'Dec 2', 'Dec 3', 'Dec 4'],
        series: [{ id: 'spend', label: 'Cost', color: 'var(--viz-1)', values: [10, 23, 27, 8] }],
        mutedIndexes: [3],
        referenceLine: { value: 25, label: 'Daily cap $25', color: 'var(--hot-fill)' },
        barColor: (_i, v) =>
          v >= 25 ? 'var(--bad-fill)' : v >= 22.5 ? 'var(--warn-fill)' : 'var(--viz-1)',
      },
      640,
      216,
    );
    const html = renderToStaticMarkup(createElement('svg', { width: 640, height: 216 }, drawing.svg));

    expect(html).toContain('column-chart-reference-line');
    expect(html).toContain('stroke-dasharray="4 4"');
    expect(html).toContain('stroke-width="1.5"');
    expect(html).toContain('Daily cap $25');
    expect(html).toContain('fill="var(--warn-fill)"');
    expect(html).toContain('fill="var(--bad-fill)"');
    expect(html).toContain('color-mix(in srgb, var(--viz-1) 40%, var(--card))');
  });

  it('omits out-of-range reference line when reference exceeds 4x max bar height (non-zero)', () => {
    const drawing = buildColumnChartDrawing(
      {
        x: ['Dec 1', 'Dec 2'],
        series: [{ id: 'spend', label: 'Cost', color: 'var(--viz-1)', values: [1, 2] }],
        referenceLine: { value: 25, label: 'Daily cap $25' },
      },
      640,
      216,
    );
    const html = renderToStaticMarkup(createElement('svg', { width: 640, height: 216 }, drawing.svg));

    expect(html).not.toContain('column-chart-reference-line');
  });

  it('draws reference line cleanly when all bars are zero (maxOf(up) === 0)', () => {
    const drawing = buildColumnChartDrawing(
      {
        x: ['Dec 1', 'Dec 2'],
        series: [{ id: 'spend', label: 'Cost', color: 'var(--viz-1)', values: [0, 0] }],
        referenceLine: { value: 25, label: 'Daily cap $25' },
      },
      640,
      216,
    );
    const html = renderToStaticMarkup(createElement('svg', { width: 640, height: 216 }, drawing.svg));

    expect(html).toContain('column-chart-reference-line');
    expect(html).toContain('Daily cap $25');
  });
});

describe('Developer Portal (/me) personal-only gauges, day-by-day hero, and non-dollar shared pool notice', () => {
  it('readMyLimits returns only day and month (never team or unit)', () => {
    const me = makePortalMe({
      team: {
        teamId: 'tm-platform',
        name: 'Platform Core',
        managerEmail: 'lead@acme.example',
        monthlySpendUsd: 1200,
        effectiveLimitUsd: 3500,
        utilizationPct: 34,
        status: 'healthy',
      },
      bu: {
        buId: 'bu-eng',
        name: 'Engineering',
        monthlySpendUsd: 4000,
        effectiveLimitUsd: 10000,
        utilizationPct: 40,
        status: 'healthy',
      },
    });
    const limits = readMyLimits(me);
    expect(limits.map((l) => l.id)).toEqual(['day', 'month']);
    expect(readSharedPoolNotice(me)).toBeNull();
  });

  it('MyGauges renders daily allowance gauge and informational month-to-date card with inheritance badge and reset (EN & TH)', () => {
    const me = makePortalMe();
    const limits = readMyLimits(me);
    const meta = resolvePersonalAllowanceMeta(me, 'UTC', 1);
    const reset = { dateLabel: 'Jan 1', timeZone: 'UTC' };

    const htmlEn = renderToStaticMarkup(
      createElement(MyGauges, { limits, allowanceMeta: meta, reset, copy: EN_COPY, format: EN_FMT }),
    );
    expect(htmlEn).toContain('portal-gauge-day');
    expect(htmlEn).toContain('portal-gauge-month');
    expect(htmlEn).not.toContain('portal-gauge-team');
    expect(htmlEn).not.toContain('portal-gauge-unit');
    expect(htmlEn).toContain('sm:grid-cols-2');
    expect(htmlEn).toContain('Company default');
    expect(htmlEn).toContain('$13 left');
    expect(htmlEn).toContain('Resets at midnight (UTC)');
    expect(htmlEn).toContain('$75');
    expect(htmlEn).toContain('$125 left');
    expect(htmlEn).not.toContain('~$12.50/day pace for 10 days left');

    const htmlTh = renderToStaticMarkup(
      createElement(MyGauges, {
        limits,
        allowanceMeta: { ...meta, source: 'team', sourceScopeName: 'Platform Core' },
        reset: { dateLabel: '1 ม.ค.', timeZone: 'Asia/Bangkok' },
        copy: TH_COPY,
        format: TH_FMT,
      }),
    );
    expect(htmlTh).toContain('ค่าเริ่มต้นทีม');
    expect(htmlTh).toContain('รีเซ็ตเที่ยงคืน (Asia/Bangkok)');
    expect(htmlTh).toContain('$75');
  });

  it('MyOutlook suppresses shared-pool banner when healthy and shows non-dollar amber/red banner when constrained', () => {
    const healthyMe = makePortalMe();
    const healthyHtml = renderToStaticMarkup(
      createElement(MyOutlook, {
        me: healthyMe,
        limits: readMyLimits(healthyMe),
        sharedPoolNotice: null,
        reset: { dateLabel: 'Jan 1', timeZone: 'UTC' },
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(healthyHtml).not.toContain('portal-shared-pool-notice');
    expect(healthyHtml).toContain('$13 left today');

    const downgradedMe = makePortalMe({
      team: {
        teamId: 'tm-platform',
        name: 'Platform Core',
        managerEmail: 'lead@acme.example',
        monthlySpendUsd: 0,
        effectiveLimitUsd: 0,
        utilizationPct: 0,
        status: 'downgraded',
        redacted: true,
      },
      sharedPoolNotice: {
        scope: 'team',
        state: 'downgraded',
        downgradeModelName: 'Gemini 4 Hydrogen',
      },
    });
    const downgradedHtml = renderToStaticMarkup(
      createElement(MyOutlook, {
        me: downgradedMe,
        limits: readMyLimits(downgradedMe),
        sharedPoolNotice: readSharedPoolNotice(downgradedMe),
        reset: { dateLabel: 'Jan 1', timeZone: 'UTC' },
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(downgradedHtml).toContain('portal-shared-pool-notice');
    expect(downgradedHtml).toContain('data-state="downgraded"');
    expect(downgradedHtml).toContain('Gemini 4 Hydrogen');
    expect(downgradedHtml).not.toContain('$3,500');

    const blockedMe = makePortalMe({
      bu: {
        buId: 'bu-eng',
        name: 'Engineering',
        monthlySpendUsd: 0,
        effectiveLimitUsd: 0,
        utilizationPct: 0,
        status: 'blocked',
        redacted: true,
      },
      sharedPoolNotice: null,
    });
    const derivedNotice = readSharedPoolNotice(blockedMe);
    expect(derivedNotice).toEqual({ scope: 'bu', state: 'blocked' });
    const blockedHtml = renderToStaticMarkup(
      createElement(MyOutlook, {
        me: blockedMe,
        limits: readMyLimits(blockedMe),
        sharedPoolNotice: derivedNotice,
        reset: { dateLabel: 'Jan 1', timeZone: 'UTC' },
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(blockedHtml).toContain('portal-shared-pool-notice');
    expect(blockedHtml).toContain('data-state="blocked"');
    expect(blockedHtml).toContain('Your business unit’s shared budget has reached its limit');
  });

  it('MyDaysCard renders full-width hero chart with 4-stat header, daily cap dashed line, and threshold colors', () => {
    const days = Array.from({ length: 14 }, (_, idx) => ({
      date: `2026-12-${String(idx + 1).padStart(2, '0')}`,
      spendUsd: idx === 10 ? 23.5 : idx === 11 ? 26 : idx === 13 ? 12 : 10,
      requests: 15,
    }));
    const html = renderToStaticMarkup(
      createElement(MyDaysCard, {
        days,
        dailyLimitUsd: 25,
        todaySpendUsd: 12,
        downgradePct: 90,
        safeDailyPaceUsd: 12.5,
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );

    expect(html).toContain('data-span="12"');
    expect(html).toContain('portal-days-stats');
    expect(html).toContain('$12 / $25');
    expect(html).toContain('$13');
    expect(html).toContain('$12.27');
    expect(html).toContain('13 of 14');
    expect(html).not.toContain('Safe daily pace');

    const chartOpts = buildMyDaysChartOptions({
      days,
      dailyLimitUsd: 25,
      downgradePct: 90,
      copy: EN_COPY,
      format: EN_FMT,
    });
    const svgDrawing = buildColumnChartDrawing(chartOpts, 720, 216);
    const svgHtml = renderToStaticMarkup(createElement('svg', { width: 720, height: 216 }, svgDrawing.svg));
    expect(svgHtml).toContain('column-chart-reference-line');
    expect(svgHtml).toContain('Daily allowance $25');
    expect(svgHtml).toContain('fill="var(--warn-fill)"');
    expect(svgHtml).toContain('fill="var(--bad-fill)"');
  });

  it('myTopUpScopes hides Team/BU scopes when healthy and redacts Team/BU dollars when constrained', () => {
    const healthyMe = makePortalMe();
    expect(myTopUpScopes(healthyMe).map((s) => s.scopeType)).toEqual(['user']);
    expect(limitingBudget(healthyMe)).toBe('user');

    const constrainedMe = makePortalMe({
      team: {
        teamId: 'tm-platform',
        name: 'Platform Core',
        managerEmail: 'lead@acme.example',
        monthlySpendUsd: 0,
        effectiveLimitUsd: 0,
        utilizationPct: 0,
        status: 'blocked',
        redacted: true,
      },
      sharedPoolNotice: { scope: 'team', state: 'blocked' },
    });
    const scopes = myTopUpScopes(constrainedMe);
    expect(scopes.map((s) => s.scopeType)).toEqual(['user', 'team']);
    expect(scopes[1].monthlySpendUsd).toBeUndefined();
    expect(scopes[1].effectiveLimitUsd).toBeUndefined();
    expect(limitingBudget(constrainedMe)).toBe('team');
  });
});

describe('Company-wide cascading developer defaults (Budgets, People, Settings)', () => {
  const sampleDefaults: DeveloperAllowanceDefaultsResponse = {
    orgId: 'org-acme',
    orgName: 'Acme AI',
    dailyUsdLimit: 25,
    monthlyUsdLimit: 200,
    monthlyUncapped: false,
    totalActiveUsers: 50,
    inheritingCompanyCount: 38,
    inheritingScopeOverrideCount: 8,
    customOverrideCount: 4,
    scopeOverrides: [
      {
        scopeType: 'team',
        scopeId: 'tm-sre',
        scopeName: 'Platform SRE',
        parentName: 'Engineering',
        dailyUsdLimit: 50,
        monthlyUsdLimit: 400,
        monthlyUncapped: false,
        activeUserCount: 8,
        inheritingUserCount: 8,
      },
    ],
  };

  it('DeveloperDefaultsCard renders headline, SplitBar, presets, User caps link, and scope overrides', () => {
    expect(buildAllowanceCoverageParts(sampleDefaults).map((p) => p.value)).toEqual([38, 8, 4]);
    expect(formatScopeOverrideSummary(sampleDefaults.scopeOverrides[0])).toBe(
      'Platform SRE: $50/d · $400/mo',
    );
    expect(
      describeImpactPreview(
        {
          ...sampleDefaults,
          dryRun: true,
          affectedCount: 38,
          preservedCustomCount: 4,
          preservedLowerOverrideCount: 8,
        },
        false,
      ),
    ).toContain('Updates 38 inheriting developers · 4 custom overrides stay unchanged');

    const adminHtml = renderToStaticMarkup(
      wrapProviders(
        createElement(DeveloperDefaultsCard, {
          canEdit: true,
          initialData: sampleDefaults,
        }),
      ),
    );
    expect(adminHtml).toContain('developer-defaults-card');
    expect(adminHtml).toContain('$25 / day');
    expect(adminHtml).toContain('$200 / month');
    expect(adminHtml).toContain('data-viz="split-bar"');
    expect(adminHtml).toContain('View user caps');
    expect(adminHtml).toContain('href="/budgets/users"');
    expect(adminHtml).toContain('Conservative');
    expect(adminHtml).toContain('Standard');
    expect(adminHtml).toContain('Power');
    expect(adminHtml).toContain('btn-edit-developer-defaults');
    expect(adminHtml).toContain('Platform SRE: $50/d · $400/mo');

    const viewerHtml = renderToStaticMarkup(
      wrapProviders(
        createElement(DeveloperDefaultsCard, {
          canEdit: false,
          initialData: sampleDefaults,
        }),
        'finops_viewer',
      ),
    );
    expect(viewerHtml).not.toContain('btn-edit-developer-defaults');
    expect(viewerHtml).not.toContain('developer-defaults-presets');
    expect(viewerHtml).toContain('$25 / day');
  });

  it('PolicyCap renders finance guardrail + cascading member defaults for team/org and Follow default / Custom for user', () => {
    const baseInherited = resolveEffectiveMemberAllowance({
      orgPolicy: { defaultMemberDailyUsdLimit: 25, defaultMemberMonthlyUsdLimit: 200 },
      scopeNames: { orgName: 'Acme AI' },
    });
    const stubForm = {
      monthlyUsdLimit: '5000',
      setMonthlyUsdLimit: () => {},
      monthlyUncapped: false,
      setMonthlyUncapped: () => {},
      dailyUsdLimit: '25',
      setDailyUsdLimit: () => {},
      allowanceSource: 'custom',
      selectUserAllowanceMode: () => {},
      resetUserAllowanceToDefault: () => {},
      inheritedAllowance: baseInherited,
      memberDefaultMode: 'inherit',
      selectMemberDefaultMode: () => {},
      memberDailyUsdLimit: '25',
      setMemberDailyUsdLimit: () => {},
      memberMonthlyUsdLimit: '200',
      setMemberMonthlyUsdLimit: () => {},
      memberMonthlyUncapped: false,
      setMemberMonthlyUncapped: () => {},
      exceedsParent: false,
    } as unknown as PolicyForm;

    const teamTarget: PolicyTarget = {
      scopeType: 'team',
      scopeId: 'tm-platform',
      scopeName: 'Platform Core',
      policy: makePolicy({ scopeType: 'team', scopeId: 'tm-platform', monthlyUsdLimit: 5000 }),
      monthlySpendUsd: 800,
      activeTopupUsd: 0,
    };
    const teamHtml = renderToStaticMarkup(createElement(PolicyCap, { form: stubForm, target: teamTarget }));
    expect(teamHtml).toContain('Monthly pool ceiling (finance guardrail)');
    expect(teamHtml).toContain('Default allowance for developers in this team');
    expect(teamHtml).toContain('Inherit from parent');
    expect(teamHtml).toContain('Custom for this team');
    expect(teamHtml).not.toContain('Daily caps are set per user');

    const orgTarget: PolicyTarget = {
      scopeType: 'org',
      scopeId: 'org-acme',
      scopeName: 'Acme AI',
      policy: makePolicy({ scopeType: 'org', scopeId: 'org-acme', monthlyUsdLimit: 25000 }),
      monthlySpendUsd: 2400,
      activeTopupUsd: 0,
    };
    const orgHtml = renderToStaticMarkup(createElement(PolicyCap, { form: stubForm, target: orgTarget }));
    expect(orgHtml).toContain('Monthly pool ceiling (finance guardrail)');
    expect(orgHtml).toContain('Default allowance for developers in this company');
    expect(orgHtml).toContain('policy-member-daily-limit');
    expect(orgHtml).toContain('policy-member-monthly-limit');
    expect(orgHtml).not.toContain('Inherit from parent');

    const userTarget: PolicyTarget = {
      scopeType: 'user',
      scopeId: 'usr-alice',
      scopeName: 'Alice Rivera',
      policy: makePolicy({ scopeType: 'user', scopeId: 'usr-alice', allowanceSource: 'custom' }),
      monthlySpendUsd: 75,
      activeTopupUsd: 0,
    };
    const userHtml = renderToStaticMarkup(createElement(PolicyCap, { form: stubForm, target: userTarget }));
    expect(userHtml).toContain('Follow default ($25/d · $200/mo)');
    expect(userHtml).toContain('Custom override');
    expect(userHtml).toContain('Reset to default');
  });

  it('BudgetTable shows Dev member-default pill on BU/Team rows, BudgetUserCapsView shows Default vs Custom badges, and PeopleTable stays directory-only', () => {
    const tmPolicy = makePolicy({
      scopeType: 'team',
      scopeId: 'tm-sre',
      monthlyUsdLimit: 4000,
      dailyUsdLimit: null,
      defaultMemberDailyUsdLimit: 50,
      defaultMemberMonthlyUsdLimit: 400,
    });
    const tm: TeamNode = {
      teamId: 'tm-sre',
      buId: 'bu-eng',
      orgId: 'org-acme',
      name: 'Platform SRE',
      managerEmail: 'lead@acme.example',
      litellmTeamId: null,
      active: true,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
      userCount: 6,
      users: [],
      policy: tmPolicy,
      monthlySpendUsd: 500,
      monthlySpendMicroUsd: 500_000_000,
      inflightUsd: 0,
      baseLimitUsd: 4000,
      activeTopupUsd: 0,
      effectiveLimitUsd: 4000,
      topupExpiresAt: null,
      dailySpendUsd: 0,
      dailyLimitUsd: null,
      utilizationPct: 12.5,
      dailyUtilizationPct: null,
      status: 'healthy',
      requestCount: 50,
      downgradedCount: 0,
      blockedCount: 0,
    };
    const buPolicy = makePolicy({ scopeType: 'bu', scopeId: 'bu-eng', monthlyUsdLimit: 10000, dailyUsdLimit: null });
    const bu: BusinessUnitNode = {
      buId: 'bu-eng',
      orgId: 'org-acme',
      name: 'Engineering',
      costCenter: 'ENG-100',
      buAdminEmail: null,
      active: true,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
      teamCount: 1,
      userCount: 6,
      teams: [tm],
      policy: buPolicy,
      monthlySpendUsd: 500,
      monthlySpendMicroUsd: 500_000_000,
      inflightUsd: 0,
      baseLimitUsd: 10000,
      activeTopupUsd: 0,
      effectiveLimitUsd: 10000,
      topupExpiresAt: null,
      dailySpendUsd: 0,
      dailyLimitUsd: null,
      utilizationPct: 5,
      dailyUtilizationPct: null,
      status: 'healthy',
      requestCount: 50,
      downgradedCount: 0,
      blockedCount: 0,
    };
    const orgPolicy = makePolicy({
      scopeType: 'org',
      scopeId: 'org-acme',
      monthlyUsdLimit: 25000,
      dailyUsdLimit: null,
      defaultMemberDailyUsdLimit: 25,
      defaultMemberMonthlyUsdLimit: 200,
    });
    const org: OrgNode = {
      orgId: 'org-acme',
      name: 'Acme AI',
      costCenter: 'CORP',
      active: true,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
      buCount: 1,
      teamCount: 1,
      userCount: 6,
      businessUnits: [bu],
      policy: orgPolicy,
      monthlySpendUsd: 500,
      monthlySpendMicroUsd: 500_000_000,
      inflightUsd: 0,
      baseLimitUsd: 25000,
      activeTopupUsd: 0,
      effectiveLimitUsd: 25000,
      topupExpiresAt: null,
      dailySpendUsd: 0,
      dailyLimitUsd: null,
      utilizationPct: 2,
      dailyUtilizationPct: null,
      status: 'healthy',
      requestCount: 50,
      downgradedCount: 0,
      blockedCount: 0,
    };
    const rows: UnitRow[] = [{ bu, teams: [tm], open: true }];

    const tableHtml = renderToStaticMarkup(
      wrapProviders(
        createElement(BudgetTable, {
          org,
          rows,
          forecasts: null,
          failed: false,
          showArchived: false,
          onToggle: () => {},
          orgActions: { items: [] },
          unitActions: () => ({ items: [] }),
          teamActions: () => ({ items: [] }),
        }),
      ),
    );
    expect(tableHtml).toContain('budget-pill-member-default');
    expect(tableHtml).toContain('Dev: $50/d · $400/mo');

    const people: DirectoryPerson[] = [
      {
        ...makePortalMe().user,
        buName: 'Engineering',
        teamName: 'Platform Core',
        policy: makePolicy({ allowanceSource: 'inherited', dailyUsdLimit: 25 }),
      },
      {
        ...makePortalMe().user,
        userId: 'usr-bob',
        email: 'bob@acme.example',
        displayName: 'Bob Lin',
        buName: 'Engineering',
        teamName: 'Platform SRE',
        dailyLimitUsd: 60,
        effectiveLimitUsd: 500,
        policy: makePolicy({ scopeId: 'usr-bob', allowanceSource: 'custom', dailyUsdLimit: 60, monthlyUsdLimit: 500 }),
      },
    ];

    const peopleHtml = renderToStaticMarkup(
      wrapProviders(
        createElement(PeopleTable, {
          people,
          sort: 'name_asc',
          onSort: () => {},
          actions: () => ({ items: [], onEdit: () => {} }),
        }),
      ),
    );
    expect(peopleHtml).not.toContain('people-allowance-badge-usr-alice');
    expect(peopleHtml).not.toContain('Edit cap');
    expect(peopleHtml).toContain('btn-edit-user-usr-alice');

    const initialCapsData: PaginatedUsersResponse = {
      billingMonth: '2026-12',
      generatedAt: '2026-12-27T05:00:00Z',
      items: people,
      total: 2,
      page: 1,
      pageSize: 25,
      totalPages: 1,
      facets: {
        total: 2,
        active: 2,
        suspended: 0,
        offboarded: 0,
        healthy: 2,
        alert: 0,
        downgraded: 0,
        blocked: 0,
        customCapCount: 1,
      },
    };
    const userCapsHtml = renderToStaticMarkup(
      wrapProviders(
        createElement(BudgetUserCapsView, {
          units: [bu],
          teams: [{ ...tm, buName: bu.name }],
          version: 0,
          initialData: initialCapsData,
          onEditCap: () => {},
          onTopUp: () => {},
          onBulkCaps: () => {},
        }),
      ),
    );
    expect(userCapsHtml).toContain('budget-user-allowance-usr-alice');
    expect(userCapsHtml).toContain('>Default<');
    expect(userCapsHtml).toContain('budget-user-allowance-usr-bob');
    expect(userCapsHtml).toContain('>Custom<');
    expect(userCapsHtml).toContain('$25/d');
    expect(userCapsHtml).toContain('$60/d');
    expect(userCapsHtml).toContain('btn-edit-user-cap-usr-alice');
  });

  it('BulkApplyCapDrawer includes company-wide target for org_admin and reset-to-inherited mode', () => {
    const adminHtml = renderToStaticMarkup(
      wrapProviders(
        createElement(BulkApplyCapDrawer, {
          open: true,
          onClose: () => {},
          onApplied: () => {},
          isOrgAdmin: true,
          isTeamManager: false,
          userTeamId: null,
          manageableUnits: [],
          manageableTeams: [],
        }),
        'org_admin',
      ),
    );
    expect(adminHtml).toContain('All active users across the company');
    expect(adminHtml).toContain('bulk-mode-reset-inherited');
    expect(adminHtml).toContain('Reset to inherited default');

    const managerHtml = renderToStaticMarkup(
      wrapProviders(
        createElement(BulkApplyCapDrawer, {
          open: true,
          onClose: () => {},
          onApplied: () => {},
          isOrgAdmin: false,
          isTeamManager: true,
          userTeamId: 'tm-platform',
          manageableUnits: [],
          manageableTeams: [],
        }),
        'team_manager',
      ),
    );
    expect(managerHtml).not.toContain('All active users across the company');
    expect(managerHtml).toContain('Reset to inherited default');
  });

  it('SettingsGeneralView stays focused on org settings without duplicating Default budget from Budgets', () => {
    const settingsStore = {
      owner: 'usr-admin',
      settings: {
        defaultResetTimezone: 'UTC',
        billingCycleStartDay: 1,
        displayCurrency: 'USD',
        exchangeRateToUsd: 1,
        defaultUserMonthlyUsdLimit: 200,
        defaultUserDailyUsdLimit: 25,
        cacheTargetPct: 70,
        seatPriceConfirmed: false,
        seatBenchmarkUsdPerUser: 0,
        controlPlaneHost: 'https://console.acme.example',
        gatewayPublicHost: 'https://gateway.acme.example',
        slackWebhookUrl: null,
        teamsWebhookUrl: null,
        alertEmailRecipients: [],
        promptAuditRetentionDays: 90,
        updatedAt: '2026-12-20T00:00:00Z',
      },
      drafts: {},
      open: [],
      canEdit: true,
      setDraft: () => {},
      setOpen: () => {},
      save: async () => ({}) as never,
      reload: async () => {},
    } as unknown as Parameters<typeof SettingsProvider>[0]['store'];

    const html = renderToStaticMarkup(
      wrapProviders(
        createElement(
          SettingsProvider,
          {
            store: settingsStore,
            children: createElement(SettingsGeneralView, { onImported: async () => {} }),
          },
        ),
      ),
    );
    expect(html).toContain('Time and billing');
    expect(html).toContain('Currency');
    expect(html).toContain('Savings goal');
    expect(html).toContain('Service URLs');
    expect(html).not.toContain('settings-default-budget-card');
    expect(html).not.toContain('Default budget');
  });
});
