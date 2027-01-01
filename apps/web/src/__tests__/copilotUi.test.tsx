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
  type SurfaceUsageRow,
  type UserRole,
} from '@agy/shared';
import { EntityDetails } from '../components/budgets/entity/EntityDetails';
import type { EntityDrawerState, EntityForm } from '../components/budgets/entity/useEntityForm';
import { CommandSearchModal } from '../components/CommandSearchModal';
import { AppsTable } from '../components/costs/BreakdownTables';
import { AppsCard } from '../components/costs/OverviewCards';
import { CopilotCard } from '../components/me/connect/CopilotCard';
import { ModelDrawer } from '../components/models/catalog/ModelDrawer';
import {
  findLimitProblems,
  limitsDraftFromModel,
  limitsPatch,
  type ModelLimitsDraft,
} from '../components/models/catalog/ModelLimitsSection';
import type { ModelCatalogState } from '../components/models/catalog/useModelCatalog';
import { SettingsProvider } from '../components/settings/settingsStore';
import { SettingsWorkstationsView } from '../components/settings/SettingsWorkstationsView';
import { EN_COPY } from '../i18n/copy.en';
import { TH_COPY } from '../i18n/copy.th';
import { ConnectToolsPage } from '../pages/ConnectToolsPage';
import { SettingsPage } from '../pages/SettingsPage';
import { RouterProvider } from '../router';
import { SessionContext, type Session } from '../session';

const { toasts } = vi.hoisted(() => ({ toasts: [] as Array<{ variant: string; title: string }> }));

vi.mock('../components/ToastProvider', () => ({
  useToast: () => ({ pushToast: (toast: { variant: string; title: string }) => toasts.push(toast), dismissToast: () => {} }),
}));

const noop = () => {};

/** The field that a page moved the focus to. */
let focused: string | null = null;

afterEach(() => {
  vi.unstubAllGlobals();
  toasts.length = 0;
  focused = null;
});

function openBrowser(pathname: string, locale: 'en' | 'th' = 'en') {
  vi.stubGlobal('window', {
    location: { pathname, search: '', hash: '', origin: 'https://console.acme.example' },
    history: { pushState: noop, replaceState: noop },
    navigator: { language: 'en-US' },
    localStorage: { getItem: (key: string) => (key === 'agy.locale' ? locale : null), setItem: noop },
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
    getElementById: (id: string) => ({ focus: () => (focused = id) }),
    addEventListener: noop,
    removeEventListener: noop,
  });
  vi.stubGlobal('ResizeObserver', class { disconnect = noop; });
}

type Json = Record<string, unknown>;

/**
 * Answers `fetch` from a table like `{ 'GET /api/v1/ops/settings': … }` and keeps every change that was sent.
 * An answer that throws is a refusal with that message.
 */
function serve(answers: Partial<Record<string, (body: Json) => unknown>>): Array<{ path: string; body: Json }> {
  const sent: Array<{ path: string; body: Json }> = [];
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const path = input.split('?')[0];
    const body = init?.body ? (JSON.parse(String(init.body)) as Json) : {};
    if (method !== 'GET') sent.push({ path, body });
    const answer = answers[`${method} ${path}`];
    let status = answer ? 200 : 404;
    let reply: unknown = { error: 'Not found' };
    try {
      if (answer) reply = answer(body);
    } catch (refusal) {
      status = 400;
      reply = { error: (refusal as Error).message };
    }
    const text = JSON.stringify(reply);
    return { ok: status === 200, status, headers: new Headers(), text: async () => text };
  });
  return sent;
}

