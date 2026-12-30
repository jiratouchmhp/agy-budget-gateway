import React, { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getRoleCapabilities,
  type AlertChannelHealthSummary,
  type BudgetPolicy,
  type BusinessUnitNode,
  type HierarchyTreeResponse,
  type OpsSettings,
  type OrgNode,
  type TeamNode,
  type UserRole,
  type WhatIfBaseline,
} from '@agy/shared';
import type { ExtendedOpsHealthSummaryResponse } from '../api/client';
import {
  MOVED_TEAM_SPEND_DIALOG_NOTE,
  OrganizationStructureView,
  formatMovedOutTeamsNote,
  formatMovedTeamNote,
  isRecentTeamMove,
} from '../components/organization/OrganizationStructureView';
import { ApplyPolicyDialog, type ApplyPolicyPreviewResponse } from '../components/savings/ApplyPolicyDialog';
import {
  DEFAULT_CAP_ONLY_LOWER,
  buildBulkCapApplyPayload,
  buildPresetScenarios,
  countRaisedSampleUsers,
  firstPlan,
  formatCapApplySummary,
} from '../components/savings/plan';
import {
  SettingsGeneralView,
  formatPendingBillingCycleNote,
} from '../components/settings/SettingsGeneralView';
import { SettingsProvider } from '../components/settings/settingsStore';
import { ToastProvider } from '../components/ToastProvider';
import {
  AlertChannelsCard,
  SystemHealthPage,
  normalizeAlertChannelHealth,
} from '../pages/SystemHealthPage';
import { RouterProvider } from '../router';
import type { Route } from '../routes';
import { SessionContext, type Session } from '../session';

const apiMocks = vi.hoisted(() => ({
  bulkApplyBudget: vi.fn(),
  getPaginatedUsers: vi.fn(),
  getUsageAnalytics: vi.fn(),
  getOpsHealthSummary: vi.fn(),
  requestJson: vi.fn(),
  getSeries: vi.fn(),
  getDeepDiveReliability: vi.fn(),
  pushToast: vi.fn(),
  reloadTree: vi.fn(),
}));

const sessionState = vi.hoisted(() => ({
  current: null as Session | null,
}));

