import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React, { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BudgetPolicy,
  InboxItem,
  LiveCapStatusResponse,
  LiveCapUserEntry,
  PersonalUsageTeamOption,
  PortalMeResponse,
  UserRole,
} from '@agy/shared';
import type {
  ExtendedDeveloperAllowanceDefaultsResponse,
  ExtendedUpdateDeveloperAllowanceDefaultsResponse,
  UndoDeveloperAllowanceDefaultsResponse,
} from '../api/client';
import type { RequestInboxItem, RequestInboxItemDetail } from '../api/inbox';
import type { Session } from '../session';

const mocks = vi.hoisted(() => ({
  getDeveloperAllowanceDefaults: vi.fn(),
  updateDeveloperAllowanceDefaults: vi.fn(),
  undoDeveloperAllowanceDefaults: vi.fn(),
  cancelPendingDeveloperAllowanceDefaults: vi.fn(),
  createTopUpRequest: vi.fn(),
  applyInstantTopUp: vi.fn(),
  decideTopUpRequest: vi.fn(),
  withdrawTopUpRequest: vi.fn(),
  getPortalMe: vi.fn(),
  getPaginatedUsers: vi.fn(),
  usePortalData: vi.fn(),
  pushToast: vi.fn(),
  setParams: vi.fn(),
  navigate: vi.fn(),
}));

const sessionState = vi.hoisted(() => ({
  current: null as Session | null,
}));

const routeState = vi.hoisted(() => ({
  page: 'me' as string,
  view: null as string | null,
  params: {} as Record<string, string | undefined>,
}));

vi.mock('../api/budgetLimits', () => ({
  getDeveloperAllowanceDefaults: mocks.getDeveloperAllowanceDefaults,
  updateDeveloperAllowanceDefaults: mocks.updateDeveloperAllowanceDefaults,
}));

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
  return {
    ...actual,
    undoDeveloperAllowanceDefaults: mocks.undoDeveloperAllowanceDefaults,
    cancelPendingDeveloperAllowanceDefaults: mocks.cancelPendingDeveloperAllowanceDefaults,
    getPortalMe: mocks.getPortalMe,
    getPaginatedUsers: mocks.getPaginatedUsers,
  };
});

vi.mock('../api/topups', () => ({
  createTopUpRequest: mocks.createTopUpRequest,
  applyInstantTopUp: mocks.applyInstantTopUp,
  decideTopUpRequest: mocks.decideTopUpRequest,
  withdrawTopUpRequest: mocks.withdrawTopUpRequest,
}));

vi.mock('../components/me/usePortalData', () => ({
  usePortalData: mocks.usePortalData,
}));

vi.mock('../components/ToastProvider', () => ({
  ToastProvider: ({ children }: { children: ReactNode }) => children,
  useToast: () => ({ pushToast: mocks.pushToast, dismissToast: () => {} }),
}));

vi.mock('../components/SlideOverDrawer', () => ({
  SlideOverDrawer: ({
    open,
    title,
    subtitle,
    footer,
    children,
    testId,
  }: {
    open: boolean;
    title: string;
    subtitle?: string;
    footer?: ReactNode;
    children?: ReactNode;
    testId?: string;
  }) =>
    open
      ? createElement(
          'div',
          { 'data-testid': testId ?? 'mock-drawer' },
          createElement('h2', null, title),
          subtitle ? createElement('p', null, subtitle) : null,
          children,
          footer,
        )
      : null,
}));

vi.mock('../components/ui/Dialog', () => ({
  Dialog: ({
    title,
    footer,
    children,
    testId,
  }: {
    title: string;
    footer?: ReactNode;
    children?: ReactNode;
    testId?: string;
  }) =>
    createElement(
      'div',
      { 'data-testid': testId ?? 'mock-dialog' },
      createElement('h2', null, title),
      children,
      footer,
    ),
}));

vi.mock('../router', async () => {
  const actual = await vi.importActual<typeof import('../router')>('../router');
  return {
    ...actual,
    useRoute: () => ({
      route: routeState,
      navigate: mocks.navigate,
      setParams: mocks.setParams,
    }),
  };
});

import { ApiError } from '../api/client';
import { ActiveCapsMonitorCard } from '../components/budgets/ActiveCapsMonitorCard';
import {
  DeveloperDefaultsCard,
  describeAlreadyOverWarning,
} from '../components/budgets/DeveloperDefaultsCard';
import { InboxDetailPane, isDecidedInboxDetail } from '../components/inbox/InboxDetailPane';
import { InboxList } from '../components/inbox/InboxList';
import { MyOutlook } from '../components/me/MyOutlook';
import { makeMyFormat } from '../components/me/format';
import {
  formatSharedPoolNoticeText,
  readMyLimits,
  readSharedPoolNotice,
} from '../components/me/myLimits';
import {
  isOrgBudgetExhausted,
  limitingBudget,
  myTopUpScopes,
  myTopUpTarget,
  topUpFromAddress,
} from '../components/me/topUpTargets';
import { whyNoTopUp } from '../components/topup/whyNot';
import {
  TOPUP_DURATION_END_OF_MONTH,
  TopUpDrawer,
  defaultDurationForScope,
} from '../components/TopUpDrawer';
import { EN_COPY } from '../i18n/copy.en';
import { TH_COPY } from '../i18n/copy.th';
import { DeveloperPortalPage } from '../pages/DeveloperPortalPage';
import { SessionContext } from '../session';

const originalWindow = (globalThis as { window?: unknown }).window;
const EN_FMT = makeMyFormat('en', 'Asia/Bangkok');
const TH_FMT = makeMyFormat('th', 'Asia/Bangkok');

interface EffectEntry {
  create: () => void | (() => void);
  deps: readonly unknown[] | undefined;
  cleanup: void | (() => void);
}

function depsEqual(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

/** Minimal React 19 dispatcher harness for exercising hooks and handlers in Node without jsdom. */
function mountComponent<P, R>(fn: (props: P) => R, initialProps: P) {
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
        return `r3-ui-${cursor++}`;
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
    flush: () => settle(),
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
      if ('footer' in props) walk(props.footer);
      if ('action' in props) walk(props.action);
      if ('actions' in props) walk(props.actions);
    }
  };
  walk(node);
  return out;
}

