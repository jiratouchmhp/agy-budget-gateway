import React, { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BudgetPolicy,
  BusinessUnitNode,
  InboxResponse,
  OrgNode,
  TeamNode,
  UserRole,
} from '@agy/shared';
import type { Session } from '../session';

const apiMocks = vi.hoisted(() => ({
  requestJson: vi.fn(),
  createTopUpRequest: vi.fn(),
  applyInstantTopUp: vi.fn(),
  decideTopUpRequest: vi.fn(),
  withdrawTopUpRequest: vi.fn(),
  closeInboxItem: vi.fn(),
  closeAllSpendItems: vi.fn(),
  closeRoutineFindings: vi.fn(),
  getInbox: vi.fn(),
  getInboxItem: vi.fn(),
  getPaginatedUsers: vi.fn(),
  getPortalMe: vi.fn(),
  updateFinOpsAnomalyStatus: vi.fn(),
  pushToast: vi.fn(),
}));

const sessionState = vi.hoisted(() => ({
  current: null as Session | null,
}));

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
  return {
    ...actual,
    requestJson: apiMocks.requestJson,
    getPaginatedUsers: apiMocks.getPaginatedUsers,
    getPortalMe: apiMocks.getPortalMe,
    updateFinOpsAnomalyStatus: apiMocks.updateFinOpsAnomalyStatus,
  };
});

vi.mock('../api/topups', () => ({
  createTopUpRequest: apiMocks.createTopUpRequest,
  applyInstantTopUp: apiMocks.applyInstantTopUp,
  decideTopUpRequest: apiMocks.decideTopUpRequest,
  withdrawTopUpRequest: apiMocks.withdrawTopUpRequest,
}));

vi.mock('../api/inbox', () => ({
  getInbox: apiMocks.getInbox,
  getInboxItem: apiMocks.getInboxItem,
  closeInboxItem: apiMocks.closeInboxItem,
  closeRoutineFindings: apiMocks.closeRoutineFindings,
  closeAllSpendItems: apiMocks.closeAllSpendItems,
}));

vi.mock('../components/ToastProvider', () => ({
  ToastProvider: ({ children }: { children: ReactNode }) => children,
  useToast: () => ({ pushToast: apiMocks.pushToast }),
}));