const routerState = vi.hoisted(() => ({
  route: { page: 'savings', view: null, params: {} } as Route,
  setParams: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
  return {
    ...actual,
    bulkApplyBudget: apiMocks.bulkApplyBudget,
    getPaginatedUsers: apiMocks.getPaginatedUsers,
    getUsageAnalytics: apiMocks.getUsageAnalytics,
    getOpsHealthSummary: apiMocks.getOpsHealthSummary,
    requestJson: apiMocks.requestJson,
  };
});

vi.mock('../api/series', () => ({
  getSeries: apiMocks.getSeries,
}));

vi.mock('../api/deepDive', () => ({
  getDeepDiveReliability: apiMocks.getDeepDiveReliability,
}));

vi.mock('../session', async () => {
  const actual = await vi.importActual<typeof import('../session')>('../session');
  return {
    ...actual,
    useSession: () => {
      if (sessionState.current) return sessionState.current;
      return actual.useSession();
    },
  };
});

vi.mock('../router', async () => {
  const actual = await vi.importActual<typeof import('../router')>('../router');
  return {
    ...actual,
    useRoute: () => ({
      route: routerState.route,
      setParams: routerState.setParams,
      navigate: routerState.navigate,
    }),
  };
});

vi.mock('../components/ToastProvider', async () => {
  const actual = await vi.importActual<typeof import('../components/ToastProvider')>(
    '../components/ToastProvider',
  );
  return {
    ...actual,
    useToast: () => ({ pushToast: apiMocks.pushToast }),
  };
});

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

function depsEqual(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

function mountComponent<P, R>(fn: (props: P) => R, initialProps: P, contextOverrides?: Map<unknown, unknown>) {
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
        if (contextOverrides?.has(ctx)) return contextOverrides.get(ctx) as T;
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
    flush: () => (dirty ? settle() : lastResult),
    rerender: (nextProps?: P) => {
      if (nextProps !== undefined) currentProps = nextProps;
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

function extractText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (typeof node === 'object') {
    const el = node as ReactElement<Record<string, unknown>>;
    const props = el.props ?? {};
    return [props.children, props.footer, props.actions].map((p) => extractText(p as ReactNode)).join('');
  }
  return '';
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function makePolicy(overrides: Partial<BudgetPolicy> = {}): BudgetPolicy {
  return {
    scopeType: 'team',
    scopeId: 'tm-1',
    dailyUsdLimit: null,
    monthlyUsdLimit: 1000,
    monthlyUncapped: false,
    alertPct1: 70,
    alertPct2: 85,
    downgradePct: 90,
    hardStopPct: 100,
    resetTimezone: 'UTC',
    updatedAt: '2026-12-20T00:00:00Z',
    ...overrides,
  } as BudgetPolicy;
}

function makeTeam(id: string, buId: string, name: string, overrides: Partial<TeamNode> = {}): TeamNode {
  return {
    teamId: id,
    buId,
    orgId: 'org-1',
    name,
    managerEmail: 'lead@acme.example',
    active: true,
    expiresAt: null,
    movedFromBuId: null,
    movedFromBuName: null,
    movedAt: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-20T00:00:00Z',
    policy: makePolicy({ scopeType: 'team', scopeId: id }),
    userCount: 5,
    users: [],
    litellmTeamId: null,
    dailySpendUsd: 0,
    dailyLimitUsd: null,
    dailyUtilizationPct: null,
    monthlySpendUsd: 0,
    monthlySpendMicroUsd: 0,
    inflightUsd: 0,
    baseLimitUsd: 0,
    activeTopupUsd: 0,
    effectiveLimitUsd: 0,
    monthlyUncapped: false,
    topupExpiresAt: null,
    utilizationPct: 0,
    status: 'healthy',
    requestCount: 0,
    downgradedCount: 0,
    blockedCount: 0,
    ...overrides,
  };
}

function makeBu(id: string, name: string, teams: TeamNode[]): BusinessUnitNode {
  return {
    buId: id,
    orgId: 'org-1',
    name,
    costCenter: `CC-${id}`,
    buAdminEmail: 'admin@acme.example',
    active: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-20T00:00:00Z',
    policy: makePolicy({ scopeType: 'bu', scopeId: id }),
    teamCount: teams.length,
    userCount: teams.reduce((sum, t) => sum + t.userCount, 0),
    dailySpendUsd: 0,
    dailyLimitUsd: null,
    dailyUtilizationPct: null,
    monthlySpendUsd: 0,
    monthlySpendMicroUsd: 0,
    inflightUsd: 0,
    baseLimitUsd: 0,
    activeTopupUsd: 0,
    effectiveLimitUsd: 0,
    monthlyUncapped: false,
    topupExpiresAt: null,
    utilizationPct: 0,
    status: 'healthy',
    requestCount: 0,
    downgradedCount: 0,
    blockedCount: 0,
    teams,
  };
}

function makeTree(bus: BusinessUnitNode[], overrides: Partial<HierarchyTreeResponse> = {}): HierarchyTreeResponse {
  const totalUsers = bus.reduce((sum, b) => sum + b.userCount, 0);
  const org: OrgNode = {
    orgId: 'org-1',
    name: 'Acme Enterprise',
    costCenter: 'CC-ORG',
    active: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-20T00:00:00Z',
    policy: makePolicy({ scopeType: 'org', scopeId: 'org-1' }),
    buCount: bus.length,
    teamCount: bus.reduce((sum, b) => sum + b.teamCount, 0),
    userCount: totalUsers,
    dailySpendUsd: 0,
    dailyLimitUsd: null,
    dailyUtilizationPct: null,
    monthlySpendUsd: 0,
    monthlySpendMicroUsd: 0,
    inflightUsd: 0,
    baseLimitUsd: 0,
    activeTopupUsd: 0,
    effectiveLimitUsd: 0,
    monthlyUncapped: false,
    topupExpiresAt: null,
    utilizationPct: 0,
    status: 'healthy',
    requestCount: 0,
    downgradedCount: 0,
    blockedCount: 0,
    businessUnits: bus,
  };
  return {
    billingMonth: '2026-12',
    generatedAt: '2026-12-30T10:00:00Z',
    organizations: [org],
    totals: {
      totalUsers,
      activeUsers: totalUsers,
      suspendedUsers: 0,
      offboardedUsers: 0,
      healthyCount: totalUsers,
      alertCount: 0,
      downgradedCount: 0,
      blockedCount: 0,
    },
    ...overrides,
  };
}

function makeSession(role: UserRole = 'org_admin', tree?: HierarchyTreeResponse): Session {
  const can = getRoleCapabilities(role);
  const defaultTree =
    tree ??
    makeTree([
      makeBu('bu-1', 'Digital Banking', [makeTeam('tm-1', 'bu-1', 'Payments')]),
      makeBu('bu-2', 'Applied AI', [makeTeam('tm-2', 'bu-2', 'Risk Models')]),
    ]);
  return {
    capabilities: {
      modelGardenMaasOnly: true,
      allowManagedVaultApiKeys: false,
      gcpProjectId: 'demo-project',
      billingCycleStartDay: 1,
      orgTimeZone: 'UTC',
      authMode: 'dev_open',
    } as Session['capabilities'],
    whoAmI: {
      authenticated: true,
      role,
      email: `${role}@acme.example`,
      displayName: role,
    } as unknown as Session['whoAmI'],
    health: null,
    authMethods: null,
    authMethod: null,
    localAuthEnabled: false,
    role,
    can,
    access: { role, canTestModels: true, modelGardenMaasOnly: true },
    userId: 'user-1',
    email: `${role}@acme.example`,
    teamId: role === 'team_manager' ? 'tm-1' : null,
    buId: role === 'bu_admin' ? 'bu-1' : null,
    tree: defaultTree,
    treeError: null,
    reloadTree: apiMocks.reloadTree,
    inboxCounts: null,
    refreshInbox: () => {},
    refresh: async () => {},
    setupFinished: true,
    openSetup: null,
    restartSetup: null,
  };
}

function makeSettings(overrides: Partial<OpsSettings> = {}): OpsSettings {
  return {
    modelArmorMode: 'observe_only',
    modelArmorTemplateId: '',
    failClosedOnRedisError: false,
    slackWebhookUrl: null,
    teamsWebhookUrl: null,
    alertEmailRecipients: [],
    defaultResetTimezone: 'UTC',
    gatewayPublicHost: 'https://gateway.acme.example',
    controlPlaneHost: 'https://portal.acme.example',
    promptAuditRetentionDays: 30,
    autoDowngradeEnabled: true,
    allowPhase1StaticKeys: false,
    bqBillingExportTable: null,
    deploymentProfile: 'enterprise',
    zeroExposureBrokerEnabled: true,
    brokerAccessTokenTtlSeconds: 900,
    brokerRefreshTokenTtlDays: 14,
    maxDevicesPerUser: 2,
    enforceAntigravityClientOnly: false,
    requireCitizenIdDedup: false,
    distIdeExtensionEnabled: true,
    distDesktopInstallerEnabled: false,
    distMdmKitsEnabled: true,
    distBrowserWorkspaceEnabled: false,
    allowPipeToShellInstallers: false,
    primaryDistributionChannel: 'ide_extension',
    extensionPublisherId: 'acme.extension',
    extensionMarketplaceUrl: null,
    officialDownloadDomain: null,
    hostedCloudIdeUrl: null,
    minClientVersion: '1.2.0',
    billingCycleStartDay: 1,
    pendingBillingCycleStartDay: null,
    pendingBillingCycleEffectiveAt: null,
    updatedAt: '2026-12-27T06:00:00.000Z',
    ...overrides,
  };
}

function makeHealthSummary(
  overrides: Partial<ExtendedOpsHealthSummaryResponse> = {},
): ExtendedOpsHealthSummaryResponse {
  return {
    generatedAt: '2026-12-30T08:00:00.000Z',
    overallStatus: 'healthy',
    components: [
      { id: 'postgres', label: 'Database', status: 'healthy', latencyMs: 12, detail: 'ok' },
      {
        id: 'alert_delivery',
        label: 'Alert delivery',
        status: 'degraded',
        latencyMs: null,
        detail: 'Slack delivery is failing.',
      },
    ],
    slo24h: {
      windowHours: 24,
      totalRequests: 100,
      successCount: 100,
      successRatePct: 100,
      error5xxCount: 0,
      budgetBlock429Count: 0,
      policyBlock403Count: 0,
      modelArmorBlock400Count: 0,
      downgradeCount: 0,
      p50LatencyMs: 500,
      p95LatencyMs: 1200,
      p50TtftMs: 200,
      p95TtftMs: 600,
      avgBudgetCheckMs: 5,
      avgModelArmorMs: 20,
      authMethodCounts: {},
    },
    workstationAuth: {
      mtlsEnabled: false,
      allowPhase1StaticKeys: false,
      activePhase1Keys: 0,
      expiringWithin7dKeys: 0,
      activeLoopbackKeys: 5,
      activeEnrolledDevices: 5,
    },
    lastIdpSyncAt: null,
    expiringCredentials: [],
    ...overrides,
  };
}

const SAMPLE_BASELINE: WhatIfBaseline = {
  periodDays: 30,
  monthlyMultiplier: 1,
  currentMonthlyRunRateUsd: 2000,
  currentCacheHitRatePct: 40,
  currentThinkingCostUsd: 300,
  currentFrontierUsd: 1500,
  activeUsersCount: 10,
  activeUserMonthlySpendsUsd: [400, 300, 200, 150, 100],
  models: [],
  targetEconomyModels: [
    {
      modelId: 'economy-1',
      displayName: 'Economy 1',
      inputUsdPer1m: 0.2,
      cachedInputUsdPer1m: 0.02,
      outputUsdPer1m: 1.0,
      thinkingOutputUsdPer1m: 1.0,
    },
  ],
};

const originalWindow = (globalThis as { window?: unknown }).window;

beforeEach(() => {
  vi.clearAllMocks();
  apiMocks.reloadTree.mockResolvedValue(undefined);
  apiMocks.getPaginatedUsers.mockReturnValue(new Promise(() => {}));
  apiMocks.getUsageAnalytics.mockReturnValue(new Promise(() => {}));
  apiMocks.getSeries.mockReturnValue(new Promise(() => {}));
  apiMocks.getDeepDiveReliability.mockReturnValue(new Promise(() => {}));
  apiMocks.getOpsHealthSummary.mockReturnValue(new Promise(() => {}));
  apiMocks.requestJson.mockReturnValue(new Promise(() => {}));
  sessionState.current = null;
  routerState.route = { page: 'savings', view: null, params: {} };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: { pathname: '/settings/general', search: '', hash: '', origin: 'https://portal.acme.example' },
      addEventListener: () => {},
      removeEventListener: () => {},
      history: { pushState: () => {}, replaceState: () => {} },
    },
  });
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
});

describe('Item #64 (wm2): Savings planner only lowers limits', () => {
  it('defaults plans and bulk apply payloads to onlyLower: true', () => {
    expect(DEFAULT_CAP_ONLY_LOWER).toBe(true);
    expect(firstPlan(SAMPLE_BASELINE).onlyLower).toBe(true);
    expect(buildPresetScenarios(SAMPLE_BASELINE, 'economy-1', 150).every((s) => s.plan.onlyLower === true)).toBe(true);

    const payload = buildBulkCapApplyPayload({
      targetKind: 'bu',
      targetId: 'bu-1',
      monthlyUsdLimit: 150,
      downgradePct: 85,
      dryRun: true,
    });
    expect(payload).toEqual({
      buId: 'bu-1',
      monthlyUsdLimit: 150,
      dailyCapMode: 'keep',
      downgradePct: 85,
      hardStopPct: 100,
      dryRun: true,
      onlyLower: true,
    });

    const teamAllowRaise = buildBulkCapApplyPayload({
      targetKind: 'team',
      targetId: 'tm-1',
      monthlyUsdLimit: 200,
      downgradePct: 140,
      dryRun: false,
      onlyLower: false,
    });
    expect(teamAllowRaise.onlyLower).toBe(false);
    expect(teamAllowRaise.teamId).toBe('tm-1');
    expect(teamAllowRaise.downgradePct).toBe(100);

    expect(() =>
      buildBulkCapApplyPayload({
        targetKind: 'bu',
        targetId: 'bu-1',
        monthlyUsdLimit: -10,
        downgradePct: 90,
        dryRun: true,
      }),
    ).toThrow();
  });

  it('formats plain-English cap apply summaries and counts raised sample users accurately', () => {
    expect(formatCapApplySummary({ affectedCount: 14, skippedLowerCount: 3, onlyLower: true })).toBe(
      'Lowers limits for 14 people; 3 people already below this cap stay unchanged.',
    );
    expect(formatCapApplySummary({ affectedCount: 1, skippedLowerCount: 1, onlyLower: true })).toBe(
      'Lowers limits for 1 person; 1 person already below this cap stays unchanged.',
    );
    expect(formatCapApplySummary({ affectedCount: 0, skippedLowerCount: 5, onlyLower: true })).toBe(
      'No limits change; 5 people already below this cap stay unchanged.',
    );
    expect(formatCapApplySummary({ affectedCount: 4, skippedLowerCount: 0, onlyLower: true })).toBe(
      'Lowers limits for 4 people.',
    );
    expect(formatCapApplySummary({ affectedCount: 0, skippedLowerCount: 0, onlyLower: true })).toBe(
      'No limits change in this scope.',
    );
    expect(formatCapApplySummary({ affectedCount: 12, skippedLowerCount: 0, onlyLower: false })).toBe(
      'Updates limits for 12 people.',
    );

    expect(
      countRaisedSampleUsers([
        { currentMonthlyUncapped: false, currentMonthlyUsdLimit: 100, nextMonthlyUsdLimit: 150 },
        { currentMonthlyUncapped: true, currentMonthlyUsdLimit: 0, nextMonthlyUsdLimit: 150 },
        { currentMonthlyUncapped: false, currentMonthlyUsdLimit: 300, nextMonthlyUsdLimit: 150 },
        { currentMonthlyUncapped: false, currentMonthlyUsdLimit: 150, nextMonthlyUsdLimit: 150 },
      ]),
    ).toBe(1);
  });

  it('sends onlyLower: true for preview and apply, disables apply when all are below cap, and warns when allowing increases', async () => {
    sessionState.current = makeSession('org_admin');
    const previewRes: ApplyPolicyPreviewResponse = {
      dryRun: true,
      updatedCount: 0,
      syncedRedisCount: 0,
      affectedCount: 14,
      affectedUserCount: 14,
      skippedLowerCount: 3,
      sampleUsers: [
        {
          userId: 'u-1',
          email: 'a@acme.example',
          displayName: 'Alex',
          currentMonthlyUsdLimit: 300,
          currentMonthlyUncapped: false,
          currentDailyUsdLimit: null,
          nextMonthlyUsdLimit: 150,
          nextDailyUsdLimit: null,
        },
      ],
    };
    apiMocks.bulkApplyBudget.mockResolvedValueOnce(previewRes);

    const onClose = vi.fn();
    const onApplied = vi.fn();
    const mounted = mountComponent(ApplyPolicyDialog, {
      scopeType: 'bu',
      scopeId: 'bu-1',
      scopeName: 'Digital Banking',
      suggestedCapUsd: 150,
      suggestedCheaperPct: 90,
      capSavingsUsd: 500,
      targetEconomyModelName: 'Economy 1',
      onClose,
      onApplied,
    });

    await flushMicrotasks();
    mounted.flush();

    expect(apiMocks.bulkApplyBudget).toHaveBeenCalledTimes(1);
    expect(apiMocks.bulkApplyBudget).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ buId: 'bu-1', monthlyUsdLimit: 150, dryRun: true, onlyLower: true }),
    );

    const checkbox = findElement(
      mounted.result(),
      (el) => el.props['data-testid'] === 'whatif-only-lower-checkbox',
    );
    expect(checkbox?.props.checked).toBe(true);

    const summaryEl = findElement(
      mounted.result(),
      (el) => el.props['data-testid'] === 'whatif-only-lower-summary',
    );
    expect(extractText(summaryEl)).toBe(
      'Lowers limits for 14 people; 3 people already below this cap stay unchanged.',
    );

    // Confirm apply passes onlyLower: true and includes skipped count in toast.
    apiMocks.bulkApplyBudget.mockResolvedValueOnce({
      dryRun: false,
      updatedCount: 14,
      syncedRedisCount: 14,
      affectedCount: 14,
      skippedLowerCount: 3,
    });
    const confirmBtn = findElement(
      mounted.result(),
      (el) => el.props['data-testid'] === 'btn-whatif-confirm-apply',
    );
    expect(confirmBtn?.props.disabled).toBe(false);
    (confirmBtn!.props.onClick as () => void)();
    await flushMicrotasks();
    mounted.flush();

    expect(apiMocks.bulkApplyBudget).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ buId: 'bu-1', monthlyUsdLimit: 150, dryRun: false, onlyLower: true }),
    );
    expect(apiMocks.pushToast).toHaveBeenCalledWith(
      expect.objectContaining({
        description: expect.stringContaining('3 people already below this cap stayed unchanged.'),
      }),
    );

    // Unchecking onlyLower clears preview and warns; re-preview sends onlyLower: false.
    (checkbox!.props.onChange as (e: { target: { checked: boolean } }) => void)({
      target: { checked: false },
    });
    mounted.flush();
    expect(
      findElement(mounted.result(), (el) => el.props['data-testid'] === 'whatif-dryrun-preview'),
    ).toBeNull();
    expect(
      findElement(mounted.result(), (el) => el.props['data-testid'] === 'whatif-raise-warning'),
    ).not.toBeNull();

    apiMocks.bulkApplyBudget.mockResolvedValueOnce({
      dryRun: true,
      updatedCount: 0,
      syncedRedisCount: 0,
      affectedCount: 402,
      skippedLowerCount: 0,
      sampleUsers: [
        {
          userId: 'u-2',
          email: 'b@acme.example',
          displayName: 'Sam',
          currentMonthlyUsdLimit: 100,
          currentMonthlyUncapped: false,
          currentDailyUsdLimit: null,
          nextMonthlyUsdLimit: 150,
          nextDailyUsdLimit: null,
        },
      ],
    });
    const previewBtn = findElement(
      mounted.result(),
      (el) => el.props['data-testid'] === 'btn-whatif-dryrun-preview',
    );
    (previewBtn!.props.onClick as () => void)();
    await flushMicrotasks();
    mounted.flush();

    expect(apiMocks.bulkApplyBudget).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ dryRun: true, onlyLower: false }),
    );
    const raisedNote = findElement(
      mounted.result(),
      (el) => el.props['data-testid'] === 'whatif-raised-sample-note',
    );
    expect(extractText(raisedNote)).toContain('1 person');
    expect(extractText(raisedNote)).toContain('higher monthly limit');
    mounted.unmount();

    // When everyone is already below cap, confirm is disabled and message is honest.
    apiMocks.bulkApplyBudget.mockResolvedValueOnce({
      dryRun: true,
      updatedCount: 0,
      syncedRedisCount: 0,
      affectedCount: 0,
      skippedLowerCount: 398,
      sampleUsers: [],
    });
    const mountedAllSkipped = mountComponent(ApplyPolicyDialog, {
      scopeType: 'bu',
      scopeId: 'bu-1',
      scopeName: 'Digital Banking',
      suggestedCapUsd: 150,
      suggestedCheaperPct: 90,
      capSavingsUsd: 0,
      targetEconomyModelName: 'Economy 1',
      onClose: vi.fn(),
      onApplied: vi.fn(),
    });
    await flushMicrotasks();
    mountedAllSkipped.flush();
    const disabledConfirm = findElement(
      mountedAllSkipped.result(),
      (el) => el.props['data-testid'] === 'btn-whatif-confirm-apply',
    );
    expect(disabledConfirm?.props.disabled).toBe(true);
    const allBelow = findElement(
      mountedAllSkipped.result(),
      (el) => el.props['data-testid'] === 'whatif-all-below-cap',
    );
    expect(extractText(allBelow)).toContain('already below this cap');
    mountedAllSkipped.unmount();
  });
});