function byTestId(node: unknown, testId: string): ReactElement<Record<string, unknown>> {
  const found = findElements(node, (el) => el.props['data-testid'] === testId || el.props.testId === testId);
  if (found.length === 0) throw new Error(`Element with data-testid="${testId}" not found`);
  return found[0];
}

function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (React.isValidElement(node)) {
    const props = (node as ReactElement<Record<string, unknown>>).props ?? {};
    return `${textOf(props.title ?? '')}${textOf(props.children)}${textOf(props.footer ?? '')}`;
  }
  return '';
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

function makePolicy(overrides: Partial<BudgetPolicy> = {}): BudgetPolicy {
  return {
    policyId: 'pol-1',
    scopeType: 'user',
    scopeId: 'u-pete',
    monthlyUsdLimit: 0,
    monthlyUncapped: true,
    dailyUsdLimit: 25,
    alertPct1: 70,
    alertPct2: 85,
    downgradePct: 90,
    hardStopPct: 100,
    enforcementMode: 'enforce',
    downgradeMap: {},
    tempTopupUsd: 0,
    tempTopupExpiresAt: null,
    activeTopupGrants: [],
    resetTimezone: 'Asia/Bangkok',
    updatedBy: null,
    updatedAt: '2027-01-01T00:00:00Z',
    ...overrides,
  };
}

function makePortalMe(overrides: Partial<PortalMeResponse> = {}): PortalMeResponse {
  return {
    user: {
      userId: 'u-pete',
      email: 'pete@acme.example',
      displayName: 'Pete Somchai',
      role: 'developer',
      orgId: 'org-1',
      buId: 'bu-eng',
      teamId: 'tm-core',
      idpProvider: 'standalone_local',
      lastIdpSyncAt: '2027-01-01T00:00:00Z',
      idpSubject: 'sub-pete',
      userStatus: 'active',
      activeKeyCount: 0,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2027-01-01T00:00:00Z',
      policy: makePolicy(),
      monthlySpendUsd: 12,
      monthlySpendMicroUsd: 12_000_000,
      inflightUsd: 0,
      baseLimitUsd: 0,
      activeTopupUsd: 0,
      effectiveLimitUsd: 0,
      monthlyUncapped: true,
      topupExpiresAt: null,
      dailySpendUsd: 0,
      dailyLimitUsd: 25,
      utilizationPct: 0,
      dailyUtilizationPct: 0,
      status: 'healthy',
      effectiveStatus: 'healthy',
      requestCount: 4,
      downgradedCount: 0,
      blockedCount: 0,
    },
    team: {
      teamId: 'tm-core',
      name: 'Payments Core',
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
      orgId: 'org-1',
      name: 'Acme',
      monthlySpendUsd: 0,
      effectiveLimitUsd: 0,
      utilizationPct: 0,
      status: 'healthy',
      redacted: true,
    },
    keys: [],
    recentTopups: [],
    ...overrides,
  };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    role: 'developer',
    userId: 'u-pete',
    email: 'pete@acme.example',
    buId: 'bu-eng',
    teamId: 'tm-core',
    tree: null,
    capabilities: {
      orgTimeZone: 'Asia/Bangkok',
      billingCycleStartDay: 1,
      zeroExposureBrokerEnabled: true,
    },
    can: {
      canIssueEmergencyTopUp: false,
      canApproveTopUps: false,
    },
    refresh: vi.fn(),
    ...overrides,
  } as unknown as Session;
}

function makeDefaults(
  overrides: Partial<ExtendedDeveloperAllowanceDefaultsResponse> = {},
): ExtendedDeveloperAllowanceDefaultsResponse {
  return {
    orgId: 'org-1',
    orgName: 'Acme',
    dailyUsdLimit: 25,
    monthlyUsdLimit: 0,
    monthlyUncapped: true,
    totalActiveUsers: 1008,
    inheritingCompanyCount: 1000,
    inheritingScopeOverrideCount: 4,
    customOverrideCount: 4,
    scopeOverrides: [],
    pendingDefault: null,
    ...overrides,
  };
}

function makeLiveCapUser(overrides: Partial<LiveCapUserEntry> = {}): LiveCapUserEntry {
  return {
    userId: 'u-dev-1',
    email: 'dev1@acme.example',
    displayName: 'Dev One',
    role: 'developer',
    buId: 'bu-eng',
    buName: 'Engineering',
    teamId: 'tm-core',
    teamName: 'Payments Core',
    status: 'blocked',
    effectiveStatus: 'blocked',
    limitingScope: 'user_daily',
    dailySpendUsd: 25,
    dailyInflightUsd: 0,
    dailyLimitUsd: 25,
    dailyUtilizationPct: 100,
    monthlySpendUsd: 80,
    monthlyLimitUsd: 0,
    monthlyUncapped: true,
    monthlyUtilizationPct: 0,
    activeTopupUsd: 0,
    topupExpiresAt: null,
    lastBlockAt: '2027-01-01T04:00:00Z',
    lastBlockErrorCode: 'BUDGET_EXCEEDED',
    lastBlockScope: 'user_daily',
    lastBlockCategory: 'budget',
    lastBlockReason: 'Daily cap reached',
    pendingRequestId: null,
    pendingRequestedUsd: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  routeState.page = 'me';
  routeState.view = null;
  routeState.params = {};
  sessionState.current = makeSession();
  mocks.createTopUpRequest.mockResolvedValue({ requestId: 'req-1' });
  mocks.applyInstantTopUp.mockResolvedValue({ topup: { requestId: 'req-emg' } });
  mocks.getPortalMe.mockResolvedValue(makePortalMe());
  mocks.getPaginatedUsers.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20, totalPages: 1 });
  mocks.getDeveloperAllowanceDefaults.mockResolvedValue(makeDefaults());
  mocks.updateDeveloperAllowanceDefaults.mockResolvedValue({
    ...makeDefaults({ dailyUsdLimit: 15 }),
    dryRun: true,
    affectedCount: 1000,
    preservedCustomCount: 4,
    preservedLowerOverrideCount: 4,
  });
  mocks.undoDeveloperAllowanceDefaults.mockResolvedValue({
    restoredCount: 12,
    skippedChangedCount: 2,
    summary: makeDefaults({ dailyUsdLimit: 25 }),
  } satisfies UndoDeveloperAllowanceDefaultsResponse);
  mocks.cancelPendingDeveloperAllowanceDefaults.mockResolvedValue({
    canceled: true,
    pendingDefault: null,
  });
  (globalThis as { window?: unknown }).window = {
    location: { pathname: '/me', search: '', hash: '', origin: 'https://console.acme.example' },
    history: { replaceState() {}, pushState() {} },
    navigator: { language: 'en-US' },
    localStorage: { getItem: () => null, setItem() {} },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    scrollTo() {},
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => clearTimeout(...args),
  };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