vi.mock('../components/SlideOverDrawer', () => ({
  SlideOverDrawer: ({
    open,
    title,
    subtitle,
    footer,
    children,
  }: {
    open: boolean;
    title: string;
    subtitle?: string;
    footer?: ReactNode;
    children?: ReactNode;
  }) =>
    open
      ? createElement(
          'div',
          { 'data-testid': 'mock-drawer' },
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

import { RouterProvider } from '../router';
import { SessionContext } from '../session';
import {
  TOPUP_DURATION_CUSTOM_DATE,
  TOPUP_DURATION_END_OF_MONTH,
  TopUpDrawer,
  defaultDurationForScope,
} from '../components/TopUpDrawer';
import {
  BudgetTable,
  getExpiringTopUpInfo,
  type UnitRow,
} from '../components/budgets/BudgetTable';
import {
  AnotherAmountDialog,
  computeMonthlyCeilingProjection,
  getMonthlyCeilingBreakdown,
  parseOptionalMonthlyCeiling,
  resolveModelAccessAfterApproval,
  type RequestInboxItemDetailWithCeiling,
} from '../components/inbox/DecisionDialogs';
import { InboxDetailPane } from '../components/inbox/InboxDetailPane';
import { InboxSummary, shouldShowCloseAllSpend } from '../components/inbox/InboxSummary';
import { ItemActions } from '../components/inbox/ItemActions';

const DAY_MS = 86_400_000;
const originalWindow = (globalThis as { window?: unknown }).window;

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

/** Minimal React 19 dispatcher harness for exercising hooks & handlers in Node without jsdom. */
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
        return `r3-id-${cursor++}`;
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

function findElements(node: unknown, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>>[] {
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

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    role: 'org_admin',
    userId: 'u-admin',
    email: 'admin@acme.test',
    buId: 'bu-eng',
    teamId: 'team-core',
    tree: null,
    capabilities: {
      orgTimeZone: 'UTC',
      billingCycleStartDay: 1,
    },
    can: {
      canIssueEmergencyTopUp: true,
      canApproveTopUps: true,
    },
    ...overrides,
  } as unknown as Session;
}

function renderWrapped(node: ReactElement, session: Session | null = makeSession()): string {
  sessionState.current = session;
  return renderToStaticMarkup(
    createElement(
      RouterProvider,
      null,
      createElement(SessionContext.Provider, { value: session }, node),
    ),
  );
}

function makePolicy(overrides: Partial<BudgetPolicy> = {}): BudgetPolicy {
  return {
    policyId: 'pol-1',
    scopeType: 'team',
    scopeId: 'tm-1',
    monthlyUsdLimit: 2000,
    monthlyUncapped: false,
    dailyUsdLimit: null,
    alertPct1: 70,
    alertPct2: 85,
    downgradePct: 90,
    hardStopPct: 100,
    enforcementMode: 'enforce',
    downgradeMap: {},
    tempTopupUsd: 0,
    tempTopupExpiresAt: null,
    activeTopupGrants: [],
    resetTimezone: 'UTC',
    updatedBy: null,
    updatedAt: '2026-12-30T00:00:00Z',
    ...overrides,
  };
}

function makeTeam(
  teamId: string,
  name: string,
  activeTopupUsd: number,
  topupExpiresAt: string | null,
  policyOverrides: Partial<BudgetPolicy> = {},
): TeamNode {
  const policy = makePolicy({
    scopeType: 'team',
    scopeId: teamId,
    tempTopupUsd: activeTopupUsd,
    tempTopupExpiresAt: topupExpiresAt,
    ...policyOverrides,
  });
  return {
    teamId,
    buId: 'bu-eng',
    orgId: 'org-1',
    name,
    managerEmail: 'lead@acme.test',
    litellmTeamId: null,
    active: true,
    expiresAt: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-30T00:00:00Z',
    userCount: 5,
    users: [],
    policy,
    monthlySpendUsd: 1200,
    monthlySpendMicroUsd: 1_200_000_000,
    inflightUsd: 0,
    baseLimitUsd: 2000,
    activeTopupUsd,
    effectiveLimitUsd: 2000 + activeTopupUsd,
    topupExpiresAt,
    dailySpendUsd: 100,
    dailyLimitUsd: null,
    utilizationPct: (1200 / (2000 + activeTopupUsd)) * 100,
    dailyUtilizationPct: null,
    status: 'healthy',
    requestCount: 10,
    downgradedCount: 0,
    blockedCount: 0,
  };
}

function makeRequestDetail(
  overrides: Partial<RequestInboxItemDetailWithCeiling> = {},
  itemOverrides: Partial<RequestInboxItemDetailWithCeiling['item']> = {},
): RequestInboxItemDetailWithCeiling {
  return {
    item: {
      id: 'request:req-maya',
      kind: 'request',
      title: 'Maya Lin requested +$250/day',
      detail: 'Monthly ceiling reached ($1,674 of $1,300 this month)',
      urgent: true,
      scopeType: 'user',
      scopeId: 'u-maya',
      scopeName: 'Maya Lin',
      amountUsd: 250,
      openedAt: '2026-12-30T08:00:00Z',
      count: 1,
      actions: ['approve', 'decline', 'open'],
      note: null,
      openPath: '/budgets/users?q=maya%40acme.test',
      openLabel: 'Open in User caps',
      targetPeriod: 'daily',
      ...itemOverrides,
    },
    headline: 'Maya Lin requested +$250/day for 10 days',
    quote: 'Finishing sprint benchmarks.',
    facts: [
      { label: 'Requested by', value: 'Maya Lin' },
      { label: 'Spent this month', value: '$1,674 of $1,300 (129%)' },
    ],
    daily: [{ date: '2026-12-29', usd: 180 }],
    dailyTitle: 'Last 14 days',
    breakdown: [],
    breakdownTitle: null,
    effects: [
      { label: 'Daily allowance if approved (until Jan 9)', before: '$200/day', after: '$450/day' },
      {
        label: 'Monthly ceiling',
        before: 'This month: $1,674 of $1,300',
        after: 'Can spend at most $0 more this month',
      },
      {
        label: 'Model access after approval',
        before: null,
        after: 'Requested model restored',
      },
    ],
    effectsTitle: 'If you approve',
    records: [],
    maxApproveUsd: null,
    targetPeriod: 'daily',
    picture: {
      type: 'budget',
      period: 'daily',
      spentUsd: 0,
      capUsd: 200,
      capAfterUsd: 450,
      likelyEndUsd: null,
      warnPct: 70,
      cheaperPct: 90,
      parent: { scopeType: 'team', name: 'Core Platform', spentUsd: 400, capUsd: 5000, addUsd: 250 },
    },
    monthlyCeilingUsd: 1300,
    monthlySpentUsd: 1674,
    monthlyRemainingAfterApprovalUsd: 0,
    blockedByMonthlyCeiling: true,
    ...overrides,
  };
}

function makeInboxList(spend: number, routineItems = 0): InboxResponse {
  return {
    items: [],
    counts: {
      all: 2 + spend + routineItems,
      request: 1,
      budget: 1,
      spend,
      security: routineItems,
      access: 0,
    },
    page: 1,
    pageSize: 15,
    total: 2 + spend + routineItems,
    totalPages: 1,
    urgent: spend > 0 ? 1 : 0,
    routine:
      routineItems > 0
        ? { items: routineItems, records: routineItems * 2, types: [{ code: 'EMAIL_ADDRESS', label: 'Email', items: routineItems }] }
        : null,
    unavailable: [],
    generatedAt: '2026-12-30T08:00:00Z',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionState.current = makeSession();
  apiMocks.getPortalMe.mockResolvedValue({ user: {} });
  apiMocks.getPaginatedUsers.mockResolvedValue({ items: [], total: 0 });
  apiMocks.createTopUpRequest.mockResolvedValue({ requestId: 'req-new' });
  apiMocks.applyInstantTopUp.mockResolvedValue({ topup: { requestId: 'req-emg' } });
  apiMocks.decideTopUpRequest.mockResolvedValue({ requestId: 'req-maya', status: 'approved' });
  apiMocks.closeAllSpendItems.mockResolvedValue({ ok: true, closed: 4 });
  (globalThis as { window?: unknown }).window = {
    location: { pathname: '/inbox', search: '', hash: '' },
    history: { replaceState() {}, pushState() {} },
    addEventListener() {},
    removeEventListener() {},
    scrollTo() {},
    setTimeout,
    clearTimeout,
  };
});

afterEach(() => {
  vi.useRealTimers();
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

describe('Release 3 #60 (bu2): TopUpDrawer shows whole requested amount', () => {
  it('displays Total: $X ($amount x N days) and auto-approve note for multi-day daily boosts, hiding it for 1 day', () => {
    const html = renderWrapped(
      createElement(TopUpDrawer, {
        target: {
          mode: 'request',
          scopeType: 'user',
          scopeId: 'u-dev',
          scopeName: 'Dev One',
          dailySpendUsd: 10,
          dailyLimitUsd: 25,
          monthlyUncapped: true,
        },
        userRole: 'developer',
        currentUserId: 'u-dev',
        onClose: () => {},
        onCompleted: () => {},
      }),
    );

    expect(html).not.toContain('data-testid="topup-total-summary"');
    expect(html).toContain('<option value="1" selected="">1 day (Today)</option>');

    const mountedUncapped = mountComponent(TopUpDrawer, {
      target: {
        mode: 'request',
        scopeType: 'user',
        scopeId: 'u-dev',
        scopeName: 'Dev One',
        dailySpendUsd: 10,
        dailyLimitUsd: 25,
        monthlyUncapped: true,
      },
      userRole: 'developer',
      currentUserId: 'u-dev',
      onClose: () => {},
      onCompleted: () => {},
    });
    expect(byTestId(mountedUncapped.result(), 'topup-duration-select').props.value).toBe('1');
    expect(findElements(mountedUncapped.result(), (el) => el.props['data-testid'] === 'topup-total-summary')).toHaveLength(0);

    (byTestId(mountedUncapped.result(), 'topup-duration-select').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '7' },
    });
    mountedUncapped.flush();
    const uncappedSummary = textOf(byTestId(mountedUncapped.result(), 'topup-total-summary'));
    expect(uncappedSummary).toContain('Total: $175 ($25 x 7 days)');
    expect(uncappedSummary).toContain('Auto-approve checks the total amount across all 7 days.');
    mountedUncapped.unmount();

    const mountedCapped = mountComponent(TopUpDrawer, {
      target: {
        mode: 'request',
        scopeType: 'user',
        scopeId: 'u-dev',
        scopeName: 'Dev One',
        dailySpendUsd: 10,
        dailyLimitUsd: 25,
        monthlyUncapped: false,
      },
      userRole: 'developer',
      currentUserId: 'u-dev',
      onClose: () => {},
      onCompleted: () => {},
    });
    (byTestId(mountedCapped.result(), 'topup-duration-select').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '7' },
    });
    mountedCapped.flush();
    const cappedSummary = textOf(byTestId(mountedCapped.result(), 'topup-total-summary'));
    expect(cappedSummary).toContain('Total: $175 ($25 x 7 days)');
    expect(cappedSummary).toContain('Auto-approve checks the $25 added to your monthly cap.');
    mountedCapped.unmount();

    const mounted = mountComponent(TopUpDrawer, {
      target: {
        mode: 'request',
        scopeType: 'user',
        scopeId: 'u-dev',
        scopeName: 'Dev One',
        dailySpendUsd: 10,
        dailyLimitUsd: 25,
        monthlyUncapped: true,
      },
      userRole: 'developer',
      currentUserId: 'u-dev',
      onClose: () => {},
      onCompleted: () => {},
    });

    (byTestId(mounted.result(), 'topup-amount-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '50' },
    });
    (byTestId(mounted.result(), 'topup-duration-select').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '14' },
    });
    mounted.flush();
    expect(textOf(byTestId(mounted.result(), 'topup-total-summary'))).toContain('Total: $700 ($50 x 14 days)');

    (byTestId(mounted.result(), 'topup-duration-select').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '1' },
    });
    mounted.flush();
    expect(findElements(mounted.result(), (el) => el.props['data-testid'] === 'topup-total-summary')).toHaveLength(0);
    mounted.unmount();
  });
});

