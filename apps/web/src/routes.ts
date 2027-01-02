/**
 * Every screen has one address: `/<page>/<view>?<filters>`.
 *
 * This file is plain TypeScript with no React in it, so the address rules can be tested on their own.
 * Addresses from earlier releases (`/?tab=budgets&sub=approvals`) are translated by `translateOldAddress`,
 * so bookmarks, emails and chat messages that people already have keep working.
 */
import { getRoleCapabilities, type UserRole } from '@agy/shared';
import { isSafeRelativePath } from './utils/url';

export type PageId =
  | 'home'
  | 'inbox'
  | 'costs'
  | 'savings'
  | 'adoption'
  | 'chargeback'
  | 'budgets'
  | 'models'
  | 'guardrails'
  | 'organization'
  | 'people'
  | 'access'
  | 'audit'
  | 'health'
  | 'settings'
  | 'me'
  | 'connect';

export interface PageView {
  id: string;
  label: string;
}

export interface PageSpec {
  label: string;
  /** The first view is the page's default and has no segment in the address. */
  views: readonly PageView[];
}

export const PAGES: Record<PageId, PageSpec> = {
  home: { label: 'Home', views: [] },
  inbox: { label: 'Inbox', views: [] },
  costs: {
    label: 'Costs',
    views: [
      { id: 'overview', label: 'Overview' },
      { id: 'people', label: 'By person' },
      { id: 'deep-dive', label: 'Sessions & attribution' },
      { id: 'requests', label: 'Requests' },
      { id: 'tools', label: 'Tool & MCP logs' },
    ],
  },
  savings: {
    label: 'Savings',
    views: [
      { id: 'opportunities', label: 'Opportunities' },
      { id: 'plan', label: 'Scenario planner' },
    ],
  },
  adoption: {
    label: 'Adoption and value',
    views: [
      { id: 'people', label: 'Engagement & ROI' },
      { id: 'tools', label: 'Tools & agents' },
    ],
  },
  chargeback: {
    label: 'Chargeback',
    views: [
      { id: 'close', label: 'Monthly close' },
      { id: 'contracts', label: 'Contracts & commitments' },
      { id: 'history', label: 'History & digests' },
    ],
  },
  budgets: {
    label: 'Budgets',
    views: [
      { id: 'allocations', label: 'Pools & allowances' },
      { id: 'users', label: 'User caps' },
      { id: 'policies', label: 'Policies & thresholds' },
      { id: 'requests', label: 'Top-up requests' },
    ],
  },
  models: {
    label: 'Models',
    views: [
      { id: 'catalog', label: 'Catalog' },
      { id: 'garden', label: 'Model Garden MaaS' },
      { id: 'routing', label: 'Routing & fallbacks' },
      { id: 'analytics', label: 'Performance & usage' },
      { id: 'evaluations', label: 'Evaluations' },
      { id: 'credentials', label: 'Provider keys' },
    ],
  },
  guardrails: {
    label: 'Guardrails',
    views: [
      { id: 'protection', label: 'Prompt protection' },
      { id: 'tools', label: 'Tools & rate limits' },
      { id: 'simulator', label: 'Policy simulator' },
    ],
  },
  organization: { label: 'Units & teams', views: [] },
  people: { label: 'People', views: [] },
  access: {
    label: 'Identity and access',
    views: [
      { id: 'sources', label: 'Sign-in' },
      { id: 'roles', label: 'Roles' },
      { id: 'devices', label: 'Devices' },
      { id: 'automation', label: 'Automation' },
      { id: 'reviews', label: 'Access reviews' },
    ],
  },
  audit: {
    label: 'Audit log',
    views: [
      { id: 'security', label: 'Security findings' },
      { id: 'changes', label: 'Admin changes' },
      { id: 'alerts', label: 'Alerts history' },
    ],
  },
  health: { label: 'System health', views: [] },
  settings: {
    label: 'Settings',
    views: [
      { id: 'general', label: 'General' },
      { id: 'notifications', label: 'Notifications' },
      { id: 'workstations', label: 'Workstations & extension' },
      { id: 'data', label: 'Usage data' },
    ],
  },
  me: { label: 'My usage', views: [] },
  connect: { label: 'Connect tools', views: [] },
};