describe('Release 3 EN & TH copy, hygiene, and Copilot docs (C12 & S2)', () => {
  it('provides clean plain-language EN and TH strings with no em-dashes, exclamation marks, or jargon', () => {
    const portalKeys = [
      'adminsToldBadge',
      'outlookStoppedOrgTitle',
      'outlookStoppedOrgDetail',
      'outlookStoppedTeamTitle',
      'outlookStoppedBuTitle',
      'outlookStoppedPoolDetail',
      'sharedPoolDowngradedWithModel',
      'sharedPoolDowngradedGeneric',
      'sharedPoolBlocked',
      'sharedPoolTeamBlocked',
      'sharedPoolOrgBlocked',
    ] as const;
    const topUpKeys = [
      'whichTeam',
      'midnightHint',
      'errApprovalLimit',
      'joinedTitle',
      'joinedDetailOne',
      'joinedDetail',
      'blockTeamManagerPool',
      'blockTeamManagerSelf',
    ] as const;

    const banned = /[—!]|Plane\s+[ABC]|Redis|DPoP|OTLP|\bMTD\b|\bEOM\b|\bP95\b|agy:/;
    for (const key of portalKeys) {
      expect(EN_COPY.portal[key].length).toBeGreaterThan(0);
      expect(TH_COPY.portal[key].length).toBeGreaterThan(0);
      expect(EN_COPY.portal[key]).not.toMatch(banned);
      expect(TH_COPY.portal[key]).not.toMatch(banned);
    }
    for (const key of topUpKeys) {
      expect(EN_COPY.topUp[key].length).toBeGreaterThan(0);
      expect(TH_COPY.topUp[key].length).toBeGreaterThan(0);
      expect(EN_COPY.topUp[key]).not.toMatch(banned);
      expect(TH_COPY.topUp[key]).not.toMatch(banned);
    }

    expect(EN_COPY.portal.sharedPoolOrgBlocked).toBe(
      "Your company's shared budget is used up. Your admins have been told.",
    );
    expect(EN_COPY.portal.adminsToldBadge).toBe('Your admins have been told');
    expect(EN_COPY.topUp.midnightHint).toContain('midnight');
    expect(EN_COPY.topUp.midnightHint).toContain('18:00');
    expect(TH_COPY.topUp.midnightHint).toContain('18:00');
    expect(EN_COPY.topUp.joinedDetail).toBe('Added your name to the open request ({n} people asked).');
  });

  it('documents the once-per-chat downgrade note and unchecked images/tool descriptions in docs/github-copilot.md', () => {
    const doc = readFileSync(resolve(import.meta.dirname, '../../../../docs/github-copilot.md'), 'utf8');
    expect(doc).toContain('90%');
    expect(doc).toContain('Your budget is nearly used up, so <model> answers.');
    expect(doc).toContain('Images and tool descriptions are not checked by the content check.');
  });

  it('keeps edited Release 3 files free of banned text sizes, uppercase, and internal identifiers', () => {
    const files = [
      '../components/me/topUpTargets.ts',
      '../components/me/myLimits.ts',
      '../components/me/MyOutlook.tsx',
      '../pages/DeveloperPortalPage.tsx',
      '../components/TopUpDrawer.tsx',
      '../components/topup/whyNot.ts',
      '../components/budgets/DeveloperDefaultsCard.tsx',
      '../components/inbox/InboxList.tsx',
      '../components/inbox/InboxDetailPane.tsx',
      '../components/home/ApproveDialog.tsx',
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(import.meta.dirname, rel), 'utf8');
      expect(src, rel).not.toMatch(/\btext-(?:xs|sm|base|lg|xl|[2-9]xl|\[\d+(?:\.\d+)?(?:px|rem|em)\])\b/);
      expect(src, rel).not.toMatch(/\buppercase\b/);
    }
  });
});