describe('Item #72 (bu6): Moved-team spend note', () => {
  it('exports the dialog note and formats recent moved-team and moved-out-unit notes', () => {
    expect(MOVED_TEAM_SPEND_DIALOG_NOTE).toBe(
      'Spend from earlier this month stays with the previous unit.',
    );
    expect(isRecentTeamMove('2026-12-18T10:00:00Z', '2026-12-30T10:00:00Z', '2026-12')).toBe(true);
    expect(isRecentTeamMove('2026-12-20T10:00:00Z', '2027-01-05T10:00:00Z', '2027-01')).toBe(true);
    expect(isRecentTeamMove('2026-10-01T10:00:00Z', '2026-12-30T10:00:00Z', '2026-12')).toBe(false);
    expect(isRecentTeamMove(null, '2026-12-30T10:00:00Z', '2026-12')).toBe(false);

    const names = new Map([['bu-old', 'Core Platform']]);
    expect(
      formatMovedTeamNote(
        {
          buId: 'bu-new',
          movedFromBuId: 'bu-old',
          movedFromBuName: 'Core Platform',
          movedAt: '2026-12-18T10:00:00Z',
        },
        names,
      ),
    ).toBe('Moved from Core Platform on Dec 18. Earlier spend stays with that unit.');

    expect(
      formatMovedTeamNote(
        { buId: 'bu-new', movedFromBuId: 'bu-deleted', movedFromBuName: null, movedAt: '2026-12-18T10:00:00Z' },
        names,
      ),
    ).toBe('Moved from another unit on Dec 18. Earlier spend stays with that unit.');

    expect(
      formatMovedTeamNote({
        buId: 'bu-old',
        movedFromBuId: 'bu-old',
        movedFromBuName: 'Core Platform',
        movedAt: '2026-12-18T10:00:00Z',
      }),
    ).toBeNull();

    expect(
      formatMovedOutTeamsNote([{ name: 'Core Payments', movedAt: '2026-12-18T10:00:00Z' }]),
    ).toBe('Core Payments moved out on Dec 18. Earlier spend stays with this unit.');
    expect(
      formatMovedOutTeamsNote([
        { name: 'Core Payments', movedAt: '2026-12-18T10:00:00Z' },
        { name: 'Settlement', movedAt: '2026-12-19T10:00:00Z' },
      ]),
    ).toBe('2 teams moved out recently. Their earlier spend stays with this unit.');
  });

  it('renders muted notes on recently moved team rows and previous units, and omits stale or unmoved teams', () => {
    const movedTeam = makeTeam('tm-moved', 'bu-new', 'Core Payments', {
      movedFromBuId: 'bu-old',
      movedFromBuName: 'Core Platform',
      movedAt: '2026-12-18T10:00:00Z',
    });
    const staleMovedTeam = makeTeam('tm-stale', 'bu-new', 'Legacy Ops', {
      movedFromBuId: 'bu-old',
      movedFromBuName: 'Core Platform',
      movedAt: '2026-09-01T10:00:00Z',
    });
    const steadyTeam = makeTeam('tm-steady', 'bu-old', 'SRE');
    const tree = makeTree([
      makeBu('bu-old', 'Core Platform', [steadyTeam]),
      makeBu('bu-new', 'Applied AI', [movedTeam, staleMovedTeam]),
    ]);

    const mounted = mountComponent(OrganizationStructureView, {
      tree,
      role: 'org_admin',
      currentBuId: null,
      currentTeamId: null,
      canManageOrgAndBus: true,
      canManageTeams: true,
      showArchived: false,
      archivedCount: 0,
      version: 1,
      onToggleShowArchived: vi.fn(),
      onOpenEntityDrawer: vi.fn(),
      onOpenDeleteModal: vi.fn(),
      onOpenAssignMembers: vi.fn(),
    });
    mounted.flush();

    const teamNote = findElement(
      mounted.result(),
      (el) => el.props['data-testid'] === 'team-moved-note-tm-moved',
    );
    expect(extractText(teamNote)).toBe(
      'Moved from Core Platform on Dec 18. Earlier spend stays with that unit.',
    );

    const buNote = findElement(
      mounted.result(),
      (el) => el.props['data-testid'] === 'bu-moved-out-note-bu-old',
    );
    expect(extractText(buNote)).toBe(
      'Core Payments moved out on Dec 18. Earlier spend stays with this unit.',
    );

    expect(
      findElement(mounted.result(), (el) => el.props['data-testid'] === 'team-moved-note-tm-stale'),
    ).toBeNull();
    expect(
      findElement(mounted.result(), (el) => el.props['data-testid'] === 'team-moved-note-tm-steady'),
    ).toBeNull();
    mounted.unmount();
  });
});