function makeSession({
  role = 'org_admin',
  userId = 'user-admin',
  capabilities = {},
}: { role?: UserRole; userId?: string; capabilities?: Partial<Session['capabilities']> } = {}): Session {
  return {
    capabilities: { authMode: 'oidc_sso', modelGardenMaasOnly: true, ...capabilities } as Session['capabilities'],
    whoAmI: {
      authenticated: true,
      authSource: 'oidc',
      email: 'maya@acme.example',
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
    email: 'maya@acme.example',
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

const inApp = (node: ReactNode, session: Session) =>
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

/** The text a person can read. */
const textOf = (nodes: ReadonlyArray<HostNode | string>): string =>
  nodes
    .map((node) => (typeof node === 'string' ? node : node.tag === 'svg' ? '' : textOf(node.children)))
    .join(' ')
    .replace(/\s+/g, ' ')
    .replace(/ ([.,:?])/g, '$1')
    .trim();

/**
 * Renders a whole page and presses its buttons. This project has no DOM for tests, so React's hooks are
 * answered here, as in the other tests, but for nested components too.
 */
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

  /** Lets requests finish and shows what they changed. */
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
    /** What the Enter key does in a field. */
    async enter(formId: string) {
      get(formId).props.onSubmit(event);
      await settle();
    },
    async type(id: string, value: string) {
      get(id).props.onChange({ target: { value } });
      await settle();
    },
    async choose(id: string, file: { name: string; text: () => Promise<string> }) {
      get(id).props.onChange({ target: { files: [file] } });
      await settle();
    },
    async leave(id: string) {
      get(id).props.onBlur(event);
      await settle();
    },
  };
}

describe('The Copilot switch in Settings', () => {
  let visits = 0;

  async function openSettings(saved: Partial<OpsSettings>, role: UserRole = 'org_admin', view = 'workstations') {
    openBrowser(`/settings/${view}`);
    let settings: OpsSettings = { ...DEFAULT_OPS_SETTINGS, updatedAt: '2026-12-31T04:00:00.000Z', ...saved };
    const sent = serve({
      'GET /api/v1/ops/settings': () => settings,
      'PUT /api/v1/ops/settings': ({ expectedUpdatedAt: _seen, ...change }) => {
        settings = { ...settings, ...change, updatedAt: '2026-12-31T05:00:00.000Z' };
        return settings;
      },
      'GET /api/v1/setup/manifest': () => ({ artifacts: [], controlPlaneUrl: 'https://console.acme.example' }),
      'POST /api/v1/ops/import-config': () => {
        throw new Error('gemini-4-hydrogen: The context size must be a whole number from 1,000 to 10,000,000.');
      },
    });
    // A new person each time: the page keeps unsaved changes for the one who made them.
    const page = await mount(inApp(createElement(SettingsPage), makeSession({ role, userId: `user-${(visits += 1)}` })));
    return { page, sent };
  }

  it.each([
    ['on', true, true],
    ['off', false, false],
    ['on when the server does not know the setting yet', undefined, true],
  ])('loads as %s', async (_name, copilotEnabled, shown) => {
    const { page } = await openSettings({ copilotEnabled });
    expect(page.get('toggle-copilot-enabled').props['aria-checked']).toBe(shown);
    expect(page.find('btn-save-approved-tools')).toBeUndefined();
    expect(page.text()).not.toContain('Unsaved changes');
  });

  it('says in plain words what the rule and the tools are', async () => {
    const saved: Partial<
      OpsSettings & { copilotDefaultModelId?: string | null; copilotSmallTaskModelId?: string | null }
    > = {
      copilotDefaultModelId: null,
      copilotSmallTaskModelId: null,
    };
    const { page } = await openSettings(saved);
    const toolsText = page.text('approved-tools');
    expect(toolsText).toContain('Approved AI tools');
    expect(toolsText).toContain('2 of 4 tools enabled');
    expect(toolsText).toContain('Antigravity Editor and command line via extension or agent Always on');
    expect(toolsText).toContain('GitHub Copilot Editor chat and command line.');
    expect(toolsText).toContain('Claude Code Command line and editor extensions.');
    expect(toolsText).toContain('Codex Command line, editor extension, and desktop app.');
    expect(toolsText).toContain(
      'Approved tools only Only Antigravity and the tools switched on here can use the gateway.',
    );
    expect(toolsText).toContain(
      'Start model for Copilot No default (use picker) Used for new Copilot chats and Start Copilot CLI when the user has not picked one.',
    );
    expect(toolsText).toContain(
      'Model for small Copilot tasks Same as chat model Used for chat titles and commit messages. Risky command checks stay on the picked model.',
    );
    expect(page.text()).not.toContain('Antigravity IDE only');
    for (const [id, name] of [
      ['toggle-copilot-enabled', 'GitHub Copilot'],
      ['toggle-claude-code-enabled', 'Claude Code'],
      ['toggle-codex-enabled', 'Codex'],
      ['toggle-enforce-antigravity-client', 'Approved tools only'],
    ]) {
      const { props } = page.get(id);
      expect(props['aria-label']).toBe(name);
      expect(page.text(props['aria-describedby'])).toMatch(/\.$/);
    }
  });

  it('says what the rule does not check', async () => {
    const { page } = await openSettings({});
    await page.press('About Approved AI tools');
    expect(page.text()).toContain('"Approved tools only" does not check CI tokens and static keys.');
  });

  it('says when MDM kits have to be downloaded again', async () => {
    const { page } = await openSettings({});
    expect(page.text('turnkey-mdm-kits-card')).toContain(
      'Old kits stop working after an upgrade or a new organization name, so download them again.',
    );
    const details = (state: unknown) =>
      renderToStaticMarkup(
        createElement(EntityDetails, {
          form: { name: 'Acme', slugId: '' } as EntityForm,
          state: state as NonNullable<EntityDrawerState>,
        }),
      );
    const hint = 'MDM kits stop working after a rename, so download them again.';
    expect(details({ kind: 'edit-org', org: { orgId: 'org-acme' } })).toContain(hint);
    expect(details({ kind: 'org' })).not.toContain(hint);
  });

  it('comes with an import that says which model has a wrong limit', async () => {
    const { page } = await openSettings({}, 'org_admin', 'general');
    await page.choose('input-import-tenant-config', { name: 'config.json', text: async () => '{"models":[]}' });
    expect(page.text('ops-tenant-config-portability')).toContain(
      'gemini-4-hydrogen: The context size must be a whole number from 1,000 to 10,000,000.',
    );
    expect(page.find('btn-apply-tenant-import')).toBeUndefined();
  });

  it('is saved from the Approved AI tools card', async () => {
    const { page, sent } = await openSettings({ enforceAntigravityClientOnly: true });
    await page.press('toggle-copilot-enabled');
    expect(page.get('toggle-copilot-enabled').props['aria-checked']).toBe(false);
    expect(page.text()).toContain('Unsaved changes');
    expect(sent).toEqual([]);

    await page.press('btn-save-approved-tools');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      path: '/api/v1/ops/settings',
      body: { copilotEnabled: false, enforceAntigravityClientOnly: true },
    });
    expect(toasts.map((toast) => toast.variant)).toEqual(['success']);
    expect(page.get('toggle-copilot-enabled').props['aria-checked']).toBe(false);
    expect(page.text()).not.toContain('Unsaved changes');
    expect(page.find('btn-save-approved-tools')).toBeUndefined();
  });

  it('leaves nothing to save when it is switched back', async () => {
    const { page, sent } = await openSettings({ copilotEnabled: false });
    await page.press('toggle-copilot-enabled');
    expect(page.get('btn-save-approved-tools').props.disabled).toBeFalsy();
    await page.press('toggle-copilot-enabled');
    expect(page.find('btn-save-approved-tools')).toBeUndefined();
    expect(page.text()).not.toContain('Unsaved changes');
    expect(sent).toEqual([]);
  });

  it('works on its own, and so does the rule next to it', async () => {
    const { page, sent } = await openSettings({ copilotEnabled: false });
    await page.press('toggle-enforce-antigravity-client');
    expect(page.get('toggle-copilot-enabled').props['aria-checked']).toBe(false);
    await page.press('btn-save-approved-tools');
    expect(sent[0].body).toMatchObject({ copilotEnabled: false, enforceAntigravityClientOnly: true });
  });

  it('shows On or Off to people who may not change it', async () => {
    const { page } = await openSettings({ copilotEnabled: false, enforceAntigravityClientOnly: true }, 'bu_admin');
    expect(page.find('toggle-copilot-enabled')).toBeUndefined();
    expect(page.find('toggle-enforce-antigravity-client')).toBeUndefined();
    expect(page.find('btn-save-approved-tools')).toBeUndefined();
    expect(page.text('tool-card-copilot')).toMatch(/Editor chat and command line\. Off$/);
    expect(page.text('approved-tools')).toContain(
      'Approved tools only Only Antigravity and the tools switched on here can use the gateway. On',
    );
  });
});

