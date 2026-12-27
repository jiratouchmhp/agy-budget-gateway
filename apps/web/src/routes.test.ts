import { describe, expect, it } from 'vitest';
import type { UserRole } from '@agy/shared';
import {
  MENU,
  PAGES,
  ROUTE_PARAMS,
  SCOPED_PAGES,
  activeView,
  allowedViews,
  canOpenPage,
  defaultView,
  normalizeRoute,
  parseRoute,
  resolveAllowedRoute,
  routeHref,
  sameRoute,
  startRoute,
  translateOldAddress,
  withStickyScope,
  type AccessContext,
  type PageId,
  type Route,
} from './routes';
import {
  formatAuthMethodLabel,
  formatAuthModeLabel,
  formatRoleLabel,
  formatScopeLabel,
} from './utils/format';

const ALL_PAGES = Object.keys(PAGES) as PageId[];
const ALL_ROLES: UserRole[] = [
  'org_admin',
  'bu_admin',
  'team_manager',
  'finops_viewer',
  'security_auditor',
  'developer',
];

function ctx(role: UserRole | null, canTestModels = true): AccessContext {
  return { role, canTestModels };
}

function assertTranslatesWithoutLoop(
  search: string,
  expectedHref: string,
  hash = '',
): Route {
  const translated = translateOldAddress(search, hash);
  expect(translated, `Expected "${search}${hash}" to translate to "${expectedHref}"`).not.toBeNull();
  const route = translated!;
  const href = routeHref(route);
  expect(href).toBe(expectedHref);

  // Round-trip through parseRoute and confirm zero re-translation loop.
  const url = new URL(href, 'https://console.example');
  const reparsed = parseRoute(url.pathname, url.search);
  expect(reparsed).toEqual(route);
  expect(sameRoute(reparsed!, route)).toBe(true);
  expect(translateOldAddress(url.search, url.hash)).toBeNull();
  return route;
}

describe('parseRoute and routeHref round-trips', () => {
  it('round-trips every page and every view cleanly', () => {
    for (const page of ALL_PAGES) {
      const spec = PAGES[page];
      const base = normalizeRoute({ page });
      const baseHref = routeHref(base);
      expect(baseHref).toBe(`/${page}`);
      expect(parseRoute(`/${page}`, '')).toEqual(base);

      if (spec.views.length === 0) {
        expect(defaultView(page)).toBeNull();
        expect(activeView(base)).toBeNull();
        continue;
      }

      const firstView = spec.views[0].id;
      expect(defaultView(page)).toBe(firstView);
      expect(activeView(base)).toBe(firstView);

      // Default view normalizes to view: null and omits the view path segment
      expect(routeHref({ page, view: firstView })).toBe(`/${page}`);
      expect(parseRoute(`/${page}/${firstView}`, '')).toEqual(base);

      for (const view of spec.views.slice(1)) {
        const expected = normalizeRoute({ page, view: view.id });
        const href = routeHref(expected);
        expect(href).toBe(`/${page}/${view.id}`);
        expect(parseRoute(`/${page}/${view.id}`, '')).toEqual(expected);
        expect(activeView(expected)).toBe(view.id);
      }
    }
  });

  it('round-trips all allowed ROUTE_PARAMS and drops unknown params', () => {
    const params = {
      month: '2026-12',
      range: '30d',
      from: '2026-11-01',
      to: '2026-11-15',
      source: 'litellm',
      scopeType: 'team',
      scopeId: 'team-platform',
      status: 'blocked',
      kind: 'security',
      item: 'req-42',
      role: 'bu_admin',
      q: 'jordan',
      action: 'topup',
      scope: 'user_monthly',
      chart: 'tokens',
      app: 'vscode',
      spend: '0.5-1.25',
      day: '2026-12-22',
      connect: 'ide',
      editor: 'vscode',
    };
    const route = normalizeRoute({ page: 'costs', view: 'requests', params });
    const href = routeHref(route);
    const url = new URL(href, 'https://console.example');

    for (const name of ROUTE_PARAMS) {
      expect(url.searchParams.get(name)).toBe(params[name]);
    }

    const withExtra = `${url.search}&unknown=1&foo=bar`;
    expect(parseRoute(url.pathname, withExtra)).toEqual(route);

    expect(parseRoute('/me', '?connect=ide&from=extension&editor=vscode')).toEqual({
      page: 'me',
      view: null,
      params: { connect: 'ide', from: 'extension', editor: 'vscode' },
    });
    expect(parseRoute('/connect', '?connect=ide&from=extension&editor=vscode')).toEqual({
      page: 'connect',
      view: null,
      params: { connect: 'ide', from: 'extension', editor: 'vscode' },
    });
  });

  it('falls back to the default view when an unknown view segment is given', () => {
    expect(parseRoute('/costs/nonexistent', '?month=2026-12')).toEqual({
      page: 'costs',
      view: null,
      params: { month: '2026-12' },
    });
    expect(parseRoute('/access/bogus-tab', '')).toEqual({
      page: 'access',
      view: null,
      params: {},
    });
    expect(parseRoute('/home/extra', '')).toEqual({
      page: 'home',
      view: null,
      params: {},
    });
  });

  it('returns null for unknown pages, root /, or deep nested paths', () => {
    expect(parseRoute('/', '')).toBeNull();
    expect(parseRoute('/unknown', '')).toBeNull();
    expect(parseRoute('/costs/requests/extra', '')).toBeNull();
  });

  it('drops incomplete scope or custom date pairs', () => {
    expect(parseRoute('/costs', '?scopeType=team')).toEqual({
      page: 'costs',
      view: null,
      params: {},
    });
    expect(parseRoute('/costs', '?scopeId=team-1')).toEqual({
      page: 'costs',
      view: null,
      params: {},
    });
    expect(parseRoute('/costs', '?range=custom&from=2026-11-01')).toEqual({
      page: 'costs',
      view: null,
      params: { range: 'custom' },
    });
    expect(parseRoute('/costs', '?range=custom&from=2026-11-01&to=2026-11-15')).toEqual({
      page: 'costs',
      view: null,
      params: { range: 'custom', from: '2026-11-01', to: '2026-11-15' },
    });
  });
});