describe('Release 3 B1: Company budget exhausted', () => {
  it('detects org exhaustion, excludes bu from myTopUpScopes, and returns org from limitingBudget', () => {
    const orgBlockedMe = makePortalMe({
      sharedPoolNotice: { scope: 'org', state: 'blocked' },
      org: {
        orgId: 'org-1',
        name: 'Acme',
        monthlySpendUsd: 0,
        effectiveLimitUsd: 0,
        utilizationPct: 0,
        status: 'blocked',
        redacted: true,
      },
    });
    expect(isOrgBudgetExhausted(orgBlockedMe)).toBe(true);
    expect(myTopUpScopes(orgBlockedMe).map((s) => s.scopeType)).toEqual(['user']);
    expect(limitingBudget(orgBlockedMe)).toBe('org');

    const orgDowngradedMe = makePortalMe({
      sharedPoolNotice: { scope: 'org', state: 'downgraded' },
    });
    expect(isOrgBudgetExhausted(orgDowngradedMe)).toBe(false);
    expect(myTopUpScopes(orgDowngradedMe).map((s) => s.scopeType)).toEqual(['user']);
    expect(limitingBudget(orgDowngradedMe)).toBe('org');

    expect(formatSharedPoolNoticeText({ scope: 'org', state: 'blocked' }, EN_COPY.portal)).toBe(
      "Your company's shared budget is used up. Your admins have been told.",
    );
    expect(formatSharedPoolNoticeText({ scope: 'org', state: 'blocked' }, TH_COPY.portal)).toBe(
      TH_COPY.portal.sharedPoolOrgBlocked,
    );
  });

  it('replaces the hero left-today headline when org, team, or BU pool blocks the user', () => {
    const orgMe = makePortalMe({ sharedPoolNotice: { scope: 'org', state: 'blocked' } });
    const orgHtml = stripTags(
      renderToStaticMarkup(
        createElement(MyOutlook, {
          me: orgMe,
          limits: readMyLimits(orgMe),
          sharedPoolNotice: readSharedPoolNotice(orgMe),
          reset: { dateLabel: 'Feb 1', timeZone: 'Asia/Bangkok' },
          copy: EN_COPY,
          format: EN_FMT,
        }),
      ),
    );
    expect(orgHtml).toContain('Stopped: company budget used up');
    expect(orgHtml).not.toContain('$25 left today');
    expect(orgHtml).toContain("Your company's shared budget is used up. Your admins have been told.");

    const orgHtmlTh = stripTags(
      renderToStaticMarkup(
        createElement(MyOutlook, {
          me: orgMe,
          limits: readMyLimits(orgMe),
          sharedPoolNotice: readSharedPoolNotice(orgMe),
          reset: { dateLabel: '1 ก.พ.', timeZone: 'Asia/Bangkok' },
          copy: TH_COPY,
          format: TH_FMT,
        }),
      ),
    );
    expect(orgHtmlTh).toContain(TH_COPY.portal.outlookStoppedOrgTitle);
    expect(orgHtmlTh).toContain(TH_COPY.portal.sharedPoolOrgBlocked);

    const buMe = makePortalMe({ sharedPoolNotice: { scope: 'bu', state: 'blocked' } });
    const buHtml = stripTags(
      renderToStaticMarkup(
        createElement(MyOutlook, {
          me: buMe,
          limits: readMyLimits(buMe),
          reset: { dateLabel: 'Feb 1', timeZone: 'Asia/Bangkok' },
          copy: EN_COPY,
          format: EN_FMT,
        }),
      ),
    );
    expect(buHtml).toContain('Stopped: business unit budget used up');
    expect(buHtml).not.toContain('$25 left today');
  });

  it('replaces the request button with a calm badge on DeveloperPortalPage for non-org-admins', () => {
    const orgMe = makePortalMe({ sharedPoolNotice: { scope: 'org', state: 'blocked' } });
    mocks.usePortalData.mockReturnValue({
      isAdmin: false,
      isUnitAdmin: false,
      needsEnrollment: false,
      portalMe: orgMe,
      people: [],
      teams: [],
      usage: null,
      usageError: null,
      retryUsage: vi.fn(),
      loading: false,
      error: null,
      load: vi.fn(),
      selectPerson: vi.fn(),
    });

    sessionState.current = makeSession({ role: 'developer' });
    const devMounted = mountComponent(DeveloperPortalPage, {});
    const badge = byTestId(devMounted.result(), 'portal-org-exhausted-badge');
    expect(textOf(badge)).toContain('Your admins have been told');
    expect(
      findElements(devMounted.result(), (el) => el.props['data-testid'] === 'portal-request-topup-btn'),
    ).toHaveLength(0);
    devMounted.unmount();

    sessionState.current = makeSession({ role: 'org_admin' });
    const adminMounted = mountComponent(DeveloperPortalPage, {});
    expect(
      findElements(adminMounted.result(), (el) => el.props['data-testid'] === 'portal-request-topup-btn'),
    ).toHaveLength(1);
    adminMounted.unmount();
  });
});

