import * as React from 'react';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_OPS_SETTINGS,
  getRoleCapabilities,
  type ModelCatalogEntry,
  type OpsSettings,
  type SetupManifestResponse,
  type UserRole,
} from '@agy/shared';
import { DeviceApprovalCard } from '../components/DeviceApprovalCard';
import { SettingsProvider } from '../components/settings/settingsStore';
import { SettingsWorkstationsView } from '../components/settings/SettingsWorkstationsView';
import { ThemeProvider } from '../components/ThemeProvider';
import { EN_COPY } from '../i18n/copy.en';
import { TH_COPY } from '../i18n/copy.th';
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

function openBrowser(pathname: string, savedLocale: 'en' | 'th' | null = null) {
  vi.stubGlobal('window', {
    location: { pathname, search: '', hash: '', origin: 'https://console.acme.example' },
    history: { pushState: noop, replaceState: noop },
    navigator: { language: savedLocale === 'th' ? 'th-TH' : 'en-US' },
    localStorage: {
      getItem: (key: string) => (key === 'agy.locale' ? savedLocale : null),
      setItem: noop,
    },
    matchMedia: () => ({ matches: true, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: noop,
    scrollTo: noop,
    setTimeout: () => 0,
    clearTimeout: noop,
  });
  vi.stubGlobal('document', {
    body: { nodeType: 1 },
    documentElement: { classList: { add: noop, remove: noop, toggle: noop }, dataset: {} },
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
    async select(id: string, value: string) {
      get(id).props.onChange({ target: { value } });
      await settle();
    },
  };
}

type R2OpsSettings = OpsSettings & {
  copilotDefaultModelId?: string | null;
  copilotSmallTaskModelId?: string | null;
};

function makeSettings(overrides: Partial<R2OpsSettings> = {}): R2OpsSettings {
  return {
    ...DEFAULT_OPS_SETTINGS,
    updatedAt: '2027-01-01T00:00:00Z',
    copilotEnabled: true,
    copilotDefaultModelId: null,
    copilotSmallTaskModelId: 'gemini-4-hydrogen',
    ...overrides,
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

const SAMPLE_MODELS: ModelCatalogEntry[] = [
  makeModel({ modelId: 'gemini-4-neon', displayName: 'Gemini 4 Neon', tier: 'pro' }),
  makeModel({ modelId: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', tier: 'flash' }),
  makeModel({ modelId: 'disabled-model', displayName: 'Disabled Model', enabled: false }),
  makeModel({ modelId: 'draft-model', displayName: 'Draft Model', enabled: true, lifecycleStatus: 'draft' }),
  makeModel({ modelId: 'pilot-model', displayName: 'Pilot Model', enabled: true, lifecycleStatus: 'pilot' }),
];

const MANIFEST = {
  artifacts: [],
  controlPlaneUrl: 'https://console.acme.example',
  extensionVersion: '1.6.0',
} as unknown as SetupManifestResponse;

describe('C7 & C9: Copilot default and small-task model settings', () => {
  let visits = 0;

  async function openWorkstations(saved: Partial<R2OpsSettings> = {}, role: UserRole = 'org_admin', models = SAMPLE_MODELS) {
    openBrowser('/settings/workstations');
    let settings = makeSettings(saved);
    const sent = serve({
      'GET /api/v1/ops/settings': () => settings,
      'GET /api/v1/setup/manifest': () => MANIFEST,
      'GET /api/v1/models': () => ({ models }),
      'PUT /api/v1/ops/settings': (body) => {
        const { expectedUpdatedAt: _ignored, ...patch } = body;
        settings = { ...settings, ...patch, updatedAt: '2027-01-01T01:00:00Z' } as R2OpsSettings;
        return settings;
      },
    });
    const { SettingsPage } = await import('../pages/SettingsPage');
    const page = await mount(
      inApp(createElement(SettingsPage), makeSession(role, `r2-copilot-${(visits += 1)}`)),
    );
    return { page, sent };
  }

  it('renders both dropdowns with enabled active models when Copilot is on and saves or clears them as null', async () => {
    const { page, sent } = await openWorkstations();
    const section = page.get('copilot-model-settings');
    expect(section).toBeDefined();

    const defaultSelect = page.get('ops-copilot-default-model');
    const smallSelect = page.get('ops-copilot-small-task-model');
    expect(defaultSelect.props.value).toBe('');
    expect(smallSelect.props.value).toBe('gemini-4-hydrogen');

    const defaultOptions = page.all(defaultSelect.children).filter((n) => n.tag === 'option').map((n) => ({
      value: n.props.value,
      label: textOf(n.children),
    }));
    expect(defaultOptions).toEqual([
      { value: '', label: 'No default (use picker)' },
      { value: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
      { value: 'gemini-4-neon', label: 'Gemini 4 Neon' },
    ]);

    const smallOptions = page.all(smallSelect.children).filter((n) => n.tag === 'option').map((n) => ({
      value: n.props.value,
      label: textOf(n.children),
    }));
    expect(smallOptions).toEqual([
      { value: '', label: 'Same as chat model' },
      { value: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
      { value: 'gemini-4-neon', label: 'Gemini 4 Neon' },
    ]);

    expect(page.get('btn-save-broker-policy').props.disabled).toBe(true);

    await page.select('ops-copilot-default-model', 'gemini-4-neon');
    await page.select('ops-copilot-small-task-model', '');
    expect(page.get('btn-save-broker-policy').props.disabled).toBe(false);

    await page.press('btn-save-broker-policy');
    expect(sent).toHaveLength(1);
    expect(sent[0].path).toBe('/api/v1/ops/settings');
    expect(sent[0].body.copilotDefaultModelId).toBe('gemini-4-neon');
    expect(sent[0].body.copilotSmallTaskModelId).toBeNull();

    await page.select('ops-copilot-default-model', '');
    await page.press('btn-save-broker-policy');
    expect(sent).toHaveLength(2);
    expect(sent[1].body.copilotDefaultModelId).toBeNull();
    // Unchanged field is omitted on subsequent save so unrelated edits do not re-send stale models.
    expect(sent[1].body.copilotSmallTaskModelId).toBeUndefined();
  });

  it('hides both fields when Copilot is off and normalizes undefined values without marking dirty', async () => {
    const { page } = await openWorkstations({
      copilotEnabled: false,
      copilotDefaultModelId: undefined,
      copilotSmallTaskModelId: undefined,
    });
    expect(page.find('copilot-model-settings')).toBeUndefined();
    expect(page.get('btn-save-broker-policy').props.disabled).toBe(true);

    await page.press('toggle-copilot-enabled');
    expect(page.get('ops-copilot-default-model').props.value).toBe('');
    expect(page.get('ops-copilot-small-task-model').props.value).toBe('');

    await page.press('toggle-copilot-enabled');
    expect(page.find('copilot-model-settings')).toBeUndefined();
    expect(page.get('btn-save-broker-policy').props.disabled).toBe(true);
  });

  it('keeps a saved model ID visible if it is not in the enabled catalog and renders read-only text for viewers', async () => {
    const { page } = await openWorkstations(
      { copilotDefaultModelId: 'legacy-model', copilotSmallTaskModelId: null },
      'org_admin',
    );
    const defaultSelect = page.get('ops-copilot-default-model');
    expect(defaultSelect.props.value).toBe('legacy-model');
    const optionValues = page.all(defaultSelect.children).filter((n) => n.tag === 'option').map((n) => n.props.value);
    expect(optionValues).toContain('legacy-model');

    const readOnly = await openWorkstations(
      { copilotDefaultModelId: 'gemini-4-neon', copilotSmallTaskModelId: null },
      'bu_admin',
    );
    expect(readOnly.page.find('ops-copilot-default-model')).toBeUndefined();
    expect(readOnly.page.text('ops-copilot-default-model-value')).toBe('Gemini 4 Neon');
    expect(readOnly.page.text('ops-copilot-small-task-model-value')).toBe('Same as chat model');
  });

  it('renders plain copy and permitted styling classes in static markup', () => {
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
          children: createElement(SettingsWorkstationsView, {
            initialManifest: MANIFEST,
            initialModels: SAMPLE_MODELS,
          }),
        }),
      ),
    );
    const start = html.indexOf('data-testid="copilot-model-settings"');
    const end = html.indexOf('All broker, device and tool policies are saved.', start);
    expect(start).toBeGreaterThan(-1);
    const snippet = html.slice(start, end);
    expect(snippet).toContain('Start model for Copilot');
    expect(snippet).toContain('Used for new Copilot chats and Start Copilot CLI when the user has not picked one.');
    expect(snippet).toContain('Model for small Copilot tasks');
    expect(snippet).toContain('Used for chat titles and commit messages. Risky command checks stay on the picked model.');
    expect(snippet).not.toMatch(/[—!]/);
    expect(snippet).not.toMatch(/\btext-xs\b|\buppercase\b/);
  });
});

describe('A11: DeviceApprovalCard eviction warning', () => {
  const basePending = {
    enrollmentId: 'enr-1',
    deviceName: 'New ThinkPad',
    os: 'linux',
    arch: 'amd64',
    clientVersion: '1.6.0',
    requestIpPrefix: '198.51.100.x',
    approverIpPrefix: '198.51.100.x',
    ipPrefixMismatch: false,
    createdAt: '2027-01-01T00:00:00.000Z',
    expiresAt: '2027-01-01T00:10:00.000Z',
  };

  function renderApproval(
    extra: Record<string, unknown>,
    locale: 'en' | 'th' = 'en',
  ): string {
    openBrowser('/device?enrollmentId=enr-1', locale);
    return renderToStaticMarkup(
      createElement(
        ThemeProvider,
        null,
        createElement(DeviceApprovalCard, {
          initialEnrollmentId: 'enr-1',
          initialPendingMeta: { ...basePending, ...extra },
          userEmail: 'dev@acme.example',
          userDisplayName: 'Alex Rivera',
          onDone: noop,
        }),
      ),
    );
  }

  it('omits the eviction warning when no devices will be signed out', () => {
    expect(renderApproval({})).not.toContain('device-approval-eviction-warning');
    expect(renderApproval({ maxDevicesPerUser: 2, activeDeviceCount: 1, willSignOutDevices: [] })).not.toContain(
      'device-approval-eviction-warning',
    );
  });

  it('renders a warning above the Approve button in English for single and multiple devices', () => {
    const html = renderApproval({
      maxDevicesPerUser: 2,
      activeDeviceCount: 2,
      willSignOutDevices: [
        { deviceId: 'dev-1', deviceName: 'MacBook Pro', os: 'darwin', arch: 'arm64', lastSeenAt: null },
      ],
    });
    expect(html).toContain('role="status"');
    expect(html).toContain('data-testid="device-approval-eviction-warning"');
    expect(html).toContain('border-status-alert-border bg-warn-soft/45 px-3.5 py-2.5 text-small text-ink');
    expect(html).toContain(
      'Approving this sign-in will sign out MacBook Pro (least recently used), because your company allows 2 devices.',
    );
    expect(html.indexOf('device-approval-eviction-warning')).toBeLessThan(html.indexOf('btn-approve-device'));

    const singleLimitHtml = renderApproval({
      maxDevicesPerUser: 1,
      activeDeviceCount: 1,
      willSignOutDevices: [
        { deviceId: 'dev-1', deviceName: 'MacBook Pro', os: 'darwin', arch: 'arm64', lastSeenAt: null },
      ],
    });
    expect(singleLimitHtml).toContain('because your company allows 1 device.');

    const multiHtml = renderApproval({
      maxDevicesPerUser: 2,
      activeDeviceCount: 3,
      willSignOutDevices: [
        { deviceId: 'dev-1', deviceName: 'MacBook Pro', os: 'darwin', arch: 'arm64', lastSeenAt: null },
        { deviceId: 'dev-2', deviceName: 'Linux Desktop', os: 'linux', arch: 'amd64', lastSeenAt: null },
      ],
    });
    expect(multiHtml).toContain(
      'Approving this sign-in will sign out MacBook Pro and Linux Desktop (least recently used), because your company allows 2 devices.',
    );
  });

  it('renders natural Thai wording and keeps EN/TH eviction copy free of em-dashes and exclamation marks', () => {
    const html = renderApproval(
      {
        maxDevicesPerUser: 2,
        activeDeviceCount: 2,
        willSignOutDevices: [
          { deviceId: 'dev-1', deviceName: 'MacBook Pro', os: 'darwin', arch: 'arm64', lastSeenAt: null },
        ],
      },
      'th',
    );
    expect(html).toContain('data-testid="device-approval-eviction-warning"');
    expect(html).toContain(
      'การอนุมัตินี้จะออกจากระบบบน MacBook Pro (ไม่ได้ใช้งานนานที่สุด) เนื่องจากหน่วยงานของคุณอนุญาตได้สูงสุด 2 อุปกรณ์',
    );

    const keys = [
      'evictionWarning',
      'evictionWarningNoLimit',
      'evictionLimitOne',
      'evictionLimitMany',
    ] as const;
    for (const key of keys) {
      const enVal = EN_COPY.deviceApproval[key];
      const thVal = TH_COPY.deviceApproval[key];
      expect(enVal).not.toMatch(/[—!]/);
      expect(thVal).not.toMatch(/[—!]/);
      expect(thVal.match(/\{\w+\}/g) ?? []).toEqual(enVal.match(/\{\w+\}/g) ?? []);
    }
  });
});