describe('translateOldAddress legacy URL compatibility', () => {
  it('translates every legacy address from the plan, UI checks, API, gateway, client, and docs with zero loops', () => {
    const cases: Array<[string, string, string?]> = [
      // Dashboard & FinOps tabs
      ['?tab=dashboard', '/home'],
      ['?tab=dashboard&month=2026-11', '/home?month=2026-11'],
      ['?tab=dashboard&range=30d', '/home'],
      [
        '?tab=dashboard&range=30d&scopeType=team&scopeId=team-cloud-infra',
        '/costs?range=30d&scopeType=team&scopeId=team-cloud-infra',
      ],
      ['?tab=overview', '/home'],
      ['?tab=usage&scopeType=bu&scopeId=bu-eng', '/costs?scopeType=bu&scopeId=bu-eng'],
      ['?tab=analytics&dashTab=efficiency', '/savings'],
      ['?tab=dashboard&dashTab=efficiency', '/savings'],
      [
        '?tab=dashboard&dashTab=efficiency&range=30d&scopeType=bu&scopeId=bu-1',
        '/savings?range=30d&scopeType=bu&scopeId=bu-1',
      ],
      ['?tab=dashboard&dashTab=simulator', '/savings/plan'],
      ['?tab=dashboard&dashTab=tools', '/adoption/tools'],
      ['?tab=dashboard&dashTab=chargeback', '/chargeback'],
      ['?dashTab=efficiency', '/savings'],
      ['?dashTab=simulator', '/savings/plan'],

      // Budgets, People, Approvals (including apps/api/src/routes/topups.ts)
      ['?mode=admin&tab=budgets&sub=structure', '/budgets'],
      ['?tab=budgets&status=blocked', '/budgets?status=blocked'],
      ['?tab=hierarchy', '/budgets'],
      ['?tab=budgets&sub=people&status=blocked', '/people?status=blocked'],
      ['?tab=budgets&sub=people&role=bu_admin&q=alice', '/people?status=&role=bu_admin&q=alice'.replace('status=&', '')],
      ['?tab=people&q=jordan', '/people?q=jordan'],
      ['?tab=budgets&sub=approvals', '/inbox?kind=request'],
      ['?tab=topups', '/inbox?kind=request'],
      ['?tab=approvals', '/inbox?kind=request'],

      // Gateway, Models, System Health, Settings, Guardrails (including SystemHealthPage & old App.tsx)
      ['?tab=gateway&sub=models&view=catalog', '/models'],
      ['?tab=gateway&sub=models&view=vault', '/models/credentials'],
      ['?tab=models&view=vault', '/models/credentials'],
      ['?tab=gateway&sub=console', '/models/test'],
      ['?tab=simulator', '/models/test'],
      ['?tab=console', '/models/test'],
      ['?tab=gateway&sub=health', '/health'],
      ['?tab=health', '/health'],
      ['?tab=gateway&sub=ops', '/guardrails'],
      ['?tab=gateway&sub=ops&view=guardrails', '/guardrails'],
      ['?tab=gateway&sub=ops&view=workstation', '/settings/workstations'],
      ['?tab=gateway&sub=ops&view=distribution', '/settings/distribution'],
      ['?tab=gateway&sub=ops&view=telemetry', '/settings/notifications'],
      ['?tab=gateway&sub=ops&settingsTab=workstation', '/settings/workstations'],
      ['?tab=gateway&sub=ops&settingsTab=distribution', '/settings/distribution'],
      ['?tab=gateway&sub=ops&settingsTab=telemetry', '/settings/notifications'],
      ['?tab=ops', '/guardrails'],
      ['?tab=ops&view=telemetry', '/settings/notifications'],
      ['?tab=settings&settingsTab=workstation', '/settings/workstations'],
      ['?tab=settings&sub=general', '/settings'],
      ['?tab=settings&sub=data', '/settings/data'],
      ['?settingsTab=distribution', '/settings/distribution'],

      // Identity, Access, Keys, Workloads, Tokens, Reviews, Audit (including alertDispatcher.ts)
      ['?tab=access', '/access'],
      ['?tab=access&sub=identity', '/access'],
      ['?tab=identity', '/access'],
      ['?tab=access&sub=roles', '/access/roles'],
      ['?tab=roles', '/access/roles'],
      ['?tab=access&sub=keys', '/access/devices'],
      ['?tab=access&sub=keys&view=devices', '/access/devices'],
      ['?tab=access&sub=keys&view=keys', '/access/keys'],
      ['?tab=access&sub=keys&view=workloads', '/access/workloads'],
      ['?tab=access&sub=keys&view=admin_tokens', '/access/tokens'],
      ['?tab=access&sub=keys&view=access_reviews', '/access/reviews'],
      ['?tab=keys&view=admin_tokens', '/access/tokens'],
      ['?tab=access&sub=audit&plane=finops', '/costs/requests'],
      ['?tab=access&sub=audit&plane=tools', '/costs/tools'],
      ['?tab=access&sub=audit&plane=soc', '/audit'],
      ['?tab=access&sub=audit&plane=alerts', '/audit/alerts'],
      ['?tab=access&sub=audit&plane=admin', '/audit/changes'],
      ['?tab=audit&plane=soc', '/audit'],
      ['?plane=alerts', '/audit/alerts'],

      // Developer portal & top-up deep links (gateway/callbacks.py, liveGateway.ts, personalUsageService.ts, VSIX, docs)
      ['?mode=portal', '/me'],
      ['?tab=portal', '/me'],
      ['?mode=portal&action=topup', '/me?action=topup'],
      ['?mode=portal&action=topup&scope=user_monthly', '/me?action=topup&scope=user_monthly'],
      ['?mode=portal&action=topup&scope=team', '/me?action=topup&scope=team'],
      ['?mode=portal', '/me?action=topup', '#topup'],
      ['?mode=portal&tab=portal', '/me?action=topup', '#topup'],
      ['?mode=portal', '/me?action=topup&scope=team', '#topup?scope=team'],
      ['', '/me?action=topup', '#topup'],
      ['', '/me?action=topup&scope=user_monthly', '#/topup?scope=user_monthly'],
    ];

    for (const [search, expected, hash] of cases) {
      assertTranslatesWithoutLoop(search, expected, hash ?? '');
    }
  });

  it('handles query parameter names and values case-insensitively', () => {
    assertTranslatesWithoutLoop('?TAB=Dashboard&dashtab=EFFICIENCY', '/savings');
    assertTranslatesWithoutLoop('?tab=dashboard&DASHTAB=Simulator&RANGE=30D&SCOPETYPE=BU&SCOPEID=bu-Core', '/savings/plan?range=30d&scopeType=bu&scopeId=bu-Core');
    assertTranslatesWithoutLoop('?tab=gateway&sub=ops&settingstab=TELEMETRY', '/settings/notifications');
    assertTranslatesWithoutLoop('?tab=gateway&sub=ops&SETTINGSTAB=Workstation', '/settings/workstations');
    assertTranslatesWithoutLoop('?MODE=PORTAL&ACTION=TOPUP&SCOPE=user_monthly', '/me?action=topup&scope=user_monthly');
    assertTranslatesWithoutLoop('?tab=access&sub=audit&PLANE=ALERTS', '/audit/alerts');
  });

  it('leaves device approval links and plain / untouched (returns null)', () => {
    expect(translateOldAddress('', '')).toBeNull();
    expect(translateOldAddress('?mode=approve-device&enrollmentId=enr-123&userCode=ABCD-EFGH')).toBeNull();
    expect(translateOldAddress('?MODE=approve-device&enrollmentId=enr-123')).toBeNull();
    expect(translateOldAddress('?auth_error=access_denied')).toBeNull();
  });
});

