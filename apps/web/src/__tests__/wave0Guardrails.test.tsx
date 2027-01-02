import * as React from 'react';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRoleCapabilities, type OpsSettings, type UserRole } from '@agy/shared';
import type { ModelArmorTemplateInspection } from '../api/client';
import { ManagedKitsCard } from '../components/settings/ManagedKitsCard';
import { SettingsProvider } from '../components/settings/settingsStore';
import { GuardrailsPage, resolveGuardrailsPosture } from '../pages/GuardrailsPage';
import { RouterProvider } from '../router';
import { SessionContext, type Session } from '../session';

vi.mock('../components/ToastProvider', () => ({
  ToastProvider: ({ children }: { children: ReactNode }) => children,
  useToast: () => ({ pushToast: () => {}, dismissToast: () => {} }),
}));

vi.mock('../components/guardrails/FindingsCard', () => ({
  FindingsCard: ({ protectionOff }: { protectionOff: boolean }) =>
    createElement('div', {
      'data-testid': 'mock-findings-card',
      'data-protection-off': String(protectionOff),
    }),
}));

vi.mock('../components/guardrails/GuardrailEfficacyCard', () => ({
  GuardrailEfficacyCard: ({ protectionOff }: { protectionOff: boolean }) =>
    createElement('div', {
      'data-testid': 'mock-efficacy-card',
      'data-protection-off': String(protectionOff),
    }),
}));

const noop = () => {};

afterEach(() => {
  vi.unstubAllGlobals();
});

