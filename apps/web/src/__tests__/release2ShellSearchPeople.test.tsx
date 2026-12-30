import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import React, { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRoleCapabilities, type HierarchyTreeResponse, type UserRole } from '@agy/shared';
import viteConfig, { transformSharedZodModule } from '../../vite.config';
import type { DirectoryPerson } from '../components/budgets/budgetsUtils';
import { PeopleTable, resolvePersonPosture, type ClientPosture } from '../components/people/PeopleTable';
import {
  DEFAULT_SEARCH_WAIT_MS,
  SearchBox,
  useDebouncedSearch,
} from '../components/ui/SearchBox';
import { useSearchBox } from '../components/access/controls';
import { useAddressSearch } from '../components/costs/hooks';
import { resolveHomeTrajectoryScope, HomePage } from '../pages/HomePage';
import {
  AUTO_REFRESH_MS,
  SystemHealthPage,
  subscribeVisibleInterval,
} from '../pages/SystemHealthPage';
import type { Route, RouteParams } from '../routes';
import type { Session } from '../session';

const apiMocks = vi.hoisted(() => ({
  getUsageAnalytics: vi.fn(),
  getHomeSummary: vi.fn(),
  getInbox: vi.fn(),
  getSeries: vi.fn(),
  getPaginatedUsers: vi.fn(),
  getOpsHealthSummary: vi.fn(),
  getDeepDiveReliability: vi.fn(),
  getBrokerDevices: vi.fn(),
  getAdminKeys: vi.fn(),
  getIdpSources: vi.fn(),
}));

const routerState = vi.hoisted(() => ({
  route: { page: 'home', view: null, params: {} } as Route,
  setParams: vi.fn(),
  navigate: vi.fn(),
}));

const sessionState = vi.hoisted(() => ({
  current: null as Session | null,
}));

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
  return {
    ...actual,
    getUsageAnalytics: apiMocks.getUsageAnalytics,
    getPaginatedUsers: apiMocks.getPaginatedUsers,
    getOpsHealthSummary: apiMocks.getOpsHealthSummary,
    getBrokerDevices: apiMocks.getBrokerDevices,
    getAdminKeys: apiMocks.getAdminKeys,
    getIdpSources: apiMocks.getIdpSources,
  };
});

vi.mock('../api/home', () => ({
  getHomeSummary: apiMocks.getHomeSummary,
}));

vi.mock('../api/inbox', () => ({
  getInbox: apiMocks.getInbox,
}));

vi.mock('../api/series', () => ({
  getSeries: apiMocks.getSeries,
}));

vi.mock('../api/deepDive', () => ({
  getDeepDiveReliability: apiMocks.getDeepDiveReliability,
}));

vi.mock('../router', async () => {
  const actual = await vi.importActual<typeof import('../router')>('../router');
  return {
    ...actual,
    useRoute: () => ({
      route: routerState.route,
      setParams: routerState.setParams,
      navigate: routerState.navigate,
    }),
    useRouter: () => ({
      route: routerState.route,
      setParams: routerState.setParams,
      navigate: routerState.navigate,
    }),
  };
});

vi.mock('../session', async () => {
  const actual = await vi.importActual<typeof import('../session')>('../session');
  return {
    ...actual,
    useSession: () => {
      if (!sessionState.current) throw new Error('Missing mock session');
      return sessionState.current;
    },
  };
});

vi.mock('../components/ToastProvider', () => ({
  ToastProvider: ({ children }: { children: ReactNode }) => children,
  useToast: () => ({ pushToast: vi.fn() }),
}));

vi.mock('../components/budgets/useBudgetTree', () => ({
  useBudgetUnits: () => ({
    org: null,
    units: [],
    teams: [],
    manageableUnits: [],
    manageableTeams: [],
    drawerOrganizations: [],
  }),
}));

vi.mock('../components/people/usePeopleActions', () => ({
  usePeopleActions: () => ({
    actionBusy: false,
    confirmAction: null,
    setConfirmAction: vi.fn(),
    confirm: vi.fn(),
    handleBulkAssign: vi.fn(),
    handleRestoreUser: vi.fn(),
    handleBulkRestore: vi.fn(),
  }),
}));

vi.mock('../components/people/usePersonMenu', () => ({
  usePersonMenu: () => () => [],
}));

// Minimal React 19 dispatcher harness for executing real hooks/components in Vitest's Node env
// without introducing jsdom or extra dependencies.
interface EffectEntry {
  create: () => void | (() => void);
  deps: readonly unknown[] | undefined;
  cleanup: void | (() => void);
}