describe('Release 3 B2: Project and secondary team targeting', () => {
  const coreTeam: PersonalUsageTeamOption = {
    teamId: 'tm-core',
    teamName: 'Payments Core',
    buId: 'bu-eng',
    buName: 'Engineering',
    isPrimary: true,
    monthlyLimitUsd: 5000,
    monthlySpentUsd: 1350,
    utilizationPct: 27,
    redacted: true,
  };
  const rewriteTeam: PersonalUsageTeamOption = {
    teamId: 'tm-rewrite',
    teamName: 'Payments Rewrite',
    buId: 'bu-eng',
    buName: 'Engineering',
    isPrimary: false,
    monthlyLimitUsd: 500,
    monthlySpentUsd: 500,
    utilizationPct: 100,
    redacted: true,
  };

  it('includes a constrained or URL-selected project team while keeping dollar totals redacted', () => {
    const me = makePortalMe({
      selectedTeamId: 'tm-rewrite',
      selectedTeamName: 'Payments Rewrite',
      availableTeams: [coreTeam, rewriteTeam],
    });
    const notice = readSharedPoolNotice(me);
    expect(notice?.scope).toBe('team');
    expect(notice?.state).toBe('blocked');
    expect(notice?.teamId).toBe('tm-rewrite');
    expect(notice?.scopeName).toBe('Payments Rewrite');

    const scopes = myTopUpScopes(me);
    expect(scopes.map((s) => `${s.scopeType}:${s.scopeId}`)).toEqual(['user:u-pete', 'team:tm-rewrite']);
    expect(scopes[1].monthlySpendUsd).toBeUndefined();
    expect(scopes[1].effectiveLimitUsd).toBeUndefined();
    expect(limitingBudget(me)).toBe('team');

    const target = myTopUpTarget(me, 'team', { scopeId: 'tm-rewrite' });
    expect(target.scopeType).toBe('team');
    expect(target.scopeId).toBe('tm-rewrite');
    expect(target.scopeName).toBe('Payments Rewrite');

    const html = stripTags(
      renderToStaticMarkup(
        createElement(MyOutlook, {
          me,
          limits: readMyLimits(me),
          reset: { dateLabel: 'Feb 1', timeZone: 'Asia/Bangkok' },
          copy: EN_COPY,
          format: EN_FMT,
        }),
      ),
    );
    expect(html).toContain('Stopped: Payments Rewrite budget used up');
    expect(html).not.toContain('$25 left today');

    // Merges compact `me.teams` status entries (name + status) into redacted `availableTeams`.
    const redactedRewrite: PersonalUsageTeamOption = {
      teamId: 'tm-rewrite',
      teamName: 'Payments Rewrite',
      isPrimary: false,
      redacted: true,
    };
    const compactStatusMe = makePortalMe({
      selectedTeamId: 'tm-rewrite',
      availableTeams: [coreTeam, redactedRewrite],
      sharedPoolNotice: {
        scope: 'team',
        state: 'blocked',
        teamId: 'tm-rewrite',
        teamName: 'Payments Rewrite',
      } as PortalMeResponse['sharedPoolNotice'],
    }) as PortalMeResponse & {
      teams?: Array<{ teamId: string; name: string; status: 'healthy' | 'blocked'; isPrimary: boolean }>;
    };
    compactStatusMe.teams = [
      { teamId: 'tm-core', name: 'Payments Core', status: 'healthy', isPrimary: true },
      { teamId: 'tm-rewrite', name: 'Payments Rewrite', status: 'blocked', isPrimary: false },
    ];
    const mergedScopes = myTopUpScopes(compactStatusMe);
    expect(mergedScopes.map((s) => `${s.scopeType}:${s.scopeId}:${s.status}`)).toContain(
      'team:tm-rewrite:blocked',
    );
    expect(mergedScopes[1].monthlySpendUsd).toBeUndefined();
  });

  it('parses scopeType and scopeId from topUpFromAddress and allows switching multiple teams in TopUpDrawer', () => {
    expect(
      topUpFromAddress({ action: 'topup', scopeType: 'team', scopeId: 'tm-rewrite' }, ''),
    ).toEqual({ kind: 'team', scopeId: 'tm-rewrite', fromHash: false });
    expect(topUpFromAddress({ action: 'topup', scope: 'org' }, '')).toEqual({
      kind: 'org',
      scopeId: undefined,
      fromHash: false,
    });

    const mounted = mountComponent(TopUpDrawer, {
      target: {
        mode: 'request',
        scopeType: 'team',
        scopeId: 'tm-rewrite',
        scopeName: 'Payments Rewrite',
        requesterUserId: 'u-pete',
        availableScopes: [
          { scopeType: 'user', scopeId: 'u-pete', scopeName: 'Pete', dailySpendUsd: 0, dailyLimitUsd: 25 },
          { scopeType: 'team', scopeId: 'tm-core', scopeName: 'Payments Core' },
          { scopeType: 'team', scopeId: 'tm-rewrite', scopeName: 'Payments Rewrite' },
        ],
      },
      userRole: 'developer',
      currentUserId: 'u-pete',
      onClose: () => {},
      onCompleted: () => {},
    });
    const teamSelect = byTestId(mounted.result(), 'topup-team-select');
    expect(teamSelect.props.value).toBe('tm-rewrite');
    (teamSelect.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'tm-core' },
    });
    mounted.flush();
    expect(byTestId(mounted.result(), 'topup-team-select').props.value).toBe('tm-core');
    mounted.unmount();
  });
});

describe('Release 3 B5: Team manager Boost today and approval limit errors', () => {
  it('shows Boost today only for same-team non-admin members, never self or higher admins', () => {
    const snapshot: LiveCapStatusResponse = {
      updatedAt: '2027-01-01T05:00:00Z',
      counts: {
        blockedUsers: 5,
        downgradedUsers: 0,
        nearCapUsers: 0,
        constrainedPools: 0,
        pendingRequests: 0,
        totalActiveUsers: 10,
      },
      pools: [],
      users: [
        makeLiveCapUser({ userId: 'u-member', displayName: 'Member One', role: 'developer', teamId: 'tm-core' }),
        makeLiveCapUser({ userId: 'u-mgr', displayName: 'Manager Self', role: 'team_manager', teamId: 'tm-core' }),
        makeLiveCapUser({ userId: 'u-bu', displayName: 'Unit Admin', role: 'bu_admin', teamId: 'tm-core' }),
        makeLiveCapUser({ userId: 'u-org', displayName: 'Org Admin', role: 'org_admin', teamId: 'tm-core' }),
        makeLiveCapUser({ userId: 'u-other', displayName: 'Other Team', role: 'developer', teamId: 'tm-other' }),
      ],
    };

    const mounted = mountComponent(ActiveCapsMonitorCard, {
      initialData: snapshot,
      scopeType: 'team',
      scopeId: 'tm-core',
      canEditMemberCaps: true,
      canManageOrgAndBus: false,
      canManageTeamInBu: () => false,
      canIssueEmergencyTopUp: true,
      isOrgAdmin: false,
      isBuAdmin: false,
      isTeamManager: true,
      currentUserId: 'u-mgr',
      currentTeamId: 'tm-core',
      onBoostUser: () => {},
      onEditUserCap: () => {},
      onBoostPool: () => {},
      onEditPoolCap: () => {},
      onReviewRequests: () => {},
    });

    expect(textOf(byTestId(mounted.result(), 'active-cap-boost-user-u-member'))).toContain('Boost today');
    expect(textOf(byTestId(mounted.result(), 'active-cap-boost-user-u-mgr'))).toContain('Request boost');
    expect(
      findElements(mounted.result(), (el) => el.props['data-testid'] === 'active-cap-boost-user-u-bu'),
    ).toHaveLength(0);
    expect(
      findElements(mounted.result(), (el) => el.props['data-testid'] === 'active-cap-boost-user-u-org'),
    ).toHaveLength(0);
    expect(
      findElements(mounted.result(), (el) => el.props['data-testid'] === 'active-cap-boost-user-u-other'),
    ).toHaveLength(0);
    mounted.unmount();

    const actor = { role: 'team_manager' as UserRole, userId: 'u-mgr', buId: 'bu-eng' };
    expect(
      whyNoTopUp({ mode: 'emergency', scopeType: 'user', scopeId: 'u-member', scopeName: 'Member', targetUserRole: 'developer' }, actor, EN_COPY.topUp),
    ).toBeNull();
    expect(
      whyNoTopUp({ mode: 'emergency', scopeType: 'user', scopeId: 'u-mgr', scopeName: 'Self', targetUserRole: 'team_manager' }, actor, EN_COPY.topUp),
    ).toBe(EN_COPY.topUp.blockTeamManagerSelf);
    expect(
      whyNoTopUp({ mode: 'emergency', scopeType: 'user', scopeId: 'u-bu', scopeName: 'BU', targetUserRole: 'bu_admin' }, actor, EN_COPY.topUp),
    ).toBe(EN_COPY.topUp.blockTeamManagerSelf);
    expect(
      whyNoTopUp({ mode: 'emergency', scopeType: 'team', scopeId: 'tm-core', scopeName: 'Core' }, actor, EN_COPY.topUp),
    ).toBe(EN_COPY.topUp.blockTeamManagerPool);
  });

  it('surfaces APPROVAL_LIMIT_EXCEEDED with a plain message in TopUpDrawer', async () => {
    mocks.applyInstantTopUp.mockRejectedValue(
      new ApiError('APPROVAL_LIMIT_EXCEEDED', 403, 'APPROVAL_LIMIT_EXCEEDED'),
    );
    const mounted = mountComponent(TopUpDrawer, {
      target: {
        mode: 'emergency',
        scopeType: 'user',
        scopeId: 'u-member',
        scopeName: 'Member One',
        targetUserRole: 'developer',
        dailySpendUsd: 25,
        dailyLimitUsd: 25,
      },
      userRole: 'team_manager',
      currentUserId: 'u-mgr',
      currentBuId: 'bu-eng',
      onClose: () => {},
      onCompleted: () => {},
    });
    const form = findElements(mounted.result(), (el) => el.type === 'form')[0];
    await (form.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault() {} });
    await Promise.resolve();
    mounted.flush();
    expect(textOf(byTestId(mounted.result(), 'topup-drawer-error'))).toBe(EN_COPY.topUp.errApprovalLimit);
    mounted.unmount();
  });
});

