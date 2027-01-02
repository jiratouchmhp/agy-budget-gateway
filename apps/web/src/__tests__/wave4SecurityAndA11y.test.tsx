import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as React from 'react';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRoleCapabilities } from '@agy/shared';
import {
  buildBudgetAlertsExportCsvUrl,
  buildSsoStartUrl,
  buildToolAnalyticsExportCsvUrl,
  clearHierarchyRequestCache,
  getAccessReviewCampaign,
  getAdminAuditLogs,
  getBudgetAlerts,
  getHierarchy,
  getModels,
  getOpsHealthSummary,
  getToolUsageAnalytics,
  listAccessReviewItems,
  listPeriodLocks,
  listRateCards,
} from '../api/client';
import { getInbox } from '../api/inbox';
import {
  AccessPendingScreen,
  IapSignInRequiredScreen,
  SessionExpiredDialog,
} from '../components/AccessScreens';
import { CommandSearchModal } from '../components/CommandSearchModal';
import { downloadExportFile } from '../components/costs/costsUtils';
import { ModelVendorIcon, inferVendorFromModel } from '../components/icons/BrandIcons';
import { PageErrorBoundary, isChunkLoadError } from '../components/PageState';
import { SlideOverDrawer, getOpenDrawerStackDepth } from '../components/SlideOverDrawer';
import { ThemeProvider } from '../components/ThemeProvider';
import { VizErrorBoundary } from '../components/viz/VizFrame';
import { EN_COPY } from '../i18n/copy.en';
import {
  LOCALE_STORAGE_KEY,
  PORTAL_COPY,
  formatNextMonthlyResetDate,
  isThaiCopyLoaded,
  loadThaiCopy,
  resetThaiCopyCacheForTest,
  usePortalLocale,
} from '../i18n/portalCopy';
import { RouterProvider } from '../router';
import { buildSafeReturnTo } from '../routes';
import {
  DisplayCurrencyProvider,
  SessionContext,
  createCoalescedLoader,
  hasAdminRole,
  isDevOpenAdmin,
  shouldResetSessionDerivedState,
  useDisplayCurrency,
  type Session,
} from '../session';
import {
  formatDateTime,
  formatDateTimeTooltip,
  formatDisplayCurrency,
  formatShortDate,
  getActiveDisplayCurrency,
  setActiveDisplayCurrency,
  setActiveDisplayTimeZone,
  subscribeDisplayCurrency,
} from '../utils/format';
import {
  getBodyScrollLockCount,
  getSearchShortcutLabel,
  isMacPlatform,
  lockBodyScroll,
  trapFocusTab,
} from '../utils/overlay';
import { EXTERNAL_LINK_REL, isSafeRelativePath, safeHttpUrl } from '../utils/url';

const WEB_ROOT = resolve(import.meta.dirname, '../..');
const REPO_ROOT = resolve(WEB_ROOT, '../..');
const noop = () => {};

interface ListenerMap {
  [event: string]: Set<(e: unknown) => void>;
}

function makeEventTarget() {
  const listeners: ListenerMap = {};
  return {
    listeners,
    addEventListener(type: string, fn: (e: unknown) => void) {
      (listeners[type] ??= new Set()).add(fn);
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      listeners[type]?.delete(fn);
    },
    dispatchEvent(evt: { type: string }) {
      for (const fn of [...(listeners[evt.type] ?? [])]) fn(evt);
      return true;
    },
  };
}

function stubBrowser(opts: { locale?: 'en' | 'th'; userAgent?: string; platform?: string } = {}) {
  const winTarget = makeEventTarget();
  const docTarget = makeEventTarget();
  const storage = new Map<string, string>();
  if (opts.locale) storage.set(LOCALE_STORAGE_KEY, opts.locale);
  const body = { nodeType: 1, style: { overflow: '' }, appendChild: noop };
  const documentElement = { lang: 'en', classList: { add: noop, remove: noop, toggle: noop } };
  const doc = {
    body,
    documentElement,
    activeElement: null as unknown,
    visibilityState: 'visible',
    addEventListener: docTarget.addEventListener,
    removeEventListener: docTarget.removeEventListener,
    getElementById: () => null,
    createElement: () => ({
      href: '',
      rel: '',
      download: '',
      target: '',
      style: { display: '' },
      click: noop,
      remove: noop,
    }),
  };
  const win = {
    location: {
      pathname: '/home',
      search: '',
      hash: '',
      href: 'https://console.acme.example/home',
      origin: 'https://console.acme.example',
      assign: noop,
      reload: noop,
    },
    history: { pushState: noop, replaceState: noop },
    navigator: {
      language: opts.locale === 'th' ? 'th-TH' : 'en-US',
      userAgent: opts.userAgent ?? 'Mozilla/5.0 (X11; Linux x86_64)',
      platform: opts.platform ?? 'Linux x86_64',
    },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
    matchMedia: () => ({ matches: true, addEventListener: noop, removeEventListener: noop }),
    addEventListener: winTarget.addEventListener,
    removeEventListener: winTarget.removeEventListener,
    dispatchEvent: winTarget.dispatchEvent,
    scrollTo: noop,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('navigator', win.navigator);
  vi.stubGlobal(
    'CustomEvent',
    class<T = unknown> {
      type: string;
      detail: T;
      constructor(type: string, init?: { detail: T }) {
        this.type = type;
        this.detail = init?.detail as T;
      }
    },
  );
  return { win, doc, winTarget, docTarget, storage, body, documentElement };
}

function makeSession(): Session {
  return {
    capabilities: { authMode: 'oidc_sso', modelGardenMaasOnly: true } as Session['capabilities'],
    whoAmI: {
      authenticated: true,
      authSource: 'oidc',
      email: 'admin@acme.example',
      user: { userId: 'u-1', role: 'org_admin' },
    } as unknown as Session['whoAmI'],
    health: null,
    authMethods: null,
    authMethod: 'oidc',
    localAuthEnabled: false,
    role: 'org_admin',
    can: getRoleCapabilities('org_admin'),
    access: { role: 'org_admin', canTestModels: true },
    userId: 'u-1',
    email: 'admin@acme.example',
    teamId: null,
    buId: null,
    tree: null,
    treeError: null,
    reloadTree: async () => {},
    inboxCounts: null,
    refreshInbox: noop,
    refresh: async () => {},
    setupFinished: true,
    openSetup: null,
    restartSetup: null,
  };
}

interface HookSlot {
  value?: unknown;
  set?: (action: unknown) => void;
  deps?: readonly unknown[];
  cleanup?: void | (() => void);
}

const reactInternals = (
  React as unknown as {
    __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
  }
).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

const sameDeps = (a?: readonly unknown[], b?: readonly unknown[]) =>
  Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));