interface PendingEffect {
  slot: number;
  create: () => void | (() => void);
  deps: readonly unknown[] | undefined;
}

function depsEqual(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

interface MountedHarness<P, R> {
  result: () => R;
  rerender: (nextProps?: P) => R;
  flush: () => R;
  unmount: () => void;
}

function mountComponent<P, R>(fn: (props: P) => R, initialProps: P): MountedHarness<P, R> {
  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

  const states = new Map<number, unknown>();
  const refs = new Map<number, { current: unknown }>();
  const memos = new Map<number, { value: unknown; deps: readonly unknown[] | undefined }>();
  const effects = new Map<number, EffectEntry>();

  let currentProps = initialProps;
  let lastResult!: R;
  let dirty = false;
  let mounted = true;
  let rendering = false;

  const runRender = (): R => {
    let cursor = 0;
    const pendingEffects: PendingEffect[] = [];
    const dispatcher = {
      useState<T>(initial: T | (() => T)) {
        const slot = cursor++;
        if (!states.has(slot)) {
          states.set(slot, typeof initial === 'function' ? (initial as () => T)() : initial);
        }
        const setState = (action: T | ((prev: T) => T)) => {
          if (!mounted) return;
          const prev = states.get(slot) as T;
          const next = typeof action === 'function' ? (action as (p: T) => T)(prev) : action;
          if (!Object.is(prev, next)) {
            states.set(slot, next);
            dirty = true;
          }
        };
        return [states.get(slot) as T, setState] as const;
      },
      useRef<T>(initial: T) {
        const slot = cursor++;
        if (!refs.has(slot)) refs.set(slot, { current: initial });
        return refs.get(slot) as { current: T };
      },
      useMemo<T>(factory: () => T, deps: readonly unknown[] | undefined) {
        const slot = cursor++;
        const prev = memos.get(slot);
        if (!prev || !depsEqual(prev.deps, deps)) {
          const value = factory();
          memos.set(slot, { value, deps });
          return value;
        }
        return prev.value as T;
      },
      useCallback<T>(callback: T, deps: readonly unknown[] | undefined) {
        return dispatcher.useMemo(() => callback, deps);
      },
      useEffect(create: () => void | (() => void), deps: readonly unknown[] | undefined) {
        const slot = cursor++;
        const prev = effects.get(slot);
        if (!prev || !depsEqual(prev.deps, deps)) {
          pendingEffects.push({ slot, create, deps });
        }
      },
      useLayoutEffect(create: () => void | (() => void), deps: readonly unknown[] | undefined) {
        dispatcher.useEffect(create, deps);
      },
      useContext<T>(ctx: React.Context<T> & { _currentValue?: T }) {
        return ctx._currentValue as T;
      },
      useId() {
        return `r2-id-${cursor++}`;
      },
      useSyncExternalStore<T>(_subscribe: unknown, getSnapshot: () => T) {
        return getSnapshot();
      },
    };

    const prevDispatcher = internals.H;
    rendering = true;
    dirty = false;
    internals.H = dispatcher;
    try {
      lastResult = fn(currentProps);
    } finally {
      internals.H = prevDispatcher;
      rendering = false;
    }

    for (const eff of pendingEffects) {
      if (!mounted) break;
      const existing = effects.get(eff.slot);
      if (existing && typeof existing.cleanup === 'function') existing.cleanup();
      const cleanup = eff.create();
      effects.set(eff.slot, { create: eff.create, deps: eff.deps, cleanup });
    }
    return lastResult;
  };

  const settle = (): R => {
    let guard = 0;
    do {
      runRender();
      guard += 1;
      if (guard > 20) throw new Error('Harness exceeded max re-render iterations');
    } while (dirty && mounted && !rendering);
    return lastResult;
  };

  settle();

  return {
    result: () => lastResult,
    rerender: (nextProps) => {
      if (nextProps !== undefined) currentProps = nextProps;
      return settle();
    },
    flush: () => (dirty ? settle() : lastResult),
    unmount: () => {
      mounted = false;
      for (const eff of effects.values()) {
        if (typeof eff.cleanup === 'function') eff.cleanup();
      }
      effects.clear();
    },
  };
}

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  const props = el.props ?? {};
  for (const key of ['children', 'actions', 'footer']) {
    if (key in props) {
      const found = findElement(props[key] as ReactNode, predicate);
      if (found) return found;
    }
  }
  return null;
}

const originalWindow = (globalThis as { window?: unknown }).window;
const originalDocument = (globalThis as { document?: unknown }).document;
const originalRaf = globalThis.requestAnimationFrame;
const originalCancelRaf = globalThis.cancelAnimationFrame;