describe('Release 3 B7: Joined request count and decided Inbox links', () => {
  it('renders requester count pill in InboxList when requesterCount > 1', () => {
    const items: RequestInboxItem[] = [
      {
        id: 'request:req-team',
        kind: 'request',
        title: 'Payments Rewrite requested $500',
        detail: 'Team pool used up',
        urgent: true,
        scopeType: 'team',
        scopeId: 'tm-rewrite',
        scopeName: 'Payments Rewrite',
        amountUsd: 500,
        openedAt: '2027-01-01T04:00:00Z',
        count: 5,
        actions: ['approve', 'decline', 'open'],
        note: null,
        openPath: '/budgets',
        openLabel: 'Open budgets',
        requesterCount: 5,
      },
      {
        id: 'request:req-one',
        kind: 'request',
        title: 'Solo request',
        detail: 'Daily cap reached',
        urgent: false,
        scopeType: 'user',
        scopeId: 'u-1',
        scopeName: 'Solo User',
        amountUsd: 25,
        openedAt: '2027-01-01T04:10:00Z',
        count: 1,
        actions: ['approve', 'open'],
        note: null,
        openPath: '/budgets/users',
        openLabel: 'Open person',
        requesterCount: 1,
      },
    ];

    const html = renderToStaticMarkup(
      createElement(InboxList, {
        items: items as InboxItem[],
        selectedId: null,
        onSelect: () => {},
        searchQuery: '',
        onSearchChange: () => {},
        page: 1,
        totalPages: 1,
        total: 2,
        onPageChange: () => {},
      }),
    );
    expect(html).toContain('5 people asked');
    expect(html).not.toContain('5 events');
    expect(html).not.toContain('1 people asked');
  });

  it('renders calm decided-status card for minimal approved and declined Inbox responses without action buttons', () => {
    const approvedMinimal = {
      id: 'request:req-99',
      kind: 'request',
      decided: true,
      status: 'approved',
      approverName: 'Ana Reyes',
      approverEmail: 'ana@acme.example',
      decidedAt: '2027-01-01T15:04:00Z',
      decisionNote: 'Approved for release weekend.',
      approvedUsd: 300,
      requestedUsd: 500,
      scopeType: 'team',
      scopeId: 'tm-rewrite',
      scopeName: 'Payments Rewrite',
      requesterCount: 4,
    } as unknown as RequestInboxItemDetail;

    expect(isDecidedInboxDetail(approvedMinimal)).toBe(true);
    const approvedMounted = mountComponent(InboxDetailPane, {
      detail: approvedMinimal,
      loading: false,
      error: null,
      onRetry: () => {},
      onCompleted: () => {},
    });
    const approvedCard = byTestId(approvedMounted.result(), 'inbox-request-decided');
    const approvedText = textOf(approvedCard);
    expect(approvedText).toContain('Approved by Ana Reyes at ');
    expect(approvedText).toContain('Approved for release weekend.');
    expect(approvedText).toContain('Approved $300 (requested $500).');
    expect(textOf(byTestId(approvedMounted.result(), 'inbox-requester-count'))).toBe('4 people asked');
    expect(
      findElements(approvedMounted.result(), (el) => el.props['data-testid'] === 'inbox-approve-btn'),
    ).toHaveLength(0);
    approvedMounted.unmount();

    const declinedMinimal = {
      id: 'request:req-100',
      kind: 'request',
      decided: true,
      status: 'rejected',
      approverName: null,
      approverEmail: 'lead@acme.example',
      decidedAt: '2027-01-01T16:20:00Z',
      decisionNote: 'Wait until next billing cycle.',
      requestedUsd: 250,
      scopeName: 'Core Team',
    } as unknown as RequestInboxItemDetail;

    const declinedMounted = mountComponent(InboxDetailPane, {
      detail: declinedMinimal,
      loading: false,
      error: null,
      onRetry: () => {},
      onCompleted: () => {},
    });
    const declinedText = textOf(byTestId(declinedMounted.result(), 'inbox-request-decided'));
    expect(declinedText).toContain('Declined by lead@acme.example at ');
    expect(declinedText).toContain('Wait until next billing cycle.');
    declinedMounted.unmount();
  });
});

