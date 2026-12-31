import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React, { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LAPTOP_SAFETY_POLICY,
  DEFAULT_OPS_SETTINGS,
  MINIMUM_ANTIGRAVITY_CLI_VERSION_FOR_LAPTOP_SAFETY,
  buildAntigravityAdminSafetySettings,
  getRoleCapabilities,
  type BudgetPolicy,
  type LaptopSafetyPolicy,
  type OpsCapabilities,
  type OpsSettings,
  type PersonalUsageTeamOption,
  type UserRole,
} from '@agy/shared';
import type { PortalMeResponse } from '../api/client';
import {
  ADMIN_SETTINGS_DOWNLOAD_URL,
  LaptopSafetyCard,
  buildLaptopSafetyPolicyFromDraft,
  buildMcpAllowlistFromIds,
  downloadAdminSettingsJson,
  findInvalidMcpServerIds,
  laptopSafetyDraftFromPolicy,
  parseActuationAllowedUrls,
  validateLaptopSafetyDraft,
} from '../components/guardrails/LaptopSafetyCard';
import { makeMyFormat } from '../components/me/format';
import { readMyLimits } from '../components/me/myLimits';
import {
  MyOutlook,
  formatProjectTeamBudgetSummary,
  resolveProjectBudgetState,
} from '../components/me/MyOutlook';
import { ToastProvider, type ToastItem } from '../components/ToastProvider';
import { PORTAL_COPY } from '../i18n/portalCopy';
import { GuardrailsPage } from '../pages/GuardrailsPage';
import { RouterProvider } from '../router';
import { SessionContext, type Session } from '../session';

const pushedToasts: Array<Omit<ToastItem, 'id'>> = [];

vi.mock('../components/ToastProvider', async () => {
  const actual = await vi.importActual<typeof import('../components/ToastProvider')>(
    '../components/ToastProvider',
  );
  return {
    ...actual,
    useToast: () => ({
      pushToast: (toast: Omit<ToastItem, 'id'>) => {
        pushedToasts.push(toast);
      },
      dismissToast: () => {},
    }),
  };
});

const originalWindow = (globalThis as { window?: unknown }).window;
const originalFetch = globalThis.fetch;

function installWindow(pathname = '/guardrails', search = '') {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: { pathname, search, hash: '', origin: 'https://portal.acme.example' },
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout: (fn: () => void) => {
        fn();
        return 1;
      },
      clearTimeout: () => {},
      history: { pushState: () => {}, replaceState: () => {} },
    },
  });
}

function makeSession(role: UserRole = 'org_admin'): Session {
  const capabilities = {
    authMode: 'oidc_sso',
    seedMode: 'bootstrap',
    enableGatewaySimulator: true,
    liveGatewayConnected: true,
    telemetrySource: 'sql',
    socViewerEnabled: true,
    billingExportConfigured: false,
    selfServeInviteRequired: false,
    onboardingCompleted: true,
    activeIdpProvider: 'entra_id',
    oidcSsoReady: true,
    oidcProviderLabel: 'Acme SSO',
    unmappedUserPolicy: 'deny',
    allowLocalSelfRegistration: false,
    bootstrapAdminRetired: true,
    modelGardenMaasOnly: true,
    billingCycleStartDay: 1,
    zeroExposureBrokerEnabled: true,
  } as OpsCapabilities;

  return {
    capabilities,
    whoAmI: {
      authenticated: true,
      role,
      userId: 'usr-admin',
      email: 'admin@acme.example',
      displayName: 'Admin User',
      orgId: 'org-acme',
      buId: 'bu-core',
      teamId: 'team-platform',
    },
    health: null,
    authMethods: null,
    authMethod: 'oidc_sso',
    localAuthEnabled: false,
    role,
    can: getRoleCapabilities(role),
    access: { role, canTestModels: true },
    userId: 'usr-admin',
    email: 'admin@acme.example',
    buId: 'bu-core',
    teamId: 'team-platform',
    tree: {
      organizations: [
        {
          orgId: 'org-acme',
          name: 'Acme AI',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          policy: makePolicy({ scopeType: 'org', scopeId: 'org-acme', allowedMcpServers: ['git', 'docs'] }),
          monthlySpendUsd: 0,
          effectiveLimitUsd: 10000,
          utilizationPct: 0,
          status: 'healthy',
          businessUnits: [],
        },
      ],
    } as unknown as Session['tree'],
    loading: false,
    error: null,
    refresh: vi.fn(async () => {}),
    reloadTree: vi.fn(async () => {}),
    inboxUnreadCount: 0,
    refreshInbox: () => {},
  } as unknown as Session;
}