let visibilityState: 'visible' | 'hidden' = 'visible';
let docListeners = new Map<string, Set<() => void>>();
let windowPathname = '/home';
let windowSearch = '';

function setDocumentVisibility(next: 'visible' | 'hidden', dispatch = true) {
  visibilityState = next;
  if (dispatch) {
    for (const listener of [...(docListeners.get('visibilitychange') ?? [])]) {
      listener();
    }
  }
}

function installBrowserGlobals() {
  visibilityState = 'visible';
  docListeners = new Map();
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: {
        get pathname() {
          return windowPathname;
        },
        get search() {
          return windowSearch;
        },
        hash: '',
        href: `https://portal.example${windowPathname}${windowSearch}`,
        origin: 'https://portal.example',
      },
      setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
      clearTimeout: (...args: Parameters<typeof clearTimeout>) => clearTimeout(...args),
      setInterval: (...args: Parameters<typeof setInterval>) => setInterval(...args),
      clearInterval: (...args: Parameters<typeof clearInterval>) => clearInterval(...args),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      scrollTo: vi.fn(),
      history: {
        pushState: vi.fn(),
        replaceState: vi.fn(),
      },
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: (event: string, listener: () => void) => {
        const set = docListeners.get(event) ?? new Set();
        set.add(listener);
        docListeners.set(event, set);
      },
      removeEventListener: (event: string, listener: () => void) => {
        docListeners.get(event)?.delete(listener);
      },
      title: '',
    },
  });
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
}

function makeSession(overrides: {
  role?: UserRole | null;
  orgId?: string | null;
  buId?: string | null;
  teamId?: string | null;
  userId?: string | null;
  tree?: HierarchyTreeResponse | null;
  authenticated?: boolean;
} = {}): Session {
  const role = overrides.role === undefined ? 'org_admin' : overrides.role;
  const can = getRoleCapabilities(role);
  const authenticated = overrides.authenticated ?? true;
  return {
    capabilities: {
      displayCurrency: 'USD',
      exchangeRateToUsd: 1,
      modelGardenMaasOnly: true,
    } as Session['capabilities'],
    whoAmI: {
      authenticated,
      authSource: authenticated ? 'session' : 'none',
      email: authenticated ? 'admin@example.com' : null,
      user: authenticated
        ? ({
            userId: overrides.userId ?? 'u-admin',
            orgId: overrides.orgId === undefined ? 'org-1' : (overrides.orgId ?? ''),
            buId: overrides.buId ?? 'bu-1',
            teamId: overrides.teamId ?? 'tm-1',
            role: role ?? 'org_admin',
            status: 'active',
            email: 'admin@example.com',
            displayName: 'Admin User',
            idpProvider: 'local',
            idpSubject: 'sub-1',
            lastIdpSyncAt: null,
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          } as unknown as Session['whoAmI']['user'])
        : null,
      defaultTeamId: null,
      onboardingCompleted: true,
      canSelfEnroll: false,
    },
    health: null,
    authMethods: null,
    authMethod: authenticated ? 'password' : null,
    localAuthEnabled: true,
    role,
    can,
    access: { role, canTestModels: true, modelGardenMaasOnly: true },
    userId: overrides.userId ?? 'u-admin',
    email: 'admin@example.com',
    teamId: overrides.teamId ?? 'tm-1',
    buId: overrides.buId ?? 'bu-1',
    tree: overrides.tree ?? null,
    treeError: null,
    reloadTree: vi.fn(async () => {}),
    inboxCounts: null,
    refreshInbox: vi.fn(),
    refresh: vi.fn(async () => {}),
    setupFinished: true,
    openSetup: null,
    restartSetup: null,
  };
}

function makePerson(overrides: Partial<DirectoryPerson> = {}): DirectoryPerson {
  return {
    userId: 'u-1',
    orgId: 'org-1',
    buId: 'bu-1',
    teamId: 'tm-1',
    buName: 'Platform',
    teamName: 'Core',
    email: 'dev@example.com',
    displayName: 'Sam Taylor',
    role: 'developer',
    userStatus: 'active',
    idpProvider: 'google_workspace',
    idpSubject: 'sub-1',
    mfaEnabled: false,
    activeKeyCount: 0,
    monthlySpendUsd: 0,
    effectiveLimitUsd: 100,
    utilizationPct: 0,
    dailySpendUsd: 0,
    dailyLimitUsd: null,
    dailyUtilizationPct: null,
    status: 'healthy',
    effectiveStatus: 'healthy',
    limitingScope: null,
    memberships: [],
    secondaryTeamIds: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  } as DirectoryPerson;
}

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  windowPathname = '/home';
  windowSearch = '';
  installBrowserGlobals();
  routerState.route = { page: 'home', view: null, params: {} };
  routerState.setParams = vi.fn();
  routerState.navigate = vi.fn();
  sessionState.current = makeSession();
});

