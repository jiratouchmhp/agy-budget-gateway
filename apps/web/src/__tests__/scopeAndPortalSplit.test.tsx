import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRoleCapabilities, type HierarchyTreeResponse, type UserRole } from '@agy/shared';
import { AsyncScopePicker } from '../components/AsyncScopePicker';
import { MobileTopBar, Sidebar } from '../components/Sidebar';
import { ToastProvider } from '../components/ToastProvider';
import { PeopleTable } from '../components/people/PeopleTable';
import { PersonScopeBanner } from '../components/ui/PersonScopeBanner';
import {
  ScopePickers,
  clearScopedPersonCache,
  getCachedScopedPerson,
  rememberScopedPerson,
} from '../components/ui/ScopeBar';
import { RouterProvider } from '../router';
import {
  PAGES,
  SCOPED_PAGES,
  canOpenPage,
  normalizeRoute,
  parseRoute,
  routeHref,
  withStickyScope,
} from '../routes';
import { SessionContext, type Session } from '../session';
import type { DirectoryPerson } from '../components/budgets/budgetsUtils';

const SAMPLE_TREE = {
  billingMonth: '2026-12',
  organizations: [
    {
      orgId: 'org-acme',
      name: 'Acme Corp',
      monthlySpendUsd: 1200,
      effectiveLimitUsd: 5000,
      utilizationPct: 24,
      status: 'healthy',
      buCount: 1,
      teamCount: 1,
      userCount: 12,
      policy: {
        scopeType: 'org',
        scopeId: 'org-acme',
        monthlyUsdLimit: 5000,
        dailyUsdLimit: null,
        monthlyUncapped: false,
        alertPct1: 70,
        alertPct2: 85,
        downgradePct: 90,
        hardStopPct: 100,
        downgradeTargetModelId: null,
        allowedModels: [],
        resetTimezone: 'UTC',
      },
      businessUnits: [
        {
          buId: 'bu-platform',
          orgId: 'org-acme',
          name: 'Platform Engineering',
          costCenter: 'CC-100',
          monthlySpendUsd: 800,
          effectiveLimitUsd: 2500,
          utilizationPct: 32,
          status: 'healthy',
          teamCount: 1,
          userCount: 8,
          policy: {
            scopeType: 'bu',
            scopeId: 'bu-platform',
            monthlyUsdLimit: 2500,
            dailyUsdLimit: null,
            monthlyUncapped: false,
            alertPct1: 70,
            alertPct2: 85,
            downgradePct: 90,
            hardStopPct: 100,
            downgradeTargetModelId: null,
            allowedModels: [],
            resetTimezone: 'UTC',
          },
          teams: [
            {
              teamId: 'team-core',
              buId: 'bu-platform',
              orgId: 'org-acme',
              name: 'Core Runtime',
              monthlySpendUsd: 420,
              effectiveLimitUsd: 1000,
              utilizationPct: 42,
              status: 'healthy',
              userCount: 5,
              policy: {
                scopeType: 'team',
                scopeId: 'team-core',
                monthlyUsdLimit: 1000,
                dailyUsdLimit: null,
                monthlyUncapped: false,
                alertPct1: 70,
                alertPct2: 85,
                downgradePct: 90,
                hardStopPct: 100,
                downgradeTargetModelId: null,
                allowedModels: [],
                resetTimezone: 'UTC',
              },
              users: [],
            },
          ],
        },
      ],
    },
  ],
} as unknown as HierarchyTreeResponse;

function makeSession(role: UserRole): Session {
  const can = getRoleCapabilities(role);
  return {
    capabilities: {
      authMode: 'local_pilot',
      onboardingCompleted: true,
      deploymentProfile: 'enterprise',
      zeroExposureBrokerEnabled: true,
      allowPhase1StaticKeys: true,
      maxDevicesPerUser: 2,
      displayCurrency: 'USD',
      exchangeRateToUsd: 1,
      billingCycleStartDay: 1,
      orgTimeZone: 'UTC',
      seedMode: 'clean',
      modelGardenMaasOnly: true,
    } as unknown as Session['capabilities'],
    whoAmI: {
      authenticated: true,
      email: 'alex@acme.com',
      user: {
        userId: 'user-alex',
        orgId: 'org-acme',
        buId: 'bu-platform',
        teamId: 'team-core',
        email: 'alex@acme.com',
        displayName: 'Alex Rivera',
        role,
        userStatus: 'active',
      },
    } as unknown as Session['whoAmI'],
    health: { status: 'ok' } as Session['health'],
    authMethods: null,
    authMethod: null,
    localAuthEnabled: true,
    role,
    can,
    access: { role, canTestModels: true, modelGardenMaasOnly: true },
    userId: 'user-alex',
    email: 'alex@acme.com',
    teamId: 'team-core',
    buId: 'bu-platform',
    tree: SAMPLE_TREE,
    treeError: null,
    reloadTree: async () => {},
    inboxCounts: { all: 0, request: 0, alert: 0, security: 0 } as unknown as Session['inboxCounts'],
    refreshInbox: () => {},
    refresh: async () => {},
    setupFinished: true,
    openSetup: null,
    restartSetup: null,
  };
}