describe('Release 3 #62 (bu4): TopUpDrawer shared-pool default duration & BudgetTable expiry badge', () => {
  it('defaults team, bu, and org scopes to End of budget month and omits durationDays/expiresAt on submit', async () => {
    expect(defaultDurationForScope('user')).toBe('1');
    expect(defaultDurationForScope('team')).toBe(TOPUP_DURATION_END_OF_MONTH);
    expect(defaultDurationForScope('bu')).toBe(TOPUP_DURATION_END_OF_MONTH);
    expect(defaultDurationForScope('org')).toBe(TOPUP_DURATION_END_OF_MONTH);

    for (const scopeType of ['team', 'bu', 'org'] as const) {
      const html = renderWrapped(
        createElement(TopUpDrawer, {
          target: {
            mode: 'emergency',
            scopeType,
            scopeId: `${scopeType}-1`,
            scopeName: `Scope ${scopeType}`,
          },
          userRole: 'org_admin',
          onClose: () => {},
          onCompleted: () => {},
        }),
      );
      expect(html).toContain('End of budget month');
      expect(html).toContain('Custom date');
      expect(html).toContain('<option value="end_of_month" selected="">End of budget month</option>');
      expect(html).not.toContain('data-testid="topup-total-summary"');
    }

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T10:00:00Z'));

    const onClose = vi.fn();
    const onCompleted = vi.fn();
    const mounted = mountComponent(TopUpDrawer, {
      target: {
        mode: 'request',
        scopeType: 'team',
        scopeId: 'tm-core',
        scopeName: 'Core Platform',
        requesterUserId: 'u-lead',
        availableScopes: [
          { scopeType: 'user', scopeId: 'u-lead', scopeName: 'Lead', dailySpendUsd: 0, dailyLimitUsd: 25 },
          { scopeType: 'team', scopeId: 'tm-core', scopeName: 'Core Platform', monthlySpendUsd: 1000, effectiveLimitUsd: 2000 },
        ],
      },
      userRole: 'team_manager',
      currentUserId: 'u-lead',
      onClose,
      onCompleted,
    });

    expect(byTestId(mounted.result(), 'topup-duration-select').props.value).toBe(TOPUP_DURATION_END_OF_MONTH);
    (byTestId(mounted.result(), 'topup-reason-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Quarter-end migration workload' },
    });
    mounted.flush();

    const form = findElements(mounted.result(), (el) => el.type === 'form')[0];
    await (form.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault() {} });
    await Promise.resolve();
    mounted.flush();

    expect(apiMocks.createTopUpRequest).toHaveBeenCalledTimes(1);
    const eomPayload = apiMocks.createTopUpRequest.mock.calls[0][0];
    expect(eomPayload).toMatchObject({
      scopeType: 'team',
      scopeId: 'tm-core',
      requestedUsd: 500,
      targetPeriod: 'monthly',
    });
    expect('durationDays' in eomPayload).toBe(false);
    expect('expiresAt' in eomPayload).toBe(false);

    // Custom date rejects empty, then submits expiresAt without durationDays.
    (byTestId(mounted.result(), 'topup-duration-select').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: TOPUP_DURATION_CUSTOM_DATE },
    });
    mounted.flush();
    expect(byTestId(mounted.result(), 'topup-custom-date-input').props.type).toBe('date');

    const form2 = findElements(mounted.result(), (el) => el.type === 'form')[0];
    await (form2.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault() {} });
    mounted.flush();
    expect(apiMocks.createTopUpRequest).toHaveBeenCalledTimes(1);
    expect(textOf(byTestId(mounted.result(), 'topup-drawer-error'))).toContain('Choose an end date.');

    (byTestId(mounted.result(), 'topup-custom-date-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '2027-01-15' },
    });
    mounted.flush();
    const form3 = findElements(mounted.result(), (el) => el.type === 'form')[0];
    await (form3.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault() {} });
    await Promise.resolve();
    mounted.flush();

    expect(apiMocks.createTopUpRequest).toHaveBeenCalledTimes(2);
    const customPayload = apiMocks.createTopUpRequest.mock.calls[1][0];
    expect(customPayload.expiresAt).toBe('2027-01-15');
    expect('durationDays' in customPayload).toBe(false);

    // Switching to user resets to 1 day (today); switching back to team resets to end_of_month.
    (byTestId(mounted.result(), 'topup-scope-user').props.onClick as () => void)();
    mounted.flush();
    expect(byTestId(mounted.result(), 'topup-duration-select').props.value).toBe('1');

    (byTestId(mounted.result(), 'topup-scope-team').props.onClick as () => void)();
    mounted.flush();
    expect(byTestId(mounted.result(), 'topup-duration-select').props.value).toBe(TOPUP_DURATION_END_OF_MONTH);

    // Selecting fixed day preset sends durationDays only.
    (byTestId(mounted.result(), 'topup-duration-select').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '14' },
    });
    mounted.flush();
    const form4 = findElements(mounted.result(), (el) => el.type === 'form')[0];
    await (form4.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault() {} });
    await Promise.resolve();
    const fixedPayload = apiMocks.createTopUpRequest.mock.calls[2][0];
    expect(fixedPayload.durationDays).toBe(14);
    expect('expiresAt' in fixedPayload).toBe(false);
    mounted.unmount();
  });

  it('shows a subtle expiry badge in BudgetTable only when a temporary top-up expires within 3 days', () => {
    const now = new Date('2026-12-30T12:00:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);

    const soonIso = new Date(now.getTime() + 2 * DAY_MS).toISOString();
    const laterIso = new Date(now.getTime() + 10 * DAY_MS).toISOString();
    const pastIso = new Date(now.getTime() - DAY_MS).toISOString();

    const teamSoon = makeTeam('tm-soon', 'Soon Team', 500, soonIso);
    const teamMulti = makeTeam('tm-multi', 'Multi Grant Team', 800, laterIso, {
      activeTopupGrants: [
        { requestId: 'g-1', amountUsd: 300, expiresAt: soonIso },
        { requestId: 'g-2', amountUsd: 500, expiresAt: laterIso },
      ],
    });
    const teamLater = makeTeam('tm-later', 'Later Team', 500, laterIso);
    const teamPast = makeTeam('tm-past', 'Past Team', 500, pastIso);

    expect(getExpiringTopUpInfo(teamSoon, now.getTime())).toEqual({ expiresAt: soonIso, daysRemaining: 2 });
    expect(getExpiringTopUpInfo(teamMulti, now.getTime())).toEqual({ expiresAt: soonIso, daysRemaining: 2 });
    expect(getExpiringTopUpInfo(teamLater, now.getTime())).toBeNull();
    expect(getExpiringTopUpInfo(teamPast, now.getTime())).toBeNull();

    const bu: BusinessUnitNode = {
      ...teamLater,
      buId: 'bu-eng',
      orgId: 'org-1',
      name: 'Engineering',
      costCenter: null,
      buAdminEmail: null,
      teamCount: 4,
      userCount: 20,
      teams: [teamSoon, teamMulti, teamLater, teamPast],
      activeTopupUsd: 0,
      topupExpiresAt: null,
      policy: makePolicy({ scopeType: 'bu', scopeId: 'bu-eng', tempTopupUsd: 0, tempTopupExpiresAt: null }),
    };
    const org: OrgNode = {
      ...bu,
      orgId: 'org-1',
      name: 'Acme Org',
      buCount: 1,
      businessUnits: [bu],
      policy: makePolicy({ scopeType: 'org', scopeId: 'org-1', monthlyUsdLimit: 10000 }),
      baseLimitUsd: 10000,
      effectiveLimitUsd: 10000,
    };
    const rows: UnitRow[] = [{ bu, teams: [teamSoon, teamMulti, teamLater, teamPast], open: true }];

    const html = renderWrapped(
      createElement(BudgetTable, {
        org,
        rows,
        forecasts: null,
        failed: false,
        showArchived: false,
        onToggle: () => {},
        orgActions: { items: [] },
        unitActions: () => ({ items: [] }),
        teamActions: () => ({ items: [] }),
      }),
    );

    expect(html).toContain('data-testid="budget-topup-expiring-tm-soon"');
    expect(html).toContain('data-testid="budget-topup-expiring-tm-multi"');
    expect(html).toContain('Ends Jan 1');
    expect(html).not.toContain('data-testid="budget-topup-expiring-tm-later"');
    expect(html).not.toContain('data-testid="budget-topup-expiring-tm-past"');
  });
});

