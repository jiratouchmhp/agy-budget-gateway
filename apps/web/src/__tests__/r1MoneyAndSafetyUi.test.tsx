import * as React from 'react';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_OPS_SETTINGS,
  getRoleCapabilities,
  type BudgetPolicy,
  type ModelCatalogEntry,
  type OpsSettings,
  type OrgNode,
  type SetupManifestResponse,
  type UserRole,
} from '@agy/shared';
import { PolicyMoreLimits } from '../components/budgets/policy/PolicyMoreLimits';
import type { PolicyForm, PolicyTarget } from '../components/budgets/policy/usePolicyForm';
import { GuardrailsToolsView } from '../components/guardrails/GuardrailsToolsView';
import { ModelDrawer } from '../components/models/catalog/ModelDrawer';
import { ModelLimitsSection } from '../components/models/catalog/ModelLimitsSection';
import type { ModelCatalogState } from '../components/models/catalog/useModelCatalog';
import { ManagedKitsCard } from '../components/settings/ManagedKitsCard';
import { SettingsProvider } from '../components/settings/settingsStore';
import { SettingsWorkstationsView } from '../components/settings/SettingsWorkstationsView';
import { RouterProvider } from '../router';
import { SessionContext, type Session } from '../session';

const { toasts } = vi.hoisted(() => ({ toasts: [] as Array<{ variant: string; title: string }> }));

vi.mock('../components/ToastProvider', () => ({
  useToast: () => ({
    pushToast: (toast: { variant: string; title: string }) => toasts.push(toast),
    dismissToast: () => {},
  }),
}));

const noop = () => {};

afterEach(() => {
  vi.unstubAllGlobals();
  toasts.length = 0;
});

function openBrowser(pathname: string) {
  vi.stubGlobal('window', {
    location: { pathname, search: '', hash: '', origin: 'https://console.acme.example' },
    history: { pushState: noop, replaceState: noop },
    navigator: { language: 'en-US' },
    localStorage: { getItem: () => null, setItem: noop },
    matchMedia: () => ({ matches: true, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    scrollTo: noop,
    setTimeout: () => 0,
    clearTimeout: noop,
  });
  vi.stubGlobal('document', {
    body: { nodeType: 1 },
    activeElement: null,
    getElementById: () => ({ focus: noop }),
    addEventListener: noop,
    removeEventListener: noop,
  });
  vi.stubGlobal('ResizeObserver', class { disconnect = noop; });
}

type Json = Record<string, unknown>;

interface MockReply {
  status?: number;
  body: unknown;
}

function serve(
  answers: Partial<Record<string, (body: Json) => MockReply | unknown>>,
): Array<{ method: string; path: string; body: Json }> {
  const sent: Array<{ method: string; path: string; body: Json }> = [];
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const path = input.split('?')[0];
    const body = init?.body ? (JSON.parse(String(init.body)) as Json) : {};
    if (method !== 'GET') sent.push({ method, path, body });
    const answer = answers[`${method} ${path}`];
    if (!answer) {
      return { ok: false, status: 404, headers: new Headers(), text: async () => JSON.stringify({ error: 'Not found' }) };
    }
    const raw = answer(body);
    const hasEnvelope = Boolean(raw && typeof raw === 'object' && 'status' in raw && 'body' in raw);
    const status = hasEnvelope ? ((raw as MockReply).status ?? 200) : 200;
    const reply = hasEnvelope ? (raw as MockReply).body : raw;
    return { ok: status >= 200 && status < 300, status, headers: new Headers(), text: async () => JSON.stringify(reply) };
  });
  return sent;
}

function makeSession(role: UserRole = 'org_admin', userId = 'user-admin'): Session {
  return {
    capabilities: { authMode: 'oidc_sso', modelGardenMaasOnly: true } as Session['capabilities'],
    whoAmI: {
      authenticated: true,
      authSource: 'oidc',
      email: 'admin@acme.example',
      user: { userId, role },
    } as unknown as Session['whoAmI'],
    health: null,
    authMethods: null,
    authMethod: 'oidc',
    localAuthEnabled: false,
    role,
    can: getRoleCapabilities(role),
    access: { role, canTestModels: true },
    userId,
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

const inApp = (node: ReactNode, session = makeSession()) =>
  createElement(RouterProvider, null, createElement(SessionContext.Provider, { value: session }, node));

interface HostNode {
  tag: string;
  props: Record<string, any>;
  children: Array<HostNode | string>;
}

interface HookSlot {
  value?: any;
  set?: (action: unknown) => void;
  deps?: readonly unknown[];
  cleanup?: void | (() => void);
}

const reactInternals = (
  React as unknown as { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown } }
).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

const sameDeps = (a?: readonly unknown[], b?: readonly unknown[]) =>
  Boolean(a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i])));