function makePolicy(overrides: Partial<BudgetPolicy> = {}): BudgetPolicy {
  return {
    policyId: 'pol-1',
    scopeType: 'user',
    scopeId: 'usr-1',
    monthlyUsdLimit: 200,
    monthlyUncapped: false,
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

function makeSettings(overrides: Partial<OpsSettings> = {}): OpsSettings {
  return {
    ...DEFAULT_OPS_SETTINGS,
    updatedAt: '2026-12-30T00:00:00.000Z',
    ...overrides,
  };
}

function makePortalMe(overrides: Partial<PortalMeResponse> = {}): PortalMeResponse {
  return {
    user: {
      userId: 'usr-1',
      idpProvider: 'generic_oidc',
      idpSubject: 'sub-usr-1',
      email: 'dev@acme.example',
      displayName: 'Alex Kim',
      orgId: 'org-acme',
      buId: 'bu-eng',
      teamId: 'team-mobile',
      role: 'developer',
      userStatus: 'active',
      activeKeyCount: 0,
      lastIdpSyncAt: '2026-12-20T00:00:00Z',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-12-20T00:00:00Z',
      policy: makePolicy(),
      monthlySpendUsd: 75,
      monthlySpendMicroUsd: 75_000_000,
      inflightUsd: 0,
      baseLimitUsd: 200,
      activeTopupUsd: 0,
      effectiveLimitUsd: 200,
      topupExpiresAt: null,
      dailySpendUsd: 10,
      dailyLimitUsd: 25,
      utilizationPct: 37.5,
      dailyUtilizationPct: 40,
      status: 'healthy',
      requestCount: 12,
      downgradedCount: 0,
      blockedCount: 0,
    },
    team: {
      teamId: 'team-mobile',
      name: 'Mobile',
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
      safeDailyPaceUsd: 10,
      daysRemainingInPeriod: 10,
    },
    keys: [],
    recentTopups: [],
    ...overrides,
  };
}

const sessionState: { current: Session } = { current: makeSession('org_admin') };

function renderWithProviders(node: ReactNode, role: UserRole = 'org_admin', pathname = '/guardrails'): string {
  installWindow(pathname);
  return renderToStaticMarkup(
    createElement(
      SessionContext.Provider,
      { value: makeSession(role) },
      createElement(ToastProvider, null, createElement(RouterProvider, null, node)),
    ),
  );
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

function depsEqual(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

/** Minimal React 19 dispatcher harness for exercising hooks and event handlers in Node without jsdom. */
function mountComponent<P, R>(fn: (props: P) => R, initialProps: P) {
  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

  const states = new Map<number, unknown>();
  const refs = new Map<number, { current: unknown }>();
  const memos = new Map<number, { value: unknown; deps: readonly unknown[] | undefined }>();
  const effects = new Map<number, { deps: readonly unknown[] | undefined; cleanup?: void | (() => void) }>();

  let currentProps = initialProps;
  let lastResult!: R;
  let dirty = false;
  let mounted = true;
  let rendering = false;

  const runRender = (): R => {
    let cursor = 0;
    const pendingEffects: Array<{ slot: number; create: () => void | (() => void); deps: readonly unknown[] | undefined }> = [];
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
        if ((ctx as unknown) === (SessionContext as unknown)) {
          return sessionState.current as T;
        }
        return ctx._currentValue as T;
      },
      useId() {
        return `ls-id-${cursor++}`;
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
      effects.set(eff.slot, { deps: eff.deps, cleanup });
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
    flush: () => settle(),
    rerender: (nextProps: P) => {
      currentProps = nextProps;
      return settle();
    },
    unmount: () => {
      mounted = false;
      for (const eff of effects.values()) {
        if (typeof eff.cleanup === 'function') eff.cleanup();
      }
      effects.clear();
    },
  };
}

function findElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  const out: ReactElement<Record<string, unknown>>[] = [];
  const walk = (cur: unknown) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const item of cur) walk(item);
      return;
    }
    if (React.isValidElement(cur)) {
      const el = cur as ReactElement<Record<string, unknown>>;
      if (predicate(el)) out.push(el);
      const props = el.props ?? {};
      walk(props.children);
      if ('action' in props) walk(props.action);
      if ('control' in props) walk(props.control);
    }
  };
  walk(node);
  return out;
}