describe('Release 3 M7 & B8: TopUpDrawer 1-day default, midnight hint, and joined submit toast', () => {
  it('defaults user to 1 day, shared pools to end of month, and shows midnight hint in EN and TH', () => {
    expect(defaultDurationForScope('user')).toBe('1');
    expect(defaultDurationForScope('team')).toBe(TOPUP_DURATION_END_OF_MONTH);
    expect(defaultDurationForScope('bu')).toBe(TOPUP_DURATION_END_OF_MONTH);
    expect(defaultDurationForScope('org')).toBe(TOPUP_DURATION_END_OF_MONTH);

    sessionState.current = makeSession({
      capabilities: { orgTimeZone: 'Asia/Bangkok', billingCycleStartDay: 1 } as Session['capabilities'],
    });
    const enMounted = mountComponent(TopUpDrawer, {
      target: {
        mode: 'request',
        scopeType: 'user',
        scopeId: 'u-pete',
        scopeName: 'Pete',
        dailySpendUsd: 25,
        dailyLimitUsd: 25,
      },
      userRole: 'developer',
      currentUserId: 'u-pete',
      locale: 'en',
      onClose: () => {},
      onCompleted: () => {},
    });
    expect(byTestId(enMounted.result(), 'topup-duration-select').props.value).toBe('1');
    expect(textOf(byTestId(enMounted.result(), 'topup-midnight-hint'))).toBe(
      'Ends at midnight (Asia/Bangkok). If approved after 18:00, it covers tomorrow too.',
    );
    enMounted.unmount();

    const thMounted = mountComponent(TopUpDrawer, {
      target: {
        mode: 'request',
        scopeType: 'user',
        scopeId: 'u-pete',
        scopeName: 'Pete',
        dailySpendUsd: 25,
        dailyLimitUsd: 25,
      },
      userRole: 'developer',
      currentUserId: 'u-pete',
      locale: 'th',
      onClose: () => {},
      onCompleted: () => {},
    });
    expect(textOf(byTestId(thMounted.result(), 'topup-midnight-hint'))).toBe(
      'สิ้นสุดเวลาเที่ยงคืน (Asia/Bangkok) หากได้รับอนุมัติหลัง 18:00 น. จะครอบคลุมวันพรุ่งนี้ด้วย',
    );
    thMounted.unmount();
  });

  it('shows joined confirmation toast in EN and TH when submit joins an open request', async () => {
    mocks.createTopUpRequest.mockResolvedValue({
      requestId: 'req-open',
      joined: true,
      requesterCount: 4,
      message: 'Added your name to the open request.',
    });

    const mountedEn = mountComponent(TopUpDrawer, {
      target: {
        mode: 'request',
        scopeType: 'team',
        scopeId: 'tm-rewrite',
        scopeName: 'Payments Rewrite',
        requesterUserId: 'u-pete',
        availableScopes: [
          { scopeType: 'user', scopeId: 'u-pete', scopeName: 'Pete', dailySpendUsd: 0, dailyLimitUsd: 25 },
          { scopeType: 'team', scopeId: 'tm-rewrite', scopeName: 'Payments Rewrite' },
        ],
      },
      userRole: 'developer',
      currentUserId: 'u-pete',
      locale: 'en',
      onClose: vi.fn(),
      onCompleted: vi.fn(),
    });
    (byTestId(mountedEn.result(), 'topup-reason-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Need team budget to finish migration' },
    });
    mountedEn.flush();
    const formEn = findElements(mountedEn.result(), (el) => el.type === 'form')[0];
    await (formEn.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault() {} });
    await Promise.resolve();
    expect(mocks.pushToast).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: 'success',
        title: EN_COPY.topUp.joinedTitle,
        description: 'Added your name to the open request (4 people asked).',
      }),
    );
    mountedEn.unmount();

    mocks.pushToast.mockClear();
    const mountedTh = mountComponent(TopUpDrawer, {
      target: {
        mode: 'request',
        scopeType: 'team',
        scopeId: 'tm-rewrite',
        scopeName: 'Payments Rewrite',
        requesterUserId: 'u-pete',
        availableScopes: [
          { scopeType: 'user', scopeId: 'u-pete', scopeName: 'Pete', dailySpendUsd: 0, dailyLimitUsd: 25 },
          { scopeType: 'team', scopeId: 'tm-rewrite', scopeName: 'Payments Rewrite' },
        ],
      },
      userRole: 'developer',
      currentUserId: 'u-pete',
      locale: 'th',
      onClose: vi.fn(),
      onCompleted: vi.fn(),
    });
    (byTestId(mountedTh.result(), 'topup-reason-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'ต้องใช้งบทีมสำหรับงานย้ายระบบ' },
    });
    mountedTh.flush();
    const formTh = findElements(mountedTh.result(), (el) => el.type === 'form')[0];
    await (formTh.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault() {} });
    await Promise.resolve();
    expect(mocks.pushToast).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: 'success',
        title: TH_COPY.topUp.joinedTitle,
        description: 'เพิ่มชื่อของคุณในคำขอที่เปิดอยู่แล้ว (มีผู้ขอทั้งหมด 4 คน)',
      }),
    );
    mountedTh.unmount();
  });
});