const textOf = (nodes: ReadonlyArray<HostNode | string>): string =>
  nodes
    .map((node) => (typeof node === 'string' ? node : node.tag === 'svg' ? '' : textOf(node.children)))
    .join(' ')
    .replace(/\s+/g, ' ')
    .replace(/ ([.,:?])/g, '$1')
    .trim();

async function mount(root: ReactElement) {
  const hooks = new Map<string, HookSlot[]>();
  const contexts = new Map<unknown, unknown>();
  let tree: Array<HostNode | string> = [];
  let used = new Set<string>();
  let effects: Array<() => void> = [];
  let dirty = false;

  function callComponent(component: (props: unknown) => ReactNode, props: unknown, path: string, own: Array<() => void>) {
    const slots = hooks.get(path) ?? [];
    hooks.set(path, slots);
    used.add(path);
    let at = 0;
    const slot = (first: () => HookSlot) => (slots[at] ??= first()) && slots[at++];
    const useState = (first: unknown) => {
      const state = slot(() => ({ value: typeof first === 'function' ? first() : first }));
      state.set ??= (action) => {
        const next = typeof action === 'function' ? action(state.value) : action;
        if (Object.is(next, state.value)) return;
        state.value = next;
        dirty = true;
      };
      return [state.value, state.set];
    };
    const useMemo = (make: () => unknown, deps?: readonly unknown[]) => {
      const memo = slot(() => ({}));
      if (!sameDeps(memo.deps, deps)) Object.assign(memo, { value: make(), deps });
      return memo.value;
    };
    const useEffect = (run: () => void | (() => void), deps?: readonly unknown[]) => {
      const effect = slot(() => ({}));
      if (sameDeps(effect.deps, deps)) return;
      effect.deps = deps;
      own.push(() => {
        effect.cleanup?.();
        effect.cleanup = run();
      });
    };
    const before = reactInternals.H;
    reactInternals.H = {
      useState,
      useMemo,
      useEffect,
      useLayoutEffect: useEffect,
      useCallback: (fn: unknown, deps?: readonly unknown[]) => useMemo(() => fn, deps),
      useRef: (first: unknown) => slot(() => ({ value: { current: first } })).value,
      useContext: (context: { _currentValue: unknown }) =>
        contexts.has(context) ? contexts.get(context) : context._currentValue,
      useId: () => slot(() => ({ value: `${path}#${at}` })).value,
      useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
    };
    try {
      return component(props);
    } finally {
      reactInternals.H = before;
    }
  }

  function expand(node: any, path: string): Array<HostNode | string> {
    if (node === null || node === undefined || typeof node === 'boolean') return [];
    if (typeof node !== 'object') return [String(node)];
    if (Array.isArray(node)) return node.flatMap((child, i) => expand(child, `${path}.${child?.key ?? i}`));
    if (node.$$typeof === Symbol.for('react.portal')) return expand(node.children, `${path}/portal`);
    const { type, props, key } = node;
    if (typeof type === 'string') return [{ tag: type, props, children: expand(props.children, `${path}/${type}`) }];
    if (type === React.Fragment) return expand(props.children, `${path}/`);
    if (type.$$typeof === Symbol.for('react.context')) {
      const [had, before] = [contexts.has(type), contexts.get(type)];
      contexts.set(type, props.value);
      const out = expand(props.children, `${path}/`);
      if (had) contexts.set(type, before);
      else contexts.delete(type);
      return out;
    }
    const component = typeof type === 'function' ? type : (type.render ?? type.type);
    const here = `${path}/${component.name}:${key ?? ''}`;
    const own: Array<() => void> = [];
    const out = expand(callComponent(component, props, here, own), here);
    effects.push(...own);
    return out;
  }

  function render() {
    for (let i = 0; i < 25; i += 1) {
      dirty = false;
      used = new Set();
      effects = [];
      tree = expand(root, '');
      for (const [path, slots] of hooks) {
        if (used.has(path)) continue;
        for (const { cleanup } of slots) cleanup?.();
        hooks.delete(path);
      }
      for (const run of effects) run();
      if (!dirty) return;
    }
    throw new Error('The page does not stop rendering');
  }

  async function settle() {
    for (let i = 0; i < 10; i += 1) {
      if (dirty) render();
      await new Promise((done) => setTimeout(done, 0));
    }
  }

  const all = (nodes: ReadonlyArray<HostNode | string> = tree): HostNode[] =>
    nodes.flatMap((node) => (typeof node === 'string' ? [] : [node, ...all(node.children)]));
  const find = (id: string) =>
    all().find(({ props }) => props['data-testid'] === id || props.id === id || props['aria-label'] === id);
  const get = (id: string) => {
    const node = find(id);
    if (!node) throw new Error(`"${id}" is not on the page`);
    return node;
  };
  const event = { preventDefault: noop, stopPropagation: noop };

  render();
  await settle();

  return {
    all,
    find,
    get,
    text: (id?: string) => textOf(id ? get(id).children : tree),
    async press(id: string) {
      const button = get(id);
      expect(button.props.disabled, `"${id}" can be pressed`).toBeFalsy();
      if (button.props.type === 'submit') {
        const { form: formId } = button.props;
        const form = formId ? get(formId) : all().find((node) => node.tag === 'form' && all(node.children).includes(button));
        form?.props.onSubmit(event);
      } else {
        button.props.onClick(event);
      }
      await settle();
    },
    async pressSubmitIn(containerId: string) {
      const container = get(containerId);
      const button = all(container.children).find((node) => node.tag === 'button' && node.props.type === 'submit');
      if (!button) throw new Error(`No submit button inside "${containerId}"`);
      expect(button.props.disabled).toBeFalsy();
      const form = all(container.children).find((node) => node.tag === 'form' && all(node.children).includes(button));
      form?.props.onSubmit(event);
      await settle();
    },
    async type(id: string, value: string) {
      get(id).props.onChange({ target: { value } });
      await settle();
    },
  };
}