describe('GitHub Copilot on Connect tools', () => {
  const LAPTOP: EnrolledDevice = {
    deviceId: 'dev-1',
    userId: 'user-maya',
    userEmail: 'maya@acme.example',
    deviceName: 'maya-laptop',
    os: 'darwin',
    arch: 'arm64',
    clientVersion: '1.4.0',
    jwkThumbprint: 'abcdefghijklmnopqrstuvwxyz',
    status: 'active',
    createdAt: '2026-12-30T08:00:00.000Z',
    lastSeenAt: '2026-12-31T04:00:00.000Z',
    revokedAt: null,
    revokeReason: null,
  };

  async function openConnect({
    devices = [LAPTOP],
    heading = 'Acme',
    copilotEnabled,
    locale = 'en',
    extension = true,
  }: {
    devices?: EnrolledDevice[];
    /** What the extension file says. */
    heading?: string | null;
    copilotEnabled?: boolean;
    locale?: 'en' | 'th';
    extension?: boolean;
  } = {}) {
    openBrowser('/connect', locale);
    serve({
      'GET /api/v1/setup/manifest': () => ({
        artifacts: [],
        controlPlaneUrl: 'https://console.acme.example',
        channels: { ideExtension: extension },
        copilotModelHeading: heading,
      }),
      'GET /api/v1/portal/me': () => ({
        user: { userId: 'user-maya', email: 'maya@acme.example', userStatus: 'active' },
        org: { orgId: 'org-acme', name: 'Acme International' },
        enrolledDevices: devices,
        distIdeExtensionEnabled: extension,
        keys: [],
      }),
    });
    const session = makeSession({ role: 'developer', userId: 'user-maya', capabilities: { copilotEnabled } });
    return mount(inApp(createElement(ConnectToolsPage), session));
  }

  it('is there once a device is connected, with three steps and the heading in the file', async () => {
    const page = await openConnect();
    expect(page.text('portal-copilot-card')).toBe(
      'GitHub Copilot The same sign-in covers Copilot Chat in VS Code and the Copilot CLI. ' +
        '1 Sign in with the extension 2 Open Copilot Chat 3 Pick a model under Acme ' +
        'For the Copilot CLI, choose Start Copilot CLI in the AI Enterprise Gateway panel (version 1.5.0 or newer). ' +
        'Models missing?',
    );
    expect(page.find('portal-copilot-off')).toBeUndefined();
  });

  it.each([
    ['nothing is connected yet', { devices: [] }],
    ['the only device was disconnected', { devices: [{ ...LAPTOP, status: 'revoked' as const }] }],
    ['the extension is not offered', { extension: false }],
  ])('stays away while %s', async (_name, options) => {
    for (const copilotEnabled of [true, false]) {
      const page = await openConnect({ ...options, copilotEnabled });
      expect(page.find('connect-tools-page')).toBeDefined();
      expect(page.text()).not.toContain('Copilot');
    }
  });

  it('is one quiet line when an admin turned it off', async () => {
    const page = await openConnect({ copilotEnabled: false });
    expect(page.find('portal-copilot-card')).toBeUndefined();
    expect(page.text('portal-copilot-off')).toBe('Your admin has turned off GitHub Copilot.');
    expect(page.text().match(/Copilot/g)).toHaveLength(1);
  });

  it('names the heading the extension uses when the company has no name', async () => {
    const page = await openConnect({ heading: 'Company gateway' });
    expect(page.text('portal-copilot-card')).toContain('Pick a model under Company gateway');
  });

  it('names no heading that it does not know', async () => {
    const page = await openConnect({ heading: null });
    expect(page.text('portal-copilot-card')).toContain(
      '3 Pick one of your company’s models For the Copilot CLI,',
    );
  });

  it('keeps the reasons for missing models folded until somebody asks', async () => {
    const page = await openConnect();
    expect(page.find('portal-copilot-missing-panel')).toBeUndefined();
    await page.press('portal-copilot-missing-toggle');
    expect(page.text('portal-copilot-missing-panel')).toBe(
      'Copilot Chat needs version 1.4.0 or newer. The Copilot CLI needs version 1.5.0 or newer. ' +
        'You need VS Code 1.147 or newer. ' +
        'If your company has Copilot Business or Enterprise, a GitHub admin must turn on "Bring Your Own Language Model Key in VS Code". ' +
        'Copilot does not show these models in SSH, WSL or dev container windows yet.',
    );
  });

  it.each<[versions: string, all: string[], old: boolean]>([
    ['1.3.0', ['1.3.0'], true],
    ['1.3.0 and 1.4.0', ['1.3.0', '1.4.0'], false],
    ['1.10.0', ['1.10.0'], false],
    ['a version nobody knows', ['unknown'], false],
    ['no version', [''], false],
  ])('says whether the extension is too old on devices with %s', async (_versions, all, old) => {
    const devices = all.map((clientVersion, i) => ({ ...LAPTOP, deviceId: `dev-${i}`, clientVersion }));
    const gone = { ...LAPTOP, deviceId: 'dev-gone', status: 'revoked' as const };
    const page = await openConnect({ devices: [...devices, gone] });
    await page.press('portal-copilot-missing-toggle');
    const reasons = page.text('portal-copilot-missing-panel');
    expect(reasons.startsWith('None of your devices has version 1.4.0 or newer yet.')).toBe(old);
    expect(reasons.startsWith('Copilot Chat needs version 1.4.0 or newer.')).toBe(!old);
  });

  it('speaks Thai, and keeps the names people see in VS Code', async () => {
    const page = await openConnect({ locale: 'th', heading: 'Company gateway' });
    await page.press('portal-copilot-missing-toggle');
    const text = page.text('portal-copilot-card');
    expect(text).toContain('เข้าสู่ระบบในส่วนขยาย');
    expect(text).toContain('เลือกโมเดลใต้หัวข้อ Company gateway');
    expect(text).toContain('"Bring Your Own Language Model Key in VS Code"');

    const off = await openConnect({ locale: 'th', copilotEnabled: false });
    expect(off.text('portal-copilot-off')).toBe(TH_COPY.portal.copilotOff);
  });

  it('has every text in both languages', () => {
    const keys = Object.keys(EN_COPY.portal).filter((key) => key.startsWith('copilot')) as Array<keyof typeof EN_COPY.portal>;
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      const [en, th] = [EN_COPY.portal[key] as string, TH_COPY.portal[key] as string];
      expect(th, key).toBeTruthy();
      if (key !== 'copilotTitle') expect(th, key).not.toBe(en);
      expect(th.match(/\{\w+\}/g), key).toEqual(en.match(/\{\w+\}/g));
      expect(`${en}${th}`, key).not.toMatch(/[!—]/);
    }
  });

  it('renders AntigravityLogo and GitHubCopilotLogo in SettingsWorkstationsView and CopilotCard', () => {
    const extractSvgs = (markup: string): string[] =>
      markup
        .split('</svg>')
        .slice(0, -1)
        .map((chunk) => {
          const start = chunk.lastIndexOf('<svg');
          return start === -1 ? '' : `${chunk.slice(start)}</svg>`;
        })
        .filter(Boolean);

    const expectCopilotSvg = (markup: string) => {
      const copilotSvg = extractSvgs(markup).find((svg) => svg.includes('M19.245 5.364'));
      expect(copilotSvg).toBeDefined();
      expect(copilotSvg).toContain('viewBox="0 0 24 24"');
      expect(copilotSvg).toContain('fill-rule="evenodd"');
      expect(copilotSvg).not.toContain('<title>');
    };

    openBrowser('/settings/workstations');
    const settings: OpsSettings = { ...DEFAULT_OPS_SETTINGS, updatedAt: '2026-12-31T04:00:00.000Z' };
    const store = {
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
    const wsHtml = renderToStaticMarkup(
      inApp(
        createElement(SettingsProvider, {
          store,
          children: createElement(SettingsWorkstationsView),
        }),
        makeSession(),
      ),
    );
    const start = wsHtml.indexOf('data-testid="approved-tools"');
    const end = wsHtml.indexOf('All approved tool settings are saved.', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const approvedToolsHtml = wsHtml.slice(start, end);
    expect(approvedToolsHtml).toContain('<title>Antigravity</title>');
    expectCopilotSvg(approvedToolsHtml);

    for (const enabled of [true, false]) {
      const cardHtml = renderToStaticMarkup(
        createElement(CopilotCard, {
          enabled,
          heading: 'Acme',
          extensionVersions: ['1.5.0'],
          copy: EN_COPY,
        }),
      );
      expectCopilotSvg(cardHtml);
    }
  });
});

describe('Model limits', () => {
  const DETECTED = { contextWindowTokens: 1_048_576, maxOutputTokens: 65_536, supportsImages: true, supportsTools: true };
  const EMPTY: ModelLimitsDraft = { contextSize: '', longestAnswer: '', pictures: 'auto' };
  const LIMIT_FIELDS = ['contextWindowTokens', 'maxOutputTokens', 'supportsImages'] as const;

  function makeModel(change: Partial<ModelCatalogEntry> = {}): ModelCatalogEntry {
    return {
      modelId: 'gemini-4-hydrogen',
      displayName: 'Gemini 4 Hydrogen',
      provider: 'google',
      publisherId: 'google',
      tier: 'flash',
      enabled: true,
      inputUsdPer1m: 1.5,
      outputUsdPer1m: 7.5,
      cachedInputUsdPer1m: 0.075,
      thinkingOutputUsdPer1m: 7.5,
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
      detectedLimits: DETECTED,
      ...change,
    };
  }

  async function openModel(
    model: ModelCatalogEntry,
    role: UserRole = 'org_admin',
    answer: (body: Json) => unknown = (body) => ({ ...model, ...body }),
  ) {
    openBrowser('/models');
    const sent = serve({ [`PATCH /api/v1/models/${model.modelId}`]: answer });
    const catalog = {
      canManage: getRoleCapabilities(role).canManageModelsAndVault,
      models: [model],
      teams: [],
      teamNames: new Map(),
      names: new Map(),
      reload: async () => {},
    } as unknown as ModelCatalogState;
    const drawer = await mount(
      inApp(createElement(ModelDrawer, { model, catalog, onClose: noop, onDelete: noop }), makeSession({ role })),
    );
    return { drawer, sent, save: () => drawer.press('model-editor-save') };
  }

  /** The limits that were sent, without the other fields of the drawer. */
  const limitsIn = (sent: Array<{ body: Json }>) => {
    expect(sent).toHaveLength(1);
    return Object.fromEntries(LIMIT_FIELDS.filter((field) => field in sent[0].body).map((field) => [field, sent[0].body[field]]));
  };

  it('shows what was found, and sends nothing when nobody touched them', async () => {
    const { drawer, sent, save } = await openModel(makeModel());
    expect(drawer.get('model-context-size').props).toMatchObject({ value: '', placeholder: 'Automatic (1,048,576)' });
    expect(drawer.get('model-longest-answer').props).toMatchObject({ value: '', placeholder: 'Automatic (65,536)' });
    expect(drawer.get('model-pictures-auto').props['aria-checked']).toBe(true);
    expect(drawer.text('model-pictures-auto')).toBe('Automatic (yes)');
    expect(drawer.text('model-limits-picture')).toBe('Chat 983,040 Answer 65,536');
    expect(drawer.text('model-limits-section')).toContain(
      'Copilot uses these to plan long chats. Leaving context size empty defaults to 250,000 tokens for Copilot (or less to stay within the per-request input token limit). Set a number here to override it for this model, such as allowing a longer context.',
    );
    await save();
    expect(limitsIn(sent)).toEqual({});
  });

  it('says only Automatic when nothing was found', async () => {
    const { drawer } = await openModel(makeModel({ detectedLimits: null }));
    expect(drawer.get('model-context-size').props.placeholder).toBe('Automatic');
    expect(drawer.get('model-longest-answer').props.placeholder).toBe('Automatic');
    expect(drawer.text('model-pictures-auto')).toBe('Automatic');
    expect(drawer.find('model-limits-picture')).toBeUndefined();
  });

  it('sends numbers, with or without commas, and a choice', async () => {
    const { drawer, sent, save } = await openModel(makeModel());
    await drawer.type('model-context-size', '128,000');
    await drawer.type('model-longest-answer', ' 32000 ');
    await drawer.press('model-pictures-no');
    expect(drawer.text('model-limits-picture')).toBe('Chat 96,000 Answer 32,000');
    await save();
    expect(limitsIn(sent)).toEqual({ contextWindowTokens: 128_000, maxOutputTokens: 32_000, supportsImages: false });
  });

  it('sends null for what was emptied and leaves the rest alone', async () => {
    const saved = makeModel({ contextWindowTokens: 200_000, maxOutputTokens: 8_192, supportsImages: false });
    const { drawer, sent, save } = await openModel(saved);
    expect(drawer.get('model-context-size').props.value).toBe('200,000');
    expect(drawer.get('model-longest-answer').props.value).toBe('8,192');
    expect(drawer.get('model-pictures-no').props['aria-checked']).toBe(true);
    await drawer.type('model-context-size', '');
    await drawer.press('model-pictures-auto');
    await save();
    expect(limitsIn(sent)).toEqual({ contextWindowTokens: null, supportsImages: null });
  });

  it('waits with a message until the person leaves the field, and saves only what is right', async () => {
    const { drawer, sent, save } = await openModel(makeModel());
    await drawer.type('model-context-size', '12');
    expect(drawer.find('model-context-size-problem')).toBeUndefined();

    await drawer.leave('model-context-size');
    expect(drawer.text('model-context-size-problem')).toBe('Enter a whole number from 1,000 to 10,000,000.');
    expect(drawer.get('model-context-size').props).toMatchObject({
      'aria-invalid': true,
      'aria-describedby': 'model-context-size-problem',
    });
    // Somebody who presses Save further down is taken to the field.
    expect(focused).toBeNull();
    await save();
    expect(sent).toEqual([]);
    expect(focused).toBe('model-context-size');

    await drawer.type('model-context-size', '128000');
    expect(drawer.find('model-context-size-problem')).toBeUndefined();
    await save();
    expect(limitsIn(sent)).toEqual({ contextWindowTokens: 128_000 });
  });

  it('does not save a wrong number with the Enter key', async () => {
    const { drawer, sent } = await openModel(makeModel());
    await drawer.type('model-longest-answer', '100');
    await drawer.enter('model-editor-form');
    expect(sent).toEqual([]);
    expect(drawer.text('model-longest-answer-problem')).toBe('Enter a whole number from 256 to 1,000,000.');
    expect(focused).toBe('model-longest-answer');
  });

  it.each<[name: string, saved: Partial<ModelCatalogEntry>]>([
    ['the context that was found', { maxOutputTokens: 600_000 }],
    ['the saved context', { contextWindowTokens: 1_000, maxOutputTokens: 2_000 }],
  ])('lets other changes through when a saved answer does not fit %s', async (_name, saved) => {
    const { drawer, sent, save } = await openModel(makeModel(saved));
    await drawer.type('model-name-input', 'Hydrogen');
    await drawer.leave('model-longest-answer');
    expect(drawer.find('model-longest-answer-problem')).toBeUndefined();
    await save();
    expect(sent[0].body).toMatchObject({ displayName: 'Hydrogen' });
    expect(limitsIn(sent)).toEqual({});
  });

  it('shows why the server refused them', async () => {
    const reason = 'gemini-4-hydrogen: The longest answer must be less than half of the context size, so 63,999 tokens at most.';
    const { drawer, save } = await openModel(makeModel({ detectedLimits: null }), 'org_admin', () => {
      throw new Error(reason);
    });
    await drawer.type('model-longest-answer', '64000');
    await save();
    expect(drawer.text('model-editor-form')).toContain(reason);
    expect(toasts).toEqual([]);
  });

  it.each<[context: string, answer: string, picture: string, automatic: string]>([
    ['', '', 'Chat 983,040 Answer 65,536', '65,536'],
    ['128000', '100000', 'Chat 64,001 Answer 63,999', '63,999'],
    ['100000', '', 'Chat 50,001 Answer 49,999', '49,999'],
    ['32000', '', 'Chat 16,001 Answer 15,999', '15,999'],
    // Numbers that cannot be saved change nothing.
    ['12', '', 'Chat 983,040 Answer 65,536', '65,536'],
    ['', 'many', 'Chat 983,040 Answer 65,536', '65,536'],
  ])('draws what the gateway uses for "%s" and "%s"', async (context, answer, picture, automatic) => {
    const { drawer } = await openModel(makeModel());
    await drawer.type('model-context-size', context);
    await drawer.type('model-longest-answer', answer);
    expect(drawer.text('model-limits-picture')).toBe(picture);
    expect(drawer.get('model-longest-answer').props.placeholder).toBe(`Automatic (${automatic})`);
  });

  it.each<[text: string, context: boolean, answer: boolean]>([
    ['', true, true],
    ['999', false, true],
    ['1000', true, true],
    ['10,000,000', true, false],
    ['10000001', false, false],
    ['255', false, false],
    ['1,000,000', true, true],
    ['1000001', true, false],
    ['2000.5', false, false],
    ['1,5', false, false],
    ['-5000', false, false],
    ['1e5', false, false],
    ['many', false, false],
  ])('checks "%s"', (text, contextOk, answerOk) => {
    expect(findLimitProblems({ ...EMPTY, contextSize: text }, null).contextSize === null).toBe(contextOk);
    expect(findLimitProblems({ ...EMPTY, longestAnswer: text }, null).longestAnswer === null).toBe(answerOk);
  });

  it('wants an answer that is less than half of the context', () => {
    const tooLong = (most: string) =>
      `The longest answer must be less than half of the context size, so ${most} tokens at most.`;
    const check = (contextSize: string, longestAnswer: string, detected: typeof DETECTED | null = null) =>
      findLimitProblems({ ...EMPTY, contextSize, longestAnswer }, detected);
    expect(check('8000', '3999')).toEqual({ contextSize: null, longestAnswer: null });
    expect(check('8000', '4000').longestAnswer).toBe(tooLong('3,999'));
    expect(check('', '500000', { ...DETECTED, contextWindowTokens: 200_000 }).longestAnswer).toBe(tooLong('99,999'));
    expect(check('1100000', '500000', { ...DETECTED, contextWindowTokens: 200_000 }).longestAnswer).toBeNull();
    // An answer nobody typed is the gateway's to cut.
    expect(check('8000', '', DETECTED)).toEqual({ contextSize: null, longestAnswer: null });
    // One message at a time: a wrong context size comes first.
    expect(check('12', '8000')).toEqual({ contextSize: expect.any(String), longestAnswer: null });
  });

  it('sends nothing for a number that was typed again', () => {
    const saved = { contextWindowTokens: 200_000, maxOutputTokens: null, supportsImages: true };
    const draft = limitsDraftFromModel(saved);
    expect(limitsPatch(saved, draft)).toEqual({});
    expect(limitsPatch(saved, { ...draft, contextSize: '200000' })).toEqual({});
    expect(limitsPatch({}, EMPTY)).toEqual({});
  });

  it('are listed for people who can only look, as far as they are known', async () => {
    const { drawer } = await openModel(makeModel({ maxOutputTokens: 8_192, supportsImages: false }), 'finops_viewer');
    expect(drawer.find('model-limits-section')).toBeUndefined();
    expect(drawer.text()).toContain('Context size 1,048,576 tokens Longest answer 8,192 tokens Reads pictures No');

    const short = await openModel(makeModel({ contextWindowTokens: 128_000, maxOutputTokens: 100_000 }), 'finops_viewer');
    expect(short.drawer.text()).toContain('Context size 128,000 tokens Longest answer 63,999 tokens');

    const unknown = await openModel(makeModel({ detectedLimits: null }), 'finops_viewer');
    expect(unknown.drawer.text()).toContain('Reasoning effort');
    expect(unknown.drawer.text()).not.toMatch(/Context size|Longest answer|Reads pictures/);
  });
});

describe('The name of the Copilot apps in reports', () => {
  const rows: SurfaceUsageRow[] = [
    { clientSurface: 'copilot-vscode', requestCount: 40, totalTokens: 90_000, totalUsd: 6, sharePct: 60 },
    { clientSurface: 'copilot-cli', requestCount: 20, totalTokens: 50_000, totalUsd: 4, sharePct: 40 },
  ];

  it.each([
    ['chart', createElement(AppsCard, { rows, picked: null, onPick: noop })],
    ['table', createElement(AppsTable, { rows, trends: null, picked: null, onPick: noop })],
  ])('is readable in the %s of Costs', (_name, element) => {
    const html = renderToStaticMarkup(element);
    expect(html).toContain('>GitHub Copilot<');
    expect(html).toContain('>GitHub Copilot CLI<');
    expect(html.replace(/\s(data-testid|id|key)="[^"]*"/g, '')).not.toContain('copilot-');
  });
});

describe('Search', () => {
  it.each<[role: UserRole, places: string[]]>([
    ['org_admin', ['Workstations & extension', 'Connect tools']],
    ['developer', ['Connect tools']],
  ])('takes %s to Copilot', async (role, places) => {
    openBrowser('/home');
    serve({});
    const search = await mount(inApp(createElement(CommandSearchModal, { open: true, onClose: noop }), makeSession({ role })));
    await search.type('Search pages, people, teams and models', 'copilot');
    for (const place of ['Workstations & extension', 'Connect tools']) {
      expect(search.text('Results').includes(place), place).toBe(places.includes(place));
    }
  });
});