export interface MenuGroup {
  label: string | null;
  pages: readonly PageId[];
}

export const MENU: readonly MenuGroup[] = [
  { label: null, pages: ['home', 'inbox'] },
  { label: 'FinOps', pages: ['costs', 'savings', 'adoption', 'chargeback'] },
  { label: 'Governance', pages: ['budgets', 'models', 'guardrails'] },
  { label: 'Organization', pages: ['organization', 'people'] },
  { label: 'Admin', pages: ['access', 'audit', 'health', 'settings'] },
];

/** Filters that may appear in an address. Anything else is dropped. */
export const ROUTE_PARAMS = [
  'month',
  'range',
  'from',
  'to',
  'source',
  'scopeType',
  'scopeId',
  'teamId',
  'status',
  'kind',
  'item',
  'role',
  'q',
  'sort',
  'action',
  'scope',
  'chart',
  'app',
  'spend',
  'day',
  'connect',
  'editor',
  'run',
] as const;

/** Cross-page handoff query parameters (e.g. Evaluations → Routing / Scenario planner). */
export const HANDOFF_ROUTE_PARAMS = [
  'targetModel',
  'sourceModel',
  'shiftPct',
  'evalRun',
] as const;

export const ALL_ROUTE_PARAMS = [...ROUTE_PARAMS, ...HANDOFF_ROUTE_PARAMS] as const;

export type RouteParamName = (typeof ALL_ROUTE_PARAMS)[number];
export type RouteParams = Partial<Record<RouteParamName, string>>;

export interface Route {
  page: PageId;
  /** `null` means the page's default view (or that the page has no views). */
  view: string | null;
  params: RouteParams;
}

export interface RouteInput {
  page: PageId;
  view?: string | null;
  params?: RouteParams;
}

/** The unit, team or person and the month stay selected while moving between these pages. */
export const SCOPED_PAGES: ReadonlySet<PageId> = new Set<PageId>([
  'home',
  'costs',
  'savings',
  'adoption',
  'models',
  'chargeback',
]);
const STICKY_PARAMS: readonly RouteParamName[] = ['month', 'scopeType', 'scopeId'];

function isPageId(value: string): value is PageId {
  return Object.prototype.hasOwnProperty.call(PAGES, value);
}

export function defaultView(page: PageId): string | null {
  return PAGES[page].views[0]?.id ?? null;
}

/** The view that is actually showing, with the default filled in. */
export function activeView(route: Route): string | null {
  return route.view ?? defaultView(route.page);
}

/**
 * Intersects the route's requested view with the views allowed for the current role.
 * Prevents mounting unauthorized default sub-views (and firing 403 storms) before a
 * route redirect effect runs.
 */
export function resolveActiveView(
  route: Route,
  views: readonly PageView[],
  fallback = '',
): string {
  const raw = activeView(route);
  if (raw && views.some((v) => v.id === raw)) return raw;
  return views[0]?.id ?? fallback;
}

const LEGACY_VIEW_ALIASES: Readonly<Record<string, string>> = {
  'access/keys': 'devices',
  'access/workloads': 'automation',
  'access/tokens': 'automation',
};

export function normalizeRoute(input: RouteInput): Route {
  const aliasedView = input.view ? LEGACY_VIEW_ALIASES[`${input.page}/${input.view}`] ?? input.view : input.view;
  const known = PAGES[input.page].views.some((v) => v.id === aliasedView);
  const view = known && aliasedView !== defaultView(input.page) ? (aliasedView as string) : null;
  const params: RouteParams = {};
  for (const name of ALL_ROUTE_PARAMS) {
    const value = input.params?.[name]?.trim();
    if (value) params[name] = value;
  }
  if (Boolean(params.scopeType) !== Boolean(params.scopeId)) {
    delete params.scopeType;
    delete params.scopeId;
  }
  const isConnectExtensionLink =
    (input.page === 'me' || input.page === 'connect') && Boolean(params.connect && params.from);
  if (Boolean(params.from) !== Boolean(params.to) && !isConnectExtensionLink) {
    delete params.from;
    delete params.to;
  }
  return { page: input.page, view, params };
}