function makeSettings(overrides: Partial<OpsSettings> = {}): OpsSettings {
  return {
    ...DEFAULT_OPS_SETTINGS,
    updatedAt: '2027-01-01T00:00:00Z',
    minClientVersion: null,
    ...overrides,
  };
}

function makeSettingsStore(settings: OpsSettings) {
  return {
    owner: 'user-admin',
    settings,
    drafts: {},
    open: [],
    canEdit: true,
    setDraft: noop,
    setOpen: noop,
    save: async () => settings,
    reload: async () => {},
  };
}

function makeManifest(extensionVersion?: string): SetupManifestResponse {
  return {
    artifacts: [],
    controlPlaneUrl: 'https://console.acme.example',
    ...(extensionVersion !== undefined ? { extensionVersion } : {}),
  } as unknown as SetupManifestResponse;
}

describe('A1: ManagedKitsCard rollout kit remark', () => {
  it('shows the pre-1 January 2027 remark above OS download buttons when enabled', () => {
    openBrowser('/settings/workstations');
    const html = renderToStaticMarkup(
      inApp(
        createElement(SettingsProvider, {
          store: makeSettingsStore(makeSettings({ distMdmKitsEnabled: true })),
          children: createElement(ManagedKitsCard),
        }),
      ),
    );
    expect(html).toContain('data-testid="mdm-kit-settings-remark"');
    expect(html).toContain('role="note"');
    expect(html).toContain('Replace older Mac and Windows rollout kits');
    expect(html).toContain('1 January 2027');
    expect(html).toContain('Fresh kits downloaded here leave that file alone.');
    expect(html).toContain('Client 2.0.0 includes per-user Windows Intune extension installation');
    expect(html.indexOf('mdm-kit-settings-remark')).toBeLessThan(html.indexOf('btn-download-mdm-kit-macos'));
    expect(html).not.toContain('—');
    expect(html).toContain('Old kits stop working after an upgrade or a new organization name, so download them again.');
  });

  it('keeps the remark visible when rollout kit downloads are disabled', () => {
    openBrowser('/settings/workstations');
    const html = renderToStaticMarkup(
      inApp(
        createElement(SettingsProvider, {
          store: makeSettingsStore(makeSettings({ distMdmKitsEnabled: false })),
          children: createElement(ManagedKitsCard),
        }),
      ),
    );
    expect(html).toContain('data-testid="mdm-kit-settings-remark"');
    expect(html).toContain('data-testid="mdm-kits-disabled-notice"');
    expect(html).toContain('Replace older Mac and Windows rollout kits');
  });
});