afterEach(() => {
  vi.useRealTimers();
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: originalWindow });
  }
  if (originalDocument === undefined) {
    delete (globalThis as { document?: unknown }).document;
  } else {
    Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: originalDocument });
  }
  globalThis.requestAnimationFrame = originalRaf;
  globalThis.cancelAnimationFrame = originalCancelRaf;
});

describe('Item #33: search boxes keep typed letters and spaces while debouncing at 350 ms', () => {
  it('defaults to 350 ms debounce and keeps trailing space and subsequent letters in SearchBox', () => {
    expect(DEFAULT_SEARCH_WAIT_MS).toBe(350);

    const emitted: string[] = [];
    let controlledValue = '';
    const onChange = vi.fn((next: string) => {
      emitted.push(next);
      controlledValue = next;
    });

    const renderProps = () => ({
      value: controlledValue,
      onChange,
      label: 'Search people',
      placeholder: 'Search people',
    });
    const mounted = mountComponent(SearchBox, renderProps());
    const getInput = () => {
      const el = findElement(mounted.result(), (n) => n.type === 'input');
      if (!el) throw new Error('Expected input element');
      return el;
    };
    const typeText = (next: string) => {
      const handler = getInput().props.onChange as (e: { target: { value: string } }) => void;
      handler({ target: { value: next } });
      mounted.flush();
    };

    // Type "platform " at 250 ms per keystroke (would have emitted on every key at 220 ms).
    let typed = '';
    for (const ch of 'platform ') {
      typed += ch;
      typeText(typed);
      vi.advanceTimersByTime(250);
    }
    expect(emitted).toEqual([]);
    expect(getInput().props.value).toBe('platform ');

    // Pause longer than 350 ms after the space so "platform" commits and echoes back trimmed.
    vi.advanceTimersByTime(150);
    expect(emitted).toEqual(['platform']);

    // Simulate parent updating `value` prop with trimmed URL query while user already types "t".
    typeText('platform t');
    mounted.rerender(renderProps());
    expect(getInput().props.value).toBe('platform t');

    // Finish typing "team" at 250 ms per keystroke.
    for (const ch of 'eam') {
      typeText(`${getInput().props.value as string}${ch}`);
      vi.advanceTimersByTime(250);
    }
    expect(emitted).toEqual(['platform']);
    expect(getInput().props.value).toBe('platform team');

    vi.advanceTimersByTime(100);
    expect(emitted).toEqual(['platform', 'platform team']);
    mounted.rerender(renderProps());
    expect(getInput().props.value).toBe('platform team');

    // Adding a trailing space and pausing does not emit a duplicate trimmed query or strip the space.
    typeText('platform team ');
    vi.advanceTimersByTime(400);
    expect(emitted).toEqual(['platform', 'platform team']);
    expect(getInput().props.value).toBe('platform team ');

    // External Clear filters resets the input and cancels any pending typed text.
    typeText('platform team x');
    controlledValue = '';
    mounted.rerender(renderProps());
    expect(getInput().props.value).toBe('');
    vi.advanceTimersByTime(500);
    expect(emitted).toEqual(['platform', 'platform team']);

    // Browser Back/Forward restores an external query.
    controlledValue = 'billing';
    mounted.rerender(renderProps());
    expect(getInput().props.value).toBe('billing');

    // Internal Clear button emits immediately.
    const clearBtn = findElement(
      mounted.result(),
      (n) => n.type === 'button' && n.props['aria-label'] === 'Clear search',
    );
    expect(clearBtn).not.toBeNull();
    (clearBtn!.props.onClick as () => void)();
    mounted.flush();
    expect(getInput().props.value).toBe('');
    expect(emitted).toEqual(['platform', 'platform team', '']);

    mounted.unmount();
  });

  it('preserves trailing space on trimmed echo in useAddressSearch and syncs on external clear', () => {
    const patches: RouteParams[] = [];
    routerState.route = { page: 'costs', view: 'people', params: {} };
    routerState.setParams = vi.fn((patch: RouteParams) => {
      patches.push(patch);
      const nextParams = { ...routerState.route.params };
      if (patch.q) nextParams.q = patch.q;
      else delete nextParams.q;
      routerState.route = { ...routerState.route, params: nextParams };
    });

    const mounted = mountComponent(() => useAddressSearch(), undefined);
    mounted.result()[1]('platform ');
    mounted.flush();
    vi.advanceTimersByTime(349);
    expect(patches).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(patches).toEqual([{ q: 'platform' }]);

    // URL echo comes back trimmed; input keeps the trailing space.
    mounted.rerender();
    expect(mounted.result()[0]).toBe('platform ');

    mounted.result()[1]('platform team');
    mounted.flush();
    vi.advanceTimersByTime(350);
    expect(patches).toEqual([{ q: 'platform' }, { q: 'platform team' }]);

    // External URL reset clears live text and cancels a pending change.
    mounted.result()[1]('platform team z');
    mounted.flush();
    routerState.route = { page: 'costs', view: 'people', params: {} };
    mounted.rerender();
    expect(mounted.result()[0]).toBe('');
    vi.advanceTimersByTime(500);
    expect(patches).toHaveLength(2);

    mounted.unmount();
  });

  it('preserves trailing space on trimmed echo in useSearchBox and respects 350 ms default wait', () => {
    const committed: string[] = [];
    let value = '';
    const commit = (next: string) => {
      committed.push(next);
      value = next;
    };

    const mounted = mountComponent((v: string) => useSearchBox(v, commit), value);
    mounted.result()[1]('platform ');
    mounted.flush();
    vi.advanceTimersByTime(250);
    expect(committed).toEqual([]);

    vi.advanceTimersByTime(100);
    expect(committed).toEqual(['platform']);
    mounted.rerender(value);
    expect(mounted.result()[0]).toBe('platform ');

    // External change (e.g. Clear button) syncs immediately.
    value = '';
    mounted.rerender(value);
    expect(mounted.result()[0]).toBe('');

    mounted.unmount();
  });

  it('commits immediately when useDebouncedSearch waitMs is 0', () => {
    const committed: string[] = [];
    const mounted = mountComponent(
      (v: string) => useDebouncedSearch(v, (next) => committed.push(next), 0),
      '',
    );
    mounted.result()[1]('alice');
    mounted.flush();
    expect(committed).toEqual(['alice']);
    mounted.unmount();
  });
});