const originalWindow = (globalThis as { window?: unknown }).window;

function stubLocation(pathname: string, search = '') {
  (globalThis as { window?: unknown }).window = {
    location: { pathname, search, hash: '', origin: 'https://console.acme.com' },
    history: { replaceState() {}, pushState() {} },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
    scrollTo() {},
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }),
  };
}

afterEach(() => {
  clearScopedPersonCache();
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
  vi.restoreAllMocks();
});

describe('Route split (/me vs /connect) and sticky Models scope', () => {
  it('exposes /connect to all roles and keeps Models sticky in SCOPED_PAGES', () => {
    expect(PAGES.connect).toEqual({ label: 'Connect tools', views: [] });
    expect(SCOPED_PAGES.has('models')).toBe(true);

    for (const role of [
      'developer',
      'org_admin',
      'bu_admin',
      'team_manager',
      'finops_viewer',
      'security_auditor',
      null,
    ] as const) {
      expect(canOpenPage('connect', { role, canTestModels: true })).toBe(true);
      expect(canOpenPage('me', { role, canTestModels: true })).toBe(true);
    }

    const from = normalizeRoute({
      page: 'costs',
      params: { scopeType: 'user', scopeId: 'user-alex', month: '2026-12' },
    });
    const toModels = normalizeRoute(withStickyScope(from, { page: 'models' }));
    expect(routeHref(toModels)).toBe('/models?month=2026-12&scopeType=user&scopeId=user-alex');

    expect(parseRoute('/connect', '?connect=ide&from=extension&editor=vscode')).toEqual({
      page: 'connect',
      view: null,
      params: { connect: 'ide', from: 'extension', editor: 'vscode' },
    });
  });

  it('renders Personal group in Sidebar and My usage / Connect tools pills in developer MobileTopBar', () => {
    stubLocation('/connect');
    const adminHtml = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: makeSession('org_admin') },
          createElement(Sidebar, {
            mobileOpen: false,
            onCloseMobile: () => {},
            onOpenSearch: () => {},
            onSignOut: () => {},
            signingOut: false,
          }),
        ),
      ),
    );
    expect(adminHtml).toContain('Personal');
    expect(adminHtml).toContain('data-testid="nav-me"');
    expect(adminHtml).toContain('data-testid="nav-connect"');
    expect(adminHtml).toContain('My usage');
    expect(adminHtml).toContain('Connect tools');

    const devTopBarHtml = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: makeSession('developer') },
          createElement(MobileTopBar, {
            hasMenu: false,
            onOpenMenu: () => {},
            onSignOut: () => {},
            signingOut: false,
          }),
        ),
      ),
    );
    expect(devTopBarHtml).toContain('data-testid="developer-top-nav"');
    expect(devTopBarHtml).toContain('data-testid="top-nav-me"');
    expect(devTopBarHtml).toContain('data-testid="top-nav-connect"');
    expect(devTopBarHtml).toContain('aria-current="page"');
  });

  it('separates DeveloperPortalPage (/me) from ConnectToolsPage (/connect) cleanly', () => {
    const devPortalSrc = readFileSync(
      resolve(import.meta.dirname, '../pages/DeveloperPortalPage.tsx'),
      'utf8',
    );
    expect(devPortalSrc).not.toContain('ConnectLaptopCard');
    expect(devPortalSrc).not.toContain('MyDevicesCard');
    expect(devPortalSrc).not.toContain('LegacyKeysCard');
    expect(devPortalSrc).toContain("page: 'connect'");
    expect(devPortalSrc).toContain('portal-connect-callout');

    const connectPageSrc = readFileSync(
      resolve(import.meta.dirname, '../pages/ConnectToolsPage.tsx'),
      'utf8',
    );
    expect(connectPageSrc).toContain('data-testid="connect-tools-page"');
    expect(connectPageSrc).toContain('ConnectLaptopCard');
    expect(connectPageSrc).toContain('MyDevicesCard');
    expect(connectPageSrc).not.toContain('LegacyKeysCard');
    expect(connectPageSrc).toContain('btn-connect-to-my-usage');
    expect(connectPageSrc).not.toContain('MyRunningTotalCard');
    expect(connectPageSrc).not.toContain('MyOutlook');
    expect(connectPageSrc).not.toContain('RecentRequestsCard');
  });
});