describe('A3: Minimum extension version validation', () => {
  let visits = 0;

  async function openWorkstations({
    manifestVersion,
    saved = {},
    putReply,
  }: {
    manifestVersion?: string;
    saved?: Partial<OpsSettings>;
    putReply?: (body: Json) => MockReply | unknown;
  }) {
    openBrowser('/settings/workstations');
    let settings = makeSettings(saved);
    const manifest = makeManifest(manifestVersion);
    const sent = serve({
      'GET /api/v1/ops/settings': () => settings,
      'GET /api/v1/setup/manifest': () => manifest,
      'PUT /api/v1/ops/settings': (body) => {
        if (putReply) return putReply(body);
        const { expectedUpdatedAt: _ignored, ...patch } = body;
        settings = { ...settings, ...patch, updatedAt: '2027-01-01T01:00:00Z' } as OpsSettings;
        return settings;
      },
    });
    const { SettingsPage } = await import('../pages/SettingsPage');
    const page = await mount(
      inApp(createElement(SettingsPage), makeSession('org_admin', `r1-a3-${(visits += 1)}`)),
    );
    await page.press('Edit AI Enterprise Gateway Extension (.vsix)');
    return { page, sent };
  }

  it('shows the currently served version in the hint when available', async () => {
    const withVersion = await openWorkstations({ manifestVersion: '1.5.1' });
    expect(withVersion.page.text('dist-card-ide-extension')).toContain(
      'Currently served: v1.5.1. Older versions prompt developers to update inside the IDE.',
    );

    const withoutVersion = await openWorkstations({});
    expect(withoutVersion.page.text('dist-card-ide-extension')).toContain(
      'Older versions prompt developers to update inside the IDE.',
    );
    expect(withoutVersion.page.text('dist-card-ide-extension')).not.toContain('Currently served:');
  });

  it('rejects non-semver formats before calling the server', async () => {
    const { page, sent } = await openWorkstations({ manifestVersion: '1.5.1' });
    for (const bad of ['1.5', 'v1.5.1', '1.5.1-beta', 'latest']) {
      await page.type('ops-ext-min-client-version', bad);
      await page.pressSubmitIn('dist-card-ide-extension');
      expect(page.text('dist-card-ide-extension')).toContain('Enter a version as major.minor.patch, such as 1.5.1.');
    }
    expect(sent).toHaveLength(0);
  });

  it('rejects versions higher than the served version using numeric comparison and allows equal or lower', async () => {
    const { page, sent } = await openWorkstations({ manifestVersion: '2.0.0' });
    await page.type('ops-ext-min-client-version', '2.1.0');
    await page.pressSubmitIn('dist-card-ide-extension');
    expect(page.text('dist-card-ide-extension')).toContain(
      'Your server hands out version 2.0.0. A higher minimum would stop everyone.',
    );
    expect(sent).toHaveLength(0);

    await page.type('ops-ext-min-client-version', '2.0.0');
    await page.pressSubmitIn('dist-card-ide-extension');
    expect(sent).toHaveLength(1);
    expect(sent[0].body.minClientVersion).toBe('2.0.0');
  });

  it('renders the server error when the API returns MIN_VERSION_TOO_HIGH', async () => {
    const serverMessage = 'Your server hands out version 1.5.1. A higher minimum would stop everyone.';
    const { page, sent } = await openWorkstations({
      putReply: () => ({ status: 400, body: { code: 'MIN_VERSION_TOO_HIGH', error: serverMessage } }),
    });
    await page.type('ops-ext-min-client-version', '1.6.0');
    await page.pressSubmitIn('dist-card-ide-extension');
    expect(sent).toHaveLength(1);
    const alert = page.all(page.get('dist-card-ide-extension').children).find((node) => node.props.role === 'alert');
    expect(alert).toBeDefined();
    expect(textOf(alert!.children)).toBe(serverMessage);
  });
});