export function routeHref(input: RouteInput): string {
  const route = normalizeRoute(input);
  const search = new URLSearchParams();
  for (const name of ALL_ROUTE_PARAMS) {
    const value = route.params[name];
    if (value) search.set(name, value);
  }
  const qs = search.toString();
  return `/${route.page}${route.view ? `/${route.view}` : ''}${qs ? `?${qs}` : ''}`;
}

export function sameRoute(a: RouteInput, b: RouteInput): boolean {
  return routeHref(a) === routeHref(b);
}

function pickParams(search: URLSearchParams, names: readonly RouteParamName[]): RouteParams {
  const out: RouteParams = {};
  for (const name of names) {
    const value = search.get(name)?.trim();
    if (value) out[name] = value;
  }
  return out;
}

const LOWERCASE_PARAMS: ReadonlySet<RouteParamName> = new Set<RouteParamName>([
  'range',
  'source',
  'scopeType',
  'status',
  'action',
]);

function buildCaseInsensitiveParams(search: string): Map<string, string> {
  const byLower = new Map<string, string>();
  for (const [key, value] of new URLSearchParams(search).entries()) {
    const k = key.toLowerCase();
    if (!byLower.has(k)) byLower.set(k, value);
  }
  return byLower;
}

function pickParamsCI(
  byLower: ReadonlyMap<string, string>,
  names: readonly RouteParamName[],
): RouteParams {
  const out: RouteParams = {};
  for (const name of names) {
    const value = byLower.get(name.toLowerCase())?.trim();
    if (value) out[name] = LOWERCASE_PARAMS.has(name) ? value.toLowerCase() : value;
  }
  return out;
}

export const DEVICE_APPROVAL_PATH = '/device';
export const LOGIN_PATH = '/login';

function normalizePathSegment(pathname: string): string {
  const trimmed = pathname.trim().replace(/\/+$/, '');
  return trimmed ? trimmed.toLowerCase() : '/';
}

/** True when the address is the `/device` workstation approval alias or legacy `/?mode=approve-device`. */
export function isDeviceApprovalPath(pathname: string, search = ''): boolean {
  if (normalizePathSegment(pathname) === DEVICE_APPROVAL_PATH) return true;
  const byLower = buildCaseInsensitiveParams(search);
  return (byLower.get('mode') ?? '').trim().toLowerCase() === 'approve-device';
}

/** True when the address points directly to the `/login` sign-in entry route. */
export function isLoginPath(pathname: string): boolean {
  return normalizePathSegment(pathname) === LOGIN_PATH;
}

const TRANSIENT_AUTH_QUERY_PARAMS = new Set([
  'auth_error',
  'email',
  'no_redirect',
  'breakglass',
]);

/**
 * Builds a safe same-origin relative `returnTo` path (e.g. `/device?enrollmentId=...` or `/budgets`)
 * for preserving user intent across OIDC/SAML redirects. Returns `null` for plain `/` or `/login`.
 */
export function buildSafeReturnTo(pathname: string, search = ''): string | null {
  const cleanPath = pathname.trim() || '/';
  if (!isSafeRelativePath(cleanPath)) return null;
  if (search && !isSafeRelativePath(`${cleanPath}${search.startsWith('?') ? search : `?${search}`}`)) {
    return null;
  }

  const params = new URLSearchParams(search);
  for (const key of [...params.keys()]) {
    if (TRANSIENT_AUTH_QUERY_PARAMS.has(key.toLowerCase())) {
      params.delete(key);
    }
  }
  const qs = params.toString();
  const normalized = normalizePathSegment(cleanPath);
  if (normalized === LOGIN_PATH) {
    return null;
  }
  if (normalized === '/' && !qs) {
    return null;
  }
  return qs ? `${cleanPath}?${qs}` : cleanPath;
}