describe('Release 3 #63 (wm1): Monthly ceiling in Inbox approval screen', () => {
  it('shows monthly ceiling figures, updates Model access after approval, and hides for uncapped/team requests', () => {
    const mayaHtml = renderWrapped(
      createElement(InboxDetailPane, {
        detail: makeRequestDetail(),
        loading: false,
        error: null,
        onRetry: () => {},
        onCompleted: () => {},
      }),
    );

    expect(mayaHtml).toContain('data-testid="inbox-monthly-ceiling-callout"');
    expect(mayaHtml).toContain('This month: $1,674 of $1,300');
    expect(mayaHtml).toContain('Can spend at most $0 more this month');
    expect(mayaHtml).toContain('Remains paused at monthly ceiling ($1,674 of $1,550)');
    expect(mayaHtml).toContain('data-testid="inbox-monthly-ceiling-input"');

    const jordanHtml = renderWrapped(
      createElement(InboxDetailPane, {
        detail: makeRequestDetail(
          {
            monthlyCeilingUsd: 1200,
            monthlySpentUsd: 1202,
            monthlyRemainingAfterApprovalUsd: 348,
            blockedByMonthlyCeiling: true,
          },
          { amountUsd: 350, scopeName: 'Jordan Kim' },
        ),
        loading: false,
        error: null,
        onRetry: () => {},
        onCompleted: () => {},
      }),
    );
    expect(jordanHtml).toContain('This month: $1,202 of $1,200');
    expect(jordanHtml).toContain('Can spend at most $348 more this month');

    const uncappedHtml = renderWrapped(
      createElement(InboxDetailPane, {
        detail: makeRequestDetail({
          monthlyCeilingUsd: undefined,
          monthlySpentUsd: undefined,
          monthlyRemainingAfterApprovalUsd: undefined,
          blockedByMonthlyCeiling: undefined,
        }),
        loading: false,
        error: null,
        onRetry: () => {},
        onCompleted: () => {},
      }),
    );
    expect(uncappedHtml).not.toContain('inbox-monthly-ceiling-callout');
    expect(uncappedHtml).not.toContain('inbox-monthly-ceiling-input');

    const readOnlyHtml = renderWrapped(
      createElement(InboxDetailPane, {
        detail: makeRequestDetail({}, { actions: ['open'] }),
        loading: false,
        error: null,
        onRetry: () => {},
        onCompleted: () => {},
      }),
    );
    expect(readOnlyHtml).toContain('inbox-monthly-ceiling-callout');
    expect(readOnlyHtml).not.toContain('inbox-monthly-ceiling-input');
  });

  it('validates and sends newMonthlyCeilingUsd from ItemActions and live-updates projection', async () => {
    expect(parseOptionalMonthlyCeiling('', 1300)).toEqual({});
    expect(parseOptionalMonthlyCeiling('1000', 1300).error).toContain('at least $1,300');
    expect(parseOptionalMonthlyCeiling('1300', 1300)).toEqual({});
    expect(parseOptionalMonthlyCeiling('2000', 1300)).toEqual({ value: 2000 });

    const raisedProj = computeMonthlyCeilingProjection({
      ceilingUsd: 1300,
      spentUsd: 1674,
      grantUsd: 250,
      serverRemainingAfterUsd: 0,
      serverBlockedNow: true,
      newMonthlyCeilingUsd: 2000,
    });
    expect(raisedProj.remainingAfterUsd).toBe(576);
    expect(raisedProj.blockedAfter).toBe(false);
    expect(
      resolveModelAccessAfterApproval(
        'Remains paused at monthly ceiling. Spend this month still exceeds the $1,550 ceiling.',
        raisedProj,
        makeRequestDetail().picture,
      ),
    ).toContain('Requested model restored');

    const onCompleted = vi.fn();
    apiMocks.decideTopUpRequest.mockResolvedValue({
      requestId: 'req-maya',
      status: 'approved',
      monthlyCeilingChange: { previousMonthlyUsdLimit: 1300, newMonthlyUsdLimit: 2000 },
    });

    const mounted = mountComponent(ItemActions, {
      detail: makeRequestDetail(),
      onCompleted,
    });

    // Reject lowering below current ceiling.
    (byTestId(mounted.result(), 'inbox-monthly-ceiling-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '1000' },
    });
    mounted.flush();
    await (byTestId(mounted.result(), 'inbox-approve-btn').props.onClick as () => void)();
    mounted.flush();
    expect(apiMocks.decideTopUpRequest).not.toHaveBeenCalled();
    expect(textOf(byTestId(mounted.result(), 'inbox-monthly-ceiling-error'))).toContain('at least $1,300');

    // Raise to 2000 and approve.
    (byTestId(mounted.result(), 'inbox-monthly-ceiling-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '2000' },
    });
    mounted.flush();
    await (byTestId(mounted.result(), 'inbox-approve-btn').props.onClick as () => void)();
    await Promise.resolve();
    mounted.flush();

    expect(apiMocks.decideTopUpRequest).toHaveBeenCalledWith('req-maya', {
      decision: 'approved',
      approvedUsd: undefined,
      newMonthlyCeilingUsd: 2000,
      decisionNote: undefined,
    });
    expect(onCompleted).toHaveBeenCalledWith({ reloadTree: true });
    mounted.unmount();

    // Blank ceiling omits newMonthlyCeilingUsd.
    apiMocks.decideTopUpRequest.mockClear();
    const blankMounted = mountComponent(ItemActions, {
      detail: makeRequestDetail(),
      onCompleted: vi.fn(),
    });
    await (byTestId(blankMounted.result(), 'inbox-approve-btn').props.onClick as () => void)();
    await Promise.resolve();
    const blankCall = apiMocks.decideTopUpRequest.mock.calls[0][1];
    expect('newMonthlyCeilingUsd' in blankCall).toBe(false);
    blankMounted.unmount();
  });

  it('forwards optional newMonthlyCeilingUsd in AnotherAmountDialog and blocks lowering', () => {
    const onSubmit = vi.fn();
    const mounted = mountComponent(AnotherAmountDialog, {
      name: 'Maya Lin',
      askedUsd: 250,
      maxUsd: null,
      targetPeriod: 'daily',
      monthlyCeilingUsd: 1300,
      monthlySpentUsd: 1674,
      initialNewMonthlyCeiling: '1800',
      note: '',
      busy: false,
      onClose: () => {},
      onSubmit,
    });

    expect(textOf(mounted.result())).toContain('This month: $1,674 of $1,300');
    expect(textOf(mounted.result())).toContain('Can spend at most $376 more this month');

    (byTestId(mounted.result(), 'inbox-custom-monthly-ceiling-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '900' },
    });
    mounted.flush();
    const approveBtn1 = findElements(mounted.result(), (el) => el.type === 'button' && textOf(el) === 'Approve')[0];
    (approveBtn1.props.onClick as () => void)();
    mounted.flush();
    expect(onSubmit).not.toHaveBeenCalled();

    (byTestId(mounted.result(), 'inbox-custom-monthly-ceiling-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '2200' },
    });
    mounted.flush();
    const approveBtn2 = findElements(mounted.result(), (el) => el.type === 'button' && textOf(el) === 'Approve')[0];
    (approveBtn2.props.onClick as () => void)();
    expect(onSubmit).toHaveBeenCalledWith(250, '', 2200);
    mounted.unmount();
  });

  it('B4: validates inline ceiling raises against base ceiling and adds active extras in projections', async () => {
    const activeDetail = makeRequestDetail(
      {
        monthlyCeilingUsd: 150,
        baseMonthlyCeilingUsd: 100,
        activeMonthlyTopupUsd: 50,
        monthlySpentUsd: 80,
        monthlyRemainingAfterApprovalUsd: 95,
        blockedByMonthlyCeiling: false,
      },
      { amountUsd: 25 },
    );
    expect(
      getMonthlyCeilingBreakdown(
        activeDetail as RequestInboxItemDetailWithCeiling & {
          monthlyCeilingUsd: number;
          monthlySpentUsd: number;
        },
      ),
    ).toEqual({
      baseCeilingUsd: 100,
      activeTopupUsd: 50,
      effectiveCeilingUsd: 150,
      spentUsd: 80,
    });

    const proj125 = computeMonthlyCeilingProjection({
      ceilingUsd: 100,
      activeTopupUsd: 50,
      spentUsd: 80,
      grantUsd: 25,
      newMonthlyCeilingUsd: 125,
    });
    expect(proj125.raisedCeilingUsd).toBe(125);
    expect(proj125.effectiveAfterUsd).toBe(200);
    expect(proj125.remainingAfterUsd).toBe(120);

    const proj200 = computeMonthlyCeilingProjection({
      ceilingUsd: 100,
      activeTopupUsd: 50,
      spentUsd: 80,
      grantUsd: 25,
      newMonthlyCeilingUsd: 200,
    });
    expect(proj200.raisedCeilingUsd).toBe(200);
    expect(proj200.effectiveAfterUsd).toBe(275);
    expect(proj200.remainingAfterUsd).toBe(195);

    const detailHtml = renderWrapped(
      createElement(InboxDetailPane, {
        detail: activeDetail,
        loading: false,
        error: null,
        onRetry: () => {},
        onCompleted: () => {},
      }),
    );
    expect(detailHtml).toContain('This month: $80 of $150');
    expect(detailHtml).toContain('Current base ceiling is $100 (plus $50 in active extras).');

    // ItemActions allows $125 (above $100 base, below $150 effective) and blocks $99
    apiMocks.decideTopUpRequest.mockClear();
    apiMocks.decideTopUpRequest.mockResolvedValue({
      requestId: 'req-maya',
      status: 'approved',
      monthlyCeilingChange: { previousMonthlyUsdLimit: 100, newMonthlyUsdLimit: 125 },
    });
    const actions = mountComponent(ItemActions, {
      detail: activeDetail,
      onCompleted: vi.fn(),
    });
    const input = byTestId(actions.result(), 'inbox-monthly-ceiling-input');
    expect(input.props.min).toBe('100');
    expect(input.props.placeholder).toBe('100');

    (input.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '99' } });
    actions.flush();
    await (byTestId(actions.result(), 'inbox-approve-btn').props.onClick as () => void)();
    actions.flush();
    expect(apiMocks.decideTopUpRequest).not.toHaveBeenCalled();
    expect(textOf(byTestId(actions.result(), 'inbox-monthly-ceiling-error'))).toContain('at least $100');

    (byTestId(actions.result(), 'inbox-monthly-ceiling-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '125' },
    });
    actions.flush();
    await (byTestId(actions.result(), 'inbox-approve-btn').props.onClick as () => void)();
    await Promise.resolve();
    expect(apiMocks.decideTopUpRequest).toHaveBeenCalledWith('req-maya', {
      decision: 'approved',
      approvedUsd: undefined,
      newMonthlyCeilingUsd: 125,
      decisionNote: undefined,
    });
    actions.unmount();

    // AnotherAmountDialog validates against base $100 and previews $200 / $275 effective
    const onSubmit = vi.fn();
    const dialog = mountComponent(AnotherAmountDialog, {
      name: 'Maya Lin',
      askedUsd: 25,
      maxUsd: null,
      targetPeriod: 'daily',
      monthlyCeilingUsd: 150,
      baseMonthlyCeilingUsd: 100,
      activeMonthlyTopupUsd: 50,
      monthlySpentUsd: 80,
      initialNewMonthlyCeiling: '200',
      note: '',
      busy: false,
      onClose: () => {},
      onSubmit,
    });
    expect(textOf(dialog.result())).toContain('Current base ceiling is $100 (plus $50 in active extras).');
    expect(textOf(dialog.result())).toContain('$275');
    (byTestId(dialog.result(), 'inbox-custom-monthly-ceiling-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '125' },
    });
    dialog.flush();
    expect(textOf(dialog.result())).toContain('$200');
    const approveBtn = findElements(dialog.result(), (el) => el.type === 'button' && textOf(el) === 'Approve')[0];
    (approveBtn.props.onClick as () => void)();
    expect(onSubmit).toHaveBeenCalledWith(25, '', 125);
    dialog.unmount();
  });
});