describe('M5: Guardrails max cost enforcement wording', () => {
  it('explains prompt-only refusal and answer shortening without P95 jargon', () => {
    openBrowser('/guardrails');
    const policy: BudgetPolicy = {
      policyId: 'pol-1',
      scopeType: 'org',
      scopeId: 'org-acme',
      monthlyUsdLimit: 25000,
      monthlyUncapped: false,
      dailyUsdLimit: null,
      alertPct1: 70,
      alertPct2: 85,
      downgradePct: 90,
      hardStopPct: 100,
      downgradeMap: {},
      tempTopupUsd: 0,
      tempTopupExpiresAt: null,
      resetTimezone: 'UTC',
      enforcementMode: 'enforce',
      allowedMcpServers: [],
      blockedMcpServers: [],
      blockedTools: [],
      maxToolSchemaEstTokens: null,
      maxInputTokensPerRequest: null,
      maxCostUsdPerRequest: null,
      rpmLimit: null,
      tpmLimit: null,
      maxParallelRequests: null,
      updatedBy: 'admin@acme.example',
      updatedAt: '2027-01-01T00:00:00Z',
    };
    const org: OrgNode = {
      orgId: 'org-acme',
      name: 'Acme Engineering',
      costCenter: 'CC-100',
      active: true,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2027-01-01T00:00:00Z',
      buCount: 0,
      teamCount: 0,
      userCount: 5,
      businessUnits: [],
      policy,
      monthlySpendUsd: 100,
      monthlySpendMicroUsd: 100_000_000,
      inflightUsd: 0,
      baseLimitUsd: 25000,
      activeTopupUsd: 0,
      effectiveLimitUsd: 25000,
      topupExpiresAt: null,
      dailySpendUsd: 10,
      dailyLimitUsd: null,
      utilizationPct: 0.4,
      dailyUtilizationPct: null,
      status: 'healthy',
      requestCount: 50,
      downgradedCount: 0,
      blockedCount: 0,
    };
    const html = renderToStaticMarkup(inApp(createElement(GuardrailsToolsView, { org, canEdit: true })));
    expect(html).toContain('data-testid="org-max-cost-enforcement-hint"');
    expect(html).toContain('refuses only when the prompt alone exceeds the limit');
    expect(html).toContain('shortens the longest possible answer to fit');
    expect(html).toContain('does not stop Antigravity');
    expect(html).toContain('would be affected');
    expect(html).not.toContain('would be blocked');
    expect(html).not.toMatch(/\bP95\b/);
  });
});

describe('C2: PolicyMoreLimits MCP and tool hints', () => {
  it('documents both Antigravity and Copilot MCP naming and includes bash in blocked tools', () => {
    openBrowser('/budgets');
    const form: PolicyForm = {
      downgradePct: '90',
      tpmLimit: '',
      setTpmLimit: noop,
      rpmLimit: '',
      setRpmLimit: noop,
      maxParallelRequests: '',
      setMaxParallelRequests: noop,
      allowedMcpServers: [],
      setAllowedMcpServers: noop,
      allowedMcpDraft: '',
      setAllowedMcpDraft: noop,
      blockedMcpServers: [],
      setBlockedMcpServers: noop,
      blockedMcpDraft: '',
      setBlockedMcpDraft: noop,
      blockedTools: [],
      setBlockedTools: noop,
      blockedToolsDraft: '',
      setBlockedToolsDraft: noop,
      maxToolSchemaEstTokens: '',
      setMaxToolSchemaEstTokens: noop,
      maxInputTokensPerRequest: '',
      setMaxInputTokensPerRequest: noop,
      maxCostUsdPerRequest: '',
      setMaxCostUsdPerRequest: noop,
      downgradeMap: {},
      setDowngradeMap: noop,
      modelLabel: (id: string) => id,
      frontierModels: [],
      fallbackOptions: [],
      moreLimitsCount: 0,
    } as unknown as PolicyForm;
    const target = { scopeType: 'team', scopeId: 'team-1', scopeName: 'Core' } as unknown as PolicyTarget;

    const html = renderToStaticMarkup(inApp(createElement(PolicyMoreLimits, { form, target, defaultOpen: true })));
    expect(html).toContain('Antigravity (mcp_server_tool)');
    expect(html).toContain('Copilot (server-tool)');
    expect(html).toContain('Claude Code (mcp__server__tool)');
    expect(html).toContain('Codex MCP server names');
    expect(html).toContain('placeholder="e.g. run_command, bash, jira-*"');
    expect(html).toContain('run_command and bash');
  });
});

describe('C6: ModelLimitsSection context cap hint', () => {
  it('states the 250,000-token Copilot default and override behavior', () => {
    const html = renderToStaticMarkup(
      createElement(ModelLimitsSection, {
        draft: { contextSize: '', longestAnswer: '', pictures: 'auto' },
        detected: { contextWindowTokens: 1_048_576, maxOutputTokens: 65_536, supportsImages: true, supportsTools: true },
        showProblems: false,
        onChange: noop,
        onLeave: noop,
      }),
    );
    expect(html).toContain('250,000 tokens for Copilot');
    expect(html).toContain('per-request input token limit');
    expect(html).toContain('Set a number here to override it for this model');
  });
});