function findByTestId(node: unknown, testId: string): ReactElement<Record<string, unknown>> | null {
  return (
    findElements(node, (el) => el.props['data-testid'] === testId || el.props.testId === testId)[0] ??
    null
  );
}

function byTestId(node: unknown, testId: string): ReactElement<Record<string, unknown>> {
  const hit = findByTestId(node, testId);
  if (!hit) throw new Error(`Element with data-testid="${testId}" not found`);
  return hit;
}

function extractText(node: unknown): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (React.isValidElement(node)) {
    const props = (node.props ?? {}) as Record<string, unknown>;
    return [props.children, props.action, props.control].map(extractText).join('');
  }
  return '';
}

beforeEach(() => {
  pushedToasts.length = 0;
  sessionState.current = makeSession('org_admin');
  installWindow('/guardrails/tools');
});

afterEach(() => {
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: originalWindow,
    });
  }
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

const EN_COPY = PORTAL_COPY.en;
const TH_COPY = PORTAL_COPY.th;
const EN_FMT = makeMyFormat('en', 'UTC');
const TH_FMT = makeMyFormat('th', 'UTC');

describe('Laptop safety card (#92)', () => {
  it('renders the real Antigravity presets, CLI 1.5.30 note, allowlist-only browser, MCP, plugins, and action buttons', () => {
    const html = renderWithProviders(
      createElement(LaptopSafetyCard, {
        settings: makeSettings(),
        canEdit: true,
        onSaved: () => {},
        onStale: async () => {},
        orgAllowedMcpServers: ['git', 'docs'],
      }),
    );

    expect(html).toContain('data-testid="laptop-safety-card"');
    expect(html).toContain('Laptop safety');
    expect(html).toContain(`CLI ${MINIMUM_ANTIGRAVITY_CLI_VERSION_FOR_LAPTOP_SAFETY}`);
    expect(html).toContain('data-testid="laptop-safety-preset-default"');
    expect(html).toContain('data-testid="laptop-safety-preset-request_review"');
    expect(html).toContain('data-testid="laptop-safety-preset-turbo"');
    expect(html).not.toContain('laptop-safety-preset-off');
    expect(html).toContain('Default (recommended)');
    expect(html).toContain('Ask before running');
    expect(html).toContain('Any choice below Turbo turns off Auto mode');
    expect(html).toContain('Allowed websites (allowlist only)');
    expect(html).toContain('no blocklist field');
    expect(html).not.toContain('blockedDomains');
    expect(html).toContain('data-testid="toggle-laptop-safety-browser"');
    expect(html).toContain('data-testid="toggle-laptop-safety-mcp"');
    expect(html).toContain('data-testid="btn-import-gateway-mcp"');
    expect(html).toContain('data-testid="toggle-laptop-safety-plugins"');
    expect(html).toContain('data-testid="toggle-laptop-safety-marketplace"');
    expect(html).toContain('data-testid="btn-save-laptop-safety"');
    expect(html).toContain('data-testid="btn-download-admin-settings"');
    expect(html).toContain('Download admin_settings.json');
    expect(html).toContain('data-testid="btn-preview-admin-settings"');
    expect(html).not.toContain('data-testid="laptop-safety-json-preview"');
  });

  it('renders a read-only summary without Save or toggles when canEdit is false', () => {
    const custom: LaptopSafetyPolicy = {
      agentControls: { permissionPreset: 'request_review', remotePermissionPreset: 'default' },
      browserControls: {
        browserEnabled: true,
        javascriptExecutionPolicy: 'disabled',
        actuationAllowedUrls: ['https://*.acme.example/*'],
      },
      mcpControls: {
        mcpEnabled: true,
        mcpAllowlist: { mcpServers: { local_servers: [{ id: 'git' }] } },
      },
      pluginControls: { pluginsDisabled: true, marketplaceDisabled: true },
    };

    const html = renderWithProviders(
      createElement(LaptopSafetyCard, {
        settings: makeSettings({ laptopSafetyPolicy: custom }),
        canEdit: false,
        onSaved: () => {},
        onStale: async () => {},
      }),
      'bu_admin',
    );

    expect(html).toContain('data-testid="laptop-safety-preset-readonly"');
    expect(html).toContain('Ask before running');
    expect(html).toContain('https://*.acme.example/*');
    expect(html).toContain('git');
    expect(html).toContain('Blocked');
    expect(html).not.toContain('data-testid="btn-save-laptop-safety"');
    expect(html).not.toContain('data-testid="toggle-laptop-safety-plugins"');
    expect(html).toContain('data-testid="btn-download-admin-settings"');
  });

  it('parses, validates, preserves MCP command/url metadata, and links pluginsDisabled to marketplaceDisabled', () => {
    expect(
      parseActuationAllowedUrls(
        ' https://a.example.com/* https://maps.example.com/place/1,2/*\nhttps://a.example.com/* ',
      ),
    ).toEqual(['https://a.example.com/*', 'https://maps.example.com/place/1,2/*']);
    expect(findInvalidMcpServerIds(['ok-id', 'tab\tid', 'esc\x1bid', 'del\x7fid', 'nul\x00id'])).toEqual([
      'tab\tid',
      'esc\x1bid',
      'del\x7fid',
      'nul\x00id',
    ]);

    const existing = {
      mcpServers: {
        local_servers: [{ id: 'git', command: 'npx', args: ['-y', 'git-mcp'] }],
        remote_servers: [{ id: 'jira', url: 'https://mcp.acme.example/jira' }],
      },
    };
    expect(buildMcpAllowlistFromIds(['git', 'fs'], ['jira'], existing)).toEqual({
      mcpServers: {
        local_servers: [{ id: 'git', command: 'npx', args: ['-y', 'git-mcp'] }, { id: 'fs' }],
        remote_servers: [{ id: 'jira', url: 'https://mcp.acme.example/jira' }],
      },
    });
    expect(buildMcpAllowlistFromIds([], [], existing)).toBeNull();

    const baseDraft = laptopSafetyDraftFromPolicy(DEFAULT_LAPTOP_SAFETY_POLICY);
    expect(validateLaptopSafetyDraft(baseDraft).valid).toBe(true);

    const badDraft = {
      ...baseDraft,
      actuationAllowedUrlsText: 'https://ok.example.com/*\nftp://bad.example.com\nhttps://user:pass@x.example.com',
      localMcpIdsText: 'x'.repeat(129),
    };
    const res = validateLaptopSafetyDraft(badDraft);
    expect(res.valid).toBe(false);
    expect(res.invalidUrls).toEqual(['ftp://bad.example.com', 'https://user:pass@x.example.com']);
    expect(res.invalidLocalMcpIds).toHaveLength(1);

    const tooManyUrls = Array.from({ length: 201 }, (_, i) => `https://s${i}.example.com/*`).join('\n');
    expect(validateLaptopSafetyDraft({ ...baseDraft, actuationAllowedUrlsText: tooManyUrls }).tooManyUrls).toBe(true);

    const policy = buildLaptopSafetyPolicyFromDraft({
      ...baseDraft,
      permissionPreset: 'request_review',
      pluginsDisabled: true,
      marketplaceDisabled: false,
    });
    expect(policy.pluginControls).toEqual({ pluginsDisabled: true, marketplaceDisabled: true });
    expect('remotePermissionPreset' in policy.agentControls).toBe(false);

    const rendered = buildAntigravityAdminSafetySettings({
      ...policy,
      mcpControls: { mcpEnabled: false, mcpAllowlist: existing },
    });
    expect(Object.keys(rendered).sort()).toEqual([
      'agentControls',
      'browserControls',
      'mcpControls',
      'pluginControls',
    ]);
    expect('mcpAllowlist' in rendered.mcpControls).toBe(false);
  });

  it('expands safety-only JSON preview, saves via PUT /api/v1/ops/settings, and blocks invalid drafts', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      return new Response(
        JSON.stringify(
          makeSettings({
            laptopSafetyPolicy: body.laptopSafetyPolicy,
            updatedAt: '2026-12-30T01:00:00.000Z',
          }),
        ),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const onSaved = vi.fn();
    const initialSettings = makeSettings();
    const mounted = mountComponent(LaptopSafetyCard, {
      settings: initialSettings,
      canEdit: true,
      onSaved,
      onStale: async () => {},
      orgAllowedMcpServers: ['git', 'docs'],
    });

    // Save disabled initially.
    expect(byTestId(mounted.result(), 'btn-save-laptop-safety').props.disabled).toBe(true);
    expect(findByTestId(mounted.result(), 'laptop-safety-json-preview')).toBeNull();

    // Expand JSON preview.
    (byTestId(mounted.result(), 'btn-preview-admin-settings').props.onClick as () => void)();
    mounted.flush();
    const previewEl = byTestId(mounted.result(), 'laptop-safety-json-preview');
    const preEl = findElements(previewEl, (el) => el.type === 'pre')[0];
    const parsedPreview = JSON.parse(extractText(preEl));
    expect(Object.keys(parsedPreview).sort()).toEqual([
      'agentControls',
      'browserControls',
      'mcpControls',
      'pluginControls',
    ]);
    expect(parsedPreview.agentControls.permissionPreset).toBe('default');

    // Selecting turbo displays the warning callout.
    (byTestId(mounted.result(), 'laptop-safety-preset-group').props.onChange as (v: string) => void)('turbo');
    mounted.flush();
    expect(findByTestId(mounted.result(), 'laptop-safety-turbo-warning')).not.toBeNull();

    // Switch to request_review, import gateway MCP servers, and disable plugins.
    (byTestId(mounted.result(), 'laptop-safety-preset-group').props.onChange as (v: string) => void)('request_review');
    (byTestId(mounted.result(), 'btn-import-gateway-mcp').props.onClick as () => void)();
    (byTestId(mounted.result(), 'toggle-laptop-safety-plugins').props.onChange as (v: boolean) => void)(false);
    mounted.flush();

    expect(findByTestId(mounted.result(), 'laptop-safety-turbo-warning')).toBeNull();
    expect(findByTestId(mounted.result(), 'laptop-safety-dirty-notice')).not.toBeNull();
    expect(byTestId(mounted.result(), 'toggle-laptop-safety-marketplace').props.disabled).toBe(true);
    expect(byTestId(mounted.result(), 'toggle-laptop-safety-marketplace').props.checked).toBe(false);

    // Invalid URL blocks saving.
    (byTestId(mounted.result(), 'laptop-safety-allowed-urls').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'not-a-url' },
    });
    mounted.flush();
    expect(findByTestId(mounted.result(), 'laptop-safety-url-error')).not.toBeNull();
    expect(byTestId(mounted.result(), 'btn-save-laptop-safety').props.disabled).toBe(true);
    (byTestId(mounted.result(), 'btn-save-laptop-safety').props.onClick as () => void)();
    expect(fetchMock).not.toHaveBeenCalled();

    // Fix URL and save.
    (byTestId(mounted.result(), 'laptop-safety-allowed-urls').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'https://*.acme.example/*\nhttp://localhost:3000/*' },
    });
    mounted.flush();
    expect(byTestId(mounted.result(), 'btn-save-laptop-safety').props.disabled).toBe(false);
    (byTestId(mounted.result(), 'btn-save-laptop-safety').props.onClick as () => void)();
    await new Promise((r) => setImmediate(r));
    mounted.flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0];
    expect(calledUrl).toBe('/api/v1/ops/settings');
    expect(calledInit?.method).toBe('PUT');
    const sent = JSON.parse(String(calledInit?.body));
    expect(sent.expectedUpdatedAt).toBe(initialSettings.updatedAt);
    expect(sent.laptopSafetyPolicy).toEqual({
      agentControls: { permissionPreset: 'request_review' },
      browserControls: {
        browserEnabled: true,
        javascriptExecutionPolicy: 'not_enforced',
        actuationAllowedUrls: ['https://*.acme.example/*', 'http://localhost:3000/*'],
      },
      mcpControls: {
        mcpEnabled: true,
        mcpAllowlist: {
          mcpServers: {
            local_servers: [{ id: 'git' }, { id: 'docs' }],
          },
        },
      },
      pluginControls: {
        pluginsDisabled: true,
        marketplaceDisabled: true,
      },
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(pushedToasts.some((t) => t.variant === 'success' && t.title === 'Laptop safety saved')).toBe(true);
    mounted.unmount();
  });

  it('downloads admin_settings.json from GET /api/v1/setup/admin-settings.json and rejects invalid responses', async () => {
    const payload = JSON.stringify(buildAntigravityAdminSafetySettings(), null, 2);
    const fetchOk = vi.fn(
      async () =>
        new Response(payload, {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        }),
    );
    const downloadSpy = vi.fn();

    await downloadAdminSettingsJson({
      fetchImpl: fetchOk as unknown as typeof fetch,
      downloadImpl: downloadSpy,
    });

    expect(fetchOk).toHaveBeenCalledWith(ADMIN_SETTINGS_DOWNLOAD_URL, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });
    expect(downloadSpy).toHaveBeenCalledWith(
      'admin_settings.json',
      `${payload}\n`,
      'application/json;charset=utf-8',
    );

    downloadSpy.mockClear();
    const fetchErr = vi.fn(
      async () => new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }),
    );
    await expect(
      downloadAdminSettingsJson({
        fetchImpl: fetchErr as unknown as typeof fetch,
        downloadImpl: downloadSpy,
      }),
    ).rejects.toThrow('Forbidden');
    expect(downloadSpy).not.toHaveBeenCalled();

    const fetchHtml = vi.fn(
      async () =>
        new Response('<html>Sign in</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
    );
    await expect(
      downloadAdminSettingsJson({
        fetchImpl: fetchHtml as unknown as typeof fetch,
        downloadImpl: downloadSpy,
      }),
    ).rejects.toThrow('valid admin_settings.json');
    expect(downloadSpy).not.toHaveBeenCalled();

    const fetchWrongType = vi.fn(
      async () =>
        new Response(payload, {
          status: 200,
          headers: { 'Content-Type': 'text/plain' },
        }),
    );
    await expect(
      downloadAdminSettingsJson({
        fetchImpl: fetchWrongType as unknown as typeof fetch,
        downloadImpl: downloadSpy,
      }),
    ).rejects.toThrow('valid admin_settings.json');
    expect(downloadSpy).not.toHaveBeenCalled();

    const fetchMissingKey = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    await expect(
      downloadAdminSettingsJson({
        fetchImpl: fetchMissingKey as unknown as typeof fetch,
        downloadImpl: downloadSpy,
      }),
    ).rejects.toThrow('valid admin_settings.json');
    expect(downloadSpy).not.toHaveBeenCalled();
  });

  it('mounts LaptopSafetyCard in the Guardrails Tools & rate limits tab only', () => {
    const toolsAdminHtml = renderWithProviders(createElement(GuardrailsPage), 'org_admin', '/guardrails/tools');
    expect(toolsAdminHtml).toContain('data-testid="guardrails-tools-view"');
    expect(toolsAdminHtml).toContain('data-testid="laptop-safety-skeleton"');

    const toolsBuHtml = renderWithProviders(createElement(GuardrailsPage), 'bu_admin', '/guardrails/tools');
    expect(toolsBuHtml).toContain('data-testid="laptop-safety-skeleton"');

    const protectionHtml = renderWithProviders(createElement(GuardrailsPage), 'org_admin', '/guardrails');
    expect(protectionHtml).not.toContain('data-testid="laptop-safety-skeleton"');
    expect(protectionHtml).not.toContain('data-testid="laptop-safety-card"');

    const auditorHtml = renderWithProviders(createElement(GuardrailsPage), 'security_auditor', '/guardrails/tools');
    expect(auditorHtml).not.toContain('data-testid="laptop-safety-skeleton"');
  });
});