describe('Release 3 #56 (wa1): Close all spend items with inline confirmation', () => {
  it('enforces visibility and RBAC rules in InboxSummary', () => {
    expect(shouldShowCloseAllSpend(1, 'spend', true)).toBe(true);
    expect(shouldShowCloseAllSpend(0, 'spend', true)).toBe(false);
    expect(shouldShowCloseAllSpend(2, null, true)).toBe(true);
    expect(shouldShowCloseAllSpend(1, null, true)).toBe(false);
    expect(shouldShowCloseAllSpend(5, 'spend', false)).toBe(false);

    const singleAllHtml = renderWrapped(
      createElement(InboxSummary, {
        list: makeInboxList(1),
        kinds: ['request', 'budget', 'spend'],
        active: null,
        onCleared: () => {},
      }),
    );
    expect(singleAllHtml).not.toContain('inbox-close-all-spend');

    const singleSpendHtml = renderWrapped(
      createElement(InboxSummary, {
        list: makeInboxList(1),
        kinds: ['request', 'budget', 'spend'],
        active: 'spend',
        onCleared: () => {},
      }),
    );
    expect(singleSpendHtml).toContain('inbox-close-all-spend');
    expect(singleSpendHtml).toContain('Close all spend (1)');

    const multiAllHtml = renderWrapped(
      createElement(InboxSummary, {
        list: makeInboxList(4, 2),
        kinds: ['request', 'budget', 'spend', 'security'],
        active: null,
        onCleared: () => {},
      }),
    );
    expect(multiAllHtml).toContain('Close all spend (4)');
    expect(multiAllHtml).toContain('Close 2 routine');

    for (const blockedRole of ['team_manager', 'finops_viewer', 'security_auditor', 'developer'] as UserRole[]) {
      const html = renderWrapped(
        createElement(InboxSummary, {
          list: makeInboxList(5),
          kinds: ['spend'],
          active: 'spend',
          onCleared: () => {},
        }),
        makeSession({ role: blockedRole }),
      );
      expect(html).not.toContain('inbox-close-all-spend');
    }
  });

  it('requires inline confirmation and calls closeAllSpendItems on confirm', async () => {
    const onCleared = vi.fn();
    sessionState.current = makeSession({ role: 'bu_admin', buId: 'bu-eng' });
    const mounted = mountComponent(InboxSummary, {
      list: makeInboxList(4),
      kinds: ['request', 'budget', 'spend'],
      active: 'spend',
      onCleared,
    });

    expect(findElements(mounted.result(), (el) => el.props['data-testid'] === 'inbox-close-all-spend-confirm')).toHaveLength(0);
    (byTestId(mounted.result(), 'inbox-close-all-spend').props.onClick as () => void)();
    mounted.flush();

    expect(apiMocks.closeAllSpendItems).not.toHaveBeenCalled();
    const confirmBar = byTestId(mounted.result(), 'inbox-close-all-spend-confirm');
    expect(textOf(confirmBar)).toContain('Close 4 open spend items in your business unit?');

    (byTestId(mounted.result(), 'inbox-close-all-spend-cancel').props.onClick as () => void)();
    mounted.flush();
    expect(findElements(mounted.result(), (el) => el.props['data-testid'] === 'inbox-close-all-spend-confirm')).toHaveLength(0);
    expect(apiMocks.closeAllSpendItems).not.toHaveBeenCalled();

    (byTestId(mounted.result(), 'inbox-close-all-spend').props.onClick as () => void)();
    mounted.flush();
    await (byTestId(mounted.result(), 'inbox-close-all-spend-confirm-btn').props.onClick as () => void)();
    await Promise.resolve();
    mounted.flush();

    expect(apiMocks.closeAllSpendItems).toHaveBeenCalledTimes(1);
    expect(apiMocks.closeAllSpendItems).toHaveBeenCalledWith({});
    expect(onCleared).toHaveBeenCalledTimes(1);
    expect(apiMocks.pushToast).toHaveBeenCalledWith(
      expect.objectContaining({ variant: 'success', title: 'Closed 4 spend items' }),
    );
    mounted.unmount();
  });

  it('routes real API helper calls for closeAllSpendItems and preserves monthlyCeilingChange in decideTopUpRequest', async () => {
    const actualInbox = await vi.importActual<typeof import('../api/inbox')>('../api/inbox');
    const actualTopups = await vi.importActual<typeof import('../api/topups')>('../api/topups');

    apiMocks.requestJson.mockResolvedValueOnce({ ok: true, closed: 3 });
    const closed = await actualInbox.closeAllSpendItems({ note: 'Rollout step-up' });
    expect(closed).toEqual({ ok: true, closed: 3 });
    expect(apiMocks.requestJson).toHaveBeenCalledWith('/api/v1/inbox/close-all-spend', {
      method: 'POST',
      body: JSON.stringify({ note: 'Rollout step-up' }),
    });

    apiMocks.requestJson.mockResolvedValueOnce({
      topup: { requestId: 'req-1', status: 'approved' },
      monthlyCeilingChange: { previousMonthlyUsdLimit: 1300, newMonthlyUsdLimit: 2000 },
    });
    const decided = await actualTopups.decideTopUpRequest('req-1', {
      decision: 'approved',
      newMonthlyCeilingUsd: 2000,
    });
    expect(decided.monthlyCeilingChange).toEqual({
      previousMonthlyUsdLimit: 1300,
      newMonthlyUsdLimit: 2000,
    });
  });
});
