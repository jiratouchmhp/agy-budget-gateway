import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as React from 'react';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRoleCapabilities, type SocAuditEvent } from '@agy/shared';

const { apiMocks, inboxMocks, exportMock, seriesMock, toasts } = vi.hoisted(() => ({
  apiMocks: {
    getAccessReviewCampaign: vi.fn(),
    listAccessReviewItems: vi.fn(),
    decideAccessReviewItem: vi.fn(),
    bulkDecideAccessReviewItems: vi.fn(),
    getBudgetAlerts: vi.fn(),
    listFinOpsAnomalies: vi.fn(),
    acknowledgeBudgetAlert: vi.fn(),
    acknowledgeAllBudgetAlerts: vi.fn(),
    updateFinOpsAnomalyStatus: vi.fn(),
    getAdminAuditLogs: vi.fn(),
    getSocLogsPage: vi.fn(),
    getSocLogDetail: vi.fn(),
    updateSocTriage: vi.fn(),
    enforceSocRetention: vi.fn(),
    getTopUpsPage: vi.fn(),
    getTraceDetail: vi.fn(),
    getModels: vi.fn(),
    getOpsHealthSummary: vi.fn(),
    getPaginatedUsers: vi.fn(),
    getIdpSources: vi.fn(),
    getPortalMe: vi.fn(),
    getSetupManifest: vi.fn(),
    getAuthTeams: vi.fn(),
    requestJson: vi.fn(),
    getOpsSettings: vi.fn(),
    getModelArmorTemplateInspection: vi.fn(),
    listModelArmorTemplates: vi.fn(),
    getDeepDiveReliability: vi.fn(),
  },
  inboxMocks: {
    getInbox: vi.fn(),
    getInboxItem: vi.fn(),
    closeInboxItem: vi.fn(),
    closeAllSpendItems: vi.fn(),
    closeRoutineFindings: vi.fn(),
  },
  exportMock: vi.fn(),
  seriesMock: vi.fn(),
  toasts: [] as Array<{ variant?: string; title?: string; description?: string }>,
}));

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
  return {
    ...actual,
    getAccessReviewCampaign: apiMocks.getAccessReviewCampaign,
    listAccessReviewItems: apiMocks.listAccessReviewItems,
    decideAccessReviewItem: apiMocks.decideAccessReviewItem,
    bulkDecideAccessReviewItems: apiMocks.bulkDecideAccessReviewItems,
    getBudgetAlerts: apiMocks.getBudgetAlerts,
    listFinOpsAnomalies: apiMocks.listFinOpsAnomalies,
    acknowledgeBudgetAlert: apiMocks.acknowledgeBudgetAlert,
    acknowledgeAllBudgetAlerts: apiMocks.acknowledgeAllBudgetAlerts,
    updateFinOpsAnomalyStatus: apiMocks.updateFinOpsAnomalyStatus,
    getAdminAuditLogs: apiMocks.getAdminAuditLogs,
    getSocLogsPage: apiMocks.getSocLogsPage,
    getSocLogDetail: apiMocks.getSocLogDetail,
    updateSocTriage: apiMocks.updateSocTriage,
    enforceSocRetention: apiMocks.enforceSocRetention,
    getTopUpsPage: apiMocks.getTopUpsPage,
    getTraceDetail: apiMocks.getTraceDetail,
    getModels: apiMocks.getModels,
    getOpsHealthSummary: apiMocks.getOpsHealthSummary,
    getPaginatedUsers: apiMocks.getPaginatedUsers,
    getIdpSources: apiMocks.getIdpSources,
    getPortalMe: apiMocks.getPortalMe,
    getSetupManifest: apiMocks.getSetupManifest,
    getAuthTeams: apiMocks.getAuthTeams,
    requestJson: apiMocks.requestJson,
    getOpsSettings: apiMocks.getOpsSettings,
    getModelArmorTemplateInspection: apiMocks.getModelArmorTemplateInspection,
    listModelArmorTemplates: apiMocks.listModelArmorTemplates,
    getBuDeleteImpact: () => new Promise(() => {}),
    getTeamDeleteImpact: () => new Promise(() => {}),
  };
});

vi.mock('../api/deepDive', async () => {
  const actual = await vi.importActual<typeof import('../api/deepDive')>('../api/deepDive');
  return {
    ...actual,
    getDeepDiveReliability: apiMocks.getDeepDiveReliability,
  };
});

vi.mock('../api/inbox', async () => {
  const actual = await vi.importActual<typeof import('../api/inbox')>('../api/inbox');
  return {
    ...actual,
    getInbox: inboxMocks.getInbox,
    getInboxItem: inboxMocks.getInboxItem,
    closeInboxItem: inboxMocks.closeInboxItem,
    closeAllSpendItems: inboxMocks.closeAllSpendItems,
    closeRoutineFindings: inboxMocks.closeRoutineFindings,
  };
});

vi.mock('../api/series', () => ({
  getSeries: seriesMock,
}));

vi.mock('../components/costs/costsUtils', async () => {
  const actual = await vi.importActual<typeof import('../components/costs/costsUtils')>(
    '../components/costs/costsUtils',
  );
  return {
    ...actual,
    downloadExportFile: exportMock,
  };
});