describe('withStickyScope', () => {
  it('carries month, scopeType, and scopeId between FinOps and Models scoped pages', () => {
    expect(SCOPED_PAGES.has('models')).toBe(true);
    const from = normalizeRoute({
      page: 'costs',
      params: { month: '2026-11', scopeType: 'bu', scopeId: 'bu-1', range: '30d' },
    });
    for (const target of SCOPED_PAGES) {
      const next = normalizeRoute(withStickyScope(from, { page: target }));
      expect(next.params).toEqual({ month: '2026-11', scopeType: 'bu', scopeId: 'bu-1' });
    }
  });

  it('does not leak sticky scope onto non-scoped pages and lets destination params win', () => {
    const from = normalizeRoute({
      page: 'costs',
      params: { month: '2026-11', scopeType: 'bu', scopeId: 'bu-1' },
    });
    expect(normalizeRoute(withStickyScope(from, { page: 'budgets' })).params).toEqual({});
    expect(
      normalizeRoute(withStickyScope(from, { page: 'savings', params: { month: '2026-12' } })).params,
    ).toEqual({ month: '2026-12', scopeType: 'bu', scopeId: 'bu-1' });
  });
});

describe('role access rules, views, and start pages', () => {
  it('maps every one of the 6 roles to the right start page', () => {
    expect(routeHref(startRoute(ctx('org_admin'), 0))).toBe('/home');
    expect(routeHref(startRoute(ctx('org_admin'), 12))).toBe('/home');
    expect(routeHref(startRoute(ctx('bu_admin'), 5))).toBe('/home');
    expect(routeHref(startRoute(ctx('finops_viewer'), 3))).toBe('/home');
    expect(routeHref(startRoute(ctx('team_manager'), 0))).toBe('/home');
    expect(routeHref(startRoute(ctx('team_manager'), 1))).toBe('/inbox');
    expect(routeHref(startRoute(ctx('security_auditor'), 0))).toBe('/inbox?kind=security');
    expect(routeHref(startRoute(ctx('security_auditor'), 4))).toBe('/inbox?kind=security');
    expect(routeHref(startRoute(ctx('developer'), 0))).toBe('/me');
    expect(routeHref(startRoute(ctx(null), 0))).toBe('/me');
  });

  it('enforces page access per role', () => {
    // Org admin sees every page
    for (const page of ALL_PAGES) {
      expect(canOpenPage(page, ctx('org_admin'))).toBe(true);
    }

    // Developer sees /me and /connect
    for (const page of ALL_PAGES) {
      expect(canOpenPage(page, ctx('developer'))).toBe(page === 'me' || page === 'connect');
    }

    // Security auditor cannot open FinOps optimization/budgets/people/models/guardrails/settings
    for (const blocked of [
      'savings',
      'adoption',
      'chargeback',
      'budgets',
      'people',
      'models',
      'guardrails',
      'settings',
    ] as PageId[]) {
      expect(canOpenPage(blocked, ctx('security_auditor'))).toBe(false);
    }
    for (const allowed of ['inbox', 'audit', 'health', 'access', 'costs', 'me', 'connect'] as PageId[]) {
      expect(canOpenPage(allowed, ctx('security_auditor'))).toBe(true);
    }

    // Team manager & FinOps viewer cannot open guardrails or settings
    expect(canOpenPage('guardrails', ctx('team_manager'))).toBe(false);
    expect(canOpenPage('settings', ctx('team_manager'))).toBe(false);
    expect(canOpenPage('health', ctx('team_manager'))).toBe(false);
    expect(canOpenPage('guardrails', ctx('finops_viewer'))).toBe(false);
    expect(canOpenPage('settings', ctx('finops_viewer'))).toBe(false);
    expect(canOpenPage('health', ctx('finops_viewer'))).toBe(true);
    expect(canOpenPage('guardrails', ctx('bu_admin'))).toBe(true);
    expect(canOpenPage('settings', ctx('bu_admin'))).toBe(true);
  });

  it('filters page views accurately by role and model-testing availability', () => {
    expect(allowedViews('models', ctx('org_admin', true)).map((v) => v.id)).toEqual([
      'catalog',
      'routing',
      'garden',
      'credentials',
      'test',
    ]);
    expect(
      allowedViews('models', { role: 'org_admin', canTestModels: true, modelGardenMaasOnly: true }).map((v) => v.id),
    ).toEqual(['catalog', 'routing', 'garden', 'test']);
    expect(allowedViews('models', ctx('org_admin', false)).map((v) => v.id)).toEqual([
      'catalog',
      'routing',
      'garden',
      'credentials',
    ]);
    expect(allowedViews('models', ctx('bu_admin', true)).map((v) => v.id)).toEqual([
      'catalog',
      'routing',
      'garden',
      'test',
    ]);
    expect(allowedViews('models', ctx('team_manager', true)).map((v) => v.id)).toEqual([
      'catalog',
      'routing',
      'test',
    ]);
    expect(allowedViews('models', ctx('team_manager', false)).map((v) => v.id)).toEqual([
      'catalog',
      'routing',
    ]);
    expect(allowedViews('models', ctx('finops_viewer', true)).map((v) => v.id)).toEqual([
      'catalog',
      'routing',
    ]);
    expect(routeHref({ page: 'models', view: 'routing' })).toBe('/models/routing');
    expect(parseRoute('/models/routing', '')).toEqual({
      page: 'models',
      view: 'routing',
      params: {},
    });

    expect(allowedViews('access', ctx('security_auditor')).map((v) => v.id)).toEqual([
      'roles',
      'reviews',
    ]);
    expect(allowedViews('access', ctx('team_manager')).map((v) => v.id)).toEqual([
      'roles',
      'devices',
    ]);
    expect(
      allowedViews('access', { ...ctx('team_manager'), allowPhase1StaticKeys: true }).map((v) => v.id),
    ).toEqual(['roles', 'devices', 'keys']);
    expect(
      allowedViews('access', { ...ctx('team_manager'), activePhase1KeyCount: 2 }).map((v) => v.id),
    ).toEqual(['roles', 'devices', 'keys']);
    expect(allowedViews('access', ctx('finops_viewer')).map((v) => v.id)).toEqual(['roles']);
    expect(PAGES.settings.views.find((v) => v.id === 'distribution')?.label).toBe('Extension');

    expect(allowedViews('audit', ctx('security_auditor')).map((v) => v.id)).toEqual([
      'security',
      'alerts',
      'changes',
    ]);
    expect(allowedViews('audit', ctx('team_manager')).map((v) => v.id)).toEqual([
      'alerts',
      'requests',
    ]);
    expect(allowedViews('audit', ctx('finops_viewer')).map((v) => v.id)).toEqual([
      'alerts',
      'requests',
    ]);

    expect(allowedViews('budgets', ctx('org_admin')).map((v) => v.id)).toEqual([
      'allocations',
      'structure',
    ]);
    expect(routeHref({ page: 'budgets', view: 'allocations' })).toBe('/budgets');
    expect(routeHref({ page: 'budgets', view: 'structure' })).toBe('/budgets/structure');
    expect(parseRoute('/budgets/structure', '')).toEqual({
      page: 'budgets',
      view: 'structure',
      params: {},
    });
  });

  it('resolves disallowed routes to the nearest allowed view or start page', () => {
    // Disallowed page falls back to role start page
    expect(
      routeHref(resolveAllowedRoute(normalizeRoute({ page: 'settings' }), ctx('developer'))),
    ).toBe('/me');
    expect(
      routeHref(resolveAllowedRoute(normalizeRoute({ page: 'budgets' }), ctx('security_auditor'))),
    ).toBe('/inbox?kind=security');
    expect(
      routeHref(resolveAllowedRoute(normalizeRoute({ page: 'settings' }), ctx('team_manager'), 3)),
    ).toBe('/inbox');
    expect(
      routeHref(resolveAllowedRoute(normalizeRoute({ page: 'settings' }), ctx('team_manager'), 0)),
    ).toBe('/home');

    // Disallowed view on an allowed page falls back to first allowed view of that page
    expect(
      routeHref(
        resolveAllowedRoute(
          normalizeRoute({ page: 'models', view: 'credentials' }),
          ctx('bu_admin'),
        ),
      ),
    ).toBe('/models');
    expect(
      routeHref(
        resolveAllowedRoute(normalizeRoute({ page: 'access', view: 'tokens' }), ctx('team_manager')),
      ),
    ).toBe('/access/roles');
    expect(
      routeHref(
        resolveAllowedRoute(normalizeRoute({ page: 'audit', view: 'security' }), ctx('finops_viewer')),
      ),
    ).toBe('/audit/alerts');
  });

  it('ensures every role can open its own startRoute and MENU only lists valid pages', () => {
    for (const group of MENU) {
      for (const page of group.pages) {
        expect(PAGES[page]).toBeDefined();
      }
    }
    for (const role of ALL_ROLES) {
      for (const waiting of [0, 5]) {
        const start = startRoute(ctx(role), waiting);
        expect(canOpenPage(start.page, ctx(role))).toBe(true);
        expect(resolveAllowedRoute(start, ctx(role), waiting)).toEqual(start);
      }
    }
  });
});