describe('Unified 4-layer scope UX (Org -> Unit -> Team -> 1 Person)', () => {
  it('caches person metadata cleanly and shows level prefix + Reset button in ScopePickers', () => {
    rememberScopedPerson({
      userId: 'user-maya',
      displayName: 'Maya Chen',
      email: 'maya@acme.com',
      orgId: 'org-acme',
      buId: 'bu-platform',
      buName: 'Platform Engineering',
      teamId: 'team-core',
      teamName: 'Core Runtime',
    });
    expect(getCachedScopedPerson('user-maya')).toMatchObject({
      userId: 'user-maya',
      displayName: 'Maya Chen',
      email: 'maya@acme.com',
      teamName: 'Core Runtime',
    });

    stubLocation('/costs', '?scopeType=user&scopeId=user-maya');
    const personScopedHtml = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: makeSession('org_admin') },
          createElement(ScopePickers, { periods: 'all' }),
        ),
      ),
    );
    expect(personScopedHtml).toContain('data-testid="scope-picker-level-tag"');
    expect(personScopedHtml).toContain('>Person<');
    expect(personScopedHtml).toContain('Maya Chen');
    expect(personScopedHtml).not.toContain('Selected user');
    expect(personScopedHtml).toContain('data-testid="scope-picker-reset"');
    expect(personScopedHtml).toContain('aria-label="Reset scope"');

    // On default Org scope, Reset button is hidden and level tag says Org
    stubLocation('/costs');
    const orgScopedHtml = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: makeSession('org_admin') },
          createElement(ScopePickers, { periods: 'all' }),
        ),
      ),
    );
    expect(orgScopedHtml).toContain('>Org<');
    expect(orgScopedHtml).toContain('Acme Corp');
    expect(orgScopedHtml).not.toContain('data-testid="scope-picker-reset"');
  });

  it('renders PersonScopeBanner with clickable Org -> Unit -> Team trail and deep-dive pills', () => {
    rememberScopedPerson({
      userId: 'user-maya',
      displayName: 'Maya Chen',
      email: 'maya@acme.com',
      orgId: 'org-acme',
      buId: 'bu-platform',
      buName: 'Platform Engineering',
      teamId: 'team-core',
      teamName: 'Core Runtime',
    });

    stubLocation('/costs', '?scopeType=user&scopeId=user-maya');
    const bannerHtml = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: makeSession('org_admin') },
          createElement(PersonScopeBanner),
        ),
      ),
    );
    expect(bannerHtml).toContain('data-testid="person-scope-banner"');
    expect(bannerHtml).toContain('Maya Chen');
    expect(bannerHtml).toContain('maya@acme.com');
    expect(bannerHtml).toContain('data-testid="person-crumb-org"');
    expect(bannerHtml).toContain('Acme Corp');
    expect(bannerHtml).toContain('data-testid="person-crumb-bu"');
    expect(bannerHtml).toContain('Platform Engineering');
    expect(bannerHtml).toContain('data-testid="person-crumb-team"');
    expect(bannerHtml).toContain('Core Runtime');
    expect(bannerHtml).toContain('data-testid="person-jump-overview"');
    expect(bannerHtml).toContain('data-testid="person-jump-requests"');
    expect(bannerHtml).toContain('data-testid="person-jump-tools"');
    expect(bannerHtml).toContain('data-testid="person-jump-deep-dive"');
    expect(bannerHtml).toContain('data-testid="person-jump-models"');
    expect(bannerHtml).toContain('Reset to org');

    // Does not render when scoped to org
    stubLocation('/costs');
    const orgHtml = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: makeSession('org_admin') },
          createElement(PersonScopeBanner),
        ),
      ),
    );
    expect(orgHtml).toBe('');
  });

  it('renders AsyncScopePicker level tag and directory edit trigger for person names in PeopleTable', () => {
    const pickerHtml = renderToStaticMarkup(
      createElement(AsyncScopePicker, {
        tree: SAMPLE_TREE,
        value: { scopeType: 'team', scopeId: 'team-core', label: 'Core Runtime' },
        allowedScopeTypes: ['org', 'bu', 'team', 'user'],
        onChange: () => {},
      }),
    );
    expect(pickerHtml).toContain('data-testid="scope-picker-level-tag"');
    expect(pickerHtml).toContain('>Team<');
    expect(pickerHtml).toContain('Core Runtime');

    const person = {
      userId: 'user-maya',
      email: 'maya@acme.com',
      displayName: 'Maya Chen',
      idpProvider: 'entra_id',
      orgId: 'org-acme',
      buId: 'bu-platform',
      buName: 'Platform Engineering',
      teamId: 'team-core',
      teamName: 'Core Runtime',
      role: 'developer',
      userStatus: 'active',
      status: 'healthy',
      effectiveStatus: 'healthy',
      monthlySpendUsd: 42,
      effectiveLimitUsd: 100,
      utilizationPct: 42,
      requestCount: 120,
      activeKeyCount: 0,
      policy: { monthlyUncapped: false, alertPct1: 70, downgradePct: 90, hardStopPct: 100 },
    } as unknown as DirectoryPerson;

    const tableHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(PeopleTable, {
          people: [person],
          sort: 'name_asc',
          onSort: () => {},
          actions: () => ({ items: [], onEdit: () => {} }),
        }),
      ),
    );
    expect(tableHtml).toContain('data-testid="people-name-btn-user-maya"');
    expect(tableHtml).toContain('data-testid="btn-edit-user-user-maya"');
    expect(tableHtml).toContain('>Edit<');
    expect(tableHtml).not.toContain('href="/costs?scopeType=user');
  });
});