function mountTree(root: ReactElement, refNodes?: Map<string, unknown>) {
  const hooks = new Map<string, HookSlot[]>();
  const contexts = new Map<unknown, unknown>();
  let used = new Set<string>();
  let effects: Array<() => void> = [];
  let dirty = false;

  function callComponent(fn: (p: unknown) => ReactNode, props: unknown, path: string, own: Array<() => void>) {
    const slots = hooks.get(path) ?? [];
    hooks.set(path, slots);
    used.add(path);
    let at = 0;
    const slot = (init: () => HookSlot) => (slots[at] ??= init()) && slots[at++];
    const useState = (init: unknown) => {
      const s = slot(() => ({ value: typeof init === 'function' ? init() : init }));
      s.set ??= (action) => {
        const next = typeof action === 'function' ? (action as (v: unknown) => unknown)(s.value) : action;
        if (!Object.is(next, s.value)) {
          s.value = next;
          dirty = true;
        }
      };
      return [s.value, s.set];
    };
    const useMemo = (make: () => unknown, deps?: readonly unknown[]) => {
      const m = slot(() => ({}));
      if (!sameDeps(m.deps, deps)) Object.assign(m, { value: make(), deps });
      return m.value;
    };
    const useEffect = (run: () => void | (() => void), deps?: readonly unknown[]) => {
      const e = slot(() => ({}));
      if (sameDeps(e.deps, deps)) return;
      e.deps = deps;
      own.push(() => {
        e.cleanup?.();
        e.cleanup = run();
      });
    };
    const prev = reactInternals.H;
    reactInternals.H = {
      useState,
      useMemo,
      useEffect,
      useLayoutEffect: useEffect,
      useCallback: (cb: unknown, deps?: readonly unknown[]) => useMemo(() => cb, deps),
      useRef: (init: unknown) => slot(() => ({ value: { current: init } })).value,
      useContext: (ctx: { _currentValue: unknown }) => (contexts.has(ctx) ? contexts.get(ctx) : ctx._currentValue),
      useId: () => slot(() => ({ value: `${path}#${at}` })).value,
      useSyncExternalStore: (_sub: unknown, get: () => unknown) => get(),
    };
    try {
      return fn(props);
    } finally {
      reactInternals.H = prev;
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function expand(node: any, path: string): void {
    if (node === null || node === undefined || typeof node === 'boolean' || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((child, i) => expand(child, `${path}.${child?.key ?? i}`));
      return;
    }
    if (node.$$typeof === Symbol.for('react.portal')) {
      expand(node.children, `${path}/portal`);
      return;
    }
    const { type, props, key } = node;
    const ref = props?.ref ?? node.ref;
    if (typeof type === 'string') {
      const id = props?.['data-testid'] ?? props?.['aria-label'];
      if (ref && typeof ref === 'object' && refNodes && typeof id === 'string' && refNodes.has(id)) {
        ref.current = refNodes.get(id);
      }
      expand(props?.children, `${path}/${type}`);
      return;
    }
    if (type === React.Fragment) {
      expand(props?.children, `${path}/`);
      return;
    }
    if (type?.$$typeof === Symbol.for('react.context')) {
      const had = contexts.has(type);
      const before = contexts.get(type);
      contexts.set(type, props.value);
      expand(props.children, `${path}/`);
      if (had) contexts.set(type, before);
      else contexts.delete(type);
      return;
    }
    if (typeof type === 'function') {
      const here = `${path}/${type.name}:${key ?? ''}`;
      const own: Array<() => void> = [];
      expand(callComponent(type, props, here, own), here);
      effects.push(...own);
    }
  }

  let currentRoot = root;
  function render(nextRoot = currentRoot) {
    currentRoot = nextRoot;
    for (let i = 0; i < 20; i += 1) {
      dirty = false;
      used = new Set();
      effects = [];
      expand(currentRoot, '');
      for (const [path, slots] of hooks) {
        if (used.has(path)) continue;
        for (const s of slots) s.cleanup?.();
        hooks.delete(path);
      }
      for (const run of effects) run();
      if (!dirty) return;
    }
  }

  function unmount() {
    for (const slots of hooks.values()) {
      for (const s of slots) s.cleanup?.();
    }
    hooks.clear();
  }

  render();
  return { render, unmount };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setActiveDisplayCurrency('USD', 1);
  setActiveDisplayTimeZone('UTC');
  clearHierarchyRequestCache();
  await loadThaiCopy();
});

describe('WEB-02: air-gapped self-hosted fonts and tightened CSP', () => {
  it('removes Google Fonts links from index.html and imports @fontsource weights in main.tsx', () => {
    const html = readFileSync(resolve(WEB_ROOT, 'index.html'), 'utf8');
    expect(html).not.toContain('fonts.googleapis.com');
    expect(html).not.toContain('fonts.gstatic.com');

    const main = readFileSync(resolve(WEB_ROOT, 'src/main.tsx'), 'utf8');
    for (const importPath of [
      '@fontsource/inter/400.css',
      '@fontsource/inter/500.css',
      '@fontsource/inter/600.css',
      '@fontsource/inter/700.css',
      '@fontsource/jetbrains-mono/400.css',
      '@fontsource/jetbrains-mono/500.css',
      '@fontsource/jetbrains-mono/600.css',
      '@fontsource/noto-sans-thai/400.css',
      '@fontsource/noto-sans-thai/500.css',
      '@fontsource/noto-sans-thai/600.css',
    ]) {
      expect(main).toContain(importPath);
    }
  });

  it('tightens BROWSER_CSP_POLICY and sandboxes executive-report HTML responses in server.ts', () => {
    const serverSrc = readFileSync(resolve(REPO_ROOT, 'apps/api/src/server.ts'), 'utf8');
    expect(serverSrc).not.toContain('fonts.googleapis.com');
    expect(serverSrc).not.toContain('fonts.gstatic.com');
    expect(serverSrc).toContain("font-src 'self'");
    expect(serverSrc).toContain("img-src 'self' data:;");
    expect(serverSrc).not.toContain("img-src 'self' data: https:");
    expect(serverSrc).toContain('const EXECUTIVE_REPORT_CSP_POLICY =');
    expect(serverSrc).toContain('sandbox allow-modals');
    expect(serverSrc).toContain('/api/v1/finops/executive-report');
  });
});

describe('WEB-12: coalesced 401 session loader and derived-state reset', () => {
  it('coalesces concurrent load(false) calls onto a single in-flight promise and supports force supersede', async () => {
    let calls = 0;
    const resolvers: Array<() => void> = [];
    const seenCurrent: Array<{ gen: number; current: boolean }> = [];
    const loader = createCoalescedLoader<[boolean]>(async (gen) => {
      calls += 1;
      await new Promise<void>((r) => resolvers.push(r));
      seenCurrent.push({ gen, current: loader.isCurrent(gen) });
    });

    const burst = [
      loader.run(false),
      loader.run(false),
      loader.run(false),
      loader.run(false),
    ];
    expect(calls).toBe(1);
    expect(new Set(burst).size).toBe(1);

    resolvers.shift()?.();
    await Promise.all(burst);
    expect(seenCurrent).toEqual([{ gen: 1, current: true }]);

    // Forced reload starts a new generation and supersedes the in-flight request.
    const stale = loader.run(false);
    const fresh = loader.run(false, { force: true });
    expect(calls).toBe(3);
    expect(stale).not.toBe(fresh);
    resolvers[1]?.();
    await fresh;
    resolvers[0]?.();
    await stale;
    expect(seenCurrent[1]).toEqual({ gen: 3, current: true });
    expect(seenCurrent[2]).toEqual({ gen: 2, current: false });
  });

  it('resets derived session state on passive expiry or user switch, not on same-user refresh', () => {
    expect(
      shouldResetSessionDerivedState(
        { authenticated: true, userId: 'u-1' },
        { authenticated: true, userId: 'u-1' },
      ),
    ).toBe(false);
    expect(
      shouldResetSessionDerivedState(
        { authenticated: true, userId: 'u-1' },
        { authenticated: false, userId: null },
      ),
    ).toBe(true);
    expect(
      shouldResetSessionDerivedState(
        { authenticated: true, userId: 'u-1' },
        { authenticated: true, userId: 'u-2' },
      ),
    ).toBe(true);
    expect(
      shouldResetSessionDerivedState(
        { authenticated: false, userId: null },
        { authenticated: true, userId: 'u-2' },
      ),
    ).toBe(true);
    expect(
      shouldResetSessionDerivedState(null, { authenticated: false, userId: null }),
    ).toBe(true);
    expect(
      shouldResetSessionDerivedState(
        { authenticated: true, userId: null, email: 'a@acme.example' },
        { authenticated: true, userId: null, email: 'b@acme.example' },
      ),
    ).toBe(true);
    expect(
      shouldResetSessionDerivedState(
        { authenticated: true, userId: 'u-1', email: 'a@acme.example' },
        { authenticated: true, userId: 'u-1', email: 'a@acme.example' },
      ),
    ).toBe(false);

    const appSrc = readFileSync(resolve(WEB_ROOT, 'src/App.tsx'), 'utf8');
    expect(appSrc).toContain('sessionGenRef');
    expect(appSrc).toContain('gen !== sessionGenRef.current');
  });

  it('clears in-flight hierarchy request deduplication cache on reset', async () => {
    stubBrowser();
    let fetchCount = 0;
    const resolvers: Array<(v: unknown) => void> = [];
    vi.stubGlobal('fetch', () => {
      fetchCount += 1;
      return new Promise((resolveFetch) => resolvers.push(resolveFetch));
    });

    const p1 = getHierarchy({ includeUsers: false });
    const p2 = getHierarchy({ includeUsers: false });
    expect(fetchCount).toBe(1);

    clearHierarchyRequestCache();
    const p3 = getHierarchy({ includeUsers: false });
    expect(fetchCount).toBe(2);

    const okRes = { ok: true, status: 200, headers: new Headers(), text: async () => '{"organizations":[]}' };
    resolvers.forEach((r) => r(okRes));
    await Promise.all([p1, p2, p3]);
  });
});

describe('WEB-13: returnTo validation and safeHttpUrl', () => {
  it('rejects backslashes, protocol-relative paths, and control chars in returnTo and SSO start URLs', () => {
    const badPaths = [
      '//evil.example/phish',
      '/\\evil.example',
      '\\\\evil.example',
      '/budgets\nSet-Cookie: a=b',
      '/budgets\r\nx',
      '/budgets\u0000',
      '/budgets\tfoo',
      'https://evil.example/ok',
      'javascript:alert(1)',
    ];
    for (const bad of badPaths) {
      expect(isSafeRelativePath(bad), bad).toBe(false);
      expect(buildSafeReturnTo(bad), bad).toBeNull();
      expect(buildSsoStartUrl('/api/v1/auth/oidc/start', { returnTo: bad }), bad).toBe(
        '/api/v1/auth/oidc/start',
      );
    }
    expect(buildSafeReturnTo('/budgets', '?q=a\\b')).toBeNull();
    expect(buildSafeReturnTo('/budgets', '?q=a\nb')).toBeNull();
    expect(buildSafeReturnTo('/')).toBeNull();
    expect(buildSafeReturnTo('/login')).toBeNull();
    expect(buildSafeReturnTo('/device', '?enrollmentId=abc&auth_error=denied')).toBe(
      '/device?enrollmentId=abc',
    );
    expect(
      buildSsoStartUrl('/api/v1/auth/oidc/start', { returnTo: '/device?enrollmentId=abc' }),
    ).toBe('/api/v1/auth/oidc/start?returnTo=%2Fdevice%3FenrollmentId%3Dabc');
  });

  it('validates external URLs with safeHttpUrl and enforces HTTPS by default', () => {
    expect(EXTERNAL_LINK_REL).toBe('noopener noreferrer');
    expect(safeHttpUrl('https://console.cloud.google.com/traces')).toBe(
      'https://console.cloud.google.com/traces',
    );
    expect(safeHttpUrl('http://jira.internal/SEC-1')).toBeNull();
    expect(safeHttpUrl('http://jira.internal/SEC-1', { allowHttp: true })).toBe(
      'http://jira.internal/SEC-1',
    );
    expect(safeHttpUrl('javascript:alert(1)')).toBeNull();
    expect(safeHttpUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(safeHttpUrl('file:///etc/passwd')).toBeNull();
    expect(safeHttpUrl('//evil.example')).toBeNull();
    expect(safeHttpUrl('https://evil.example\\foo')).toBeNull();
    expect(safeHttpUrl('https://evil.example/\nbar')).toBeNull();
    expect(safeHttpUrl('')).toBeNull();
  });
});

describe('WEB-15: error boundaries without raw exception text', () => {
  it('detects chunk-load errors accurately', () => {
    const chunkErr = new Error('Loading chunk 12 failed');
    chunkErr.name = 'ChunkLoadError';
    expect(isChunkLoadError(chunkErr)).toBe(true);
    expect(
      isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: /assets/x.js')),
    ).toBe(true);
    expect(isChunkLoadError(new Error('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(new Error('Cannot read properties of undefined'))).toBe(false);
    expect(isChunkLoadError('plain string')).toBe(false);
  });

  it('renders plain-English reload guidance and hides raw error messages in PageErrorBoundary and VizErrorBoundary', () => {
    const secret = 'SQLITE_CONSTRAINT_INTERNAL_TOKEN_991';
    const chunkState = PageErrorBoundary.getDerivedStateFromError(
      new TypeError(`Failed to fetch dynamically imported module: ${secret}`),
    );
    expect(chunkState).toEqual({ hasError: true, isChunkError: true });

    const onReload = vi.fn();
    const chunkBoundary = new PageErrorBoundary({ variant: 'screen', onReload, children: null });
    chunkBoundary.state = chunkState;
    const chunkHtml = renderToStaticMarkup(chunkBoundary.render() as ReactElement);
    expect(chunkHtml).toContain('This screen needs a reload');
    expect(chunkHtml).toContain('Reload page');
    expect(chunkHtml).not.toContain(secret);

    const errState = PageErrorBoundary.getDerivedStateFromError(new Error(secret));
    expect(errState).toEqual({ hasError: true, isChunkError: false });
    const pageBoundary = new PageErrorBoundary({ variant: 'page', children: null });
    pageBoundary.state = errState;
    const pageHtml = renderToStaticMarkup(pageBoundary.render() as ReactElement);
    expect(pageHtml).toContain('This page stopped working');
    expect(pageHtml).toContain('Try again');
    expect(pageHtml).not.toContain(secret);

    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(noop);
    pageBoundary.componentDidCatch(new Error('boom'), { componentStack: '\n at Broken' });
    expect(consoleSpy).toHaveBeenCalledOnce();

    const vizBoundary = new VizErrorBoundary({ label: 'Spend chart', height: 220, children: null });
    vizBoundary.state = VizErrorBoundary.getDerivedStateFromError();
    const vizHtml = renderToStaticMarkup(vizBoundary.render() as ReactElement);
    expect(vizHtml).toContain('This chart could not be displayed.');
    expect(vizHtml).not.toContain(secret);
  });

  it('wraps top-level Console and lazy auth/onboarding/device routes in App.tsx and exposes Skip to content', () => {
    const appSrc = readFileSync(resolve(WEB_ROOT, 'src/App.tsx'), 'utf8');
    expect(appSrc).toContain('<PageErrorBoundary variant="app"');
    expect(appSrc).toContain('resetKey="auth-gate"');
    expect(appSrc).toContain('resetKey="password-rotation"');
    expect(appSrc).toContain('resetKey="device-approval"');
    expect(appSrc).toContain('resetKey="onboarding"');
    expect(appSrc).toContain('data-testid="skip-to-content"');
    expect(appSrc.indexOf('data-testid="skip-to-content"')).toBeLessThan(
      appSrc.indexOf('<Sidebar'),
    );
  });
});

describe('WEB-17: deferred URL.revokeObjectURL in downloadExportFile', () => {
  it('does not revoke object URLs synchronously and revokes after the deferred delay', async () => {
    vi.useFakeTimers();
    stubBrowser();
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test-export');
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(noop);
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/csv' }),
      blob: async () => new Blob(['a,b\n1,2\n'], { type: 'text/csv' }),
    }));

    const result = await downloadExportFile('/api/v1/logs/alerts/export.csv', 'alerts.csv');
    expect(result).toEqual({ ok: true });
    expect(createSpy).toHaveBeenCalledOnce();
    expect(revokeSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60_000);
    expect(revokeSpy).toHaveBeenCalledWith('blob:test-export');
  });

  it('opens HTML executive reports via the real same-origin server URL without creating a blob URL', async () => {
    const { win } = stubBrowser();
    const pendingWin = {
      opener: win as unknown,
      closed: false,
      location: { href: '', replace: vi.fn() },
      close: vi.fn(),
    };
    (win as unknown as { open: unknown }).open = vi.fn(() => pendingWin);
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:should-not-be-used');
    const cancelSpy = vi.fn(async () => {});
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      url: 'https://console.acme.example/api/v1/finops/executive-report?format=html',
      headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
      body: { cancel: cancelSpy },
    }));

    const result = await downloadExportFile(
      '/api/v1/finops/executive-report?format=html',
      'executive-report.html',
      { openInNewTab: true, openServerUrl: true },
    );
    expect(result).toEqual({ ok: true });
    expect(pendingWin.opener).toBeNull();
    expect(pendingWin.location.replace).toHaveBeenCalledWith(
      'https://console.acme.example/api/v1/finops/executive-report?format=html',
    );
    expect(createSpy).not.toHaveBeenCalled();
    expect(cancelSpy).toHaveBeenCalledOnce();

    // Even without openServerUrl, openInNewTab with text/html must never navigate a blob: URL.
    pendingWin.location.replace.mockClear();
    const fallbackResult = await downloadExportFile(
      '/api/v1/finops/executive-report?format=html',
      'executive-report.html',
      { openInNewTab: true },
    );
    expect(fallbackResult).toEqual({ ok: true });
    expect(pendingWin.location.replace).toHaveBeenCalledWith(
      'https://console.acme.example/api/v1/finops/executive-report?format=html',
    );
    expect(createSpy).not.toHaveBeenCalled();

    // Non-HTML preflight fails when openServerUrl is explicitly requested.
    pendingWin.close.mockClear();
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/plain' }),
      text: async () => 'unexpected',
    }));
    const badType = await downloadExportFile(
      '/api/v1/finops/executive-report?format=html',
      'executive-report.html',
      { openInNewTab: true, openServerUrl: true },
    );
    expect(badType.ok).toBe(false);
    expect(pendingWin.close).toHaveBeenCalledOnce();
  });

  it('downloads JSON payloads directly when allowJson is true without opening a popup tab', async () => {
    const { win, doc } = stubBrowser();
    const openSpy = vi.fn();
    (win as unknown as { open: unknown }).open = openSpy;
    const anchor = {
      href: '',
      rel: '',
      download: '',
      target: '',
      style: { display: '' },
      click: vi.fn(),
      remove: vi.fn(),
    };
    doc.createElement = () => anchor;
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:json-export');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(noop);
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json; charset=utf-8' }),
      blob: async () => new Blob(['{"events":[]}'], { type: 'application/json' }),
    }));

    const result = await downloadExportFile('/api/v1/logs/soc/export.json', 'agy-soc-audit.json', {
      allowJson: true,
    });
    expect(result).toEqual({ ok: true });
    expect(openSpy).not.toHaveBeenCalled();
    expect(anchor.download).toBe('agy-soc-audit.json');
    expect(anchor.target).toBe('');
    expect(anchor.click).toHaveBeenCalledOnce();
  });
});