describe('Item #59 (bu1): Billing cycle start day next-period hint and pending schedule', () => {
  it('formats scheduled billing start day notices in the configured time zone', () => {
    expect(formatPendingBillingCycleNote(15, '2027-01-01T00:00:00.000Z', 'UTC')).toBe(
      'Scheduled: switches to Day 15 on January 1.',
    );
    expect(formatPendingBillingCycleNote(15, '2026-12-31T17:00:00.000Z', 'Asia/Bangkok')).toBe(
      'Scheduled: switches to Day 15 on January 1.',
    );
    expect(formatPendingBillingCycleNote(1, '2027-01-15T00:00:00.000Z', 'UTC')).toBe(
      'Scheduled: switches to Day 1 (calendar month) on January 15.',
    );
    expect(formatPendingBillingCycleNote(10, null, 'UTC')).toBe(
      'Scheduled: switches to Day 10 at the next billing period.',
    );
  });

  function renderGeneral(settings: OpsSettings, canEdit = true) {
    const session = makeSession(canEdit ? 'org_admin' : 'finops_viewer');
    sessionState.current = session;
    return renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: session },
          createElement(
            ToastProvider,
            null,
            createElement(SettingsProvider, {
              store: {
                owner: 'user-1',
                settings,
                drafts: {},
                open: [],
                canEdit,
                setDraft: () => {},
                setOpen: () => {},
                save: async () => settings,
                reload: async () => {},
              },
              children: createElement(SettingsGeneralView, { onImported: async () => {} }),
            }),
          ),
        ),
      ),
    );
  }

  it('shows the next-period hint and renders pending schedule with cancel button only for editors', () => {
    const plainHtml = renderGeneral(makeSettings({ billingCycleStartDay: 1 }));
    expect(plainHtml).toContain('Changes start at the next billing period.');
    expect(plainHtml).not.toContain('settings-pending-billing-cycle');

    const pendingSettings = makeSettings({
      billingCycleStartDay: 1,
      pendingBillingCycleStartDay: 15,
      pendingBillingCycleEffectiveAt: '2027-01-01T00:00:00.000Z',
    });
    const editorHtml = renderGeneral(pendingSettings, true);
    expect(editorHtml).toContain('settings-pending-billing-cycle');
    expect(editorHtml).toContain('Scheduled: switches to Day 15 on January 1.');
    expect(editorHtml).toContain('btn-cancel-pending-billing-cycle');
    expect(editorHtml).toContain('Cancel change');

    const viewerHtml = renderGeneral(pendingSettings, false);
    expect(viewerHtml).toContain('Scheduled: switches to Day 15 on January 1.');
    expect(viewerHtml).not.toContain('btn-cancel-pending-billing-cycle');
  });

  it('preserves pending billing day when saving another field, sends billingCycleStartDay when changed, and cancels pending schedule', async () => {
    const settings = makeSettings({
      billingCycleStartDay: 1,
      pendingBillingCycleStartDay: 15,
      pendingBillingCycleEffectiveAt: '2027-01-01T00:00:00.000Z',
    });
    const save = vi.fn().mockResolvedValue(settings);
    const setDraft = vi.fn();
    let currentDrafts: Record<string, Record<string, string | boolean>> = {};

    sessionState.current = makeSession('org_admin');

    const viewEl = mountComponent(SettingsGeneralView, { onImported: async () => {} });
    const gridChildren = (viewEl.result() as ReactElement<{ children: ReactElement[] }>).props.children;
    const WorkspaceDefaultsCardEl = gridChildren[1];
    const WorkspaceDefaultsCardFn = WorkspaceDefaultsCardEl.type as (props: {
      liveCacheHitPct: number | null;
    }) => ReactElement;
    viewEl.unmount();

    const makeStore = () => ({
      owner: 'user-1',
      settings,
      drafts: currentDrafts,
      open: [] as string[],
      canEdit: true,
      setDraft: (card: string, fields: Record<string, string | boolean>) => {
        setDraft(card, fields);
        currentDrafts = Object.keys(fields).length === 0 ? {} : { ...currentDrafts, [card]: fields };
      },
      setOpen: () => {},
      save,
      reload: async () => {},
    });

    // Capture the SettingsContext instance by rendering SettingsProvider directly.
    const providerEl = SettingsProvider({ store: makeStore(), children: null }) as ReactElement;
    const settingsCtx = providerEl.type;
    const ctxMap = new Map<unknown, unknown>([[settingsCtx, makeStore()]]);

    const cardMounted = mountComponent(WorkspaceDefaultsCardFn, { liveCacheHitPct: null }, ctxMap);

    // 1. Changing currency alone omits billingCycleStartDay so pending Day 15 is not cleared.
    const currencySelect = findElement(
      cardMounted.result(),
      (el) => el.props['data-testid'] === 'ops-display-currency',
    );
    (currencySelect!.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'THB' },
    });
    ctxMap.set(settingsCtx, makeStore());
    cardMounted.rerender({ liveCacheHitPct: null });

    const formEl = findElement(cardMounted.result(), (el) => el.type === 'form');
    (formEl!.props.onSubmit as (e: { preventDefault: () => void }) => void)({
      preventDefault: () => {},
    });
    await flushMicrotasks();

    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0]).toMatchObject({ displayCurrency: 'THB' });
    expect(save.mock.calls[0][0]).not.toHaveProperty('billingCycleStartDay');

    // 2. Changing billing day sends billingCycleStartDay: 20.
    ctxMap.set(settingsCtx, makeStore());
    cardMounted.rerender({ liveCacheHitPct: null });
    const daySelect = findElement(
      cardMounted.result(),
      (el) => el.props['data-testid'] === 'ops-billing-cycle-start-day',
    );
    (daySelect!.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '20' },
    });
    ctxMap.set(settingsCtx, makeStore());
    cardMounted.rerender({ liveCacheHitPct: null });

    const formEl2 = findElement(cardMounted.result(), (el) => el.type === 'form');
    (formEl2!.props.onSubmit as (e: { preventDefault: () => void }) => void)({
      preventDefault: () => {},
    });
    await flushMicrotasks();

    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0]).toMatchObject({ billingCycleStartDay: 20 });

    // 3. Clicking Cancel change clears pendingBillingCycleStartDay.
    const cancelBtn = findElement(
      cardMounted.result(),
      (el) => el.props['data-testid'] === 'btn-cancel-pending-billing-cycle',
    );
    (cancelBtn!.props.onClick as () => void)();
    await flushMicrotasks();

    expect(save).toHaveBeenCalledTimes(3);
    expect(save).toHaveBeenNthCalledWith(3, { pendingBillingCycleStartDay: null });
    cardMounted.unmount();
  });
});