describe('M4: ModelEditForm cache-write pricing', () => {
  function makeModel(overrides: Record<string, unknown> = {}): ModelCatalogEntry {
    return {
      modelId: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      provider: 'google',
      publisherId: 'google',
      tier: 'pro',
      enabled: true,
      inputUsdPer1m: 3,
      outputUsdPer1m: 15,
      cachedInputUsdPer1m: 0.3,
      thinkingOutputUsdPer1m: 15,
      longContextThreshold: 200_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: null,
      deploymentBackend: 'vertex_model_garden_maas',
      wireProtocol: 'genai',
      lifecycleStatus: 'active',
      lastLiveTestStatus: 'passed',
      routeSyncStatus: 'synced',
      contextWindowTokens: null,
      maxOutputTokens: null,
      supportsImages: null,
      detectedLimits: null,
      cacheWriteUsdPer1m: 3.75,
      cacheWriteEffectiveAt: '2027-01-12T00:00:00Z',
      ...overrides,
    } as ModelCatalogEntry;
  }

  async function openDrawer(model: ModelCatalogEntry) {
    openBrowser('/models');
    const sent = serve({
      [`PATCH /api/v1/models/${model.modelId}`]: (body) => ({ ...model, ...body }),
      'GET /api/v1/ops/settings': () => makeSettings(),
    });
    const catalog = {
      canManage: true,
      models: [model],
      teams: [],
      teamNames: new Map(),
      names: new Map(),
      reload: async () => {},
    } as unknown as ModelCatalogState;
    const drawer = await mount(
      inApp(createElement(ModelDrawer, { model, catalog, onClose: noop, onDelete: noop })),
    );
    return { drawer, sent };
  }

  it('displays cache-write pricing summary, omits unchanged fields on save, and normalizes edits to UTC', async () => {
    const { drawer, sent } = await openDrawer(makeModel());
    expect(drawer.get('model-cache-write-usd').props.value).toBe('3.75');
    expect(drawer.get('model-cache-write-effective-at').props.value).toBe('2027-01-12');
    expect(drawer.text('model-cache-write-summary')).toBe('Cache writes: $3.75 / 1M from 12 Jan 2027.');

    await drawer.press('model-editor-save');
    expect(sent).toHaveLength(1);
    expect('cacheWriteUsdPer1m' in sent[0].body).toBe(false);
    expect('cacheWriteEffectiveAt' in sent[0].body).toBe(false);

    await drawer.type('model-cache-write-usd', '1.875');
    await drawer.type('model-cache-write-effective-at', '2027-02-01');
    expect(drawer.text('model-cache-write-summary')).toBe('Cache writes: $1.875 / 1M from 1 Feb 2027.');
    await drawer.press('model-editor-save');
    expect(sent).toHaveLength(2);
    expect(sent[1].body.cacheWriteUsdPer1m).toBe(1.875);
    expect(sent[1].body.cacheWriteEffectiveAt).toBe('2027-02-01T00:00:00Z');
  });

  it('sends null when cleared and rejects out-of-range prices', async () => {
    const { drawer, sent } = await openDrawer(makeModel());
    await drawer.type('model-cache-write-usd', '10001');
    await drawer.press('model-editor-save');
    expect(sent).toHaveLength(0);
    expect(drawer.text('model-editor-drawer')).toContain('0 to 10,000 USD');

    await drawer.type('model-cache-write-usd', '');
    await drawer.type('model-cache-write-effective-at', '');
    expect(drawer.find('model-cache-write-summary')).toBeUndefined();
    await drawer.press('model-editor-save');
    expect(sent).toHaveLength(1);
    expect(sent[0].body.cacheWriteUsdPer1m).toBeNull();
    expect(sent[0].body.cacheWriteEffectiveAt).toBeNull();
  });
});

describe('SettingsWorkstationsView static render smoke', () => {
  it('renders without throwing when passed initialManifest', () => {
    openBrowser('/settings/workstations');
    const html = renderToStaticMarkup(
      inApp(
        createElement(SettingsProvider, {
          store: makeSettingsStore(makeSettings()),
          children: createElement(SettingsWorkstationsView, { initialManifest: makeManifest('1.5.1') }),
        }),
      ),
    );
    expect(html).toContain('dist-card-mdm-kits');
    expect(html).toContain('mdm-kit-settings-remark');
  });
});