describe('Item #38: People renders active workstation state from row fields without capped-at-100 calls', () => {
  it('resolves posture from activeDeviceCount, activeKeyCount, hasActiveWorkstation, and explicit overrides', () => {
    expect(resolvePersonPosture(makePerson({ activeDeviceCount: 1, hasActiveWorkstation: true }))).toBe('device');
    expect(resolvePersonPosture(makePerson({ activeDeviceCount: 2, activeKeyCount: 1 }))).toBe('device');
    expect(resolvePersonPosture(makePerson({ activeDeviceCount: 0, activeKeyCount: 1 }))).toBe('key');
    expect(resolvePersonPosture(makePerson({ activeKeyCount: 0, hasActiveWorkstation: true }))).toBe('device');
    expect(resolvePersonPosture(makePerson({ activeDeviceCount: 0, hasActiveWorkstation: false }))).toBeUndefined();
    expect(resolvePersonPosture(makePerson({ activeKeyCount: 0 }))).toBeUndefined();
    expect(resolvePersonPosture(makePerson({ activeKeyCount: 1 }))).toBe('key');
    expect(
      resolvePersonPosture(
        makePerson({ userId: 'u-mtls', activeDeviceCount: 1 }),
        new Map<string, ClientPosture>([['u-mtls', 'mtls']]),
      ),
    ).toBe('mtls');
  });

  it('renders Device proof for activeDeviceCount and hasActiveWorkstation rows without postureByUserId', () => {
    const rows = [
      makePerson({ userId: 'u-dev', displayName: 'Dev One', activeDeviceCount: 1, hasActiveWorkstation: true }),
      makePerson({ userId: 'u-multi', displayName: 'Dev Multi', activeDeviceCount: 3, hasActiveWorkstation: true }),
      makePerson({ userId: 'u-flag', displayName: 'Dev Flag', hasActiveWorkstation: true }),
      makePerson({ userId: 'u-key', displayName: 'Dev Key', activeKeyCount: 1, hasActiveWorkstation: true }),
      makePerson({ userId: 'u-none', displayName: 'Dev None', activeDeviceCount: 0, hasActiveWorkstation: false }),
      makePerson({ userId: 'u-legacy', displayName: 'Dev Legacy' }),
    ];

    const html = renderToStaticMarkup(
      createElement(PeopleTable, {
        people: rows,
        sort: 'name_asc',
        onSort: vi.fn(),
        actions: () => ({ items: [] }),
      }),
    );

    expect(html.match(/Device proof/g)?.length).toBe(3);
    expect(html).toContain('3 active verified workstations');
    expect(html).toContain('Active personal API key');
    expect(html.match(/No active workstation/g)?.length).toBe(2);
  });

  it('does not invoke getBrokerDevices or getAdminKeys from PeoplePage for org_admin or finops_viewer', async () => {
    const peoplePageSrc = readFileSync(resolve(REPO_ROOT, 'apps/web/src/pages/PeoplePage.tsx'), 'utf8');
    expect(peoplePageSrc).not.toContain('getBrokerDevices');
    expect(peoplePageSrc).not.toContain('getAdminKeys');

    apiMocks.getPaginatedUsers.mockResolvedValue({
      items: [makePerson({ userId: 'u-1200', activeDeviceCount: 1, hasActiveWorkstation: true })],
      total: 1200,
      page: 1,
      pageSize: 25,
      totalPages: 48,
      facets: { total: 1200, active: 1200, suspended: 0, offboarded: 0, conflictCount: 0, byRole: {}, byProvider: {} },
    });
    apiMocks.getIdpSources.mockResolvedValue([]);

    const { PeoplePage } = await import('../pages/PeoplePage');
    for (const role of ['org_admin', 'finops_viewer'] as const) {
      apiMocks.getPaginatedUsers.mockClear();
      apiMocks.getBrokerDevices.mockClear();
      apiMocks.getAdminKeys.mockClear();
      routerState.route = { page: 'people', view: null, params: {} };
      sessionState.current = makeSession({ role });

      const mounted = mountComponent(PeoplePage, {});
      expect(apiMocks.getPaginatedUsers).toHaveBeenCalledTimes(1);
      expect(apiMocks.getBrokerDevices).not.toHaveBeenCalled();
      expect(apiMocks.getAdminKeys).not.toHaveBeenCalled();
      mounted.unmount();
    }
  });
});