/** Reads a new-style address. Returns `null` when the path is not one of ours. */
export function parseRoute(pathname: string, search: string): Route | null {
  if (isDeviceApprovalPath(pathname, search) || isLoginPath(pathname)) return null;
  const [page = '', view = null, ...rest] = pathname.split('/').filter(Boolean);
  if (!isPageId(page) || rest.length > 0) return null;
  return normalizeRoute({
    page,
    view,
    params: pickParams(new URLSearchParams(search), ALL_ROUTE_PARAMS),
  });
}

/**
 * Translates an address from an earlier release into its new place, keeping the filters that still apply.
 * Returns `null` when the address carries no old navigation (for example a plain `/`).
 * Device approval links (`?mode=approve-device`) are handled by the app itself and are not navigation.
 */
export function translateOldAddress(search: string, hash = ''): Route | null {
  const byLower = buildCaseInsensitiveParams(search);
  const lower = (name: string) => (byLower.get(name.toLowerCase()) ?? '').trim().toLowerCase();
  const hashValue = hash.replace(/^#\/?/, '');
  const [hashPage = '', hashQuery = ''] = hashValue.split('?');
  const hashTab = hashPage.trim().toLowerCase();
  const mode = lower('mode');
  const viewParam = lower('view');
  const subviews = [
    'catalog',
    'vault',
    'devices',
    'keys',
    'workloads',
    'admin_tokens',
    'tokens',
    'automation',
    'access_reviews',
    'guardrails',
    'workstation',
    'distribution',
    'telemetry',
  ];
  const tab = lower('tab') || (subviews.includes(viewParam) ? '' : viewParam) || hashTab;
  const sub = lower('sub');
  const dashTab = lower('dashTab');
  const settingsTab = lower('settingsTab') || lower('settings');
  const plane = lower('plane');
  const to = (page: PageId, view: string | null = null, params: RouteParams = {}): Route =>
    normalizeRoute({ page, view, params });

  if (mode === 'approve-device') return null;

  if (mode === 'portal' || tab === 'portal' || tab === 'topup' || hashTab === 'topup') {
    const params = pickParamsCI(byLower, ['action', 'scope']);
    if (tab === 'topup' || hashTab === 'topup') params.action = 'topup';
    const hashScope = buildCaseInsensitiveParams(hashQuery).get('scope')?.trim();
    if (hashScope && !params.scope) params.scope = hashScope;
    return to('me', null, params);
  }

  const scoped = pickParamsCI(byLower, ['month', 'range', 'source', 'scopeType', 'scopeId']);
  const people = pickParamsCI(byLower, ['status', 'role', 'q']);

  const translateDashboard = (): Route => {
    switch (dashTab) {
      case 'efficiency':
        return to('savings', null, scoped);
      case 'simulator':
        return to('savings', 'plan', scoped);
      case 'tools':
        return to('adoption', 'tools', scoped);
      case 'chargeback':
        return to('chargeback', null, scoped);
      default:
        return scoped.scopeType && scoped.scopeId
          ? to('costs', null, scoped)
          : to('home', null, pickParamsCI(byLower, ['month']));
    }
  };

  switch (tab) {
    case 'dashboard':
    case 'overview':
    case 'usage':
    case 'analytics':
      return translateDashboard();
    case 'budgets':
      if (sub === 'structure') return to('organization');
      if (sub === 'people') return to('people', null, people);
      if (sub === 'approvals') return to('inbox', null, { kind: 'request' });
      return to('budgets', null, pickParamsCI(byLower, ['status']));
    case 'hierarchy':
      if (sub === 'people') return to('people', null, people);
      if (sub === 'approvals') return to('inbox', null, { kind: 'request' });
      return to('organization');
    case 'people':
      return to('people', null, people);
    case 'topups':
    case 'approvals':
      return to('inbox', null, { kind: 'request' });
    case 'gateway':
    case 'models':
      if (sub === 'console') return to('guardrails', 'simulator');
      if (sub === 'health') return to('health');
      if (sub === 'ops') return oldSettingsAddress(settingsTab || viewParam);
      if (viewParam === 'garden') return to('models', 'garden');
      return to('models', viewParam === 'vault' ? 'credentials' : null);
    case 'simulator':
    case 'console':
      return to('guardrails', 'simulator');
    case 'health':
      return to('health');
    case 'ops':
    case 'settings':
      return oldSettingsAddress(settingsTab || viewParam || sub);
    case 'access':
    case 'identity':
      if (sub === 'roles') return to('access', 'roles');
      if (sub === 'keys') return to('access', OLD_KEY_VIEWS[viewParam] ?? 'devices');
      if (sub in OLD_KEY_VIEWS) return to('access', OLD_KEY_VIEWS[sub]);
      if (sub === 'audit') return oldAuditAddress(plane);
      return to('access');
    case 'roles':
      return to('access', 'roles');
    case 'keys':
      return to('access', OLD_KEY_VIEWS[viewParam] ?? 'devices');
    case 'audit':
      return oldAuditAddress(plane);
    case '':
      if (dashTab) return translateDashboard();
      if (settingsTab) return oldSettingsAddress(settingsTab);
      if (plane) return oldAuditAddress(plane);
      return null;
    default:
      return null;
  }
}

const OLD_KEY_VIEWS: Record<string, string> = {
  devices: 'devices',
  keys: 'devices',
  workloads: 'automation',
  admin_tokens: 'automation',
  tokens: 'automation',
  automation: 'automation',
  access_reviews: 'reviews',
  reviews: 'reviews',
};

function oldSettingsAddress(tab: string): Route {
  switch (tab) {
    case 'general':
      return normalizeRoute({ page: 'settings', view: 'general' });
    case 'workstation':
    case 'workstations':
    case 'distribution':
      return normalizeRoute({ page: 'settings', view: 'workstations' });
    case 'telemetry':
    case 'notifications':
      return normalizeRoute({ page: 'settings', view: 'notifications' });
    case 'data':
      return normalizeRoute({ page: 'settings', view: 'data' });
    default:
      return normalizeRoute({ page: 'guardrails' });
  }
}

function oldAuditAddress(plane: string): Route {
  switch (plane) {
    case 'soc':
      return normalizeRoute({ page: 'audit', view: 'security' });
    case 'alerts':
      return normalizeRoute({ page: 'audit', view: 'alerts' });
    case 'admin':
      return normalizeRoute({ page: 'audit', view: 'changes' });
    case 'tools':
      return normalizeRoute({ page: 'costs', view: 'tools' });
    default:
      return normalizeRoute({ page: 'costs', view: 'requests' });
  }
}

/** Keeps the selected unit and month when moving between FinOps pages. */
export function withStickyScope(from: Route, to: RouteInput): RouteInput {
  if (!SCOPED_PAGES.has(from.page) || !SCOPED_PAGES.has(to.page)) return to;
  const kept: RouteParams = {};
  for (const name of STICKY_PARAMS) {
    const value = from.params[name];
    if (value) kept[name] = value;
  }
  return { ...to, params: { ...kept, ...to.params } };
}

export interface AccessContext {
  role: UserRole | null;
  /** The live gateway or the local simulator is available for test calls. */
  canTestModels: boolean;
  /** When true, streamlines `/models` to Model Garden MaaS only and hides Provider keys. */
  modelGardenMaasOnly?: boolean;
  /** When true, legacy static API keys are enabled on this deployment (defaults to false). */
  allowPhase1StaticKeys?: boolean;
  /** Count of active legacy static API keys still needing revocation. */
  activePhase1KeyCount?: number;
}

/** The views of a page this person may open, in menu order. A page without views returns `[]`. */
export function allowedViews(page: PageId, ctx: AccessContext): PageView[] {
  const c = getRoleCapabilities(ctx.role);
  const isAdmin = ctx.role === 'org_admin' || ctx.role === 'bu_admin';
  const auditor = ctx.role === 'security_auditor';
  const allow = (view: string): boolean => {
    switch (`${page}/${view}`) {
      case 'costs/requests':
      case 'costs/tools':
        return c.canViewFinopsAndToolAudit;
      case 'budgets/policies':
        return c.canManageSettingsAndGuardrails || c.canViewSettingsReadOnly;
      case 'budgets/requests':
        return !auditor;
      case 'models/garden':
        return isAdmin;
      case 'models/evaluations':
        return c.canViewModelEvaluations;
      case 'models/credentials':
        return c.canManageModelsAndVault && ctx.modelGardenMaasOnly !== true;
      case 'guardrails/protection':
        return c.canManageSettingsAndGuardrails || c.canViewSettingsReadOnly || auditor;
      case 'guardrails/tools':
        return c.canManageSettingsAndGuardrails || c.canViewSettingsReadOnly;
      case 'guardrails/simulator':
        return c.canUseGatewaySimulator && ctx.canTestModels;
      case 'access/sources':
        return c.canManageIdentityAndSync || c.canViewIdentityReadOnly;
      case 'access/roles':
        return c.canViewRolesMatrix;
      case 'access/devices':
        return c.canManageDevicesAndKeys;
      case 'access/automation':
        return isAdmin;
      case 'access/reviews':
        return isAdmin || auditor;
      case 'audit/security':
        return c.canViewSocPromptAudit;
      case 'audit/changes':
        return c.canViewAdminAudit;
      case 'audit/alerts':
        return true;
      default:
        return true;
    }
  };
  return PAGES[page].views.filter((v) => allow(v.id));
}

export function canOpenPage(page: PageId, ctx: AccessContext): boolean {
  const c = getRoleCapabilities(ctx.role);
  if (page === 'me' || page === 'connect') return true;
  if (!c.canViewOrgAndFinops) return false;
  const auditor = ctx.role === 'security_auditor';
  switch (page) {
    case 'savings':
    case 'adoption':
    case 'chargeback':
    case 'budgets':
    case 'organization':
    case 'people':
    case 'models':
      return !auditor;
    case 'access':
      if (ctx.role === 'finops_viewer') return false;
      return allowedViews('access', ctx).length > 0;
    case 'guardrails':
      return allowedViews('guardrails', ctx).length > 0;
    case 'settings':
      return c.canManageSettingsAndGuardrails || c.canViewSettingsReadOnly;
    case 'health':
      return c.canViewSystemHealth;
    default:
      return PAGES[page].views.length === 0 || allowedViews(page, ctx).length > 0;
  }
}

/**
 * Where someone lands when they open the console without an address.
 * A team manager with something waiting starts in the Inbox, because that is what they came to clear.
 */
export function startRoute(ctx: AccessContext, waiting: number): Route {
  if (!canOpenPage('home', ctx)) return normalizeRoute({ page: 'me' });
  if (ctx.role === 'security_auditor') {
    return normalizeRoute({ page: 'inbox', params: { kind: 'security' } });
  }
  if (ctx.role === 'team_manager' && waiting > 0) return normalizeRoute({ page: 'inbox' });
  return normalizeRoute({ page: 'home' });
}

/** Sends someone to the nearest page they may open when an address is not for their role. */
export function resolveAllowedRoute(route: Route, ctx: AccessContext, waiting = 0): Route {
  if (!canOpenPage(route.page, ctx)) return startRoute(ctx, waiting);
  const views = allowedViews(route.page, ctx);
  if (PAGES[route.page].views.length === 0) return route;
  const current = activeView(route);
  if (views.some((v) => v.id === current)) return route;
  return views[0] ? normalizeRoute({ page: route.page, view: views[0].id }) : startRoute(ctx, waiting);
}
