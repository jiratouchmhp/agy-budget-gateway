import * as React from 'react';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_OPS_SETTINGS,
  getRoleCapabilities,
  type EnrolledDevice,
  type ModelCatalogEntry,
  type OpsSettings,
  type SetupManifestArtifact,
  type SetupManifestResponse,
  type SurfaceUsageRow,
  type UserRole,
} from '@agy/shared';
import { ConnectLaptopCard } from '../components/me/connect/ConnectLaptopCard';
import { ConnectedToolsGrid } from '../components/me/connect/ConnectedToolsGrid';
import { readLaptopConnection, type LaptopConnection } from '../components/me/connect/connection';
import { makeMyFormat } from '../components/me/format';
import { ApprovedToolsCard } from '../components/settings/ApprovedToolsCard';
import { ManagedKitsCard } from '../components/settings/ManagedKitsCard';
import { SettingsProvider } from '../components/settings/settingsStore';
import {
  SettingsWorkstationsView,
  evaluateWorkstationPosture,
} from '../components/settings/SettingsWorkstationsView';
import { ToastProvider } from '../components/ToastProvider';
import { EN_COPY } from '../i18n/copy.en';
import { TH_COPY } from '../i18n/copy.th';
import { ConnectToolsPage } from '../pages/ConnectToolsPage';
import { SettingsPage } from '../pages/SettingsPage';
import { RouterProvider } from '../router';
import { SessionContext, type Session } from '../session';

const { toasts } = vi.hoisted(() => ({ toasts: [] as Array<{ variant: string; title: string }> }));

vi.mock('../components/ToastProvider', () => ({
  ToastProvider: ({ children }: { children: ReactNode }) => children,
  useToast: () => ({
    pushToast: (toast: { variant: string; title: string }) => toasts.push(toast),
    dismissToast: () => {},
  }),
}));

const noop = () => {};
const EN_FMT = makeMyFormat('en', 'UTC');
const TH_FMT = makeMyFormat('th', 'Asia/Bangkok');

afterEach(() => {
  vi.unstubAllGlobals();
  toasts.length = 0;
});

function openBrowser(pathname: string, locale: 'en' | 'th' = 'en', copied: string[] = []) {
  const clipboard = {
    writeText: async (text: string) => {
      copied.push(text);
    },
  };
  vi.stubGlobal('window', {
    location: { pathname, search: '', hash: '', origin: 'https://console.acme.example' },
    history: { pushState: noop, replaceState: noop },
    navigator: { language: locale === 'th' ? 'th-TH' : 'en-US', userAgent: 'Mozilla/5.0 (Macintosh)', clipboard },
    localStorage: { getItem: (key: string) => (key === 'agy.locale' ? locale : null), setItem: noop },
    matchMedia: () => ({ matches: true, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    scrollTo: noop,
    setTimeout: () => 0,
    clearTimeout: noop,
  });
  vi.stubGlobal('navigator', {
    language: locale === 'th' ? 'th-TH' : 'en-US',
    userAgent: 'Mozilla/5.0 (Macintosh)',
    clipboard,
  });
  vi.stubGlobal('document', {
    body: { nodeType: 1, appendChild: noop },
    activeElement: null,
    getElementById: () => ({ focus: noop }),
    createElement: () => ({ href: '', download: '', style: {}, click: noop, remove: noop }),
    addEventListener: noop,
    removeEventListener: noop,
  });
  vi.stubGlobal('URL', {
    ...globalThis.URL,
    createObjectURL: () => 'blob:mock',
    revokeObjectURL: noop,
  });
  vi.stubGlobal('ResizeObserver', class { disconnect = noop; });
}

type Json = Record<string, unknown>;

function serve(
  answers: Partial<Record<string, (body: Json, url: string) => unknown>>,
): { sent: Array<{ method: string; url: string; path: string; body: Json }>; requests: string[] } {
  const sent: Array<{ method: string; url: string; path: string; body: Json }> = [];
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const path = input.split('?')[0];
    const body = init?.body ? (JSON.parse(String(init.body)) as Json) : {};
    requests.push(`${method} ${input}`);
    if (method !== 'GET') sent.push({ method, url: input, path, body });
    const answer = answers[`${method} ${path}`];
    if (!answer) {
      return { ok: false, status: 404, headers: new Headers(), text: async () => JSON.stringify({ error: 'Not found' }) };
    }
    const reply = answer(body, input);
    return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify(reply) };
  });
  return { sent, requests };
}

function makeSession({
  role = 'org_admin',
  userId = 'user-admin',
  capabilities = {},
}: {
  role?: UserRole;
  userId?: string;
  capabilities?: Partial<Session['capabilities']>;
} = {}): Session {
  return {
    capabilities: { authMode: 'oidc_sso', modelGardenMaasOnly: true, ...capabilities } as Session['capabilities'],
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
        const form = formId
          ? get(formId)
          : all().find((node) => node.tag === 'form' && all(node.children).includes(button));
        form?.props.onSubmit(event);
      } else {
        button.props.onClick(event);
      }
      await settle();
    },
    async select(id: string, value: string) {
      get(id).props.onChange({ target: { value } });
      await settle();
    },
    async check(id: string, checked?: boolean) {
      const input = get(id);
      const next = checked ?? !input.props.checked;
      input.props.onChange({ target: { checked: next } });
      await settle();
    },
  };
}

function makeModel(overrides: Partial<ModelCatalogEntry> & { modelId: string; displayName: string }): ModelCatalogEntry {
  return {
    provider: 'google',
    publisherId: 'google',
    tier: 'flash',
    enabled: true,
    inputUsdPer1m: 1.5,
    outputUsdPer1m: 7.5,
    cachedInputUsdPer1m: 0.15,
    thinkingOutputUsdPer1m: 7.5,
    longContextThreshold: 200_000,
    longContextMultiplier: 1,
    downgradeTargetModelId: null,
    lifecycleStatus: 'active',
    lastLiveTestStatus: 'passed',
    routeSyncStatus: 'synced',
    ...overrides,
  } as ModelCatalogEntry;
}