describe('WEB-03, WEB-05, WEB-07, WEB-09, WEB-25: API query parameters and AbortSignal forwarding', () => {
  it('forwards custom bounds, includeItems, buId, kind, search, modelGardenMaasOnly, and AbortSignal', async () => {
    stubBrowser();
    const calls: Array<{ url: string; signal?: AbortSignal | null }> = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      calls.push({ url, signal: init?.signal });
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            items: [],
            alerts: [],
            events: [],
            models: [],
            rateCards: [],
            periodLocks: [],
            total: 0,
            page: 1,
            pageSize: 25,
            totalPages: 1,
            counts: { request: 0, budget: 0, spend: 0, security: 0, access: 0, all: 0 },
          }),
      };
    });

    const ctrl = new AbortController();

    await getToolUsageAnalytics(
      { range: 'custom', from: '2027-01-01', to: '2027-01-15' },
      { signal: ctrl.signal },
    );
    expect(calls.at(-1)?.url).toContain('from=2027-01-01');
    expect(calls.at(-1)?.url).toContain('to=2027-01-15');
    expect(calls.at(-1)?.signal).toBe(ctrl.signal);

    const toolsCsv = buildToolAnalyticsExportCsvUrl({
      range: 'custom',
      from: '2027-01-01',
      to: '2027-01-15',
    });
    expect(toolsCsv).toContain('from=2027-01-01');
    expect(toolsCsv).toContain('to=2027-01-15');

    await getAccessReviewCampaign('rev-1', { includeItems: false, signal: ctrl.signal });
    expect(calls.at(-1)?.url).toBe('/api/v1/access-reviews/rev-1?includeItems=false');
    expect(calls.at(-1)?.signal).toBe(ctrl.signal);

    await getAccessReviewCampaign('rev-1');
    expect(calls.at(-1)?.url).toBe('/api/v1/access-reviews/rev-1');

    await listAccessReviewItems('rev-1', { page: 2, pageSize: 25 }, { signal: ctrl.signal });
    expect(calls.at(-1)?.url).toContain('/api/v1/access-reviews/rev-1/items?');
    expect(calls.at(-1)?.signal).toBe(ctrl.signal);

    await getBudgetAlerts({ buId: 'bu-eng', kind: 'alerts', page: 1 }, { signal: ctrl.signal });
    expect(calls.at(-1)?.url).toContain('buId=bu-eng');
    expect(calls.at(-1)?.url).toContain('kind=alerts');
    expect(calls.at(-1)?.signal).toBe(ctrl.signal);

    const anomaliesCsv = buildBudgetAlertsExportCsvUrl({ buId: 'bu-eng', kind: 'anomalies' });
    expect(anomaliesCsv).toContain('buId=bu-eng');
    expect(anomaliesCsv).toContain('kind=anomalies');

    await getInbox({ search: 'alice', modelGardenMaasOnly: true, page: 2 }, ctrl.signal);
    expect(calls.at(-1)?.url).toContain('search=alice');
    expect(calls.at(-1)?.url).toContain('modelGardenMaasOnly=true');
    expect(calls.at(-1)?.signal).toBe(ctrl.signal);

    await getOpsHealthSummary(false, { signal: ctrl.signal });
    expect(calls.at(-1)?.signal).toBe(ctrl.signal);
    await getAdminAuditLogs({ page: 1 }, { signal: ctrl.signal });
    expect(calls.at(-1)?.signal).toBe(ctrl.signal);
    await listPeriodLocks({ signal: ctrl.signal });
    expect(calls.at(-1)?.signal).toBe(ctrl.signal);
    await listRateCards('gemini-2.5-pro', { signal: ctrl.signal });
    expect(calls.at(-1)?.signal).toBe(ctrl.signal);
    await getModels({ signal: ctrl.signal });
    expect(calls.at(-1)?.signal).toBe(ctrl.signal);
  });
});