vi.mock('../components/ToastProvider', () => ({
  useToast: () => ({
    pushToast: (t: { variant?: string; title?: string; description?: string }) => {
      toasts.push(t);
    },
  }),
  ToastProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('../components/ThemeProvider', () => ({
  ThemeSegmentedToggle: () => createElement('div', { 'data-testid': 'theme-toggle' }),
  ThemeProvider: ({ children }: { children: React.ReactNode }) => children,
}));

import { ApiError, type EnrichedAccessReviewWithItems } from '../api/client';
import { ReviewDrawer } from '../components/access/ReviewDrawer';
import { TokenDrawer } from '../components/access/TokenDrawer';
import { AuditAlertsView } from '../components/audit/AuditAlertsView';
import {
  AuditSecurityView,
  FindingRow,
  formatAuditClientSurface,
} from '../components/audit/AuditSecurityView';
import { SecurityFindingDrawer } from '../components/audit/SecurityFindingDrawer';
import { IdentityConflictCard } from '../components/identity/IdentityConflictCard';
import { ItemActions } from '../components/inbox/ItemActions';
import {
  ConnectedToolsGrid,
  compareSemver,
  meetsMinVersion,
} from '../components/me/connect/ConnectedToolsGrid';
import { IdePanel } from '../components/me/connect/IdePanel';
import { makeMyFormat } from '../components/me/format';
import { MyGauges } from '../components/me/MyGauges';
import { PeopleBulkBar } from '../components/people/PeopleBulkBar';
import { ScopeDeleteModal } from '../components/ScopeDeleteModal';
import { buildUsageSegments } from '../components/settings/ApprovedToolsCard';
import { GroupRules } from '../components/setup/GroupRules';
import { TeamSelect } from '../components/setup/parts';
import { NewTeamForm } from '../components/setup/UnitsAndTeams';
import { MobileTopBar, Sidebar } from '../components/Sidebar';
import { TraceWaterfallDrawer } from '../components/TraceWaterfallDrawer';
import { EN_COPY } from '../i18n/copy.en';
import { TH_COPY } from '../i18n/copy.th';
import { LOCALE_STORAGE_KEY } from '../i18n/portalCopy';
import { AccessPage } from '../pages/AccessPage';
import { AuditPage } from '../pages/AuditPage';
import { ConnectToolsPage } from '../pages/ConnectToolsPage';
import { GuardrailsPage } from '../pages/GuardrailsPage';
import { InboxPage } from '../pages/InboxPage';
import { PeoplePage } from '../pages/PeoplePage';
import { AlertChannelsCard, SystemHealthPage } from '../pages/SystemHealthPage';
import { RouterProvider } from '../router';
import { SessionContext, type Session } from '../session';

const WEB_SRC = resolve(import.meta.dirname, '..');
const noop = () => {};

interface HostNode {
  tag: string;
  props: Record<string, any>;
  children: Array<HostNode | string>;
}

const textOf = (nodes: ReadonlyArray<HostNode | string>): string =>
  nodes
    .map((n) => (typeof n === 'string' ? n : textOf(n.children)))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

function stubBrowser(path = '/', opts: { locale?: 'en' | 'th'; platform?: string; userAgent?: string } = {}) {
  const storage = new Map<string, string>();
  if (opts.locale) storage.set(LOCALE_STORAGE_KEY, opts.locale);
  const winListeners = new Map<string, Set<(e: any) => void>>();
  const docListeners = new Map<string, Set<(e: any) => void>>();
  const url = new URL(path, 'https://console.example.com');
  const location = {
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
    href: url.href,
    origin: url.origin,
  };
  const win: any = {
    innerWidth: 1280,
    location,
    history: {
      replaceState: (_state: unknown, _title: string, next: string) => {
        const parsed = new URL(next, url.origin);
        location.pathname = parsed.pathname;
        location.search = parsed.search;
        location.hash = parsed.hash;
        location.href = parsed.href;
      },
      pushState: (_state: unknown, _title: string, next: string) => {
        const parsed = new URL(next, url.origin);
        location.pathname = parsed.pathname;
        location.search = parsed.search;
        location.hash = parsed.hash;
        location.href = parsed.href;
      },
    },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
    matchMedia: () => ({ matches: true, addEventListener: noop, removeEventListener: noop }),
    addEventListener: (t: string, fn: (e: any) => void) => {
      if (!winListeners.has(t)) winListeners.set(t, new Set());
      winListeners.get(t)!.add(fn);
    },
    removeEventListener: (t: string, fn: (e: any) => void) => winListeners.get(t)?.delete(fn),
    dispatchEvent: (e: any) => {
      for (const fn of [...(winListeners.get(e.type) ?? [])]) fn(e);
      return true;
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    requestAnimationFrame: (fn: () => void) => {
      fn();
      return 1;
    },
    cancelAnimationFrame: noop,
  };
  const doc: any = {
    body: { nodeType: 1, style: { overflow: '' }, appendChild: noop },
    documentElement: { lang: 'en', classList: { add: noop, remove: noop, toggle: noop } },
    activeElement: null,
    visibilityState: 'visible',
    getElementById: () => null,
    addEventListener: (t: string, fn: (e: any) => void) => {
      if (!docListeners.has(t)) docListeners.set(t, new Set());
      docListeners.get(t)!.add(fn);
    },
    removeEventListener: (t: string, fn: (e: any) => void) => docListeners.get(t)?.delete(fn),
    dispatchEvent: (e: any) => {
      for (const fn of [...(docListeners.get(e.type) ?? [])]) fn(e);
      return true;
    },
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => {
    fn();
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', noop);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = noop;
      unobserve = noop;
      disconnect = noop;
    },
  );
  vi.stubGlobal('navigator', {
    platform: opts.platform ?? 'Linux x86_64',
    userAgent: opts.userAgent ?? 'Mozilla/5.0 (X11; Linux x86_64)',
  });
  return { win, doc };
}

function makeSession(overrides: Partial<Session> & { role?: Session['role'] } = {}): Session {
  const role = overrides.role !== undefined ? overrides.role : 'org_admin';
  const authMode = overrides.capabilities?.authMode ?? 'self_serve';
  const capabilities = {
    authMode,
    socViewerEnabled: true,
    modelGardenMaasOnly: true,
    zeroExposureBrokerEnabled: true,
    copilotEnabled: true,
    claudeCodeEnabled: false,
    codexEnabled: false,
    distIdeExtensionEnabled: true,
    distTerminalAgentEnabled: false,
    allowPhase1StaticKeys: false,
    activePhase1KeyCount: 0,
    ...(overrides.capabilities ?? {}),
  } as Session['capabilities'];
  const can = getRoleCapabilities(role ?? (authMode === 'dev_open' ? 'org_admin' : 'developer'));
  return {
    capabilities,
    whoAmI: {
      authenticated: role !== null,
      authMethod: role ? 'oidc' : undefined,
      user: role
        ? ({
            userId: overrides.userId ?? 'usr-1',
            email: overrides.email ?? 'admin@example.com',
            displayName: 'Alex Rivera',
            role,
          } as any)
        : null,
    } as any,
    health: { status: 'ok' },
    authMethods: null,
    authMethod: role ? 'oidc' : null,
    localAuthEnabled: false,
    role,
    can,
    access: {
      role,
      can,
      capabilities,
      allowPhase1StaticKeys: false,
      activePhase1KeyCount: 0,
    } as any,
    userId: role ? (overrides.userId ?? 'usr-1') : null,
    email: role ? (overrides.email ?? 'admin@example.com') : null,
    teamId: overrides.teamId ?? null,
    buId: overrides.buId ?? null,
    tree:
      overrides.tree !== undefined
        ? overrides.tree
        : ({
            organizations: [
              {
                orgId: 'org-1',
                name: 'Acme',
                policy: { resetTimezone: 'UTC' },
                businessUnits: [
                  {
                    buId: 'bu-eng',
                    name: 'Engineering',
                    active: true,
                    teamCount: 1,
                    userCount: 5,
                    teams: [{ teamId: 'tm-core', buId: 'bu-eng', name: 'Core', active: true, userCount: 5 }],
                  },
                  {
                    buId: 'bu-fin',
                    name: 'Finance',
                    active: true,
                    teamCount: 1,
                    userCount: 2,
                    teams: [{ teamId: 'tm-fp', buId: 'bu-fin', name: 'FP&A', active: true, userCount: 2 }],
                  },
                ],
              },
            ],
          } as any),
    treeError: overrides.treeError ?? null,
    reloadTree: vi.fn(async () => {}),
    inboxCounts: overrides.inboxCounts ?? null,
    refreshInbox: vi.fn(),
    refresh: vi.fn(async () => {}),
    setupFinished: true,
    openSetup: null,
    restartSetup: null,
    ...overrides,
  };
}

function mount(initialRoot: ReactElement) {
  let root = initialRoot;
  const reactInternals = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const hooks = new Map<string, Array<{ value: any; deps?: readonly unknown[]; cleanup?: () => void }>>();
  const contexts = new Map<any, any>();
  let tree: Array<HostNode | string> = [];
  let dirty = false;
  let used = new Set<string>();
  let effects: Array<() => void> = [];

  const sameDeps = (a?: readonly unknown[], b?: readonly unknown[]) =>
    Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));

  function callComponent(component: any, props: any, path: string, own: Array<() => void>) {
    used.add(path);
    const list = hooks.get(path) ?? [];
    hooks.set(path, list);
    let at = 0;
    const slot = (init: () => any) => {
      const idx = at++;
      if (!(idx in list)) list[idx] = init();
      return list[idx];
    };
    const useState = (init: any) => {
      const s = slot(() => ({ value: typeof init === 'function' ? init() : init }));
      const set = (next: any) => {
        const val = typeof next === 'function' ? next(s.value) : next;
        if (!Object.is(val, s.value)) {
          s.value = val;
          dirty = true;
        }
      };
      return [s.value, set];
    };
    const useMemo = (fn: () => any, deps?: readonly unknown[]) => {
      const s = slot(() => ({ value: fn(), deps }));
      if (!sameDeps(s.deps, deps)) {
        s.value = fn();
        s.deps = deps;
      }
      return s.value;
    };
    const useEffect = (run: () => void | (() => void), deps?: readonly unknown[]) => {
      const s = slot(() => ({ value: undefined, deps: undefined }));
      if (s.deps !== undefined && sameDeps(s.deps, deps)) return;
      s.deps = deps;
      own.push(() => {
        s.cleanup?.();
        const cleanup = run();
        s.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
      });
    };
    const prev = reactInternals.H;
    reactInternals.H = {
      useState,
      useMemo,
      useEffect,
      useLayoutEffect: useEffect,
      useCallback: (fn: unknown, deps?: readonly unknown[]) => useMemo(() => fn, deps),
      useRef: (first: unknown) => slot(() => ({ value: { current: first } })).value,
      useContext: (ctx: { _currentValue: unknown }) =>
        contexts.has(ctx) ? contexts.get(ctx) : ctx._currentValue,
      useId: () => slot(() => ({ value: `${path}#${at}` })).value,
      useSyncExternalStore: (_sub: unknown, read: () => unknown) => read(),
    };
    try {
      return component(props);
    } finally {
      reactInternals.H = prev;
    }
  }

  function expand(node: any, path: string): Array<HostNode | string> {
    if (node === null || node === undefined || typeof node === 'boolean') return [];
    if (typeof node !== 'object') return [String(node)];
    if (Array.isArray(node)) return node.flatMap((c, i) => expand(c, `${path}.${c?.key ?? i}`));
    if (node.$$typeof === Symbol.for('react.portal')) return expand(node.children, `${path}/portal`);
    const { type, props, key } = node;
    if (typeof type === 'string') return [{ tag: type, props, children: expand(props.children, `${path}/${type}`) }];
    if (type === React.Fragment) return expand(props.children, `${path}/`);
    if (type.$$typeof === Symbol.for('react.context') || type.$$typeof === Symbol.for('react.provider')) {
      const ctx = type._context ?? type;
      const had = contexts.has(ctx);
      const prev = contexts.get(ctx);
      contexts.set(ctx, props.value);
      const out = expand(props.children, `${path}/`);
      if (had) contexts.set(ctx, prev);
      else contexts.delete(ctx);
      return out;
    }
    if (type?.prototype?.isReactComponent) {
      return expand(props.children, `${path}/cls:${key ?? ''}`);
    }
    const component = typeof type === 'function' ? type : (type.render ?? type.type);
    const here = `${path}/${component.name || 'anon'}:${key ?? ''}`;
    const own: Array<() => void> = [];
    const out = expand(callComponent(component, props, here, own), here);
    effects.push(...own);
    return out;
  }

  function render() {
    for (let i = 0; i < 30; i += 1) {
      dirty = false;
      used = new Set();
      effects = [];
      tree = expand(root, '');
      for (const [path, list] of [...hooks.entries()]) {
        if (used.has(path)) continue;
        for (const s of list) s.cleanup?.();
        hooks.delete(path);
      }
      for (const run of effects) run();
      if (!dirty) return;
    }
    throw new Error('Render loop did not settle');
  }

  async function settle() {
    for (let i = 0; i < 12; i += 1) {
      if (dirty) render();
      await Promise.resolve();
      await new Promise((r) => globalThis.setTimeout(r, 0));
    }
    if (dirty) render();
  }

  const all = (nodes: ReadonlyArray<HostNode | string> = tree): HostNode[] =>
    nodes.flatMap((n) => (typeof n === 'string' ? [] : [n, ...all(n.children)]));
  const find = (id: string) =>
    all().find((n) => n.props['data-testid'] === id || n.props.id === id);

  render();

  return {
    all,
    find,
    text: (id?: string) => textOf(id ? (find(id)?.children ?? []) : tree),
    settle,
    render,
    rerender(next: ReactElement) {
      root = next;
      render();
    },
    unmount() {
      for (const list of hooks.values()) {
        for (const s of list) s.cleanup?.();
      }
      hooks.clear();
    },
  };
}

function inApp(child: ReactElement, session: Session = makeSession()): ReactElement {
  return createElement(
    RouterProvider,
    null,
    createElement(SessionContext.Provider, { value: session }, child),
  );
}

const SAMPLE_CAMPAIGN: EnrichedAccessReviewWithItems = {
  reviewId: 'rev-1',
  name: 'Q1 Access Review',
  quarterLabel: '2027-Q1',
  scopeType: 'org',
  scopeId: 'org-1',
  status: 'open',
  dueDate: '2027-03-31',
  createdBy: 'admin@example.com',
  createdAt: '2027-01-01T00:00:00Z',
  completedAt: null,
  updatedAt: '2027-01-01T00:00:00Z',
  totalItems: 2,
  pendingItems: 2,
  certifiedItems: 0,
  revokedItems: 0,
  downgradedItems: 0,
  items: [],
};

const SAMPLE_SOC_EVENT: SocAuditEvent = {
  auditId: 'soc-a',
  requestId: 'req-a',
  traceId: 'trace-a',
  eventTs: '2027-01-02T05:00:00Z',
  userEmail: 'alice@example.com',
  userName: 'Alice',
  buId: 'bu-eng',
  teamId: 'tm-core',
  servedModel: 'gemini-4-neon',
  modelArmorVerdict: 'MASKED',
  detectedFindings: ['PII'],
  redactedPromptJson: '{"prompt":"SECRET_ALPHA_REDACTED"}',
  redactedResponseText: 'ok',
  clientIpHash: null,
  triage: null,
};

const SAMPLE_HEALTH_SUMMARY: any = {
  status: 'ok',
  generatedAt: '2027-01-02T06:00:00Z',
  components: [],
  slo24h: {
    totalRequests: 0,
    successCount: 0,
    errorCount: 0,
    errorRatePct: 0,
    availabilityPct: 100,
    latencyP50Ms: 100,
    latencyP95Ms: 200,
    latencyP99Ms: 300,
  },
  connections: { activeDevices: 0, activeKeys: 0 },
  workstationAuth: {
    activeEnrolledDevices: 0,
    activePhase1Keys: 0,
    activeLoopbackKeys: 0,
    expiredPhase1Keys: 0,
  },
  expiringCredentials: [],
};

beforeEach(() => {
  toasts.length = 0;
  for (const fn of Object.values(apiMocks)) fn.mockReset();
  for (const fn of Object.values(inboxMocks)) fn.mockReset();
  exportMock.mockReset();
  seriesMock.mockReset();
  stubBrowser('/');
  apiMocks.getModels.mockResolvedValue([]);
  apiMocks.getIdpSources.mockResolvedValue([]);
  apiMocks.getDeepDiveReliability.mockReturnValue(new Promise(() => {}));
  seriesMock.mockReturnValue(new Promise(() => {}));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('WEB-03: ReviewDrawer includeItems=false and non-404 pagination errors', () => {
  it('requests includeItems=false with AbortSignal and surfaces non-404 /items errors inline', async () => {
    apiMocks.getAccessReviewCampaign.mockResolvedValue(SAMPLE_CAMPAIGN);
    apiMocks.listAccessReviewItems.mockRejectedValue(new ApiError('Database overloaded', 503));

    const mounted = mount(
      inApp(
        createElement(ReviewDrawer, {
          reviewId: 'rev-1',
          started: null,
          canWrite: true,
          onClose: noop,
          onDecided: noop,
        }),
      ),
    );
    await mounted.settle();

    expect(apiMocks.getAccessReviewCampaign).toHaveBeenCalledWith(
      'rev-1',
      expect.objectContaining({ includeItems: false, signal: expect.any(AbortSignal) }),
    );
    expect(apiMocks.listAccessReviewItems).toHaveBeenCalledWith(
      'rev-1',
      expect.objectContaining({ page: 1, pageSize: 25 }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mounted.text('access-review-detail-drawer')).toContain('Database overloaded');
    mounted.unmount();
  });

  it('falls back to includeItems=true only when /items returns 404', async () => {
    apiMocks.getAccessReviewCampaign.mockResolvedValue(SAMPLE_CAMPAIGN);
    apiMocks.listAccessReviewItems.mockRejectedValue(new ApiError('Not found', 404));

    const mounted = mount(
      inApp(
        createElement(ReviewDrawer, {
          reviewId: 'rev-1',
          started: null,
          canWrite: true,
          onClose: noop,
          onDecided: noop,
        }),
      ),
    );
    await mounted.settle();

    expect(apiMocks.getAccessReviewCampaign).toHaveBeenNthCalledWith(
      1,
      'rev-1',
      expect.objectContaining({ includeItems: false }),
    );
    expect(apiMocks.getAccessReviewCampaign).toHaveBeenNthCalledWith(
      2,
      'rev-1',
      expect.objectContaining({ includeItems: true }),
    );
    mounted.unmount();
  });
});

describe('WEB-04 & WEB-09: InboxPage stale LoadError, server-side search/modelGardenMaasOnly, and targetUserRole', () => {
  it('passes search and modelGardenMaasOnly to getInbox with pageSize=15 and shows LoadError above stale data on refetch failure', async () => {
    stubBrowser('/inbox');
    inboxMocks.getInbox.mockResolvedValueOnce({
      items: [
        {
          id: 'req:1',
          kind: 'request',
          title: 'Budget boost for Alice',
          detail: '+$50',
          scopeType: 'user',
          scopeId: 'usr-alice',
          scopeName: 'Alice',
          amountUsd: 50,
          urgent: false,
          createdAt: '2027-01-02T00:00:00Z',
          actions: ['approve'],
          openPath: '/audit/requests',
          openLabel: 'Open request',
          targetUserRole: 'developer',
        },
      ],
      counts: { request: 1, budget: 0, spend: 0, security: 0, access: 0, all: 1 },
      page: 1,
      pageSize: 15,
      total: 30,
      totalPages: 2,
      urgent: 0,
      routine: 0,
      unavailable: [],
      generatedAt: '2027-01-02T01:00:00Z',
    });
    inboxMocks.getInboxItem.mockReturnValue(new Promise(() => {}));

    const mounted = mount(inApp(createElement(InboxPage), makeSession({ capabilities: { modelGardenMaasOnly: true } as any })));
    await mounted.settle();

    expect(inboxMocks.getInbox).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 1,
        pageSize: 15,
        search: undefined,
        modelGardenMaasOnly: true,
      }),
      expect.any(AbortSignal),
    );
    expect(mounted.text('inbox-page')).toContain('Alice');
    expect(mounted.text('inbox-page')).toContain('Page 1 / 2');

    // Trigger a search that fails: SearchBox commits after 350ms, then InboxPage debounces by 250ms.
    inboxMocks.getInbox.mockRejectedValueOnce(new Error('Inbox gateway unavailable'));
    const searchInput = mounted
      .all()
      .find((n) => n.tag === 'input' && (n.props.type === 'search' || n.props.type === 'text'));
    expect(searchInput).toBeDefined();
    searchInput!.props.onChange({ target: { value: 'al' } });
    mounted.render();
    searchInput!.props.onChange({ target: { value: 'alice' } });
    mounted.render();
    expect(inboxMocks.getInbox).toHaveBeenCalledTimes(1);
    await new Promise((r) => globalThis.setTimeout(r, 400));
    mounted.render();
    // Still debounced inside InboxPage for 250ms after SearchBox commits.
    expect(inboxMocks.getInbox).toHaveBeenCalledTimes(1);
    await new Promise((r) => globalThis.setTimeout(r, 300));
    await mounted.settle();

    expect(inboxMocks.getInbox).toHaveBeenCalledTimes(2);
    expect(inboxMocks.getInbox).toHaveBeenLastCalledWith(
      expect.objectContaining({
        page: 1,
        pageSize: 15,
        search: 'alice',
        modelGardenMaasOnly: true,
      }),
      expect.any(AbortSignal),
    );
    expect(mounted.text('inbox-page')).toContain('Inbox gateway unavailable');
    expect(mounted.text('inbox-page')).toContain('Alice');

    // Clearing via the clear button resets immediately without waiting for debounce.
    inboxMocks.getInbox.mockReturnValueOnce(new Promise(() => {}));
    const clearBtn = mounted
      .all()
      .find((n) => n.tag === 'button' && n.props['aria-label'] === 'Clear search');
    expect(clearBtn).toBeDefined();
    clearBtn!.props.onClick();
    mounted.render();
    expect(inboxMocks.getInbox).toHaveBeenCalledTimes(3);
    expect(inboxMocks.getInbox).toHaveBeenLastCalledWith(
      expect.objectContaining({
        page: 1,
        pageSize: 15,
        search: undefined,
        modelGardenMaasOnly: true,
      }),
      expect.any(AbortSignal),
    );
    mounted.unmount();
  });

  it('hides approve/decline in ItemActions when targetUserRole is higher than actor role without calling getPaginatedUsers', () => {
    const detail: any = {
      item: {
        id: 'req:org',
        kind: 'request',
        title: 'Org admin top-up',
        detail: '+$100',
        scopeType: 'user',
        scopeId: 'usr-boss',
        scopeName: 'Boss',
        amountUsd: 100,
        urgent: false,
        createdAt: '2027-01-02T00:00:00Z',
        actions: ['approve', 'decline'],
        openPath: '/audit/requests',
        openLabel: 'Open request',
        targetUserRole: 'org_admin',
      },
      targetUserRole: 'org_admin',
      headline: 'Org admin top-up',
      effects: [],
      facts: [],
      breakdown: [],
      picture: null,
    };

    const buHtml = renderToStaticMarkup(
      inApp(
        createElement(ItemActions, { detail, onCompleted: noop }),
        makeSession({ role: 'bu_admin', buId: 'bu-eng' }),
      ),
    );
    expect(buHtml).not.toContain('inbox-approve-btn');
    expect(buHtml).toContain('inbox-readonly-note');
    expect(apiMocks.getPaginatedUsers).not.toHaveBeenCalled();

    const orgHtml = renderToStaticMarkup(
      inApp(
        createElement(ItemActions, { detail, onCompleted: noop }),
        makeSession({ role: 'org_admin' }),
      ),
    );
    expect(orgHtml).toContain('inbox-approve-btn');
  });

  it('renders treeError LoadError on hierarchy-dependent pages when tree is null', () => {
    const errSession = makeSession({ tree: null, treeError: 'Hierarchy timeout' });

    stubBrowser('/audit');
    expect(renderToStaticMarkup(inApp(createElement(AuditPage), errSession))).toContain(
      'Hierarchy timeout',
    );

    stubBrowser('/people');
    expect(renderToStaticMarkup(inApp(createElement(PeoplePage), errSession))).toContain(
      'Hierarchy timeout',
    );

    stubBrowser('/access');
    expect(renderToStaticMarkup(inApp(createElement(AccessPage), errSession))).toContain(
      'Hierarchy timeout',
    );

    stubBrowser('/guardrails/tools');
    expect(renderToStaticMarkup(inApp(createElement(GuardrailsPage), errSession))).toContain(
      'Hierarchy timeout',
    );
  });
});

describe('WEB-05 & WEB-17: AuditAlertsView server-side buId, paginated anomalies, and split downloadExportFile CSVs', () => {
  it('passes buId to alerts and anomalies endpoints and routes split CSV exports through downloadExportFile', async () => {
    stubBrowser('/audit/alerts?scopeType=bu&scopeId=bu-eng');
    apiMocks.getBudgetAlerts.mockResolvedValue({
      alerts: [],
      anomalies: [],
      total: 3,
      page: 1,
      pageSize: 25,
      totalPages: 1,
    });
    seriesMock.mockResolvedValue({ alertsByDay: { days: [], budgetAlerts: [], anomalies: [], byThreshold: [], totalAlerts: 3, totalAnomalies: 3, unacknowledgedAlerts: 0 } });
    exportMock.mockResolvedValueOnce({ ok: false, error: 'Export failed with 503' });

    const mounted = mount(inApp(createElement(AuditAlertsView, { models: [] })));
    await mounted.settle();

    expect(apiMocks.getBudgetAlerts).toHaveBeenCalledWith(
      expect.objectContaining({ buId: 'bu-eng', kind: 'alerts', page: 1, pageSize: 25 }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(apiMocks.getBudgetAlerts).toHaveBeenCalledWith(
      expect.objectContaining({ buId: 'bu-eng', kind: 'anomalies', page: 1, pageSize: 25 }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(apiMocks.listFinOpsAnomalies).not.toHaveBeenCalled();

    const menuBtn = mounted.find('audit-alerts-export-menu');
    expect(menuBtn).toBeDefined();
    menuBtn!.props.onClick();
    await mounted.settle();

    const menuItems = mounted.all().filter((n) => n.props.role === 'menuitem');
    const labels = menuItems.map((n) => textOf(n.children));
    expect(labels.some((l) => l.includes('Budget alerts (CSV)'))).toBe(true);
    expect(labels.some((l) => l.includes('Spend anomalies (CSV)'))).toBe(true);

    const anomaliesItem = menuItems.find((n) => textOf(n.children).includes('Spend anomalies (CSV)'))!;
    anomaliesItem.props.onClick();
    await mounted.settle();

    expect(exportMock).toHaveBeenCalledWith(
      expect.stringContaining('buId=bu-eng'),
      'agy-spend-anomalies.csv',
    );
    expect(exportMock).toHaveBeenCalledWith(
      expect.stringContaining('kind=anomalies'),
      'agy-spend-anomalies.csv',
    );
    expect(mounted.text('audit-alerts-export-error')).toContain('Export failed with 503');
    mounted.unmount();
  });

  it('removes synchronous URL.revokeObjectURL and raw export hrefs in owned audit/people views', () => {
    const alertsSrc = readFileSync(resolve(WEB_SRC, 'components/audit/AuditAlertsView.tsx'), 'utf8');
    expect(alertsSrc).not.toContain('URL.revokeObjectURL');
    expect(alertsSrc).toContain('downloadExportFile');

    const changesSrc = readFileSync(resolve(WEB_SRC, 'components/audit/AuditChangesView.tsx'), 'utf8');
    expect(changesSrc).not.toContain('href: exportAdminAuditUrl');
    expect(changesSrc).toContain('downloadExportFile');

    const securitySrc = readFileSync(resolve(WEB_SRC, 'components/audit/AuditSecurityView.tsx'), 'utf8');
    expect(securitySrc).not.toContain('href: exportSocAuditUrl');
    expect(securitySrc).toContain('downloadExportFile');
    expect(securitySrc).toContain('allowJson: true');
    expect(securitySrc).not.toContain('openInNewTab: true');

    const requestsSrc = readFileSync(resolve(WEB_SRC, 'components/audit/AuditRequestsView.tsx'), 'utf8');
    expect(requestsSrc).not.toContain('href={exportCsvHref}');
    expect(requestsSrc).toContain('downloadExportFile');

    const peopleSrc = readFileSync(resolve(WEB_SRC, 'pages/PeoplePage.tsx'), 'utf8');
    expect(peopleSrc).not.toContain('href: buildUsersExportCsvUrl');
    expect(peopleSrc).toContain('downloadExportFile');
  });
});

describe('WEB-08 & WEB-24: Multi-tool surfaces, MCP hints, and AuditSecurityView App filter', () => {
  it('splits vscode, visual-studio, and jetbrains out of Antigravity in ApprovedToolsCard', () => {
    const { total, segments } = buildUsageSegments([
      { clientSurface: 'antigravity-ide', requestCount: 10, totalTokens: 0, totalUsd: 0, sharePct: 50 },
      { clientSurface: 'vscode', requestCount: 4, totalTokens: 0, totalUsd: 0, sharePct: 20 },
      { clientSurface: 'jetbrains', requestCount: 3, totalTokens: 0, totalUsd: 0, sharePct: 15 },
      { clientSurface: 'codex-vscode', requestCount: 3, totalTokens: 0, totalUsd: 0, sharePct: 15 },
    ]);
    expect(total).toBe(20);
    expect(segments.find((s) => s.id === 'antigravity')?.count).toBe(10);
    expect(segments.find((s) => s.id === 'ide-extensions')?.count).toBe(7);
    expect(segments.find((s) => s.id === 'codex')?.count).toBe(3);
  });

  it('labels codex-vscode as Codex (VS Code) and exposes App filter + surface chip in AuditSecurityView', async () => {
    expect(formatAuditClientSurface('codex-vscode')).toBe('Codex (VS Code)');
    expect(formatAuditClientSurface('codex-cli')).toBe('Codex CLI');

    const rowHtml = renderToStaticMarkup(
      createElement(FindingRow, {
        item: { ...SAMPLE_SOC_EVENT, clientSurface: 'codex-vscode' } as any,
        model: 'Gemini 4 Neon',
        timeZone: 'UTC',
        onOpen: noop,
      }),
    );
    expect(rowHtml).toContain('Codex (VS Code)');

    stubBrowser('/audit/security?app=codex-vscode');
    apiMocks.getSocLogsPage.mockResolvedValue({
      events: [
        { ...SAMPLE_SOC_EVENT, auditId: 'soc-1', clientSurface: 'codex-vscode' },
        { ...SAMPLE_SOC_EVENT, auditId: 'soc-2', clientSurface: 'claude-code' },
        { ...SAMPLE_SOC_EVENT, auditId: 'soc-3' },
      ],
      total: 3,
      page: 1,
      limit: 25,
    });
    seriesMock.mockResolvedValue({
      findingsByDay: { days: [], types: [], hiddenCount: 0, blockedCount: 0 },
    });

    const mounted = mount(inApp(createElement(AuditSecurityView, { models: [] })));
    await mounted.settle();

    expect(mounted.find('audit-security-app-filter')).toBeDefined();
    expect(mounted.find('soc-card-soc-1')).toBeDefined();
    expect(mounted.find('soc-card-soc-2')).toBeUndefined();
    expect(mounted.find('soc-card-soc-3')).toBeUndefined();
    expect(mounted.text('audit-security-app-filter-note')).toContain('Records without a reported app are hidden');
    mounted.unmount();

    const toolsSrc = readFileSync(resolve(WEB_SRC, 'components/guardrails/GuardrailsToolsView.tsx'), 'utf8');
    expect(toolsSrc).toContain('Claude Code (mcp__server__tool)');
    expect(toolsSrc).toContain('Codex server names');
  });
});

describe('WEB-10: SearchableSelect replaces native select walls', () => {
  it('renders combobox triggers in GroupRules, PeopleBulkBar, ScopeDeleteModal, IdentityConflictCard, TokenDrawer, NewTeamForm, and TeamSelect', () => {
    const groupHtml = renderToStaticMarkup(
      createElement(GroupRules, {
        replacesSaved: false,
        teams: [{ teamId: 'tm-1', name: 'Core', buId: 'bu-1', buName: 'Eng', managerEmail: 'mgr@example.com', monthlyUsdLimit: 100 }],
        roles: {
          rules: [],
          groups: [{ groupId: 'g-1', displayName: 'Engineers' }],
          finding: false,
          groupId: 'g-1',
          setGroupId: noop,
          findGroups: async () => {},
          addRule: noop,
          addChosenGroup: noop,
          changeRule: noop,
          removeRule: noop,
        } as any,
      }),
    );
    expect(groupHtml).toContain('data-testid="onboarding-discovered-group-select"');
    expect(groupHtml).toContain('role="combobox"');
    expect(groupHtml).not.toContain('aria-label="Groups found in your directory" value');

    const bulkHtml = renderToStaticMarkup(
      createElement(PeopleBulkBar, {
        count: 2,
        busy: false,
        isOrgAdmin: true,
        canManageUsers: true,
        units: [{ buId: 'bu-1', name: 'Eng', teams: [{ teamId: 'tm-1', name: 'Core' }] }],
        onAssign: async () => {},
        onStatus: noop,
        onClear: noop,
      }),
    );
    expect(bulkHtml).toMatch(/data-testid="bulk-move-team-select"[^>]*role="combobox"/);

    const deleteMounted = mount(
      inApp(
        createElement(ScopeDeleteModal, {
          target: {
            kind: 'team',
            team: { teamId: 'tm-1', buId: 'bu-1', name: 'Core', userCount: 2, active: true } as any,
            alternateTeams: [{ teamId: 'tm-2', name: 'Platform', buName: 'Eng' }],
          },
          onClose: noop,
          onDeleted: noop,
        }),
      ),
    );
    expect(deleteMounted.find('scope-delete-reassign-select')?.props.role).toBe('combobox');
    deleteMounted.unmount();

    const conflictHtml = renderToStaticMarkup(
      createElement(IdentityConflictCard, {
        user: { userId: 'u-1', displayName: 'Alice' } as any,
        data: { identities: [], authoritativeSourceId: 'src-1' } as any,
        sources: [{ sourceId: 'src-1', name: 'Okta', provider: 'generic_oidc', isPrimary: true, priority: 1 } as any],
        teams: [{ teamId: 'tm-1', name: 'Core', buName: 'Eng' } as any],
        canManage: true,
        onResolved: async () => {},
      }),
    );
    expect(conflictHtml).toMatch(/data-testid="resolve-team-override"[^>]*role="combobox"/);

    const tokenMounted = mount(
      inApp(createElement(TokenDrawer, { open: true, onClose: noop, onCreated: noop })),
    );
    expect(tokenMounted.find('pat-bu')?.props.role).toBe('combobox');
    tokenMounted.unmount();

    const newTeamHtml = renderToStaticMarkup(
      createElement(NewTeamForm, {
        managerPlaceholder: 'mgr@example.com',
        budgets: {
          draft: { name: '', buId: 'bu-1', cap: '100', managerEmail: '' },
          units: [{ buId: 'bu-1', name: 'Eng' }],
          errors: {},
          changeDraft: noop,
          clearError: noop,
        } as any,
      }),
    );
    expect(newTeamHtml).toMatch(/data-testid="onboarding-new-team-bu"[^>]*role="combobox"/);

    const teamSelectHtml = renderToStaticMarkup(
      createElement(TeamSelect, {
        id: 't-sel',
        testId: 't-sel',
        label: 'Team',
        value: 'tm-1',
        onChange: noop,
        teams: [{ teamId: 'tm-1', name: 'Core', buId: 'bu-1', buName: 'Eng', managerEmail: 'mgr@example.com', monthlyUsdLimit: 100 }],
      }),
    );
    expect(teamSelectHtml).toMatch(/data-testid="t-sel"[^>]*role="combobox"/);
  });
});

describe('WEB-11 & WEB-25: AccessPage lazy secondary tabs and dev_open admin alignment', () => {
  it('lazy-loads secondary tabs in AccessPage and gates null role on dev_open', () => {
    const src = readFileSync(resolve(WEB_SRC, 'pages/AccessPage.tsx'), 'utf8');
    expect(src).toContain('lazy(');
    expect(src).toContain('<Suspense');
    expect(src).toContain('hasAdminRole(');
    expect(src).not.toContain('!role || role ===');

    for (const rel of [
      'components/access/AccessAutomationView.tsx',
      'components/access/AccessTokensView.tsx',
      'components/access/AccessWorkloadsView.tsx',
    ]) {
      const childSrc = readFileSync(resolve(WEB_SRC, rel), 'utf8');
      expect(childSrc, rel).toContain('hasAdminRole(');
      expect(childSrc, rel).not.toContain('!role || role ===');
    }
  });
});

describe('WEB-13 & WEB-16: safeHttpUrl, SecurityFindingDrawer reset, and AuditPage retry', () => {
  it('blocks unsafe ticketUrl schemes and clears stale finding detail & traceId when switching auditId', async () => {
    let resolveB!: (ev: SocAuditEvent) => void;
    apiMocks.getSocLogDetail
      .mockResolvedValueOnce({
        ...SAMPLE_SOC_EVENT,
        auditId: 'soc-a',
        redactedPromptJson: 'PROMPT_FROM_A',
        triage: {
          auditId: 'soc-a',
          triageStatus: 'open',
          ticketUrl: 'javascript:alert(1)',
          updatedAt: '2027-01-02T05:00:00Z',
          updatedBy: 'sec@example.com',
        } as any,
      })
      .mockReturnValueOnce(new Promise<SocAuditEvent>((r) => (resolveB = r)));
    apiMocks.getTraceDetail.mockReturnValue(new Promise(() => {}));

    const mounted = mount(
      inApp(
        createElement(SecurityFindingDrawer, {
          auditId: 'soc-a',
          models: [],
          timeZone: 'UTC',
          onClose: noop,
          onSaved: noop,
        }),
      ),
    );
    await mounted.settle();

    expect(mounted.text('audit-finding-detail-drawer')).toContain('PROMPT_FROM_A');
    expect(mounted.all().some((n) => n.tag === 'a' && String(n.props.href).includes('javascript:'))).toBe(false);

    // Open trace waterfall for A, then switch directly to B while B is still loading.
    const traceBtn = mounted.all().find((n) => n.tag === 'button' && textOf(n.children).includes('View request timeline'));
    expect(traceBtn).toBeDefined();
    traceBtn!.props.onClick();
    await mounted.settle();
    expect(mounted.find('trace-waterfall-drawer')).toBeDefined();

    mounted.rerender(
      inApp(
        createElement(SecurityFindingDrawer, {
          auditId: 'soc-b',
          models: [],
          timeZone: 'UTC',
          onClose: noop,
          onSaved: noop,
        }),
      ),
    );
    await mounted.settle();

    expect(mounted.text('audit-finding-detail-drawer')).not.toContain('PROMPT_FROM_A');
    expect(mounted.text('audit-finding-detail-drawer')).toContain('Loading masked record');

    resolveB({
      ...SAMPLE_SOC_EVENT,
      auditId: 'soc-b',
      redactedPromptJson: 'PROMPT_FROM_B',
      triage: {
        auditId: 'soc-b',
        triageStatus: 'investigating',
        ticketUrl: 'https://issues.example.com/SEC-99',
        updatedAt: '2027-01-02T06:00:00Z',
        updatedBy: 'sec@example.com',
      } as any,
    });
    await mounted.settle();

    expect(mounted.text('audit-finding-detail-drawer')).toContain('PROMPT_FROM_B');
    const ticketLink = mounted.all().find((n) => n.tag === 'a' && textOf(n.children).includes('Open ticket'));
    expect(ticketLink?.props.href).toBe('https://issues.example.com/SEC-99');
    expect(ticketLink?.props.rel).toBe('noopener noreferrer');
    mounted.unmount();
  });

  it('guards TraceWaterfallDrawer and IdePanel server-supplied URLs with safeHttpUrl', async () => {
    apiMocks.getTraceDetail.mockResolvedValue({
      traceId: 'tr-1',
      requestId: 'req-1',
      totalDurationMs: 120,
      cloudLoggingUrl: 'javascript:alert(1)',
      cloudTraceUrl: 'https://console.cloud.google.com/traces/list?tid=tr-1',
      spans: [{ spanId: 's1', parentSpanId: null, name: 'agy.gateway.request', service: 'agy-gateway', startOffsetMs: 0, durationMs: 120, status: 'ok', attributes: {} }],
    });

    const mounted = mount(createElement(TraceWaterfallDrawer, { traceId: 'tr-1', onClose: noop }));
    await mounted.settle();

    expect(mounted.find('btn-open-cloud-logging')).toBeUndefined();
    const traceLink = mounted.find('btn-open-cloud-trace');
    expect(traceLink?.props.href).toBe('https://console.cloud.google.com/traces/list?tid=tr-1');
    expect(traceLink?.props.rel).toBe('noopener noreferrer');
    mounted.unmount();

    const ideHtml = renderToStaticMarkup(
      createElement(IdePanel, {
        connection: {
          gatewayUrl: 'https://gw.example.com',
          controlPlaneUrl: 'https://cp.example.com',
          brokerUrl: 'https://cp.example.com/api/v1/broker',
          setupUrl: '/api/v1/setup',
          cloudIdeUrl: '',
          marketplaceUrl: 'javascript:alert(1)',
          checksumsUrl: '/api/v1/setup/checksums.txt',
          artifacts: [],
          channels: ['ide_extension'],
          primaryChannel: 'ide_extension',
        },
        link: { busy: null, error: null, made: null, connect: async () => {} } as any,
        allowed: true,
        activeDevices: 0,
        devices: [],
        onRefreshDevices: noop,
        copy: EN_COPY,
        format: makeMyFormat('en', 'UTC'),
      }),
    );
    expect(ideHtml).not.toContain('btn-open-vsx-marketplace');
    expect(ideHtml).not.toContain('javascript:');
  });

  it('retries getModels in AuditPage after a failed load instead of latching permanently', async () => {
    const { win } = stubBrowser('/audit/alerts');
    apiMocks.getModels.mockRejectedValueOnce(new Error('transient'));
    apiMocks.getBudgetAlerts.mockReturnValue(new Promise(() => {}));

    const mounted = mount(inApp(createElement(AuditPage)));
    await mounted.settle();
    expect(apiMocks.getModels).toHaveBeenCalledTimes(1);

    // Navigate away and back via popstate after rejection: latch was not set, so it retries.
    win.history.pushState({}, '', '/audit/changes');
    apiMocks.getAdminAuditLogs.mockReturnValue(new Promise(() => {}));
    win.dispatchEvent({ type: 'popstate' });
    await mounted.settle();

    win.history.pushState({}, '', '/audit/security');
    apiMocks.getSocLogsPage.mockReturnValue(new Promise(() => {}));
    apiMocks.getModels.mockResolvedValueOnce([]);
    win.dispatchEvent({ type: 'popstate' });
    await mounted.settle();
    expect(apiMocks.getModels).toHaveBeenCalledTimes(2);
    mounted.unmount();
  });
});

describe('WEB-14: SystemHealthPage one-shot forceNextRef and alert-channel error surfacing', () => {
  it('forces live health check only once on Run checks and surfaces alert-channel errors', async () => {
    vi.useFakeTimers();
    stubBrowser('/health');
    apiMocks.getOpsHealthSummary.mockResolvedValue(SAMPLE_HEALTH_SUMMARY);
    apiMocks.requestJson.mockRejectedValue(new Error('Alert channel probe 503'));

    const mounted = mount(inApp(createElement(SystemHealthPage)));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    mounted.render();

    expect(apiMocks.getOpsHealthSummary).toHaveBeenCalledTimes(1);
    expect(apiMocks.getOpsHealthSummary).toHaveBeenNthCalledWith(
      1,
      false,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mounted.text('health-alert-channels-card')).toContain('Alert channel probe 503');

    // Click Run checks -> force = true once.
    const runBtn = mounted.all().find((n) => n.tag === 'button' && textOf(n.children).includes('Run checks'));
    expect(runBtn).toBeDefined();
    runBtn!.props.onClick();
    mounted.render();
    expect(apiMocks.getOpsHealthSummary).toHaveBeenCalledTimes(2);
    expect(apiMocks.getOpsHealthSummary).toHaveBeenNthCalledWith(
      2,
      true,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    // Enable Auto-refresh 30s and advance 30s -> force = false again!
    const toggle = mounted.find('health-auto-refresh-toggle');
    expect(toggle).toBeDefined();
    toggle!.props.onClick();
    mounted.render();
    vi.advanceTimersByTime(30_000);
    mounted.render();
    expect(apiMocks.getOpsHealthSummary).toHaveBeenCalledTimes(3);
    expect(apiMocks.getOpsHealthSummary).toHaveBeenNthCalledWith(
      3,
      false,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    mounted.unmount();
  });

  it('renders nothing when AlertChannelsCard has zero channels and no error, and renders LoadError when error is present', () => {
    const empty = renderToStaticMarkup(
      inApp(createElement(AlertChannelsCard, { channels: [], timeZone: 'UTC', canOpenSettings: true })),
    );
    expect(empty).toBe('');

    const errored = renderToStaticMarkup(
      inApp(
        createElement(AlertChannelsCard, {
          channels: null,
          error: 'Backend unreachable',
          onRetry: noop,
          timeZone: 'UTC',
          canOpenSettings: true,
        }),
      ),
    );
    expect(errored).toContain('health-alert-channels-card');
    expect(errored).toContain('Backend unreachable');
  });
});

describe('WEB-16 & WEB-18: ConnectToolsPage empty/preview state and ConnectedToolsGrid semver + every()', () => {
  it('compares semver correctly with leading v and prereleases', () => {
    expect(compareSemver('v1.7.0', '1.8.0')).toBe(-1);
    expect(compareSemver('1.9.0-beta.1', '1.9.0')).toBe(-1);
    expect(compareSemver('1.9.0-beta.1', '1.9.0-beta.2')).toBe(-1);
    expect(compareSemver('v1.9.0+build.1', '1.9.0')).toBe(0);
    expect(compareSemver('1.10.0', '1.9.0')).toBe(1);
    expect(compareSemver('unknown', '1.9.0')).toBeNull();

    expect(meetsMinVersion('v1.7.0', '1.8.0')).toBe(false);
    expect(meetsMinVersion('1.9.0-beta.1', '1.9.0')).toBe(false);
    expect(meetsMinVersion('v1.9.0', '1.9.0')).toBe(true);
    expect(meetsMinVersion('unknown', '1.9.0')).toBe(true);
    expect(meetsMinVersion('', '1.9.0')).toBe(true);
  });

  it('uses every() semantics in ConnectedToolsGrid for mixed-version laptops and v-prefixed versions', () => {
    const mixedHtml = renderToStaticMarkup(
      createElement(ConnectedToolsGrid, {
        showCopilot: false,
        copilotEnabled: false,
        copilotHeading: null,
        claudeCodeEnabled: true,
        codexEnabled: true,
        extensionVersions: ['1.9.0', 'v1.7.0'],
        copy: EN_COPY,
      }),
    );
    expect(mixedHtml).toContain('1 of 2 devices need update');
    expect(mixedHtml).not.toContain('Ready automatically');

    const preReleaseHtml = renderToStaticMarkup(
      createElement(ConnectedToolsGrid, {
        showCopilot: false,
        copilotEnabled: false,
        copilotHeading: null,
        claudeCodeEnabled: false,
        codexEnabled: true,
        extensionVersions: ['1.9.0-beta.1'],
        copy: EN_COPY,
      }),
    );
    expect(preReleaseHtml).toContain('Update to 1.9.0 or newer');

    const previewHtml = renderToStaticMarkup(
      createElement(ConnectedToolsGrid, {
        showCopilot: false,
        copilotEnabled: false,
        copilotHeading: null,
        claudeCodeEnabled: true,
        codexEnabled: true,
        extensionVersions: [],
        preview: true,
        locale: 'en',
        copy: EN_COPY,
      }),
    );
    expect(previewHtml).toContain('data-preview="true"');
    expect(previewHtml).toContain('Connect a device first');
    expect(previewHtml).not.toContain('Ready automatically');
  });

  it('renders Claude Code & Codex preview before 1st device while hiding Copilot, and renders empty notice when canConnect is false', async () => {
    stubBrowser('/connect', { locale: 'en' });
    apiMocks.getPortalMe.mockResolvedValue({
      user: { userId: 'u-1', email: 'dev@example.com', userStatus: 'active' },
      org: { orgId: 'org-1', name: 'Acme' },
      enrolledDevices: [],
      zeroExposureBrokerEnabled: true,
      claudeCodeEnabled: true,
      codexEnabled: true,
      distIdeExtensionEnabled: true,
      keys: [],
    });
    apiMocks.getSetupManifest.mockResolvedValue({
      channels: { ideExtension: true, terminalAgent: false },
      artifacts: [],
    });

    const previewMounted = mount(
      inApp(
        createElement(ConnectToolsPage),
        makeSession({ role: 'developer', userId: 'u-1', capabilities: { claudeCodeEnabled: true, codexEnabled: true, copilotEnabled: true } as any }),
      ),
    );
    await previewMounted.settle();
    expect(previewMounted.find('connected-tools-grid')?.props['data-preview']).toBe('true');
    expect(previewMounted.find('portal-claude-code-card')).toBeDefined();
    expect(previewMounted.find('portal-codex-card')).toBeDefined();
    expect(previewMounted.find('portal-copilot-card')).toBeUndefined();
    previewMounted.unmount();

    apiMocks.getPortalMe.mockResolvedValue({
      user: { userId: 'u-2', email: 'dev2@example.com', userStatus: 'active' },
      org: { orgId: 'org-1', name: 'Acme' },
      enrolledDevices: [],
      zeroExposureBrokerEnabled: false,
      keys: [],
    });
    const disabledMounted = mount(
      inApp(
        createElement(ConnectToolsPage),
        makeSession({ role: 'developer', userId: 'u-2', capabilities: { zeroExposureBrokerEnabled: false } as any }),
      ),
    );
    await disabledMounted.settle();
    expect(disabledMounted.find('connect-broker-disabled')).toBeDefined();
    expect(disabledMounted.text('connect-broker-disabled')).toContain('Device connection is turned off');
    disabledMounted.unmount();
  });
});

describe('WEB-19, WEB-20, WEB-23 & WEB-25: Thai MobileTopBar, Sidebar shortcut & skip-link dedup, dead files', () => {
  it('localizes developer MobileTopBar nav labels in Thai', () => {
    stubBrowser('/connect', { locale: 'th' });
    const thHtml = renderToStaticMarkup(
      inApp(
        createElement(MobileTopBar, {
          hasMenu: false,
          onOpenMenu: noop,
          onSignOut: noop,
          signingOut: false,
        }),
        makeSession({ role: 'developer' }),
      ),
    );
    expect(thHtml).toContain(TH_COPY.portal.pageTitle);
    expect(thHtml).toContain(TH_COPY.portal.connectPageTitle);
    expect(thHtml).not.toContain('>My usage<');
    expect(thHtml).not.toContain('>Connect tools<');

    const gaugeLimits = [
      { id: 'day', usedUsd: 5, capUsd: 20, usedPct: 25, state: 'ok' },
      { id: 'month', usedUsd: 75, capUsd: 200, usedPct: 37.5, state: 'ok' },
    ] as any;
    const gaugesEn = renderToStaticMarkup(
      createElement(MyGauges, { limits: gaugeLimits, copy: EN_COPY, format: makeMyFormat('en', 'UTC') }),
    );
    const gaugesTh = renderToStaticMarkup(
      createElement(MyGauges, { limits: gaugeLimits, copy: TH_COPY, format: makeMyFormat('th', 'UTC') }),
    );
    expect(gaugesEn).toContain('of optional monthly ceiling used');
    expect(gaugesTh).toContain('ใช้ไปแล้ว');
    expect(gaugesTh).toContain('ของเพดานรายเดือนเสริม');
    expect(gaugesTh).not.toContain('of optional monthly ceiling used');
  });

  it('omits duplicate Skip to content in Sidebar and renders Ctrl+K on non-Mac platforms', () => {
    stubBrowser('/home', { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0)' });
    const winHtml = renderToStaticMarkup(
      inApp(
        createElement(Sidebar, {
          mobileOpen: false,
          onCloseMobile: noop,
          onOpenSearch: noop,
          onSignOut: noop,
          signingOut: false,
        }),
      ),
    );
    expect(winHtml).not.toContain('Skip to content');
    expect(winHtml).toContain('Ctrl+K');

    stubBrowser('/home', { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh)' });
    const macHtml = renderToStaticMarkup(
      inApp(
        createElement(Sidebar, {
          mobileOpen: false,
          onCloseMobile: noop,
          onOpenSearch: noop,
          onSignOut: noop,
          signingOut: false,
        }),
      ),
    );
    expect(macHtml).toContain('⌘K');
  });

  it('confirms deleted unreachable WEB-23 files are gone', () => {
    const removed = [
      'components/audit/BudgetRequestDrawer.tsx',
      'components/me/connect/OtherPanels.tsx',
      'components/me/connect/LegacyHelper.tsx',
      'components/me/connect/LegacyKeysCard.tsx',
      'components/me/connect/DesktopPanel.tsx',
      'components/settings/StaticKeysCard.tsx',
    ];
    for (const rel of removed) {
      expect(existsSync(resolve(WEB_SRC, rel)), rel).toBe(false);
    }
  });
});