describe('Project budget indicator in My usage (#93)', () => {
  const mobileTeam: PersonalUsageTeamOption = {
    teamId: 'team-mobile',
    teamName: 'Mobile',
    buId: 'bu-eng',
    buName: 'Engineering',
    isPrimary: true,
    monthlyLimitUsd: 5000,
    monthlySpentUsd: 1250,
    monthlyUncapped: false,
    utilizationPct: 25,
    redacted: false,
  };
  const rewriteTeam: PersonalUsageTeamOption = {
    teamId: 'team-payments-rewrite',
    teamName: 'Payments Rewrite',
    buId: 'bu-eng',
    buName: 'Engineering',
    isPrimary: false,
    monthlyLimitUsd: 20000,
    monthlySpentUsd: 4000,
    monthlyUncapped: false,
    utilizationPct: 20,
    expiresAt: '2027-03-31T00:00:00Z',
    redacted: false,
  };

  it('hides the project budget row for a single-team user without selectedTeamName', () => {
    const baseMe = makePortalMe();
    expect(resolveProjectBudgetState(baseMe).visible).toBe(false);
    const html = renderToStaticMarkup(
      createElement(MyOutlook, {
        me: baseMe,
        limits: readMyLimits(baseMe),
        sharedPoolNotice: null,
        reset: { dateLabel: 'Jan 1', timeZone: 'UTC' },
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(html).not.toContain('portal-project-budget-row');

    const oneTeam = makePortalMe({ availableTeams: [mobileTeam] });
    expect(resolveProjectBudgetState(oneTeam).visible).toBe(false);

    // Real /api/v1/portal/me shape always sets selectedTeamId/selectedTeamName to the primary team.
    const oneTeamWithPrimarySelected = makePortalMe({
      selectedTeamId: mobileTeam.teamId,
      selectedTeamName: mobileTeam.teamName,
      availableTeams: [mobileTeam],
    });
    expect(resolveProjectBudgetState(oneTeamWithPrimarySelected).visible).toBe(false);
    const oneTeamHtml = renderToStaticMarkup(
      createElement(MyOutlook, {
        me: oneTeamWithPrimarySelected,
        limits: readMyLimits(oneTeamWithPrimarySelected),
        sharedPoolNotice: null,
        reset: { dateLabel: 'Jan 1', timeZone: 'UTC' },
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    expect(oneTeamHtml).not.toContain('portal-project-budget-row');
  });

  it('shows the chosen project team pill and hint without a selector when selectedTeamName is set alone', () => {
    const me = makePortalMe({
      selectedTeamId: 'team-payments-rewrite',
      selectedTeamName: 'Payments Rewrite',
      availableTeams: [rewriteTeam],
    });
    const html = renderToStaticMarkup(
      createElement(MyOutlook, {
        me,
        limits: readMyLimits(me),
        sharedPoolNotice: null,
        reset: { dateLabel: 'Jan 1', timeZone: 'UTC' },
        copy: EN_COPY,
        format: EN_FMT,
      }),
    );
    const text = stripTags(html);
    expect(html).toContain('data-testid="portal-project-budget-row"');
    expect(html).toContain('data-testid="portal-project-budget-pill"');
    expect(text).toContain('Project budget: Payments Rewrite');
    expect(text).toContain(
      'Set team: team-payments-rewrite in .agy-project to charge a folder to a project budget.',
    );
    expect(html).not.toContain('data-testid="portal-project-budget-select"');
  });

  it('renders selector for multiple teams and updates inspected budget and .agy-project hint on change', () => {
    const me = makePortalMe({
      selectedTeamId: 'team-mobile',
      selectedTeamName: 'Mobile',
      availableTeams: [mobileTeam, rewriteTeam],
    });
    const props = {
      me,
      limits: readMyLimits(me),
      sharedPoolNotice: null,
      reset: { dateLabel: 'Jan 1', timeZone: 'UTC' },
      copy: EN_COPY,
      format: EN_FMT,
    };

    const html = renderToStaticMarkup(createElement(MyOutlook, props));
    expect(html).toContain('data-testid="portal-project-budget-select"');
    expect(html).toContain('Mobile (Primary)');
    expect(html).toContain('Payments Rewrite');

    const mounted = mountComponent(MyOutlook, props);
    expect(extractText(byTestId(mounted.result(), 'portal-project-budget-pill'))).toBe(
      'Project budget: Mobile',
    );
    expect(extractText(byTestId(mounted.result(), 'portal-project-budget-hint'))).toBe(
      'Set team: team-mobile in .agy-project to charge a folder to a project budget.',
    );

    const selectEl = byTestId(mounted.result(), 'portal-project-budget-select');
    (selectEl.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'team-payments-rewrite' },
    });
    mounted.flush();

    // Active pill stays Mobile while inspected summary and hint switch to Payments Rewrite.
    expect(extractText(byTestId(mounted.result(), 'portal-project-budget-pill'))).toBe(
      'Project budget: Mobile',
    );
    const summaryText = extractText(byTestId(mounted.result(), 'portal-project-budget-summary'));
    expect(summaryText).toContain('Payments Rewrite:');
    expect(summaryText).toContain('$4,000');
    expect(summaryText).toContain('$20,000');
    expect(summaryText).toContain('20%');
    expect(extractText(byTestId(mounted.result(), 'portal-project-budget-hint'))).toBe(
      'Set team: team-payments-rewrite in .agy-project to charge a folder to a project budget.',
    );
    mounted.unmount();
  });

  it('honors redaction and uncapped team budgets in English and Thai', () => {
    const redactedWithPct: PersonalUsageTeamOption = {
      teamId: 'team-secret',
      teamName: 'Secret Project',
      isPrimary: false,
      monthlyLimitUsd: 99999,
      monthlySpentUsd: 42000,
      utilizationPct: 42,
      redacted: true,
    };
    const sum1 = formatProjectTeamBudgetSummary(redactedWithPct, EN_FMT);
    expect(sum1?.text).toContain('42%');
    expect(sum1?.text).toContain('amounts hidden');
    expect(sum1?.text).not.toContain('99,999');
    expect(sum1?.text).not.toContain('42,000');

    const redactedNoPct: PersonalUsageTeamOption = {
      teamId: 'team-secret-2',
      teamName: 'Secret 2',
      isPrimary: false,
      monthlyLimitUsd: 12345,
      redacted: true,
    };
    const sum2 = formatProjectTeamBudgetSummary(redactedNoPct, EN_FMT);
    expect(sum2?.text).toBe('Budget amounts hidden for your role');
    expect(sum2?.text).not.toContain('12,345');

    const uncapped: PersonalUsageTeamOption = {
      teamId: 'team-open',
      teamName: 'Open Lab',
      isPrimary: false,
      monthlyUncapped: true,
      monthlySpentUsd: 120,
      redacted: false,
    };
    expect(formatProjectTeamBudgetSummary(uncapped, EN_FMT)?.text).toContain('No monthly cap');

    const meTh = makePortalMe({
      selectedTeamId: 'team-secret',
      selectedTeamName: 'Secret Project',
      availableTeams: [mobileTeam, redactedWithPct],
    });
    const htmlTh = renderToStaticMarkup(
      createElement(MyOutlook, {
        me: meTh,
        limits: readMyLimits(meTh),
        sharedPoolNotice: null,
        reset: { dateLabel: '1 ม.ค.', timeZone: 'UTC' },
        copy: TH_COPY,
        format: TH_FMT,
      }),
    );
    expect(htmlTh).toContain('งบโปรเจกต์');
    expect(htmlTh).not.toContain('99,999');
    expect(htmlTh).not.toContain('42,000');
  });
});

describe('Copy and typography hygiene for #92 and #93 UI files', () => {
  it('avoids banned Tailwind sizes, uppercase, em dashes, jargon, and internal strings in LaptopSafetyCard', () => {
    const src = readFileSync(
      resolve(import.meta.dirname, '../components/guardrails/LaptopSafetyCard.tsx'),
      'utf8',
    );
    expect(src).not.toMatch(/\btext-(?:xs|sm|base|lg|xl|[2-9]xl|\[\d+(?:\.\d+)?(?:px|rem|em)\])\b/);
    expect(src).not.toMatch(/\buppercase\b/);
    expect(src).not.toContain('—');
    expect(src).not.toMatch(/\b(?:Pass@1|p95|verdict|leverage|seamless|robust)\b/i);
    expect(src).not.toMatch(/\/usr\/local\/google/i);
  });
});