describe('Item #50: Vite production build plugin strips server-only Zod schemas from @agy/shared', () => {
  it('registers the schema-stripping plugin with apply: build so tests keep full schemas', () => {
    const config = viteConfig as { plugins?: Array<{ name?: string; apply?: string }> };
    const plugin = (config.plugins ?? []).flat().find((p) => p?.name === 'agy-strip-shared-zod-schemas');
    expect(plugin).toBeDefined();
    expect(plugin?.apply).toBe('build');
    expect(transformSharedZodModule("import { z } from 'zod';", '/repo/apps/web/src/foo.ts')).toBeNull();
  });

  it('strips zod and schema definitions while keeping runtime constants, validators, and enum helpers', async () => {
    const files = ['schemas', 'evals', 'budgetLimits', 'index'] as const;
    const outputs: Record<string, string> = {};

    for (const name of files) {
      const fullPath = resolve(REPO_ROOT, `packages/shared/dist/${name}.js`);
      const source = readFileSync(fullPath, 'utf8');
      const transformed = transformSharedZodModule(source, fullPath);
      expect(transformed, `${name}.js should be transformed`).not.toBeNull();
      outputs[name] = transformed!;
      expect(outputs[name]).not.toMatch(/from\s+['"]zod['"]/);
    }

    expect(outputs.schemas).toContain("DEFAULT_EXTENSION_PUBLISHER_ID = 'antigravity-gateway.agy-connect'");
    expect(outputs.schemas).toContain('export function validateModelApiBaseUrl');
    expect(outputs.schemas).not.toContain('UserNodeSchema');

    expect(outputs.evals).toContain('export function jobTypeFromCategory');
    expect(outputs.evals).toContain('export function computeWilsonCi95');
    expect(outputs.evals).toContain('export function pickMostUsedSetting');
    expect(outputs.evals).not.toContain('EvalCaseSchema');

    expect(outputs.budgetLimits).toContain('export function peopleByLimit');
    expect(outputs.budgetLimits).not.toContain('UpdateBudgetLimitsSchema');

    expect(outputs.index).toContain('export const DEFAULT_OPS_SETTINGS');
    expect(outputs.index).not.toContain('EvalTrialSchema');

    // Execute transformed evals.js and budgetLimits.js in isolation with zero zod import.
    const evalsMod = await import(
      `data:text/javascript;base64,${Buffer.from(outputs.evals, 'utf8').toString('base64')}`
    );
    expect(evalsMod.jobTypeFromCategory('BUG_FIX')).toBe('bug_fix');
    expect(evalsMod.jobTypeFromCategory('nonexistent')).toBe('other');
    expect(evalsMod.computeWilsonCi95(8, 10)).toEqual([0.4902, 0.9433]);
    expect(
      evalsMod.pickMostUsedSetting([{ modelId: 'gemini-4-neon-high', effort: 'high', requests: 100 }]),
    ).toEqual({
      setting: { modelId: 'gemini-4-neon', effort: 'high' },
      requests: 100,
      requestSharePct: 100,
    });

    const sharedDistUrl = pathToFileURL(resolve(REPO_ROOT, 'packages/shared/dist')).href;
    const schemasInlinedImports = outputs.schemas.replace(
      /from\s+['"]\.\/([^'"]+)['"]/g,
      (_m, rel: string) => `from '${sharedDistUrl}/${rel}'`,
    );
    const schemasMod = await import(
      `data:text/javascript;base64,${Buffer.from(schemasInlinedImports, 'utf8').toString('base64')}`
    );
    expect(schemasMod.DEFAULT_EXTENSION_PUBLISHER_ID).toBe('antigravity-gateway.agy-connect');
    expect(schemasMod.validateModelApiBaseUrl('https://api.example.com/v1')).toMatchObject({ ok: true });
    expect(schemasMod.validateModelApiBaseUrl('http://127.0.0.1:8080').ok).toBe(false);

    const budgetMod = await import(
      `data:text/javascript;base64,${Buffer.from(outputs.budgetLimits, 'utf8').toString('base64')}`
    );
    const counts = new Array(101).fill(0);
    counts[50] = 3;
    counts[80] = 2;
    counts[95] = 1;
    counts[100] = 4;
    expect(
      budgetMod.peopleByLimit({ people: 10, peopleByUsedPct: counts }, { alertPct1: 75, downgradePct: 90, hardStopPct: 100 }),
    ).toEqual({ fine: 3, told: 2, cheaper: 1, stopped: 4 });
  });

  it('fails loudly if a kept runtime function or non-schema export references a stripped Zod schema', () => {
    const fakeId = '/repo/packages/shared/dist/evals.js';
    expect(() =>
      transformSharedZodModule(
        "import { z } from 'zod';\nexport const FooSchema = z.object({ a: z.string() });\nexport function useFoo(x) { return FooSchema.parse(x); }\n",
        fakeId,
      ),
    ).toThrow(/references stripped Zod symbol/);

    expect(() =>
      transformSharedZodModule(
        "import { z } from 'zod';\nexport const NOT_A_VALIDATOR = z.string();\n",
        fakeId,
      ),
    ).toThrow(/Exported non-schema value/);
  });
});

describe('Item #51: Home preloads its chunk and starts the 12-month usage query in parallel', () => {
  it('resolves the exact trajectory scope for URL overrides, roles, and dev_open fallback', () => {
    const tree = { organizations: [{ orgId: 'org-tree' }] } as HierarchyTreeResponse;
    expect(resolveHomeTrajectoryScope(undefined, undefined, makeSession({ orgId: 'org-1' }))).toEqual({
      scopeType: 'org',
      scopeId: 'org-1',
    });
    expect(
      resolveHomeTrajectoryScope(undefined, undefined, makeSession({ authenticated: false, tree })),
    ).toEqual({ scopeType: 'org', scopeId: 'org-tree' });
    expect(resolveHomeTrajectoryScope('bu', 'bu-2', makeSession({ orgId: 'org-1' }))).toEqual({
      scopeType: 'bu',
      scopeId: 'bu-2',
    });
    expect(
      resolveHomeTrajectoryScope('org', 'org-1', makeSession({ role: 'bu_admin', buId: 'bu-1' })),
    ).toEqual({ scopeType: 'bu', scopeId: 'bu-1' });
    expect(
      resolveHomeTrajectoryScope('bu', 'bu-other', makeSession({ role: 'bu_admin', buId: 'bu-1' })),
    ).toBeNull();
    expect(
      resolveHomeTrajectoryScope('org', 'org-1', makeSession({ role: 'team_manager', teamId: 'tm-1' })),
    ).toEqual({ scopeType: 'team', scopeId: 'tm-1' });
    expect(
      resolveHomeTrajectoryScope('team', 'tm-other', makeSession({ role: 'team_manager', teamId: 'tm-1' })),
    ).toBeNull();
  });

  it('kicks off getUsageAnalytics(range: 12m) before getHomeSummary resolves and aborts on unmount', () => {
    let usageSignal: AbortSignal | undefined;
    apiMocks.getHomeSummary.mockReturnValue(new Promise(() => {}));
    apiMocks.getInbox.mockReturnValue(new Promise(() => {}));
    apiMocks.getUsageAnalytics.mockImplementation((_params: unknown, opts?: { signal?: AbortSignal }) => {
      usageSignal = opts?.signal;
      return Promise.reject(new Error('network blip'));
    });

    routerState.route = { page: 'home', view: null, params: {} };
    sessionState.current = makeSession({ orgId: 'org-42' });

    const mounted = mountComponent(HomePage, {});
    expect(apiMocks.getHomeSummary).toHaveBeenCalledTimes(1);
    expect(apiMocks.getUsageAnalytics).toHaveBeenCalledTimes(1);
    expect(apiMocks.getUsageAnalytics).toHaveBeenCalledWith(
      { scopeType: 'org', scopeId: 'org-42', range: '12m' },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(usageSignal?.aborted).toBe(false);

    mounted.unmount();
    expect(usageSignal?.aborted).toBe(true);
  });

  it('prefetches HomePage in App.tsx on home/root routes and sets INBOX_REFRESH_MS to 5 minutes (Item #27)', () => {
    const appSrc = readFileSync(resolve(REPO_ROOT, 'apps/web/src/App.tsx'), 'utf8');
    expect(appSrc).toContain('export const INBOX_REFRESH_MS = 300_000;');
    expect(appSrc).toContain("if (document.visibilityState === 'visible') refreshInbox();");
    expect(appSrc).toContain('export function preloadHomePage()');
    expect(appSrc).toContain('const HomePage = lazy(preloadHomePage);');
    expect(appSrc).toContain('if (shouldPreloadHome) void preloadHomePage().catch(() => {});');
  });
});

describe('Item #52: System health pauses auto-refresh while the tab is hidden', () => {
  it('skips ticks while hidden, refreshes once on visible, and resets the interval', () => {
    expect(AUTO_REFRESH_MS).toBe(30_000);
    const onTick = vi.fn();
    const stop = subscribeVisibleInterval(AUTO_REFRESH_MS, onTick);

    vi.advanceTimersByTime(30_000);
    expect(onTick).toHaveBeenCalledTimes(1);

    setDocumentVisibility('hidden', true);
    vi.advanceTimersByTime(120_000);
    expect(onTick).toHaveBeenCalledTimes(1);

    // Returning to visible triggers exactly one immediate refresh and resets the 30 s timer.
    setDocumentVisibility('visible', true);
    expect(onTick).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(29_000);
    expect(onTick).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(1_000);
    expect(onTick).toHaveBeenCalledTimes(3);

    stop();
    vi.advanceTimersByTime(60_000);
    setDocumentVisibility('visible', true);
    expect(onTick).toHaveBeenCalledTimes(3);
  });

  it('skips periodic refreshes while hidden and refreshes once on visible inside SystemHealthPage', () => {
    apiMocks.getOpsHealthSummary.mockReturnValue(new Promise(() => {}));
    apiMocks.getSeries.mockReturnValue(new Promise(() => {}));
    apiMocks.getDeepDiveReliability.mockReturnValue(new Promise(() => {}));

    routerState.route = { page: 'health', view: null, params: {} };
    sessionState.current = makeSession({ role: 'org_admin' });

    const mounted = mountComponent(SystemHealthPage, {});
    expect(apiMocks.getOpsHealthSummary).toHaveBeenCalledTimes(1);

    // Auto-refresh starts off: tab changes and timers do not trigger refreshes.
    vi.advanceTimersByTime(60_000);
    setDocumentVisibility('hidden', true);
    setDocumentVisibility('visible', true);
    mounted.flush();
    expect(apiMocks.getOpsHealthSummary).toHaveBeenCalledTimes(1);

    // Enable Auto-refresh 30s.
    const toggle = findElement(
      mounted.result(),
      (n) => n.type === 'button' && n.props['data-testid'] === 'health-auto-refresh-toggle',
    );
    expect(toggle).not.toBeNull();
    (toggle!.props.onClick as () => void)();
    mounted.flush();

    // Hide the tab and advance 4 intervals (120 s): zero extra fetches.
    setDocumentVisibility('hidden', true);
    vi.advanceTimersByTime(120_000);
    mounted.flush();
    expect(apiMocks.getOpsHealthSummary).toHaveBeenCalledTimes(1);
    expect(apiMocks.getSeries).toHaveBeenCalledTimes(1);
    expect(apiMocks.getDeepDiveReliability).toHaveBeenCalledTimes(1);

    // Return to visible: triggers one refresh across all three health queries.
    setDocumentVisibility('visible', true);
    mounted.flush();
    expect(apiMocks.getOpsHealthSummary).toHaveBeenCalledTimes(2);
    expect(apiMocks.getSeries).toHaveBeenCalledTimes(2);
    expect(apiMocks.getDeepDiveReliability).toHaveBeenCalledTimes(2);

    mounted.unmount();
  });
});