describe('Release 3 B9: DeveloperDefaultsCard preview warning, Start tomorrow, pending banner, and Undo', () => {
  it('formats singular and plural already-over warnings accurately', () => {
    expect(describeAlreadyOverWarning(1, 15)).toBe(
      '1 person has already used more than $15 today and would stop at once.',
    );
    expect(describeAlreadyOverWarning(69, 15)).toBe(
      '69 people have already used more than $15 today and would stop at once.',
    );
  });

  it('shows already-over warning in preview, schedules Start tomorrow, cancels pending, and supports Undo', async () => {
    vi.useFakeTimers();
    const previewRes: ExtendedUpdateDeveloperAllowanceDefaultsResponse = {
      ...makeDefaults({ dailyUsdLimit: 15 }),
      dryRun: true,
      affectedCount: 1000,
      preservedCustomCount: 4,
      preservedLowerOverrideCount: 4,
      alreadyOverNewLimitCount: 69,
      sampleAlreadyOverUsers: [
        { userId: 'u-1', email: 'a@acme.example', displayName: 'Alice', todaySpendUsd: 21 },
      ],
    };
    const scheduledRes: ExtendedUpdateDeveloperAllowanceDefaultsResponse = {
      ...makeDefaults({ dailyUsdLimit: 25 }),
      dryRun: false,
      affectedCount: 1000,
      preservedCustomCount: 4,
      preservedLowerOverrideCount: 4,
      scheduledForDate: '2027-01-02',
      pendingDefault: {
        dailyUsdLimit: 15,
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
        resetCustomOverrides: false,
        effectiveDate: '2027-01-02',
        updatedBy: 'admin@acme.example',
        setAt: '2027-01-01T05:00:00Z',
      },
    };
    const immediateRes: ExtendedUpdateDeveloperAllowanceDefaultsResponse = {
      ...makeDefaults({ dailyUsdLimit: 15 }),
      dryRun: false,
      affectedCount: 1000,
      preservedCustomCount: 4,
      preservedLowerOverrideCount: 4,
      undoToken: 'undo-tok-123',
      pendingDefault: null,
    };

    mocks.updateDeveloperAllowanceDefaults.mockImplementation(
      async (input: { dryRun?: boolean; effectiveMode?: string }) => {
        if (input.dryRun) return previewRes;
        if (input.effectiveMode === 'tomorrow') return scheduledRes;
        return immediateRes;
      },
    );

    const onUpdated = vi.fn();
    const mounted = mountComponent(DeveloperDefaultsCard, {
      canEdit: true,
      initialData: makeDefaults(),
      onUpdated,
    });

    (byTestId(mounted.result(), 'btn-edit-developer-defaults').props.onClick as () => void)();
    mounted.flush();
    (byTestId(mounted.result(), 'dev-default-daily-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '15' },
    });
    mounted.flush();

    await vi.advanceTimersByTimeAsync(200);
    await Promise.resolve();
    mounted.flush();

    const warningText = textOf(byTestId(mounted.result(), 'defaults-already-over-warning'));
    expect(warningText).toContain('69 people have already used more than $15 today and would stop at once.');
    expect(warningText).toContain('Alice ($21)');

    // Toggle to Start tomorrow and save.
    expect(byTestId(mounted.result(), 'defaults-effective-mode')).toBeTruthy();
    (byTestId(mounted.result(), 'defaults-effective-mode-tomorrow').props.onClick as () => void)();
    mounted.flush();

    await (byTestId(mounted.result(), 'btn-save-developer-defaults').props.onClick as () => Promise<void>)();
    await Promise.resolve();
    mounted.flush();

    expect(mocks.updateDeveloperAllowanceDefaults).toHaveBeenCalledWith(
      expect.objectContaining({ dailyUsdLimit: 15, dryRun: false, effectiveMode: 'tomorrow' }),
    );
    expect(textOf(byTestId(mounted.result(), 'defaults-pending-banner'))).toContain(
      'Default changes to $15/day on 2027-01-02.',
    );

    // Cancel scheduled change.
    await (byTestId(mounted.result(), 'defaults-cancel-pending-btn').props.onClick as () => Promise<void>)();
    await Promise.resolve();
    mounted.flush();
    expect(mocks.cancelPendingDeveloperAllowanceDefaults).toHaveBeenCalledTimes(1);
    expect(
      findElements(mounted.result(), (el) => el.props['data-testid'] === 'defaults-pending-banner'),
    ).toHaveLength(0);

    // Apply immediately and undo.
    (byTestId(mounted.result(), 'btn-edit-developer-defaults').props.onClick as () => void)();
    mounted.flush();
    (byTestId(mounted.result(), 'dev-default-daily-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '15' },
    });
    mounted.flush();
    await (byTestId(mounted.result(), 'btn-save-developer-defaults').props.onClick as () => Promise<void>)();
    await Promise.resolve();
    mounted.flush();

    expect(byTestId(mounted.result(), 'defaults-undo-btn')).toBeTruthy();
    await (byTestId(mounted.result(), 'defaults-undo-btn').props.onClick as () => Promise<void>)();
    await Promise.resolve();
    mounted.flush();

    expect(mocks.undoDeveloperAllowanceDefaults).toHaveBeenCalledWith('undo-tok-123');
    const restoredText = textOf(byTestId(mounted.result(), 'defaults-restored-banner'));
    expect(restoredText).toContain('Restored prior limits for 12 people.');
    expect(restoredText).toContain('2 people changed in between');
    mounted.unmount();
  });

  it('routes real client helpers to undo and pending-cancel endpoints', async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body: init?.body ? String(init.body) : null,
      });
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({ restoredCount: 5, skippedChangedCount: 0 }),
      };
    });

    const actualClient = await vi.importActual<typeof import('../api/client')>('../api/client');
    const undoRes = await actualClient.undoDeveloperAllowanceDefaults('tok-abc');
    expect(undoRes.restoredCount).toBe(5);
    await actualClient.cancelPendingDeveloperAllowanceDefaults();

    expect(calls).toEqual([
      {
        url: '/api/v1/budgets/developer-defaults/undo',
        method: 'POST',
        body: JSON.stringify({ undoToken: 'tok-abc' }),
      },
      {
        url: '/api/v1/budgets/developer-defaults/pending',
        method: 'DELETE',
        body: null,
      },
    ]);
  });

  it('B2: preserves teamId and scopeType/scopeId across route normalization and topUpFromAddress', async () => {
    const { normalizeRoute } = await import('../routes');
    const { topUpFromAddress } = await import('../components/me/topUpTargets');
    const normalized = normalizeRoute({
      page: 'me',
      params: { action: 'topup', scope: 'team_monthly', teamId: 'team-proj-9' },
    });
    expect(normalized.params.teamId).toBe('team-proj-9');
    expect(topUpFromAddress(normalized.params, '')).toEqual({
      kind: 'team',
      scopeId: 'team-proj-9',
      fromHash: false,
    });
  });
});