const GEMINI_ONLY: ModelCatalogEntry[] = [
  makeModel({ modelId: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', provider: 'google' }),
];

const MIXED_MODELS: ModelCatalogEntry[] = [
  makeModel({ modelId: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5', provider: 'anthropic' }),
  makeModel({ modelId: 'claude-opus-4-5', displayName: 'Claude Opus 4.5', provider: 'anthropic', tier: 'pro' }),
  makeModel({ modelId: 'claude-haiku-4-5', displayName: 'Claude Haiku 4.5', provider: 'anthropic', tier: 'flash' }),
  makeModel({ modelId: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', provider: 'google' }),
];

const ALL_MODELS: ModelCatalogEntry[] = [
  ...MIXED_MODELS,
  makeModel({ modelId: 'gpt-5.4', displayName: 'GPT-5.4', provider: 'openai', tier: 'pro' }),
];

const BINARY_ARTIFACTS: SetupManifestArtifact[] = [
  {
    id: 'extension-vsix',
    kind: 'vsix',
    os: 'all',
    arch: 'universal',
    filename: 'agy-connect.vsix',
    available: true,
    sizeBytes: 512_000,
    sha256: 'a'.repeat(64),
    downloadUrl: 'https://console.acme.example/api/v1/setup/extension.vsix',
  },
  {
    id: 'binary-darwin-arm64',
    kind: 'binary',
    os: 'macos',
    arch: 'arm64',
    filename: 'agy-connect-darwin-arm64',
    available: true,
    sizeBytes: 12_582_912,
    sha256: '1'.repeat(64),
    downloadUrl: 'https://console.acme.example/api/v1/setup/binary/macos/arm64',
  },
  {
    id: 'binary-darwin-amd64',
    kind: 'binary',
    os: 'macos',
    arch: 'amd64',
    filename: 'agy-connect-darwin-amd64',
    available: true,
    sizeBytes: 12_900_000,
    sha256: '2'.repeat(64),
    downloadUrl: 'https://console.acme.example/api/v1/setup/binary/macos/amd64',
  },
  {
    id: 'binary-windows-amd64',
    kind: 'binary',
    os: 'windows',
    arch: 'amd64',
    filename: 'agy-connect-windows-amd64.exe',
    available: true,
    sizeBytes: 13_100_000,
    sha256: '3'.repeat(64),
    downloadUrl: 'https://console.acme.example/api/v1/setup/binary/windows/amd64',
  },
  {
    id: 'binary-linux-amd64',
    kind: 'binary',
    os: 'linux',
    arch: 'amd64',
    filename: 'agy-connect-linux-amd64',
    available: true,
    sizeBytes: 12_400_000,
    sha256: '4'.repeat(64),
    downloadUrl: 'https://console.acme.example/api/v1/setup/binary/linux/amd64',
  },
];

const MANIFEST = {
  generatedAt: '2027-01-01T00:00:00Z',
  deploymentProfile: 'enterprise',
  primaryDistributionChannel: 'ide_extension',
  channels: {
    ideExtension: true,
    desktopInstaller: false,
    mdmKits: true,
    browserWorkspace: false,
    pipeToShell: false,
    terminalAgent: true,
  },
  extensionPublisherId: 'antigravity-gateway.agy-connect',
  extensionMarketplaceUrl: null,
  officialDownloadDomain: null,
  hostedCloudIdeUrl: null,
  brokerUrl: 'https://console.acme.example/api/v1/broker',
  gatewayUrl: 'https://gateway.acme.example',
  controlPlaneUrl: 'https://console.acme.example',
  checksumsUrl: 'https://console.acme.example/api/v1/setup/checksums.txt',
  extensionVersion: '2.0.0',
  extensionBuildHash: 'abcdef123456',
  minClientVersion: '2.0.0',
  vsixSha256: 'a'.repeat(64),
  autoUpdateSupported: true,
  artifacts: BINARY_ARTIFACTS,
} as SetupManifestResponse;

function makeSettings(overrides: Partial<OpsSettings> = {}): OpsSettings {
  return {
    ...DEFAULT_OPS_SETTINGS,
    distIdeExtensionEnabled: true,
    distDesktopInstallerEnabled: false,
    distBrowserWorkspaceEnabled: false,
    allowPipeToShellInstallers: false,
    allowPhase1StaticKeys: false,
    primaryDistributionChannel: 'ide_extension',
    zeroExposureBrokerEnabled: true,
    brokerAccessTokenTtlSeconds: 900,
    brokerRefreshTokenTtlDays: 14,
    copilotEnabled: true,
    claudeCodeEnabled: false,
    claudeCodeDefaultModelId: null,
    claudeCodeSmallTaskModelId: null,
    claudeCodeOpusModelId: null,
    claudeCodeSonnetModelId: null,
    claudeCodeDisableNonessentialTraffic: false,
    codexEnabled: false,
    codexDefaultModelId: null,
    codexReasoningEffort: null,
    distTerminalAgentEnabled: false,
    updatedAt: '2027-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('ApprovedToolsCard', () => {
  let visits = 0;

  async function openWorkstations(
    saved: Partial<OpsSettings> = {},
    models: ModelCatalogEntry[] = MIXED_MODELS,
    surfaceUsage: SurfaceUsageRow[] = [],
  ) {
    openBrowser('/settings/workstations');
    let settings = makeSettings(saved);
    const { sent } = serve({
      'GET /api/v1/ops/settings': () => settings,
      'GET /api/v1/setup/manifest': () => MANIFEST,
      'GET /api/v1/models': () => ({ models }),
      'GET /api/v1/analytics/usage': () => ({ bySurface: surfaceUsage }),
      'PUT /api/v1/ops/settings': (body) => {
        const { expectedUpdatedAt: _ignored, ...patch } = body;
        settings = { ...settings, ...patch, updatedAt: '2027-01-01T01:00:00Z' } as OpsSettings;
        return settings;
      },
    });
    const page = await mount(
      inApp(createElement(SettingsPage), makeSession({ userId: `multi-tool-${(visits += 1)}` })),
    );
    return { page, sent };
  }

  it('renders 4 tool cards in a 2x2 grid, Day-0 empty usage strip, and places AntigravityLogo strictly on Antigravity', () => {
    openBrowser('/settings/workstations');
    const settings = makeSettings();
    const html = renderToStaticMarkup(
      inApp(
        createElement(SettingsProvider, {
          store: {
            owner: 'user-admin',
            settings,
            drafts: {},
            open: [],
            canEdit: true,
            setDraft: noop,
            setOpen: noop,
            save: async () => settings,
            reload: async () => {},
          },
          children: createElement(ApprovedToolsCard, { models: MIXED_MODELS, surfaceUsage: [] }),
        }),
      ),
    );

    expect(html).toContain('Approved AI tools');
    expect(html).toContain('2 of 4');
    expect(html).toContain('data-testid="tool-card-antigravity"');
    expect(html).toContain('data-testid="tool-card-copilot"');
    expect(html).toContain('data-testid="tool-card-claude-code"');
    expect(html).toContain('data-testid="tool-card-codex"');
    expect(html).toContain('Command line, editor extension, and desktop app.');
    expect(html).toContain('data-testid="approved-tools-usage-empty"');
    expect(html).toContain('Usage by tool appears here after people run calls.');
    expect(html).not.toContain('data-testid="approved-tools-usage-bar"');
    expect(html).not.toMatch(/[—!]/);
    expect(html).not.toMatch(/\btext-xs\b|\buppercase\b/);

    const agyLogoMatches = html.match(/<title>Antigravity<\/title>/g) ?? [];
    expect(agyLogoMatches).toHaveLength(1);
    const agyStart = html.indexOf('data-testid="tool-card-antigravity"');
    const copilotStart = html.indexOf('data-testid="tool-card-copilot"');
    expect(html.slice(agyStart, copilotStart)).toContain('<title>Antigravity</title>');
    expect(html.slice(copilotStart)).not.toContain('<title>Antigravity</title>');
  });

  it('renders the cobalt-blue distribution bar including Codex when real 7-day surface usage rows are supplied', () => {
    openBrowser('/settings/workstations');
    const settings = makeSettings({ claudeCodeEnabled: true, codexEnabled: true });
    const rows: SurfaceUsageRow[] = [
      { clientSurface: 'antigravity-ide', requestCount: 50, totalTokens: 100_000, totalUsd: 10, sharePct: 50 },
      { clientSurface: 'copilot-vscode', requestCount: 25, totalTokens: 50_000, totalUsd: 5, sharePct: 25 },
      { clientSurface: 'claude-code', requestCount: 15, totalTokens: 30_000, totalUsd: 3, sharePct: 15 },
      { clientSurface: 'codex-cli', requestCount: 6, totalTokens: 12_000, totalUsd: 1.2, sharePct: 6 },
      { clientSurface: 'codex-vscode', requestCount: 4, totalTokens: 8_000, totalUsd: 0.8, sharePct: 4 },
    ];
    const html = renderToStaticMarkup(
      inApp(
        createElement(SettingsProvider, {
          store: {
            owner: 'user-admin',
            settings,
            drafts: {},
            open: [],
            canEdit: true,
            setDraft: noop,
            setOpen: noop,
            save: async () => settings,
            reload: async () => {},
          },
          children: createElement(ApprovedToolsCard, { models: ALL_MODELS, surfaceUsage: rows }),
        }),
      ),
    );

    expect(html).toContain('data-testid="approved-tools-usage-bar"');
    expect(html).toContain('data-testid="approved-tools-usage-seg-antigravity"');
    expect(html).toContain('data-testid="approved-tools-usage-seg-copilot"');
    expect(html).toContain('data-testid="approved-tools-usage-seg-claude-code"');
    expect(html).toContain('data-testid="approved-tools-usage-seg-codex"');
    expect(html).toContain('var(--blue-4)');
    expect(html).toContain('var(--blue-3)');
    expect(html).toContain('var(--blue-2)');
    expect(html).toContain('var(--blue-1)');
    expect(html).toContain('Codex: 10% (10 calls)');
    expect(html).toContain('100 calls');
  });

  it('toggles Claude Code, reveals model selectors and Advanced tier mapping, and saves payload', async () => {
    const { page, sent } = await openWorkstations({}, MIXED_MODELS);

    expect(page.get('toggle-claude-code-enabled').props['aria-checked']).toBe(false);
    expect(page.find('claude-code-model-settings')).toBeUndefined();
    expect(page.find('btn-save-approved-tools')).toBeUndefined();

    await page.press('toggle-claude-code-enabled');
    expect(page.text('approved-tools')).toContain('3 of 4 tools enabled');
    expect(page.find('claude-code-no-anthropic-notice')).toBeUndefined();
    expect(page.get('ops-claude-code-default-model').props.value).toBe('');
    expect(page.get('ops-claude-code-small-task-model').props.value).toBe('');
    expect(page.find('claude-code-advanced-panel')).toBeUndefined();

    await page.press('claude-code-advanced-toggle');
    const advPanel = page.text('claude-code-advanced-panel');
    expect(advPanel).toContain('Opus alias model');
    expect(advPanel).toContain('Sonnet alias model');
    expect(advPanel).toContain('Block non-essential Anthropic traffic');
    expect(advPanel).toContain('Recommended');
    expect(advPanel).toContain(
      'Stops background update checks, telemetry, and error reports from leaving developer laptops.',
    );

    await page.select('ops-claude-code-default-model', 'claude-sonnet-4-5');
    await page.select('ops-claude-code-small-task-model', 'claude-haiku-4-5');
    await page.select('ops-claude-code-opus-model', 'claude-opus-4-5');
    await page.press('toggle-claude-code-disable-nonessential');
    await page.press('toggle-enforce-antigravity-client');

    await page.press('btn-save-approved-tools');
    expect(sent).toHaveLength(1);
    expect(sent[0].path).toBe('/api/v1/ops/settings');
    expect(sent[0].body).toMatchObject({
      enforceAntigravityClientOnly: true,
      copilotEnabled: true,
      claudeCodeEnabled: true,
      claudeCodeDefaultModelId: 'claude-sonnet-4-5',
      claudeCodeSmallTaskModelId: 'claude-haiku-4-5',
      claudeCodeOpusModelId: 'claude-opus-4-5',
      claudeCodeDisableNonessentialTraffic: true,
    });
    expect(sent[0].body.claudeCodeSonnetModelId).toBeUndefined();

    // Clearing default model sends null
    await page.select('ops-claude-code-default-model', '');
    await page.press('btn-save-approved-tools');
    expect(sent).toHaveLength(2);
    expect(sent[1].body.claudeCodeDefaultModelId).toBeNull();
  });

  it('shows an amber notice when Claude Code is enabled with no Anthropic model in catalog', async () => {
    const { page, sent } = await openWorkstations({}, GEMINI_ONLY);
    await page.press('toggle-claude-code-enabled');
    expect(page.text('claude-code-no-anthropic-notice')).toContain(
      'No Claude model is currently enabled in the catalog.',
    );
    await page.press('btn-discard-approved-tools');
    expect(page.get('toggle-claude-code-enabled').props['aria-checked']).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it('toggles Codex, reveals model and reasoning effort selectors, and saves payload', async () => {
    const { page, sent } = await openWorkstations({}, ALL_MODELS);

    expect(page.get('toggle-codex-enabled').props['aria-checked']).toBe(false);
    expect(page.find('codex-model-settings')).toBeUndefined();
    expect(page.find('btn-save-approved-tools')).toBeUndefined();

    await page.press('toggle-codex-enabled');
    expect(page.text('approved-tools')).toContain('3 of 4 tools enabled');
    expect(page.find('codex-no-openai-notice')).toBeUndefined();
    expect(page.get('ops-codex-default-model').props.value).toBe('');
    expect(page.get('ops-codex-reasoning-effort').props.value).toBe('');

    const effortOptions = page
      .all(page.get('ops-codex-reasoning-effort').children)
      .filter((n) => n.tag === 'option')
      .map((n) => [n.props.value, n.children.join('')]);
    expect(effortOptions).toEqual([
      ['', 'Default'],
      ['low', 'Low'],
      ['medium', 'Medium'],
      ['high', 'High'],
      ['xhigh', 'Extra high'],
    ]);

    await page.select('ops-codex-default-model', 'gpt-5.4');
    await page.select('ops-codex-reasoning-effort', 'xhigh');
    await page.press('btn-save-approved-tools');

    expect(sent).toHaveLength(1);
    expect(sent[0].path).toBe('/api/v1/ops/settings');
    expect(sent[0].body).toMatchObject({
      codexEnabled: true,
      codexDefaultModelId: 'gpt-5.4',
      codexReasoningEffort: 'xhigh',
    });

    await page.select('ops-codex-default-model', '');
    await page.select('ops-codex-reasoning-effort', '');
    await page.press('btn-save-approved-tools');
    expect(sent).toHaveLength(2);
    expect(sent[1].body.codexDefaultModelId).toBeNull();
    expect(sent[1].body.codexReasoningEffort).toBeNull();
  });

  it('shows an amber notice when Codex is enabled with no OpenAI model in catalog and hides it for azure_openai or prefix matches', async () => {
    const { page, sent } = await openWorkstations({}, MIXED_MODELS);
    await page.press('toggle-codex-enabled');
    expect(page.text('codex-no-openai-notice')).toContain(
      'No OpenAI model is currently enabled in the catalog.',
    );
    await page.press('btn-discard-approved-tools');
    expect(page.get('toggle-codex-enabled').props['aria-checked']).toBe(false);
    expect(sent).toHaveLength(0);

    const azureModels = [
      makeModel({ modelId: 'corp-chat', displayName: 'Corp Chat', provider: 'azure_openai' }),
    ];
    const azure = await openWorkstations({}, azureModels);
    await azure.page.press('toggle-codex-enabled');
    expect(azure.page.find('codex-no-openai-notice')).toBeUndefined();
  });
});

describe('SecurityPostureCard and terminal agent setting', () => {
  it('stays Hardened when distTerminalAgentEnabled is true alongside .vsix and warns on legacy channels', () => {
    const withAgent = evaluateWorkstationPosture(
      makeSettings({ distTerminalAgentEnabled: true }),
      MANIFEST,
    );
    expect(withAgent.passedCount).toBe(6);
    expect(withAgent.needsHardening).toBe(false);
    expect(withAgent.checks[0].label).toBe('Managed client onboarding');
    expect(withAgent.checks[0].detail).toBe('IDE extension and verified terminal agent active');

    const withDesktop = evaluateWorkstationPosture(
      makeSettings({ distDesktopInstallerEnabled: true }),
      MANIFEST,
    );
    expect(withDesktop.needsHardening).toBe(true);
    expect(withDesktop.checks[0].ok).toBe(false);

    const withPipe = evaluateWorkstationPosture(
      makeSettings({ allowPipeToShellInstallers: true }),
      MANIFEST,
    );
    expect(withPipe.needsHardening).toBe(true);

    const withStaticKeys = evaluateWorkstationPosture(
      makeSettings({ allowPhase1StaticKeys: true }),
      MANIFEST,
    );
    expect(withStaticKeys.needsHardening).toBe(true);
  });

  it('renders and saves Always-on terminal agent toggle inside ExtensionPackageCard', async () => {
    openBrowser('/settings/workstations');
    let settings = makeSettings({ distTerminalAgentEnabled: false });
    const { sent } = serve({
      'GET /api/v1/ops/settings': () => settings,
      'GET /api/v1/setup/manifest': () => MANIFEST,
      'GET /api/v1/models': () => ({ models: MIXED_MODELS }),
      'PUT /api/v1/ops/settings': (body) => {
        const { expectedUpdatedAt: _ignored, ...patch } = body;
        settings = { ...settings, ...patch, updatedAt: '2027-01-01T02:00:00Z' } as OpsSettings;
        return settings;
      },
    });
    const page = await mount(
      inApp(createElement(SettingsPage), makeSession({ userId: 'term-agent-admin' })),
    );
    expect(page.get('toggle-dist-terminal-agent').props['aria-checked']).toBe(false);
    await page.press('toggle-dist-terminal-agent');
    const saveBtn = page
      .all(page.get('dist-card-ide-extension').children)
      .find((n) => n.tag === 'button' && n.props.type === 'submit');
    expect(saveBtn).toBeDefined();
    const form = page.all(page.get('dist-card-ide-extension').children).find((n) => n.tag === 'form');
    form?.props.onSubmit({ preventDefault: noop });
    for (let i = 0; i < 10; i += 1) await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveLength(1);
    expect(sent[0].body.distTerminalAgentEnabled).toBe(true);
  });
});

describe('ManagedKitsCard mode toggle', () => {
  it('switches between extension_only and extension_and_agent while keeping pre-1 January 2027 warning', async () => {
    openBrowser('/settings/workstations');
    const { requests } = serve({
      'GET /api/v1/ops/mdm-bundle/macos': (_body, url) => ({
        os: 'macos',
        mode: url.includes('extension_and_agent') ? 'extension_and_agent' : 'extension_only',
        installScriptFilename: 'install.sh',
        installScriptContent: '#!/bin/sh\n',
        adminSettingsJson: '{"ok":true}',
        ...(url.includes('includeToolPolicies=true')
          ? {
              managedToolPolicies: [
                {
                  tool: 'claude-code',
                  filename: 'managed-settings.json',
                  targetPath: '/Library/Application Support/ClaudeCode/managed-settings.json',
                  content: '{"allowManagedMcpServersOnly":true,"allowedMcpServers":[]}',
                  format: 'json',
                },
                {
                  tool: 'codex',
                  filename: 'requirements.toml',
                  targetPath: '/etc/codex/requirements.toml',
                  content: 'allowed_approval_policies = ["on-request"]\n',
                  format: 'toml',
                },
              ],
            }
          : {}),
      }),
    });
    const settings = makeSettings({ distMdmKitsEnabled: true });
    const page = await mount(
      inApp(
        createElement(SettingsProvider, {
          store: {
            owner: 'user-admin',
            settings,
            drafts: {},
            open: [],
            canEdit: true,
            setDraft: noop,
            setOpen: noop,
            save: async () => settings,
            reload: async () => {},
          },
          children: createElement(ManagedKitsCard),
        }),
      ),
    );

    expect(page.find('mdm-kit-settings-remark')).toBeDefined();
    expect(page.text('mdm-kit-settings-remark')).toContain('1 January 2027');
    expect(page.get('mdm-bundle-mode-extension_only').props['aria-pressed']).toBe(true);

    expect(page.get('mdm-include-tool-policies').props.checked).toBe(false);
    expect(page.text('dist-card-mdm-kits')).toContain(
      'Include Claude Code and Codex managed policy files',
    );

    await page.press('btn-preview-mdm-json');
    expect(requests.some((r) => r.includes('/api/v1/ops/mdm-bundle/macos?mode=extension_only'))).toBe(true);
    expect(requests.some((r) => r.includes('includeToolPolicies=true'))).toBe(false);
    expect(page.find('mdm-tool-policies-preview')).toBeUndefined();

    expect(page.find('mdm-kit-agent-service-note')).toBeUndefined();

    await page.press('mdm-bundle-mode-extension_and_agent');
    expect(page.get('mdm-bundle-mode-extension_and_agent').props['aria-pressed']).toBe(true);
    expect(page.text('mdm-kit-agent-service-note')).toContain('agy-connect service install');
    expect(page.text('mdm-kit-agent-service-note')).toContain('agy-connect login');
    expect(page.text('mdm-kit-agent-service-note')).toContain('user-context');
    await page.check('mdm-include-tool-policies', true);
    await page.press('btn-preview-mdm-json');
    expect(
      requests.some(
        (r) =>
          r.includes('/api/v1/ops/mdm-bundle/macos?mode=extension_and_agent') &&
          r.includes('includeToolPolicies=true'),
      ),
    ).toBe(true);
    expect(page.text('mdm-tool-policy-filename')).toBe('managed-settings.json');
    expect(page.text('mdm-tool-policy-target-path')).toBe(
      '/Library/Application Support/ClaudeCode/managed-settings.json',
    );
    expect(page.text('mdm-tool-policy-content-claude-code')).toContain('allowManagedMcpServersOnly');

    await page.press('mdm-tool-policy-tab-codex');
    expect(page.text('mdm-tool-policy-filename')).toBe('requirements.toml');
    expect(page.text('mdm-tool-policy-target-path')).toBe('/etc/codex/requirements.toml');
    expect(page.text('mdm-tool-policy-content-codex')).toContain('allowed_approval_policies');
  });
});

describe('ConnectLaptopCard 2-mode pill toggle', () => {
  function makeConnection(overrides: Partial<LaptopConnection> = {}): LaptopConnection {
    return {
      gatewayUrl: 'https://gateway.acme.example',
      controlPlaneUrl: 'https://console.acme.example',
      brokerUrl: 'https://console.acme.example/api/v1/broker',
      setupUrl: 'https://console.acme.example/api/v1/setup',
      cloudIdeUrl: '',
      marketplaceUrl: '',
      checksumsUrl: 'https://console.acme.example/api/v1/setup/checksums.txt',
      extensionVersion: '2.0.0',
      extensionBuildHash: 'abcdef1234',
      minClientVersion: '2.0.0',
      vsixSha256: 'a'.repeat(64),
      autoUpdateSupported: true,
      artifacts: BINARY_ARTIFACTS,
      channels: ['ide_extension'],
      primaryChannel: 'ide_extension',
      terminalAgentEnabled: true,
      ...overrides,
    };
  }

  it('toggles between IDE extension and Terminal agent with SHA-256 copy and zero pipe-to-shell commands', async () => {
    const copied: string[] = [];
    openBrowser('/connect', 'en', copied);
    const page = await mount(
      createElement(
        ToastProvider,
        null,
        createElement(ConnectLaptopCard, {
          connection: makeConnection(),
          activeDevices: 0,
          devices: [],
          allowed: true,
          expandNonce: 1,
          copy: EN_COPY,
          format: EN_FMT,
        }),
      ),
    );

    expect(page.find('connect-mode-toggle')).toBeDefined();
    expect(page.get('connect-mode-ide').props['aria-pressed']).toBe(true);
    expect(page.text('connect-mode-ide')).toContain('Recommended');
    expect(page.text('connect-mode-terminal')).toContain('Always on');
    expect(page.find('portal-channel-panel-ide_extension')).toBeDefined();

    await page.press('connect-mode-terminal');
    expect(page.get('connect-mode-terminal').props['aria-pressed']).toBe(true);
    expect(page.find('connect-terminal-agent-panel')).toBeDefined();
    expect(page.text('terminal-agent-sha256')).toContain('1'.repeat(64));
    expect(page.text('terminal-agent-login-cmd')).toBe('agy-connect login');

    await page.press('btn-copy-terminal-agent-sha256');
    expect(copied).toContain('1'.repeat(64));

    await page.press('terminal-agent-verify-toggle');
    expect(page.text('terminal-agent-verify-cmd')).toContain('shasum -a 256');

    await page.press('terminal-agent-os-windows-amd64');
    expect(page.text('terminal-agent-verify-cmd')).toContain('Get-FileHash');
    expect(page.text('terminal-agent-sha256')).toContain('3'.repeat(64));

    await page.press('terminal-agent-os-linux-amd64');
    expect(page.text('terminal-agent-verify-cmd')).toContain('sha256sum');

    const panelText = page.text('connect-terminal-agent-panel');
    expect(panelText).not.toMatch(/curl\s+.*\|\s*(?:ba)?sh/i);
    expect(panelText).not.toMatch(/irm\s+.*\|\s*iex/i);
  });

  it('shows Terminal agent directly when ide_extension is off and terminalAgentEnabled is true', () => {
    openBrowser('/connect');
    const html = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(ConnectLaptopCard, {
          connection: makeConnection({ channels: [], terminalAgentEnabled: true }),
          activeDevices: 0,
          devices: [],
          allowed: true,
          expandNonce: 1,
          copy: EN_COPY,
          format: EN_FMT,
        }),
      ),
    );
    expect(html).toContain('data-testid="connect-terminal-agent-panel"');
    expect(html).not.toContain('data-testid="connect-mode-toggle"');
    expect(html).not.toContain('data-testid="portal-no-distribution-channels"');

    const neitherHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(ConnectLaptopCard, {
          connection: makeConnection({ channels: [], terminalAgentEnabled: false }),
          activeDevices: 0,
          devices: [],
          allowed: true,
          expandNonce: 1,
          copy: EN_COPY,
          format: EN_FMT,
        }),
      ),
    );
    expect(neitherHtml).toContain('data-testid="portal-no-distribution-channels"');
  });

  it('reads terminalAgentEnabled from manifest channels with capability fallback', () => {
    openBrowser('/connect');
    const me = { keys: [], enrolledDevices: [] } as any;
    const fromManifest = readLaptopConnection(me, MANIFEST, {} as any);
    expect(fromManifest.terminalAgentEnabled).toBe(true);

    const fromCaps = readLaptopConnection(me, null, { distTerminalAgentEnabled: true } as any);
    expect(fromCaps.terminalAgentEnabled).toBe(true);

    const defaultOff = readLaptopConnection(me, null, {} as any);
    expect(defaultOff.terminalAgentEnabled).toBe(false);
  });
});

describe('ConnectedToolsGrid and EN/TH copy', () => {
  const DEVICE_180: EnrolledDevice = {
    deviceId: 'dev-180',
    userId: 'user-dev',
    userEmail: 'dev@acme.example',
    deviceName: 'dev-laptop',
    os: 'darwin',
    arch: 'arm64',
    clientVersion: '1.8.0',
    jwkThumbprint: 'thumbprint-123456',
    status: 'active',
    createdAt: '2027-01-01T00:00:00Z',
    lastSeenAt: '2027-01-01T01:00:00Z',
    revokedAt: null,
    revokeReason: null,
  };

  const DEVICE_190: EnrolledDevice = {
    ...DEVICE_180,
    deviceId: 'dev-190',
    clientVersion: '1.9.0',
  };

  it('renders Copilot, Claude Code, and Codex in EN and TH, handles disabled/terminal-only, and checks 1.8.0/1.9.0 versions', async () => {
    openBrowser('/connect', 'en');
    const enGrid = await mount(
      createElement(ConnectedToolsGrid, {
        showCopilot: true,
        copilotEnabled: true,
        copilotHeading: 'Acme',
        claudeCodeEnabled: true,
        codexEnabled: true,
        extensionVersions: ['1.9.0'],
        copy: EN_COPY,
      }),
    );
    expect(enGrid.find('portal-copilot-card')).toBeDefined();
    expect(enGrid.text('portal-claude-code-card')).toContain('Claude Code');
    expect(enGrid.text('portal-claude-code-card')).toContain('Ready automatically');
    expect(enGrid.find('portal-claude-code-help-panel')).toBeUndefined();
    await enGrid.press('portal-claude-code-help-toggle');
    const helpText = enGrid.text('portal-claude-code-help-panel');
    expect(helpText).toContain('~/.claude/settings.json');
    expect(helpText).toContain('ANTHROPIC_BASE_URL');
    expect(helpText).toContain('restores');

    expect(enGrid.text('portal-codex-card')).toContain('Codex');
    expect(enGrid.text('portal-codex-card')).toContain('Ready automatically');
    expect(enGrid.find('portal-codex-help-panel')).toBeUndefined();
    await enGrid.press('portal-codex-help-toggle');
    const codexHelpText = enGrid.text('portal-codex-help-panel');
    expect(codexHelpText).toContain('~/.codex/config.toml');
    expect(codexHelpText).toContain('company_gateway');
    expect(codexHelpText).toContain('restores');

    const thHtml = renderToStaticMarkup(
      createElement(ConnectedToolsGrid, {
        showCopilot: true,
        copilotEnabled: true,
        copilotHeading: 'Acme',
        claudeCodeEnabled: true,
        codexEnabled: true,
        extensionVersions: ['1.9.0'],
        copy: TH_COPY,
      }),
    );
    expect(thHtml).toContain('Claude Code');
    expect(thHtml).toContain(TH_COPY.portal.claudeCodeReadyChip);
    expect(thHtml).toContain(TH_COPY.portal.claudeCodeStepStart);
    expect(thHtml).toContain('Codex');
    expect(thHtml).toContain(TH_COPY.portal.codexReadyChip);
    expect(thHtml).toContain(TH_COPY.portal.codexStepStart);
    expect(thHtml).toContain(TH_COPY.portal.copilotStepSignIn);

    const oldVersionHtml = renderToStaticMarkup(
      createElement(ConnectedToolsGrid, {
        showCopilot: false,
        copilotEnabled: false,
        copilotHeading: null,
        claudeCodeEnabled: true,
        codexEnabled: true,
        extensionVersions: ['1.7.0'],
        copy: EN_COPY,
      }),
    );
    expect(oldVersionHtml).toContain('Update to 1.8.0 or newer');
    expect(oldVersionHtml).toContain('Update to 1.9.0 or newer');
    expect(oldVersionHtml).not.toContain('portal-copilot-card');
    expect(oldVersionHtml).not.toContain('portal-copilot-off');

    const codexNeedsUpdateHtml = renderToStaticMarkup(
      createElement(ConnectedToolsGrid, {
        showCopilot: false,
        copilotEnabled: false,
        copilotHeading: null,
        claudeCodeEnabled: false,
        codexEnabled: true,
        extensionVersions: ['1.8.0'],
        copy: EN_COPY,
      }),
    );
    expect(codexNeedsUpdateHtml).toContain('Update to 1.9.0 or newer');

    const hiddenHtml = renderToStaticMarkup(
      createElement(ConnectedToolsGrid, {
        showCopilot: false,
        copilotEnabled: false,
        copilotHeading: null,
        claudeCodeEnabled: false,
        codexEnabled: false,
        extensionVersions: ['1.9.0'],
        copy: EN_COPY,
      }),
    );
    expect(hiddenHtml).toBe('');
  });

  it('shows Claude Code on ConnectToolsPage even when ide_extension is off if claudeCodeEnabled is true', async () => {
    openBrowser('/connect', 'en');
    serve({
      'GET /api/v1/setup/manifest': () => ({
        ...MANIFEST,
        channels: { ideExtension: false, terminalAgent: true },
      }),
      'GET /api/v1/portal/me': () => ({
        user: { userId: 'user-dev', email: 'dev@acme.example', userStatus: 'active' },
        org: { orgId: 'org-acme', name: 'Acme' },
        enrolledDevices: [DEVICE_180],
        distIdeExtensionEnabled: false,
        keys: [],
      }),
    });
    const session = makeSession({
      role: 'developer',
      userId: 'user-dev',
      capabilities: { claudeCodeEnabled: true, distTerminalAgentEnabled: true },
    });
    const page = await mount(inApp(createElement(ConnectToolsPage), session));
    expect(page.find('portal-claude-code-card')).toBeDefined();
    expect(page.find('portal-copilot-card')).toBeUndefined();
    expect(page.find('portal-copilot-off')).toBeUndefined();
    expect(page.find('connect-terminal-agent-panel')).toBeDefined();
  });

  it('prefers me.claudeCodeEnabled over capabilities.claudeCodeEnabled on ConnectToolsPage', async () => {
    openBrowser('/connect', 'en');
    serve({
      'GET /api/v1/setup/manifest': () => ({
        ...MANIFEST,
        channels: { ideExtension: false, terminalAgent: true },
      }),
      'GET /api/v1/portal/me': () => ({
        user: { userId: 'user-dev-on', email: 'dev@acme.example', userStatus: 'active' },
        org: { orgId: 'org-acme', name: 'Acme' },
        enrolledDevices: [DEVICE_180],
        distIdeExtensionEnabled: false,
        claudeCodeEnabled: true,
        keys: [],
      }),
    });
    const enabledFromMe = await mount(
      inApp(
        createElement(ConnectToolsPage),
        makeSession({
          role: 'developer',
          userId: 'user-dev-on',
          capabilities: { claudeCodeEnabled: false, distTerminalAgentEnabled: true },
        }),
      ),
    );
    expect(enabledFromMe.find('portal-claude-code-card')).toBeDefined();

    serve({
      'GET /api/v1/setup/manifest': () => ({
        ...MANIFEST,
        channels: { ideExtension: false, terminalAgent: true },
      }),
      'GET /api/v1/portal/me': () => ({
        user: { userId: 'user-dev-off', email: 'dev@acme.example', userStatus: 'active' },
        org: { orgId: 'org-acme', name: 'Acme' },
        enrolledDevices: [DEVICE_180],
        distIdeExtensionEnabled: false,
        claudeCodeEnabled: false,
        keys: [],
      }),
    });
    const disabledFromMe = await mount(
      inApp(
        createElement(ConnectToolsPage),
        makeSession({
          role: 'developer',
          userId: 'user-dev-off',
          capabilities: { claudeCodeEnabled: true, distTerminalAgentEnabled: true },
        }),
      ),
    );
    expect(disabledFromMe.find('portal-claude-code-card')).toBeUndefined();
  });

  it('shows Codex when ide_extension is off and prefers me.codexEnabled over capabilities.codexEnabled', async () => {
    openBrowser('/connect', 'en');
    serve({
      'GET /api/v1/setup/manifest': () => ({
        ...MANIFEST,
        channels: { ideExtension: false, terminalAgent: true },
      }),
      'GET /api/v1/portal/me': () => ({
        user: { userId: 'user-codex-on', email: 'dev@acme.example', userStatus: 'active' },
        org: { orgId: 'org-acme', name: 'Acme' },
        enrolledDevices: [DEVICE_190],
        distIdeExtensionEnabled: false,
        codexEnabled: true,
        keys: [],
      }),
    });
    const enabledFromMe = await mount(
      inApp(
        createElement(ConnectToolsPage),
        makeSession({
          role: 'developer',
          userId: 'user-codex-on',
          capabilities: {
            codexEnabled: false,
            distTerminalAgentEnabled: true,
          },
        }),
      ),
    );
    expect(enabledFromMe.find('portal-codex-card')).toBeDefined();
    expect(enabledFromMe.find('portal-copilot-card')).toBeUndefined();
    expect(enabledFromMe.find('connect-terminal-agent-panel')).toBeDefined();

    serve({
      'GET /api/v1/setup/manifest': () => ({
        ...MANIFEST,
        channels: { ideExtension: false, terminalAgent: true },
      }),
      'GET /api/v1/portal/me': () => ({
        user: { userId: 'user-codex-off', email: 'dev@acme.example', userStatus: 'active' },
        org: { orgId: 'org-acme', name: 'Acme' },
        enrolledDevices: [DEVICE_190],
        distIdeExtensionEnabled: false,
        codexEnabled: false,
        keys: [],
      }),
    });
    const disabledFromMe = await mount(
      inApp(
        createElement(ConnectToolsPage),
        makeSession({
          role: 'developer',
          userId: 'user-codex-off',
          capabilities: {
            codexEnabled: true,
            distTerminalAgentEnabled: true,
          },
        }),
      ),
    );
    expect(disabledFromMe.find('portal-codex-card')).toBeUndefined();
  });

  it('keeps EN and TH copy parity for terminalAgent, claudeCode, and codex keys without em-dashes or exclamation marks', () => {
    const keys = (Object.keys(EN_COPY.portal) as Array<keyof typeof EN_COPY.portal>).filter(
      (key) =>
        key.startsWith('claudeCode') ||
        key.startsWith('codex') ||
        key.startsWith('terminalAgent') ||
        key === 'channelTerminalAgent' ||
        key === 'connectModeAria' ||
        key === 'badgeAlwaysOn',
    );
    expect(keys.length).toBeGreaterThan(33);
    for (const key of keys) {
      const en = EN_COPY.portal[key] as string;
      const th = TH_COPY.portal[key] as string;
      expect(th, key).toBeTruthy();
      expect(th.match(/\{\w+\}/g) ?? [], key).toEqual(en.match(/\{\w+\}/g) ?? []);
      expect(`${en}${th}`, key).not.toMatch(/[!—]/);
    }
    expect(TH_FMT).toBeDefined();
  });
});

describe('SettingsWorkstationsView static wiring smoke', () => {
  it('mounts ApprovedToolsCard before TokenBrokerPolicyCard without throwing', () => {
    openBrowser('/settings/workstations');
    const settings = makeSettings({ distTerminalAgentEnabled: true });
    const html = renderToStaticMarkup(
      inApp(
        createElement(SettingsProvider, {
          store: {
            owner: 'user-admin',
            settings,
            drafts: {},
            open: [],
            canEdit: true,
            setDraft: noop,
            setOpen: noop,
            save: async () => settings,
            reload: async () => {},
          },
          children: createElement(SettingsWorkstationsView, {
            initialManifest: MANIFEST,
            initialModels: MIXED_MODELS,
            initialSurfaceUsage: [],
          }),
        }),
      ),
    );
    expect(html.indexOf('data-testid="approved-tools"')).toBeLessThan(
      html.indexOf('data-testid="gateway-zero-exposure-broker-card"'),
    );
    expect(html).toContain('Managed client onboarding');
    expect(html).toContain('Always-on terminal agent');
  });
});