describe('WEB-11 & WEB-19: lazy Thai copy, document.lang sync, reset fallback, AccessScreens, currency context, and TZ alignment', () => {
  it('lazy-loads copy.th.ts dynamically without a static top-level import', async () => {
    const src = readFileSync(resolve(WEB_ROOT, 'src/i18n/portalCopy.ts'), 'utf8');
    expect(src).not.toMatch(/^import\s+\{[^}]*TH_COPY[^}]*\}\s+from\s+['"]\.\/copy\.th['"]/m);
    expect(src).toContain("import('./copy.th')");

    resetThaiCopyCacheForTest();
    expect(isThaiCopyLoaded()).toBe(false);
    expect(PORTAL_COPY.th).toBe(EN_COPY);

    const loaded = await loadThaiCopy();
    expect(isThaiCopyLoaded()).toBe(true);
    expect(PORTAL_COPY.th).toBe(loaded);
    expect(loaded.common.copy).toBe('คัดลอก');
  });

  it('syncs document.documentElement.lang inside usePortalLocale and fixes invalid-TZ reset fallback', () => {
    const { documentElement } = stubBrowser({ locale: 'en' });
    const holder: { setLocale?: (next: 'en' | 'th') => void } = {};
    function Probe() {
      const { setLocale } = usePortalLocale();
      holder.setLocale = setLocale;
      return null;
    }
    const mounted = mountTree(createElement(Probe));
    expect(documentElement.lang).toBe('en');
    holder.setLocale?.('th');
    mounted.render();
    expect(documentElement.lang).toBe('th');
    mounted.unmount();

    // syncDocumentLang: false avoids mutating <html lang> or eagerly loading copy.th in admin chrome.
    const adminEnv = stubBrowser({ locale: 'th' });
    adminEnv.documentElement.lang = 'en';
    resetThaiCopyCacheForTest();
    let adminCopy = EN_COPY;
    function AdminProbe() {
      adminCopy = usePortalLocale({ syncDocumentLang: false }).copy;
      return null;
    }
    const adminMounted = mountTree(createElement(AdminProbe));
    expect(adminEnv.documentElement.lang).toBe('en');
    expect(isThaiCopyLoaded()).toBe(false);
    expect(adminCopy).toBe(EN_COPY);
    adminMounted.unmount();

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-05T10:00:00Z'));
    const fallbackBefore = formatNextMonthlyResetDate('Invalid/Zone', 'en', 15);
    expect(fallbackBefore).toEqual({ dateLabel: 'Jan 15', timeZone: 'UTC' });
    const fallbackAfter = formatNextMonthlyResetDate('Invalid/Zone', 'en', 3);
    expect(fallbackAfter).toEqual({ dateLabel: 'Feb 3', timeZone: 'UTC' });
  });

  it('localizes AccessScreens in Thai and preserves English defaults', () => {
    stubBrowser({ locale: 'en' });
    const iapEn = renderToStaticMarkup(
      createElement(ThemeProvider, null, createElement(IapSignInRequiredScreen, { locale: 'en' })),
    );
    expect(iapEn).toContain('Sign in with Google to continue');

    const iapTh = renderToStaticMarkup(
      createElement(ThemeProvider, null, createElement(IapSignInRequiredScreen, { locale: 'th' })),
    );
    expect(iapTh).toContain('lang="th"');
    expect(iapTh).toContain('ลงชื่อเข้าใช้ด้วย Google เพื่อดำเนินการต่อ');

    const pendingTh = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        null,
        createElement(AccessPendingScreen, {
          email: 'dev@acme.example',
          provider: 'okta',
          onRetry: noop,
          locale: 'th',
        }),
      ),
    );
    expect(pendingTh).toContain('รอการอนุมัติสิทธิ์การเข้าถึง');

    const expiredTh = renderToStaticMarkup(createElement(SessionExpiredDialog, { locale: 'th' }));
    expect(expiredTh).toContain('lang="th"');
    expect(expiredTh).toContain('เซสชันของคุณหมดอายุแล้ว');
    expect(expiredTh).toContain('สลับบัญชี');
    expect(expiredTh).toContain('ลงชื่อเข้าใช้อีกครั้ง');
  });

  it('notifies display-currency subscribers via context/store and aligns formatDateTime with formatShortDate', () => {
    const listener = vi.fn();
    const unsub = subscribeDisplayCurrency(listener);
    const snap1 = getActiveDisplayCurrency();
    setActiveDisplayCurrency('USD', 1);
    expect(listener).not.toHaveBeenCalled();
    expect(getActiveDisplayCurrency()).toBe(snap1);

    setActiveDisplayCurrency('THB', 35);
    expect(listener).toHaveBeenCalledOnce();
    expect(formatDisplayCurrency(10)).toBe('฿350');
    unsub();

    let ctxValue = { currency: 'USD', rate: 1 };
    let firstRenderFormatted = '';
    function Reader() {
      ctxValue = useDisplayCurrency();
      firstRenderFormatted = formatDisplayCurrency(1);
      return null;
    }
    const mounted = mountTree(
      createElement(DisplayCurrencyProvider, { currency: 'JPY', rate: 150, children: createElement(Reader) }),
    );
    expect(ctxValue).toEqual({ currency: 'JPY', rate: 150 });
    expect(firstRenderFormatted).toBe('¥150');

    // Imperative store updates remain visible even before provider props change.
    setActiveDisplayCurrency('SGD', 1.35);
    mounted.render();
    expect(ctxValue).toEqual({ currency: 'SGD', rate: 1.35 });
    expect(firstRenderFormatted).toBe('S$1.35');
    mounted.unmount();

    // 2027-01-01T20:30:00Z is Jan 2, 03:30:00 in Asia/Bangkok (UTC+7).
    setActiveDisplayTimeZone('Asia/Bangkok');
    expect(formatShortDate('2027-01-01T20:30:00Z')).toBe('Jan 2');
    expect(formatDateTime('2027-01-01T20:30:00Z')).toContain('Jan 2');
    expect(formatShortDate('2027-01-01')).toBe('Jan 1');
    const tooltip = formatDateTimeTooltip('2027-01-01T20:30:00Z', 'UTC');
    expect(tooltip).toContain('UTC');
    expect(tooltip).toContain('2027');
    expect(formatDateTimeTooltip('2027-01-01T20:30:00Z', 'Not/A_Zone')).toContain('UTC');
  });
});