function openBrowser(pathname: string) {
  vi.stubGlobal('window', {
    location: { pathname, search: '', hash: '', origin: 'https://console.acme.example' },
    history: { pushState: noop, replaceState: noop },
    navigator: { language: 'en-US', userAgent: 'Mozilla/5.0' },
    localStorage: { getItem: () => null, setItem: noop },
    matchMedia: () => ({ matches: true, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    scrollTo: noop,
    setTimeout: () => 0,
    clearTimeout: noop,
  });
  vi.stubGlobal('document', {
    body: { nodeType: 1, appendChild: noop },
    activeElement: null,
    getElementById: () => null,
    addEventListener: noop,
    removeEventListener: noop,
  });
}

function makeInspection(
  overrides: Partial<ModelArmorTemplateInspection> = {},
): ModelArmorTemplateInspection {
  return {
    status: 'live',
    liveVerified: true,
    reason: null,
    templateId: 'default-template',
    location: 'us-central1',
    latencyMs: 24,
    checkedAt: '2027-01-02T00:00:00.000Z',
    piAndJailbreak: { enabled: true, confidenceLevel: 'MEDIUM_AND_ABOVE' },
    sdp: {
      mode: 'inline_mask',
      inspectTemplate: null,
      deidentifyTemplate: null,
      infoTypes: ['US_SSN'],
      infoTypesSource: 'observed',
    },
    raiFilters: [
      { category: 'HATE_SPEECH', threshold: 'MEDIUM_AND_ABOVE', enabled: true },
      { category: 'HARASSMENT', threshold: 'MEDIUM_AND_ABOVE', enabled: true },
      { category: 'DANGEROUS', threshold: 'MEDIUM_AND_ABOVE', enabled: true },
      { category: 'SEXUALLY_EXPLICIT', threshold: 'MEDIUM_AND_ABOVE', enabled: true },
    ],
    maliciousUris: { enabled: true, regionSupported: true },
    csam: { enabled: true },
    ...overrides,
  };
}

function makeSession(role: UserRole): Session {
  return {
    capabilities: { authMode: 'oidc_sso', modelGardenMaasOnly: true } as Session['capabilities'],
    whoAmI: {
      authenticated: true,
      authSource: 'oidc',
      email: `${role}@acme.example`,
      user: { userId: `usr-${role}`, role },
    } as unknown as Session['whoAmI'],
    health: null,
    authMethods: null,
    authMethod: 'oidc',
    localAuthEnabled: false,
    role,
    can: getRoleCapabilities(role),
    access: { role, canTestModels: true },
    userId: `usr-${role}`,
    email: `${role}@acme.example`,
    teamId: 'team-sec',
    buId: 'bu-sec',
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

interface HostNode {
  tag: string;
  props: Record<string, unknown>;
  children: Array<HostNode | string>;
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
  Boolean(a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i])));

const textOf = (nodes: ReadonlyArray<HostNode | string>): string =>
  nodes
    .map((node) => (typeof node === 'string' ? node : node.tag === 'svg' ? '' : textOf(node.children)))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

async function mount(root: ReactElement) {
  const hooks = new Map<string, HookSlot[]>();
  const contexts = new Map<unknown, unknown>();
  let tree: Array<HostNode | string> = [];
  let used = new Set<string>();
  let effects: Array<() => void> = [];
  let dirty = false;

  function callComponent(
    component: (props: unknown) => ReactNode,
    props: unknown,
    path: string,
    own: Array<() => void>,
  ) {
    const slots = hooks.get(path) ?? [];
    hooks.set(path, slots);
    used.add(path);
    let at = 0;
    const slot = (first: () => HookSlot) => (slots[at] ??= first()) && slots[at++];
    const useState = (first: unknown) => {
      const state = slot(() => ({ value: typeof first === 'function' ? first() : first }));
      state.set ??= (action) => {
        const next = typeof action === 'function' ? (action as (v: unknown) => unknown)(state.value) : action;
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

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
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

  const all = (nodes: ReadonlyArray<HostNode | string> = tree): HostNode[] =>
    nodes.flatMap((node) => (typeof node === 'string' ? [] : [node, ...all(node.children)]));

  render();
  for (let i = 0; i < 10; i += 1) {
    if (dirty) render();
    await new Promise((done) => setTimeout(done, 0));
  }

  return {
    all,
    get(id: string) {
      const found = all().find(({ props }) => props['data-testid'] === id);
      if (!found) throw new Error(`Missing testId "${id}"`);
      return found;
    },
    text: (id: string) => {
      const found = all().find(({ props }) => props['data-testid'] === id);
      if (!found) throw new Error(`Missing testId "${id}"`);
      return textOf(found.children);
    },
    classes: (id: string) => {
      const found = all().find(({ props }) => props['data-testid'] === id);
      if (!found) throw new Error(`Missing testId "${id}"`);
      return all([found])
        .map((n) => String(n.props.className ?? ''))
        .join(' ');
    },
  };
}

describe('Wave 0 WEB-01: GuardrailsPage posture and ManagedKitsCard warning', () => {
  it('never returns green when mode is undefined and only returns green for enforce_mask + liveVerified', () => {
    const initial = resolveGuardrailsPosture({
      mode: undefined,
      templateInspection: null,
      templateError: null,
    });
    expect(initial.tone).not.toBe('good');
    expect(initial.title).toBe('Checking prompt protection');
    expect(initial.title).not.toBe('Mask and block active');

    const liveWithoutMode = resolveGuardrailsPosture({
      mode: undefined,
      templateInspection: makeInspection({ status: 'live', liveVerified: true }),
    });
    expect(liveWithoutMode.tone).toBe('warn');
    expect(liveWithoutMode.title).toBe('Enforcement mode unavailable');
    expect(liveWithoutMode.title).not.toBe('Mask and block active');

    const observe = resolveGuardrailsPosture({
      mode: 'observe_only',
      templateInspection: makeInspection({ status: 'live', liveVerified: true }),
    });
    expect(observe.tone).toBe('warn');
    expect(observe.title).toBe('Monitor only');

    const off = resolveGuardrailsPosture({
      mode: 'disabled',
      templateInspection: makeInspection({ status: 'live', liveVerified: true }),
    });
    expect(off.tone).toBe('bad');
    expect(off.title).toBe('Protection off');

    const enforceUnverified = resolveGuardrailsPosture({
      mode: 'enforce_mask',
      templateInspection: makeInspection({ status: 'needs_access', liveVerified: false }),
    });
    expect(enforceUnverified.tone).toBe('warn');
    expect(enforceUnverified.title).not.toBe('Mask and block active');

    const enforceLive = resolveGuardrailsPosture({
      mode: 'enforce_mask',
      templateInspection: makeInspection({ status: 'live', liveVerified: true }),
    });
    expect(enforceLive.tone).toBe('good');
    expect(enforceLive.title).toBe('Mask and block active');
  });

  it.each([
    {
      label: 'observe_only -> amber Monitor only',
      inspection: makeInspection({ modelArmorMode: 'observe_only', liveVerified: true }),
      expectedTitle: 'Monitor only',
      expectedClass: 'bg-warn-soft',
      expectedProtectionOff: 'false',
    },
    {
      label: 'disabled -> red Protection off',
      inspection: makeInspection({ modelArmorMode: 'disabled', liveVerified: true }),
      expectedTitle: 'Protection off',
      expectedClass: 'bg-bad-soft',
      expectedProtectionOff: 'true',
    },
    {
      label: 'missing modelArmorMode -> amber Enforcement mode unavailable',
      inspection: makeInspection({ modelArmorMode: undefined, liveVerified: true }),
      expectedTitle: 'Enforcement mode unavailable',
      expectedClass: 'bg-warn-soft',
      expectedProtectionOff: 'false',
    },
    {
      label: 'enforce_mask + liveVerified -> green Mask and block active',
      inspection: makeInspection({ modelArmorMode: 'enforce_mask', liveVerified: true }),
      expectedTitle: 'Mask and block active',
      expectedClass: 'bg-good-soft',
      expectedProtectionOff: 'false',
    },
    {
      label: 'enforce_mask + unverified -> amber not active',
      inspection: makeInspection({
        modelArmorMode: 'enforce_mask',
        status: 'needs_access',
        liveVerified: false,
      }),
      expectedTitle: 'Mask and block not active',
      expectedClass: 'bg-warn-soft',
      expectedProtectionOff: 'false',
    },
  ])(
    'renders honest posture for security_auditor ($label) without calling /ops/settings',
    async ({ inspection, expectedTitle, expectedClass, expectedProtectionOff }) => {
      openBrowser('/guardrails');
      const requestedUrls: string[] = [];
      vi.stubGlobal('fetch', async (input: string) => {
        requestedUrls.push(input);
        if (input.startsWith('/api/v1/ops/model-armor/template')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            text: async () => JSON.stringify(inspection),
          };
        }
        return {
          ok: false,
          status: 404,
          headers: new Headers(),
          text: async () => JSON.stringify({ error: 'Not found' }),
        };
      });

      const page = await mount(
        createElement(
          RouterProvider,
          null,
          createElement(
            SessionContext.Provider,
            { value: makeSession('security_auditor') },
            createElement(GuardrailsPage),
          ),
        ),
      );

      expect(requestedUrls.some((u) => u.startsWith('/api/v1/ops/settings'))).toBe(false);
      expect(page.text('guardrails-protection-outlook')).toContain(expectedTitle);
      const classes = page.classes('guardrails-protection-outlook');
      expect(classes).toContain(expectedClass);
      if (expectedClass !== 'bg-good-soft') {
        expect(classes).not.toContain('bg-good-soft');
        expect(page.text('guardrails-protection-outlook')).not.toContain('Mask and block active');
      }
      expect(page.get('mock-findings-card').props['data-protection-off']).toBe(
        expectedProtectionOff,
      );
      expect(page.get('mock-efficacy-card').props['data-protection-off']).toBe(
        expectedProtectionOff,
      );
    },
  );

  it('shows neutral loading posture before template inspection resolves for security_auditor', () => {
    openBrowser('/guardrails');
    const html = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: makeSession('security_auditor') },
          createElement(GuardrailsPage),
        ),
      ),
    );
    expect(html).toContain('Checking prompt protection');
    expect(html).not.toContain('Mask and block active');
  });

  it('keeps the pre-1 January 2027 remark and mentions the 2.0.0 client release requirement in ManagedKitsCard', () => {
    openBrowser('/settings/workstations');
    const settings = { distMdmKitsEnabled: true } as OpsSettings;
    const html = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: makeSession('org_admin') },
          createElement(SettingsProvider, {
            store: {
              owner: 'usr-org_admin',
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
      ),
    );
    expect(html).toContain('data-testid="mdm-kit-settings-remark"');
    expect(html).toContain('1 January 2027');
    expect(html).toContain(
      'Per-user Windows Intune extension installation and enforced managed host-pinning require the upcoming 2.0.0 client release.',
    );
    expect(html).not.toContain('\u2014');
  });
});