describe('Item #69 (ja2): Alert channel health on SystemHealthPage', () => {
  it('merges email transport aliases and orders email, slack, teams, pagerduty', () => {
    const raw: AlertChannelHealthSummary[] = [
      {
        channel: 'pagerduty',
        lastStatus: 'sent',
        lastSuccessAt: '2026-12-30T07:00:00Z',
        lastFailureAt: null,
        lastError: null,
        recentSuccessCount: 2,
        recentFailureCount: 0,
      },
      {
        channel: 'email_smtp',
        lastStatus: 'failed',
        lastSuccessAt: null,
        lastFailureAt: '2026-12-30T05:00:00Z',
        lastError: 'SMTP timeout',
        recentSuccessCount: 0,
        recentFailureCount: 1,
      },
      {
        channel: 'email_webhook',
        lastStatus: 'sent',
        lastSuccessAt: '2026-12-30T06:00:00Z',
        lastFailureAt: null,
        lastError: null,
        recentSuccessCount: 4,
        recentFailureCount: 0,
      },
      {
        channel: 'slack',
        lastStatus: 'failed',
        lastSuccessAt: null,
        lastFailureAt: '2026-12-30T07:30:00Z',
        lastError: 'HTTP 503',
        recentSuccessCount: 0,
        recentFailureCount: 2,
      },
      {
        channel: 'teams',
        lastStatus: 'sent',
        lastSuccessAt: '2026-12-30T06:30:00Z',
        lastFailureAt: null,
        lastError: null,
        recentSuccessCount: 3,
        recentFailureCount: 0,
      },
    ];
    const normalized = normalizeAlertChannelHealth(raw);
    expect(normalized.map((c) => c.channel)).toEqual(['email', 'slack', 'teams', 'pagerduty']);
    expect(normalized[0]).toMatchObject({
      channel: 'email',
      lastStatus: 'sent',
      recentSuccessCount: 4,
      recentFailureCount: 1,
    });
  });

  it('omits AlertChannelsCard when empty or null and renders channel statuses when populated', () => {
    expect(
      renderToStaticMarkup(
        createElement(AlertChannelsCard, { channels: null, timeZone: 'UTC', canOpenSettings: true }),
      ),
    ).toBe('');
    expect(
      renderToStaticMarkup(
        createElement(AlertChannelsCard, { channels: [], timeZone: 'UTC', canOpenSettings: true }),
      ),
    ).toBe('');

    const html = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(AlertChannelsCard, {
          timeZone: 'UTC',
          canOpenSettings: true,
          channels: [
            {
              channel: 'email',
              lastStatus: 'sent',
              lastSuccessAt: '2026-12-30T07:00:00Z',
              lastFailureAt: null,
              lastError: null,
              recentSuccessCount: 8,
              recentFailureCount: 0,
            },
            {
              channel: 'slack',
              lastStatus: 'failed',
              lastSuccessAt: null,
              lastFailureAt: '2026-12-30T07:30:00Z',
              lastError: 'Webhook returned 503',
              recentSuccessCount: 0,
              recentFailureCount: 3,
            },
            {
              channel: 'teams',
              lastStatus: 'sent',
              lastSuccessAt: '2026-12-30T07:45:00Z',
              lastFailureAt: '2026-12-30T06:00:00Z',
              lastError: 'Temporary error',
              recentSuccessCount: 5,
              recentFailureCount: 1,
            },
            {
              channel: 'pagerduty',
              lastStatus: 'sent',
              lastSuccessAt: '2026-12-30T07:10:00Z',
              lastFailureAt: null,
              lastError: null,
              recentSuccessCount: 2,
              recentFailureCount: 0,
            },
          ],
        }),
      ),
    );
    expect(html).toContain('health-alert-channels-card');
    expect(html).toContain('Email');
    expect(html).toContain('Healthy');
    expect(html).toContain('Slack');
    expect(html).toContain('Failing');
    expect(html).toContain('Webhook returned 503');
    expect(html).toContain('Microsoft Teams');
    expect(html).toContain('Recovered');
    expect(html).not.toContain('Temporary error');
    expect(html).toContain('PagerDuty');
    expect(html).toContain('Notification settings');
  });

  it('loads alert channel health on SystemHealthPage, tolerates failures, and skips unauthorized roles', async () => {
    routerState.route = { page: 'health', view: null, params: {} };
    sessionState.current = makeSession('org_admin');
    apiMocks.getOpsHealthSummary.mockResolvedValueOnce(makeHealthSummary());
    apiMocks.requestJson.mockResolvedValueOnce({
      channels: [
        {
          channel: 'slack',
          lastStatus: 'failed',
          lastSuccessAt: null,
          lastFailureAt: '2026-12-30T07:30:00Z',
          lastError: 'Connection reset',
          recentSuccessCount: 0,
          recentFailureCount: 1,
        },
      ],
    });

    const mounted = mountComponent(SystemHealthPage, {});
    await flushMicrotasks();
    mounted.flush();

    expect(apiMocks.requestJson).toHaveBeenCalledWith(
      '/api/v1/ops/alert-channels/health',
      expect.objectContaining({ signal: expect.anything() }),
    );
    const cardEl = findElement(mounted.result(), (el) => el.type === AlertChannelsCard);
    expect(cardEl).not.toBeNull();
    expect(cardEl?.props.channels).toHaveLength(1);
    mounted.unmount();

    // Endpoint failure leaves the page intact without an error banner.
    apiMocks.getOpsHealthSummary.mockResolvedValueOnce(makeHealthSummary());
    apiMocks.requestJson.mockRejectedValueOnce(new Error('Service unavailable'));
    const mountedErr = mountComponent(SystemHealthPage, {});
    await flushMicrotasks();
    mountedErr.flush();
    const cardErrEl = findElement(mountedErr.result(), (el) => el.type === AlertChannelsCard);
    expect(cardErrEl).not.toBeNull();
    expect(cardErrEl?.props.channels).toBeNull();
    mountedErr.unmount();

    // Developer does not fetch alert channel health.
    apiMocks.requestJson.mockClear();
    sessionState.current = makeSession('developer');
    const mountedDev = mountComponent(SystemHealthPage, {});
    await flushMicrotasks();
    mountedDev.flush();
    expect(apiMocks.requestJson).not.toHaveBeenCalled();
    mountedDev.unmount();
  });
});