describe('WEB-18, WEB-20, WEB-25: vendor regex, dark contrast, drawer Escape stack, focus traps, scroll lock, shortcut, and RBAC', () => {
  it('anchors OpenAI vendor detection and avoids substring false positives', () => {
    for (const id of [
      'gpt-4o',
      'gpt4',
      'chatgpt-4o-latest',
      'o1',
      'o1-mini',
      'o3-mini',
      'o4-mini',
      'codex',
      'codex-mini-latest',
      'openai/o3',
    ]) {
      expect(inferVendorFromModel(id), id).toBe('openai');
    }
    expect(inferVendorFromModel('gemini-2.5-pro1')).toBe('google');
    expect(inferVendorFromModel('studio1-preview')).toBe('google');
    expect(inferVendorFromModel('audio1')).toBe('google');
    expect(inferVendorFromModel('veo3')).toBe('google');
    expect(inferVendorFromModel('codestral-latest')).toBe('mistral');
  });

  it('adds dark-mode high-contrast classes to ModelVendorIcon partner entries', () => {
    for (const provider of ['deepseek', 'openrouter', 'writer', 'moonshot', 'minimax', 'ai21', 'qwen'] as const) {
      const html = renderToStaticMarkup(createElement(ModelVendorIcon, { provider, size: 16 }));
      expect(html, provider).toContain('dark:text-');
    }
  });

  it('closes only the topmost SlideOverDrawer on Escape and ref-counts body scroll lock', () => {
    const { winTarget, body } = stubBrowser();
    const closeOuter = vi.fn();
    const closeInner = vi.fn();

    const mounted = mountTree(
      createElement(
        React.Fragment,
        null,
        createElement(SlideOverDrawer, { open: true, onClose: closeOuter, title: 'Outer', children: 'A' }),
        createElement(SlideOverDrawer, { open: true, onClose: closeInner, title: 'Inner', children: 'B' }),
      ),
    );
    expect(getOpenDrawerStackDepth()).toBe(2);
    expect(body.style.overflow).toBe('hidden');
    expect(getBodyScrollLockCount()).toBe(2);

    winTarget.dispatchEvent({
      type: 'keydown',
      key: 'Escape',
      defaultPrevented: false,
      preventDefault: noop,
      stopPropagation: noop,
    } as unknown as { type: string });
    expect(closeInner).toHaveBeenCalledOnce();
    expect(closeOuter).not.toHaveBeenCalled();

    mounted.render(
      createElement(
        React.Fragment,
        null,
        createElement(SlideOverDrawer, { open: true, onClose: closeOuter, title: 'Outer', children: 'A' }),
        createElement(SlideOverDrawer, { open: false, onClose: closeInner, title: 'Inner', children: 'B' }),
      ),
    );
    expect(getOpenDrawerStackDepth()).toBe(1);
    expect(body.style.overflow).toBe('hidden');

    winTarget.dispatchEvent({
      type: 'keydown',
      key: 'Escape',
      defaultPrevented: false,
      preventDefault: noop,
      stopPropagation: noop,
    } as unknown as { type: string });
    expect(closeOuter).toHaveBeenCalledOnce();

    mounted.unmount();
    expect(getOpenDrawerStackDepth()).toBe(0);
    expect(getBodyScrollLockCount()).toBe(0);
    expect(body.style.overflow).toBe('');
  });

  it('cycles Tab focus across focusables in trapFocusTab, SessionExpiredDialog, and CommandSearchModal', () => {
    const { doc, docTarget } = stubBrowser();
    const first = { offsetParent: {}, focus: vi.fn() } as unknown as HTMLElement;
    const second = { offsetParent: {}, focus: vi.fn() } as unknown as HTMLElement;
    const container = {
      querySelectorAll: () => [first, second],
      contains: (el: unknown) => el === first || el === second,
      focus: vi.fn(),
    } as unknown as HTMLElement;

    doc.activeElement = second;
    const prevent = vi.fn();
    trapFocusTab({ key: 'Tab', shiftKey: false, preventDefault: prevent }, container);
    expect(prevent).toHaveBeenCalledOnce();
    expect(first.focus).toHaveBeenCalledOnce();

    doc.activeElement = first;
    trapFocusTab({ key: 'Tab', shiftKey: true, preventDefault: prevent }, container);
    expect(second.focus).toHaveBeenCalledOnce();

    // SessionExpiredDialog traps Tab across both Switch account and Sign in again instead of pinning one.
    const refNodes = new Map<string, unknown>([
      ['iap-session-expired-modal', container],
      ['command-search-modal', container],
    ]);
    const expiredMounted = mountTree(createElement(SessionExpiredDialog), refNodes);
    doc.activeElement = first;
    const expiredPrevent = vi.fn();
    docTarget.dispatchEvent({
      type: 'keydown',
      key: 'Tab',
      shiftKey: true,
      preventDefault: expiredPrevent,
      stopPropagation: noop,
    } as unknown as { type: string });
    expect(expiredPrevent).toHaveBeenCalledOnce();
    expect(second.focus).toHaveBeenCalledTimes(2);
    expiredMounted.unmount();

    // CommandSearchModal handles Escape and Tab at dialog level even when focus is on the close button.
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => JSON.stringify({ models: [] }),
    }));
    const onClose = vi.fn();
    const searchMounted = mountTree(
      createElement(
        RouterProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: makeSession() },
          createElement(CommandSearchModal, { open: true, onClose }),
        ),
      ),
      refNodes,
    );
    expect(doc.body.style.overflow).toBe('hidden');
    docTarget.dispatchEvent({
      type: 'keydown',
      key: 'Escape',
      defaultPrevented: false,
      preventDefault: noop,
      stopPropagation: noop,
    } as unknown as { type: string });
    expect(onClose).toHaveBeenCalledOnce();
    searchMounted.unmount();
    expect(doc.body.style.overflow).toBe('');
  });

  it('detects Mac vs Windows/Linux search shortcuts, restores scroll lock, and gates null role on dev_open', () => {
    expect(isMacPlatform({ platform: 'MacIntel' })).toBe(true);
    expect(getSearchShortcutLabel({ platform: 'MacIntel' })).toBe('⌘K');
    expect(isMacPlatform({ platform: 'Win32' })).toBe(false);
    expect(getSearchShortcutLabel({ platform: 'Win32' })).toBe('Ctrl+K');
    expect(getSearchShortcutLabel({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' })).toBe('Ctrl+K');

    const { body } = stubBrowser();
    body.style.overflow = 'auto';
    const releaseA = lockBodyScroll();
    const releaseB = lockBodyScroll();
    expect(body.style.overflow).toBe('hidden');
    releaseA();
    releaseA();
    expect(body.style.overflow).toBe('hidden');
    releaseB();
    expect(body.style.overflow).toBe('auto');

    expect(isDevOpenAdmin(null, 'dev_open')).toBe(true);
    expect(isDevOpenAdmin(null, 'oidc_sso')).toBe(false);
    expect(hasAdminRole(null, 'dev_open')).toBe(true);
    expect(hasAdminRole(null, 'oidc_sso')).toBe(false);
    expect(hasAdminRole('org_admin', 'oidc_sso')).toBe(true);
    expect(hasAdminRole('bu_admin', 'oidc_sso')).toBe(true);
    expect(hasAdminRole('developer', 'dev_open')).toBe(false);
  });

  it('updates legacy API client header comments to AI Enterprise Gateway', () => {
    const clientSrc = readFileSync(resolve(WEB_ROOT, 'src/api/client.ts'), 'utf8');
    expect(clientSrc).toContain('AI Enterprise Gateway Control Plane API');
    expect(clientSrc).not.toContain('Antigravity Control Plane API');
    expect(clientSrc).not.toContain('Dual-Layer Antigravity Tool');
  });
});