describe('plain-language formatters', () => {
  it('uses plain human labels without internal jargon', () => {
    expect(formatAuthMethodLabel('phase1_portal')).toBe('Key');
    expect(formatAuthMethodLabel('phase2_broker')).toBe('Secure connection');
    expect(formatAuthMethodLabel('citizen_dpop')).toBe('Secure connection');
    expect(formatAuthMethodLabel('mtls_cert')).toBe('Device certificate');
    expect(formatAuthMethodLabel('direct_paygo')).toBe('Direct Vertex AI');

    expect(formatScopeLabel('bu')).toBe('Business unit');
    expect(formatScopeLabel('bu_monthly')).toBe('Unit monthly');
    expect(formatScopeLabel('user')).toBe('Person');

    expect(formatRoleLabel('org_admin')).toBe('Organization admin');
    expect(formatRoleLabel('bu_admin')).toBe('Unit admin');
    expect(formatRoleLabel('security_auditor')).toBe('Security auditor');

    expect(formatAuthModeLabel('gcp_identity')).toBe('Google sign-in');
  });
});

describe('chart choice in the address', () => {
  it('keeps the chosen chart when a link is shared, and does not carry it to another page', () => {
    const route = normalizeRoute({ page: 'home', params: { month: '2026-11', chart: 'saved' } });
    expect(routeHref(route)).toBe('/home?month=2026-11&chart=saved');
    expect(parseRoute('/home', '?month=2026-11&chart=saved')).toEqual(route);
    expect(withStickyScope(route, { page: 'costs' }).params).toEqual({ month: '2026-11' });
  });
});
