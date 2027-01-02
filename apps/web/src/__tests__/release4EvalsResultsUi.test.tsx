import React, { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EvalCaseSchema,
  EvalRunSchema,
  EvalTrialSchema,
  getRoleCapabilities,
  type EvalCase,
  type EvalEffort,
  type EvalRun,
  type EvalRunDetail,
  type EvalTrial,
  type ModelCatalogEntry,
  type UserRole,
} from '@agy/shared';

const exportMocks = vi.hoisted(() => ({
  downloadExportFile: null as null | ((...args: unknown[]) => unknown),
  calls: [] as unknown[][],
}));

vi.mock('../components/costs/costsUtils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../components/costs/costsUtils')>();
  return {
    ...actual,
    downloadExportFile: (...args: Parameters<typeof actual.downloadExportFile>) => {
      exportMocks.calls.push(args);
      if (exportMocks.downloadExportFile) return exportMocks.downloadExportFile(...args);
      return actual.downloadExportFile(...args);
    },
  };
});

vi.mock('../components/SlideOverDrawer', () => ({
  SlideOverDrawer: ({
    open,
    title,
    children,
  }: {
    open: boolean;
    title: string;
    children?: ReactNode;
  }) => (open ? createElement('div', { 'aria-label': title }, children) : null),
}));

import {
  deleteEvalSuite,
  fetchEvalPreflight,
  getEvalRunExportCsvUrl,
  isTrialPayloadMissing,
  listEvalSuites,
  restoreEvalSuite,
  resumeEvalRun,
  type EvalOverviewApiResponse,
} from '../api/evals';
import { ModelEvaluationsView, RunComparisonCard } from '../components/models/ModelEvaluationsView';
import { AnswerCard } from '../components/models/evaluations/AnswerCard';
import { EffortGridCard } from '../components/models/evaluations/EffortGridCard';
import { FailureCostCard } from '../components/models/evaluations/FailureCostCard';
import { RunBar, comparableRuns, copyRunLink } from '../components/models/evaluations/RunBar';
import { SettingToggles } from '../components/models/evaluations/SettingToggles';
import { SettingsGrid } from '../components/models/evaluations/SettingsGrid';
import { SettingsTable } from '../components/models/evaluations/SettingsTable';
import { TradeoffCard, effortSeries } from '../components/models/evaluations/TradeoffCard';
import { WorkCard } from '../components/models/evaluations/WorkCard';
import {
  budgetCappedLabel,
  budgetCappedMap,
  budgetCappedOf,
  buildEvalView,
  buildRunComparison,
  formatCostDelta,
  formatPointsDelta,
  formatTimeDelta,
  isBudgetCappedTrial,
  isSolePick,
  isUnbrokenTie,
  sideBySide,
  sideBySideRole,
  totalBudgetCapped,
} from '../components/models/evaluations/evalModel';
import {
  buildRunShareUrl,
  readRunIdFromSearch,
  syncRunIdInUrl,
  useEvaluations,
} from '../components/models/evaluations/useEvaluations';
import { ToastProvider } from '../components/ToastProvider';
import { RouterProvider } from '../router';
import { DisplayCurrencyContext, SessionContext, type Session } from '../session';

const originalFetch = globalThis.fetch;
const originalWindow = (globalThis as { window?: unknown }).window;
const originalNavigator = (globalThis as { navigator?: unknown }).navigator;
const originalDocument = (globalThis as { document?: unknown }).document;

afterEach(() => {
  exportMocks.downloadExportFile = null;
  exportMocks.calls = [];
  globalThis.fetch = originalFetch;
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: originalWindow });
  }
  if (originalNavigator === undefined) {
    delete (globalThis as { navigator?: unknown }).navigator;
  } else {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: originalNavigator });
  }
  if (originalDocument === undefined) {
    delete (globalThis as { document?: unknown }).document;
  } else {
    Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: originalDocument });
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const noop = () => {};
const noopAsync = async () => {};

function stripTags(markup: string): string {
  return markup
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function expectPlainCopy(markupOrText: string): void {
  const text = stripTags(markupOrText);
  expect(text).not.toContain('—');
  expect(text).not.toContain('!');
  expect(text).not.toMatch(/\b(Pass@1|p95|CI|verdict|leverage|seamless|robust)\b/);
  expect(text).not.toMatch(/\p{Extended_Pictographic}/u);
  expect(text).not.toMatch(/\b(NaN|Infinity|undefined)\b/);
}

function stubWindow(pathname = '/models/evaluations', search = '', hash = '') {
  const replaceCalls: string[] = [];
  const location = {
    pathname,
    search,
    hash,
    origin: 'https://console.acme.example',
    get href() {
      return `${this.origin}${this.pathname}${this.search}${this.hash}`;
    },
  };
  const history = {
    replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => {
      if (typeof url === 'string') {
        replaceCalls.push(url);
        const parsed = new URL(url, location.origin);
        location.pathname = parsed.pathname;
        location.search = parsed.search;
        location.hash = parsed.hash;
      }
    },
    pushState: noop,
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location,
      history,
      addEventListener: noop,
      removeEventListener: noop,
      scrollTo: noop,
      matchMedia: () => ({ matches: true, addEventListener: noop, removeEventListener: noop }),
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: { visibilityState: 'visible' },
  });
  return { location, replaceCalls };
}

function makeSession(role: UserRole = 'org_admin'): Session {
  return {
    capabilities: {
      modelGardenMaasOnly: true,
      allowManagedVaultApiKeys: false,
      gcpProjectId: 'acme-prod',
      billingCycleStartDay: 1,
      orgTimeZone: 'UTC',
      authMode: 'oidc_sso',
    } as Session['capabilities'],
    whoAmI: { authenticated: true, role, email: `${role}@acme.example`, displayName: role } as unknown as Session['whoAmI'],
    health: null,
    authMethods: null,
    authMethod: 'oidc',
    localAuthEnabled: false,
    role,
    can: getRoleCapabilities(role),
    access: { role, canTestModels: true, modelGardenMaasOnly: true },
    userId: `usr-${role}`,
    email: `${role}@acme.example`,
    teamId: 'tm-1',
    buId: 'bu-1',
    tree: null,
    treeError: null,
    reloadTree: noopAsync,
    inboxCounts: null,
    refreshInbox: noop,
    refresh: noopAsync,
    setupFinished: true,
    openSetup: null,
    restartSetup: null,
  };
}

function renderApp(node: ReactNode, role: UserRole = 'org_admin', pathname = '/models/evaluations', search = ''): string {
  stubWindow(pathname, search);
  return renderToStaticMarkup(
    createElement(
      RouterProvider,
      null,
      createElement(
        SessionContext.Provider,
        { value: makeSession(role) },
        createElement(ToastProvider, null, node),
      ),
    ),
  );
}

function makeCatalog(): ModelCatalogEntry[] {
  const base = {
    provider: 'google' as const,
    tier: 'flash' as const,
    enabled: true,
    lifecycleStatus: 'active' as const,
    wireProtocol: 'genai' as const,
    egressBoundary: 'in_perimeter_gcp' as const,
    inputUsdPer1m: 1.5,
    outputUsdPer1m: 7.5,
    cachedInputUsdPer1m: 0.15,
    thinkingOutputUsdPer1m: 7.5,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1,
    downgradeTargetModelId: null,
    fallbackModelIds: [],
    lastLiveTestStatus: 'passed' as const,
    routeSyncStatus: 'synced' as const,
  };
  return [
    { ...base, modelId: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen' },
    { ...base, modelId: 'gemini-4-neon', displayName: 'Gemini 4 Neon', tier: 'pro' },
    { ...base, modelId: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon', tier: 'frontier' },
  ];
}

function makeCases(count: number, suiteId = 'suite-1', prefix = 'case'): EvalCase[] {
  return Array.from({ length: count }, (_, i) =>
    EvalCaseSchema.parse({
      caseId: `${prefix}-${i}`,
      suiteId,
      title: `Task ${i + 1}`,
      category: 'bug_fix',
      jobType: 'bug_fix',
      language: 'typescript',
      promptText: `Solve task ${i + 1}.`,
      sortOrder: i,
      hiddenTestCount: 4,
      testRunner: 'node',
    }),
  );
}

function makeTrial(patch: Partial<EvalTrial> & Pick<EvalTrial, 'caseId' | 'modelId' | 'status'>): EvalTrial {
  const effort = patch.effort ?? 'medium';
  const attempt = patch.attempt ?? 1;
  return EvalTrialSchema.parse({
    trialId: `${patch.runId ?? 'run-1'}-${patch.caseId}-${patch.modelId}-${effort}-${attempt}`,
    runId: 'run-1',
    effort,
    attempt,
    costUsd: 0.25,
    latencyMs: 60_000,
    testsTotal: 4,
    testsPassed: patch.status === 'passed' ? 4 : 2,
    ...patch,
  });
}

function makeRun(
  cases: EvalCase[],
  trials: EvalTrial[],
  settings: Array<{ modelId: string; effort: EvalEffort }>,
  patch: Partial<EvalRunDetail> = {},
): EvalRunDetail {
  const suiteId = patch.suiteId ?? cases[0]?.suiteId ?? 'suite-1';
  const runId = patch.runId ?? 'run-1';
  const suiteName = patch.suiteName ?? 'Core coding tasks';
  const run = EvalRunSchema.parse({
    runId,
    suiteId,
    suiteName,
    status: patch.status ?? 'completed',
    targetModels: [...new Set(settings.map((s) => s.modelId))],
    settings,
    attempts: Math.max(1, ...trials.map((t) => t.attempt)),
    harness: 'agy',
    harnessVersion: '1.6.4',
    runnerState: 'stopped',
    maxBudgetUsd: 25,
    totalTrials: trials.length,
    completedTrials: trials.filter((t) => t.status !== 'pending' && t.status !== 'running').length,
    totalCostUsd: trials.reduce((sum, t) => sum + t.costUsd, 0),
    createdBy: 'admin@acme.example',
    createdAt: patch.createdAt ?? '2026-12-28T10:00:00Z',
    ...patch,
  });
  return {
    ...run,
    cases,
    trials: trials.map((t) => ({ ...t, runId })),
    suite: {
      suiteId,
      name: suiteName,
      description: '',
      sourceMode: 'scratch',
      containsSocPrompt: false,
      sourceBuId: null,
      expiresAt: null,
      createdBy: 'admin@acme.example',
      createdAt: run.createdAt,
      updatedAt: run.createdAt,
      cases,
    },
    leaderboard: [],
  };
}

function makeOverview(run: EvalRunDetail | null, recentRuns?: EvalRun[]): EvalOverviewApiResponse {
  return {
    gatewayLive: true,
    socEnabled: false,
    socReplayAvailable: false,
    canRunEvaluations: true,
    canUseSocLogs: false,
    evalDefaultMaxBudgetUsd: 10,
    evalHardMaxBudgetUsd: 25,
    starterKitCaseCount: run?.cases.length ?? 0,
    starterKitCases: [],
    suites: run ? [run.suite] : [],
    recentRuns: recentRuns ?? (run ? [run] : []),
    latestRunDetail: run,
    runnerConfigured: true,
    teamDefault: null,
    costHistory: [],
  };
}

/** Minimal React 19 dispatcher harness for exercising hooks and event handlers without jsdom. */
function mountHook<P, R>(fn: (props: P) => R, initialProps: P, pushToast = vi.fn()) {
  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

  const states = new Map<number, unknown>();
  const refs = new Map<number, { current: unknown }>();
  const memos = new Map<number, { value: unknown; deps: readonly unknown[] | undefined }>();
  const effects = new Map<number, { deps: readonly unknown[] | undefined; cleanup?: () => void }>();

  let props = initialProps;
  let result!: R;
  let dirty = false;
  let mounted = true;
  let rendering = false;

  const depsEqual = (a?: readonly unknown[], b?: readonly unknown[]) =>
    Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));

  const renderOnce = (): R => {
    let cursor = 0;
    const pending: Array<{ slot: number; create: () => void | (() => void); deps?: readonly unknown[] }> = [];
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
      useMemo<T>(factory: () => T, deps?: readonly unknown[]) {
        const slot = cursor++;
        const prev = memos.get(slot);
        if (!prev || !depsEqual(prev.deps, deps)) {
          const value = factory();
          memos.set(slot, { value, deps });
          return value;
        }
        return prev.value as T;
      },
      useCallback<T>(cb: T, deps?: readonly unknown[]) {
        return dispatcher.useMemo(() => cb, deps);
      },
      useEffect(create: () => void | (() => void), deps?: readonly unknown[]) {
        const slot = cursor++;
        const prev = effects.get(slot);
        if (!prev || !depsEqual(prev.deps, deps)) pending.push({ slot, create, deps });
      },
      useLayoutEffect(create: () => void | (() => void), deps?: readonly unknown[]) {
        dispatcher.useEffect(create, deps);
      },
      useContext(ctx?: unknown) {
        if (ctx === DisplayCurrencyContext) return null;
        return { pushToast };
      },
      useId() {
        return `id-${cursor++}`;
      },
      useSyncExternalStore<T>(_subscribe: unknown, getSnapshot: () => T) {
        return getSnapshot();
      },
    };
    const prev = internals.H;
    internals.H = dispatcher;
    rendering = true;
    try {
      result = fn(props);
    } finally {
      rendering = false;
      internals.H = prev;
    }
    for (const item of pending) {
      effects.get(item.slot)?.cleanup?.();
      const cleanup = item.create();
      effects.set(item.slot, { deps: item.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined });
    }
    return result;
  };

  const flush = () => {
    let guard = 0;
    while (dirty && mounted && !rendering && guard++ < 15) {
      dirty = false;
      renderOnce();
    }
  };

  renderOnce();
  flush();

  return {
    get current() {
      return result;
    },
    flush,
    rerender(next: P) {
      props = next;
      dirty = true;
      flush();
    },
    unmount() {
      mounted = false;
      for (const entry of effects.values()) entry.cleanup?.();
      effects.clear();
    },
  };
}

function findElement(node: ReactNode, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (!React.isValidElement(node)) return null;
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  return findElement(el.props.children as ReactNode, predicate);
}

describe('Item #76 (ev2): Honest tie display', () => {
  const catalog = makeCatalog();
  const pair: Array<{ modelId: string; effort: EvalEffort }> = [
    { modelId: 'gemini-4-hydrogen', effort: 'medium' },
    { modelId: 'gemini-4-neon', effort: 'medium' },
  ];

  it('shows "Equally good so far" calmly on an unbroken tie without crowning a sole winner or enabling routing', () => {
    const cases = makeCases(24);
    const trials = [
      ...cases.map((c, i) =>
        makeTrial({ caseId: c.caseId, modelId: 'gemini-4-hydrogen', status: i < 13 ? 'passed' : 'failed', costUsd: 0.37 }),
      ),
      ...cases.map((c, i) =>
        makeTrial({ caseId: c.caseId, modelId: 'gemini-4-neon', status: i < 11 ? 'passed' : 'failed', costUsd: 0.37 }),
      ),
    ];
    const run = makeRun(cases, trials, pair);
    const v = buildEvalView(run, catalog, null);

    expect(v.answer.qualityTied).toBe(true);
    expect(v.answer.pickedForCost).toBe(false);
    expect(isUnbrokenTie(v.answer)).toBe(true);
    expect(v.results.some((r) => isSolePick(v, r))).toBe(false);
    expect(sideBySide(v).map((r) => sideBySideRole(v, r))).toEqual([null, null]);

    const answerHtml = renderApp(createElement(AnswerCard, { view: v, onOpen: noop }));
    expect(answerHtml).toContain('data-tied="true"');
    expect(answerHtml).toContain('Too close to tell');
    expect(answerHtml).toContain('Equally good so far');
    expect(answerHtml.match(/Equally good so far/g)?.length).toBe(1);
    expect(answerHtml).toContain('chance');
    expect(answerHtml).not.toContain('data-best="true"');
    expect(answerHtml).not.toContain('Recommended');
    expect(answerHtml).not.toContain('Top score');
    expect(answerHtml).not.toContain('text-good');
    expectPlainCopy(answerHtml);

    const gridHtml = renderApp(createElement(EffortGridCard, { view: v, span: 12, onOpen: noop, onShow: noop }));
    expect(gridHtml).not.toContain('data-best="true"');

    const tableHtml = renderApp(createElement(SettingsTable, { view: v, onOpen: noop, startOpen: true }));
    expect(tableHtml).not.toContain('data-selected="true"');
    expect(tableHtml).not.toContain(', recommended');

    const pageHtml = renderApp(createElement(ModelEvaluationsView, { initialOverview: makeOverview(run), initialModels: catalog }));
    expect(pageHtml).not.toContain('data-testid="btn-handoff-routing"');
    expect(pageHtml).not.toContain('Use as fallback near spend cap');
  });

  it('shows "Equally good so far" with "Lower cost" note and allows routing when one tied setting is strictly cheaper', () => {
    const cases = makeCases(24);
    const trials = [
      ...cases.map((c, i) =>
        makeTrial({ caseId: c.caseId, modelId: 'gemini-4-hydrogen', status: i < 13 ? 'passed' : 'failed', costUsd: 0.12 }),
      ),
      ...cases.map((c, i) =>
        makeTrial({ caseId: c.caseId, modelId: 'gemini-4-neon', status: i < 11 ? 'passed' : 'failed', costUsd: 0.48 }),
      ),
    ];
    const run = makeRun(cases, trials, pair);
    const v = buildEvalView(run, catalog, null);

    expect(v.answer.qualityTied).toBe(true);
    expect(v.answer.pickedForCost).toBe(true);
    expect(sideBySideRole(v, v.best!)).toBe('Lower cost');

    const answerHtml = renderApp(createElement(AnswerCard, { view: v, onOpen: noop }));
    expect(answerHtml).toContain('Equally good so far');
    expect(answerHtml).toContain('data-testid="eval-answer-cost-pick"');
    expect(answerHtml).toContain('costs less');
    expect(answerHtml).toContain('Lower cost');
    expect(answerHtml).not.toContain('Recommended');
    expectPlainCopy(answerHtml);

    const pageHtml = renderApp(createElement(ModelEvaluationsView, { initialOverview: makeOverview(run), initialModels: catalog }));
    expect(pageHtml).toContain('data-testid="btn-handoff-routing"');
  });

  it('still names a clear winner when the solve-rate gap is statistically clear', () => {
    const cases = makeCases(24);
    const trials = [
      ...cases.map((c, i) =>
        makeTrial({ caseId: c.caseId, modelId: 'gemini-4-hydrogen', status: i < 20 ? 'passed' : 'failed', costUsd: 0.15 }),
      ),
      ...cases.map((c, i) =>
        makeTrial({ caseId: c.caseId, modelId: 'gemini-4-neon', status: i < 10 ? 'passed' : 'failed', costUsd: 0.45 }),
      ),
    ];
    const v = buildEvalView(makeRun(cases, trials, pair), catalog, null);
    expect(v.answer.qualityTied).toBeUndefined();
    expect(isSolePick(v, v.best!)).toBe(true);
    expect(sideBySideRole(v, v.best!)).toBe('Recommended');
    const answerHtml = renderApp(createElement(AnswerCard, { view: v, onOpen: noop }));
    expect(answerHtml).toContain('Gemini 4 Hydrogen at Medium effort');
    expect(answerHtml).toContain('Recommended');
    expect(answerHtml).toContain('data-best="true"');
  });
});

describe('Item #78 (ev5): Budget-capped attempts kept apart from not solved', () => {
  const catalog = makeCatalog();
  const pair: Array<{ modelId: string; effort: EvalEffort }> = [
    { modelId: 'gemini-4-neon', effort: 'high' },
    { modelId: 'gemini-4-hydrogen', effort: 'medium' },
  ];

  it('computes budget-capped helpers and excludes non-coding stop-and-ask or untested tasks', () => {
    const cases = [
      ...makeCases(4),
      EvalCaseSchema.parse({
        ...makeCases(1)[0],
        caseId: 'stop-1',
        category: 'stop_and_ask',
        jobType: 'stop_and_ask',
      }),
      EvalCaseSchema.parse({
        ...makeCases(1)[0],
        caseId: 'prompt-1',
        hiddenTestCount: 0,
      }),
    ];
    const trials: EvalTrial[] = [
      makeTrial({ caseId: 'case-0', modelId: 'gemini-4-neon', effort: 'high', status: 'passed' }),
      makeTrial({ caseId: 'case-1', modelId: 'gemini-4-neon', effort: 'high', status: 'failed' }),
      makeTrial({ caseId: 'case-2', modelId: 'gemini-4-neon', effort: 'high', status: 'budget_capped', errorCode: 'spend_limit', costUsd: 1.5 }),
      makeTrial({ caseId: 'case-3', modelId: 'gemini-4-neon', effort: 'high', status: 'budget_capped', errorCode: 'spend_limit', costUsd: 1.5 }),
      makeTrial({ caseId: 'stop-1', modelId: 'gemini-4-neon', effort: 'high', status: 'budget_capped', errorCode: 'spend_limit', costUsd: 1.5 }),
      makeTrial({ caseId: 'prompt-1', modelId: 'gemini-4-neon', effort: 'high', status: 'budget_capped', errorCode: 'spend_limit', costUsd: 1.5 }),
    ];
    expect(isBudgetCappedTrial(trials[2])).toBe(true);
    expect(isBudgetCappedTrial(trials[1])).toBe(false);
    expect(budgetCappedLabel(2)).toBe('2 stopped at limit');
    expect(isTrialPayloadMissing({ ...trials[2], payloadLoaded: false })).toBe(true);
    expect(isTrialPayloadMissing({ ...trials[2], payloadLoaded: true })).toBe(false);

    const run = makeRun(cases, trials, [{ modelId: 'gemini-4-neon', effort: 'high' }]);
    const map = budgetCappedMap(run);
    expect(map.get('gemini-4-neon|high')).toBe(2);
    expect(budgetCappedMap(null).size).toBe(0);

    const v = buildEvalView(run, catalog, null);
    expect(budgetCappedOf(v.results[0])).toBe(2);
    expect(totalBudgetCapped(v.results)).toBe(2);
    expect(v.results[0].attempts).toBe(2);
    expect(v.results[0].solved).toBe(1);
    expect(v.results[0].solveRate).toBe(0.5);
  });

  it('displays "Stopped at limit" and "2 stopped at limit" in AnswerCard, SettingsTable, EffortGridCard, and SettingsGrid', () => {
    const cases = makeCases(10);
    const trials: EvalTrial[] = [
      // Neon High: 6 passed, 2 failed, 2 budget_capped -> 6 of 8 (75%), NOT 6 of 10
      ...cases.map((c, i) =>
        makeTrial({
          caseId: c.caseId,
          modelId: 'gemini-4-neon',
          effort: 'high',
          status: i < 6 ? 'passed' : i < 8 ? 'failed' : 'budget_capped',
          costUsd: i < 8 ? 0.8 : 1.5,
        }),
      ),
      // Hydrogen Medium: 8 passed, 2 failed, 0 budget_capped
      ...cases.map((c, i) =>
        makeTrial({
          caseId: c.caseId,
          modelId: 'gemini-4-hydrogen',
          effort: 'medium',
          status: i < 8 ? 'passed' : 'failed',
          costUsd: 0.2,
        }),
      ),
    ];
    const run = makeRun(cases, trials, pair);
    const v = buildEvalView(run, catalog, null);

    const answerHtml = renderApp(createElement(AnswerCard, { view: v, onOpen: noop }));
    expect(answerHtml).toContain('data-testid="eval-budget-capped-note"');
    expect(answerHtml).toContain('Stopped at limit');
    expect(answerHtml).toContain('2 stopped at limit');
    expect(answerHtml).toContain('6 of 8');
    expect(answerHtml).not.toContain('6 of 10');
    expectPlainCopy(answerHtml);

    const closedTable = renderApp(createElement(SettingsTable, { view: v, onOpen: noop }));
    expect(closedTable).toContain('2 stopped at limit');

    const openTable = renderApp(createElement(SettingsTable, { view: v, onOpen: noop, startOpen: true }));
    expect(openTable.indexOf('Stopped at limit')).toBeGreaterThan(openTable.indexOf('Solved'));
    expect(openTable.indexOf('Stopped at limit')).toBeLessThan(openTable.indexOf('Likely range'));
    expect(openTable).toContain('2 stopped at limit');
    expect(openTable).toContain('bg-warn-soft text-warn');
    expect(openTable).toContain('Spend on attempts stopped at the limit is left out.');
    expectPlainCopy(openTable);

    const effortHtml = renderApp(createElement(EffortGridCard, { view: v, span: 12, onOpen: noop, onShow: noop }));
    expect(effortHtml).toContain('data-capped="2"');
    expect(effortHtml).toContain('data-testid="eval-cell-capped-gemini-4-neon|high"');
    expect(effortHtml).toContain('2 stopped at limit');
    expect(effortHtml).toContain('Stopped at limit');
    expect(effortHtml).not.toContain('60%');
    expect(effortHtml).toContain('75%');
    expectPlainCopy(effortHtml);

    const pickerHtml = renderApp(
      createElement(SettingsGrid, {
        models: [
          { modelId: 'gemini-4-neon', name: 'Gemini 4 Neon', provider: 'google', outside: false, levels: ['medium', 'high'] },
        ],
        picks: new Set(['gemini-4-neon|high']),
        onPicks: noop,
        prices: new Map([['gemini-4-neon|high', 0.8]]),
        budgetCapped: budgetCappedMap(run),
      }),
    );
    expect(pickerHtml).toContain('data-testid="eval-effort-capped-gemini-4-neon-high"');
    expect(pickerHtml).toContain('2 stopped at limit');
    expect(pickerHtml).toContain('Stopped at limit');
    expectPlainCopy(pickerHtml);
  });

  it('shows "Stopped at limit" clearly when every attempt of a setting or run was budget-capped', () => {
    const cases = makeCases(2);
    const trials = cases.map((c) =>
      makeTrial({ caseId: c.caseId, modelId: 'gemini-4-carbon', effort: 'high', status: 'budget_capped', costUsd: 1.5 }),
    );
    const run = makeRun(cases, trials, [{ modelId: 'gemini-4-carbon', effort: 'high' }]);
    const v = buildEvalView(run, catalog, null);

    const effortHtml = renderApp(createElement(EffortGridCard, { view: v, span: 12, onOpen: noop, onShow: noop }));
    expect(effortHtml).toContain('Stopped at limit');
    expect(effortHtml).toContain('2 stopped at limit');
    expect(effortHtml).not.toContain('No finished attempts');
    expectPlainCopy(effortHtml);

    const tableHtml = renderApp(createElement(SettingsTable, { view: v, onOpen: noop, startOpen: true }));
    expect(tableHtml).toContain('Stopped at limit');
    expect(tableHtml).toContain('2 stopped at limit');
    expect(tableHtml).not.toContain('No finished attempts');
    expectPlainCopy(tableHtml);

    const pageHtml = renderApp(createElement(ModelEvaluationsView, { initialOverview: makeOverview(run), initialModels: catalog }));
    expect(pageHtml).toContain('data-testid="eval-answer"');
    expect(pageHtml).toContain('Stopped at limit');
    expect(pageHtml).toContain('data-testid="btn-see-attempts"');
    expect(pageHtml).not.toContain('data-testid="eval-nothing-finished"');
  });
});

describe('Item #81 (ev6): API helpers, shareable links, CSV export, and run comparison', () => {
  const catalog = makeCatalog();
  const settings: Array<{ modelId: string; effort: EvalEffort }> = [
    { modelId: 'gemini-4-hydrogen', effort: 'medium' },
    { modelId: 'gemini-4-neon', effort: 'medium' },
  ];

  it('exposes getEvalRunExportCsvUrl, resumeEvalRun, restoreEvalSuite, fetchEvalPreflight, listEvalSuites, and deleteEvalSuite', async () => {
    expect(getEvalRunExportCsvUrl('run/42')).toBe('/api/v1/evals/runs/run%2F42/export.csv');

    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes('/preflight')) {
        return new Response(
          JSON.stringify({
            ok: true,
            blocked: false,
            scopes: [],
            blockingScopes: [],
            warnings: [],
            message: null,
            gatewayReady: true,
            runnerConfigured: true,
            checkedAdditionalSpendUsd: 15,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/restore')) {
        return new Response(
          JSON.stringify({
            restored: true,
            suiteId: 'suite/9',
            suite: {
              suiteId: 'suite/9',
              name: 'Restored',
              description: '',
              sourceMode: 'scratch',
              containsSocPrompt: false,
              sourceBuId: null,
              expiresAt: null,
              createdBy: 'admin@acme.example',
              createdAt: '2026-12-30T00:00:00Z',
              updatedAt: '2026-12-30T00:00:00Z',
              archivedAt: null,
            },
          }),
          { status: 200 },
        );
      }
      if (init?.method === 'DELETE') {
        return new Response(
          JSON.stringify({ archived: true, deleted: false, suiteId: 's-1', archivedAt: '2026-12-30T01:00:00Z' }),
          { status: 200 },
        );
      }
      if (url.includes('/suites')) {
        return new Response(JSON.stringify({ suites: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ run: { runId: 'run-1', status: 'queued', maxBudgetUsd: 20 } }), { status: 200 });
    }) as typeof fetch;

    await resumeEvalRun('run-1');
    await resumeEvalRun('run-1', 20);
    const preflightDefault = await fetchEvalPreflight();
    const preflightScoped = await fetchEvalPreflight({ maxBudgetUsd: 15, runId: 'er-1' });
    const restored = await restoreEvalSuite('suite/9');
    await listEvalSuites({ includeArchived: true });
    const archived = await deleteEvalSuite('s-1');

    expect(calls[0]).toEqual({ url: '/api/v1/evals/runs/run-1/resume', method: 'POST', body: {} });
    expect(calls[1]).toEqual({ url: '/api/v1/evals/runs/run-1/resume', method: 'POST', body: { maxBudgetUsd: 20 } });
    expect(calls[2].url).toBe('/api/v1/evals/preflight');
    expect(calls[3].url).toBe('/api/v1/evals/preflight?maxBudgetUsd=15&runId=er-1');
    expect(preflightDefault.ok).toBe(true);
    expect(preflightScoped.checkedAdditionalSpendUsd).toBe(15);
    expect(calls[4]).toEqual({ url: '/api/v1/evals/suites/suite%2F9/restore', method: 'POST', body: {} });
    expect(restored).toMatchObject({ restored: true, suiteId: 'suite/9' });
    expect(calls[5].url).toBe('/api/v1/evals/suites?includeArchived=1');
    expect(archived).toEqual({ archived: true, deleted: false, suiteId: 's-1', archivedAt: '2026-12-30T01:00:00Z' });
  });

  it('reads, builds, and syncs ?run=<runId> in the URL while preserving other parameters', () => {
    expect(readRunIdFromSearch('?run=er-42')).toBe('er-42');
    expect(readRunIdFromSearch('?evalRun=er-9&run=er-42')).toBe('er-42');
    expect(readRunIdFromSearch('?evalRun=er-9')).toBe('er-9');
    expect(readRunIdFromSearch('', 'er-7')).toBe('er-7');
    expect(readRunIdFromSearch('')).toBeNull();

    expect(
      buildRunShareUrl(
        'er-42',
        'https://console.acme.example/models/evaluations?scopeType=bu&scopeId=bu-1&evalRun=old',
      ),
    ).toBe('https://console.acme.example/models/evaluations?scopeType=bu&scopeId=bu-1&run=er-42');

    // Works when window.location omits href (as in minimal test stubs).
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: { location: { origin: 'https://console.acme.example', pathname: '/models/evaluations', search: '' } },
    });
    expect(buildRunShareUrl('er-5')).toBe('https://console.acme.example/models/evaluations?run=er-5');

    const { location, replaceCalls } = stubWindow('/models/evaluations', '?scopeType=bu&evalRun=er-1', '#top');
    syncRunIdInUrl('er-42');
    expect(location.search).toBe('?scopeType=bu&run=er-42');
    expect(location.hash).toBe('#top');
    expect(replaceCalls).toHaveLength(1);
    syncRunIdInUrl('er-42');
    expect(replaceCalls).toHaveLength(1);
  });

  it('loads the requested run, syncs ?run= on open, manages comparison state, and forwards resume maxBudgetUsd', async () => {
    const cases = makeCases(4);
    const runNew = makeRun(
      cases,
      cases.map((c) => makeTrial({ runId: 'run-new', caseId: c.caseId, modelId: 'gemini-4-hydrogen', status: 'passed' })),
      [{ modelId: 'gemini-4-hydrogen', effort: 'medium' }],
      { runId: 'run-new', createdAt: '2026-12-29T10:00:00Z' },
    );
    const runOld = makeRun(
      cases,
      cases.map((c) => makeTrial({ runId: 'run-old', caseId: c.caseId, modelId: 'gemini-4-hydrogen', status: 'failed' })),
      [{ modelId: 'gemini-4-hydrogen', effort: 'medium' }],
      { runId: 'run-old', createdAt: '2026-12-20T10:00:00Z' },
    );
    const overview = makeOverview(runNew, [runNew, runOld]);
    const resumeBodies: unknown[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/v1/evals/overview') return new Response(JSON.stringify(overview), { status: 200 });
      if (url === '/api/v1/models') return new Response(JSON.stringify({ models: catalog }), { status: 200 });
      if (url === '/api/v1/evals/runs/run-old') return new Response(JSON.stringify(runOld), { status: 200 });
      if (url === '/api/v1/evals/runs/run-new') return new Response(JSON.stringify(runNew), { status: 200 });
      if (url.endsWith('/resume')) {
        resumeBodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ run: runNew }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    }) as typeof fetch;

    const { location } = stubWindow('/models/evaluations', '?run=run-old');
    const hook = mountHook(
      () =>
        useEvaluations({
          initialOverview: null,
          initialRun: null,
          initialModels: [],
          requestedRunId: readRunIdFromSearch(location.search),
        }),
      undefined,
    );

    await hook.current.load();
    hook.flush();
    expect(hook.current.run?.runId).toBe('run-old');
    expect(location.search).toBe('?run=run-old');

    await hook.current.compare('run-new');
    hook.flush();
    expect(hook.current.compareRun?.runId).toBe('run-new');

    // Failed open leaves selected run and URL unchanged.
    await hook.current.open('run-missing');
    hook.flush();
    expect(hook.current.run?.runId).toBe('run-old');
    expect(location.search).toBe('?run=run-old');

    // Opening the compared run updates URL and clears comparison automatically.
    await hook.current.open('run-new');
    hook.flush();
    expect(hook.current.run?.runId).toBe('run-new');
    expect(location.search).toBe('?run=run-new');
    expect(hook.current.compareRun).toBeNull();
    expect(hook.current.compareRunId).toBeNull();

    await hook.current.resume(20);
    hook.flush();
    expect(resumeBodies).toEqual([{ maxBudgetUsd: 20 }]);

    hook.unmount();
  });

  it('renders Copy link (with "Copied" feedback), Export CSV, and Compare with... in RunBar', async () => {
    const cases = makeCases(2);
    const run1 = makeRun(
      cases,
      [makeTrial({ runId: 'run-1', caseId: 'case-0', modelId: 'gemini-4-hydrogen', status: 'passed' })],
      [{ modelId: 'gemini-4-hydrogen', effort: 'medium' }],
      { runId: 'run-1', createdAt: '2026-12-28T10:00:00Z' },
    );
    const run2 = makeRun(
      cases,
      [makeTrial({ runId: 'run-2', caseId: 'case-0', modelId: 'gemini-4-hydrogen', status: 'passed' })],
      [{ modelId: 'gemini-4-hydrogen', effort: 'medium' }],
      { runId: 'run-2', createdAt: '2026-12-20T10:00:00Z' },
    );
    const runningRun: EvalRun = { ...run2, runId: 'run-3', status: 'running' };
    const failedRun: EvalRun = { ...run2, runId: 'run-4', status: 'failed' };

    expect(comparableRuns([run1, run2, runningRun, failedRun], 'run-1').map((r) => r.runId)).toEqual(['run-2']);

    const barHtml = renderApp(
      createElement(RunBar, {
        run: run1,
        runs: [run1, run2, runningRun],
        opening: false,
        onOpen: noop,
        compareRunId: null,
        onCompare: noop,
      }),
    );
    expect(barHtml).toContain('data-testid="btn-copy-eval-link"');
    expect(barHtml).toContain('Copy link');
    expect(barHtml).toContain('data-testid="btn-export-eval-csv"');
    expect(barHtml).toMatch(/<button[^>]*data-testid="btn-export-eval-csv"/);
    expect(barHtml).toContain('Export CSV');
    expect(barHtml).toContain('data-testid="eval-run-compare-selector"');
    expect(barHtml).toContain('Compare with...');
    expectPlainCopy(barHtml);

    // Single completed run hides Compare with...
    const singleHtml = renderApp(
      createElement(RunBar, { run: run1, runs: [run1], opening: false, onOpen: noop, onCompare: noop }),
    );
    expect(singleHtml).not.toContain('data-testid="eval-run-compare-selector"');

    // Clipboard copy and error paths
    stubWindow('/models/evaluations', '');
    expect(await copyRunLink('run-1')).toBe(false);

    const writeText = vi.fn(async () => {});
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: { clipboard: { writeText } },
    });
    expect(await copyRunLink('run-1')).toBe(true);
    expect(writeText).toHaveBeenCalledWith('https://console.acme.example/models/evaluations?run=run-1');

    // Brief "Copied" feedback toggles on click and resets after timeout.
    vi.useFakeTimers();
    const mounted = mountHook(RunBar, { run: run1, runs: [run1], opening: false, onOpen: noop });
    const copyBtn = findElement(mounted.current, (el) => el.props['data-testid'] === 'btn-copy-eval-link');
    expect(copyBtn).not.toBeNull();
    expect(JSON.stringify(copyBtn!.props.children)).toContain('Copy link');
    await (copyBtn!.props.onClick as () => Promise<void>)();
    await Promise.resolve();
    mounted.flush();
    const copiedBtn = findElement(mounted.current, (el) => el.props['data-testid'] === 'btn-copy-eval-link');
    expect(JSON.stringify(copiedBtn!.props.children)).toContain('Copied');
    vi.advanceTimersByTime(2100);
    mounted.flush();
    const resetBtn = findElement(mounted.current, (el) => el.props['data-testid'] === 'btn-copy-eval-link');
    expect(JSON.stringify(resetBtn!.props.children)).toContain('Copy link');
    mounted.unmount();
  });

  it('compares two runs on shared tasks with deltas, bars, and empty/different-suite handling', () => {
    const shared = makeCases(10, 'suite-1', 'shared');
    const extraCase = makeCases(1, 'suite-1', 'only-new')[0];

    const baseline = makeRun(
      shared,
      [
        // Hydrogen: 6/10, $0.18/task -> $0.30/solved, 100s
        ...shared.map((c, i) =>
          makeTrial({ runId: 'run-base', caseId: c.caseId, modelId: 'gemini-4-hydrogen', status: i < 6 ? 'passed' : 'failed', costUsd: 0.18, latencyMs: 100_000 }),
        ),
        // Neon: 8/10, $0.40/task -> $0.50/solved, 120s
        ...shared.map((c, i) =>
          makeTrial({ runId: 'run-base', caseId: c.caseId, modelId: 'gemini-4-neon', status: i < 8 ? 'passed' : 'failed', costUsd: 0.4, latencyMs: 120_000 }),
        ),
      ],
      settings,
      { runId: 'run-base', createdAt: '2026-12-01T10:00:00Z' },
    );

    const current = makeRun(
      [...shared, extraCase],
      [
        // Hydrogen on shared: 8/10 (+20 pts), $0.16/task -> $0.20/solved (-$0.10, -33%), 80s (-20s, -20%)
        ...shared.map((c, i) =>
          makeTrial({ runId: 'run-cur', caseId: c.caseId, modelId: 'gemini-4-hydrogen', status: i < 8 ? 'passed' : 'failed', costUsd: 0.16, latencyMs: 80_000 }),
        ),
        // Extra task only in current run should be excluded when scoping to shared tasks
        makeTrial({ runId: 'run-cur', caseId: extraCase.caseId, modelId: 'gemini-4-hydrogen', status: 'failed', costUsd: 5.0, latencyMs: 500_000 }),
        // Neon on shared: 6/8 (2 budget_capped kept apart!), $0.45/task -> $0.60/solved (+$0.10, +20%), 150s (+30s, +25%)
        ...shared.map((c, i) =>
          makeTrial({
            runId: 'run-cur',
            caseId: c.caseId,
            modelId: 'gemini-4-neon',
            status: i < 6 ? 'passed' : i < 8 ? 'failed' : 'budget_capped',
            costUsd: i < 8 ? 0.45 : 1.5,
            latencyMs: 150_000,
          }),
        ),
      ],
      settings,
      { runId: 'run-cur', createdAt: '2026-12-28T10:00:00Z' },
    );

    const cmp = buildRunComparison(current, baseline, catalog);
    expect(cmp.scopedToSharedTasks).toBe(true);
    expect(cmp.sharedCaseCount).toBe(10);
    expect(cmp.rows).toHaveLength(2);

    const hydro = cmp.rows.find((r) => r.key === 'gemini-4-hydrogen|medium')!;
    expect(hydro.currentAttempts).toBe(10);
    expect(hydro.currentRate).toBeCloseTo(0.8);
    expect(hydro.baselineRate).toBeCloseTo(0.6);
    expect(hydro.rateDeltaPts).toBeCloseTo(20);
    expect(hydro.costDeltaUsd).toBeCloseTo(-0.1);
    expect(hydro.costDeltaPct).toBeCloseTo(-33.33, 1);
    expect(hydro.timeDeltaMs).toBe(-20_000);

    const neon = cmp.rows.find((r) => r.key === 'gemini-4-neon|medium')!;
    expect(neon.currentAttempts).toBe(8);
    expect(neon.currentBudgetCapped).toBe(2);
    expect(neon.currentRate).toBeCloseTo(0.75);
    expect(neon.rateDeltaPts).toBeCloseTo(-5);

    expect(formatPointsDelta(0.2)).toBe('0 pts');
    expect(formatPointsDelta(-0.2)).toBe('0 pts');
    expect(formatPointsDelta(1)).toBe('+1 pt');
    expect(formatPointsDelta(-5)).toBe('-5 pts');
    expect(formatCostDelta(null, null)).toBe('N/A');
    expect(formatCostDelta(0, 0)).toBe('$0.00');
    expect(formatCostDelta(-0.1, -33.3)).toBe('-$0.10 (-33%)');
    expect(formatTimeDelta(-20_000, -20)).toBe('-20s (-20%)');

    const cardHtml = renderApp(createElement(RunComparisonCard, { comparison: cmp, onClose: noop }));
    expect(cardHtml).toContain('data-testid="eval-run-comparison"');
    expect(cardHtml).toContain('data-testid="eval-run-comparison-table"');
    expect(cardHtml).toContain('Comparing 2 shared settings');
    expect(cardHtml).toContain('Matched on 10 shared tasks.');
    expect(cardHtml).toContain('+20 pts');
    expect(cardHtml).toContain('-$0.10 (-33%)');
    expect(cardHtml).toContain('-20s (-20%)');
    expect(cardHtml).toContain('Stopped at limit');
    expectPlainCopy(cardHtml);

    // Different task sets & disjoint settings
    const otherCases = makeCases(2, 'suite-2', 'other');
    const otherRun = makeRun(
      otherCases,
      otherCases.map((c) => makeTrial({ runId: 'run-other', caseId: c.caseId, modelId: 'gemini-4-hydrogen', status: 'passed' })),
      [{ modelId: 'gemini-4-hydrogen', effort: 'medium' }],
      { runId: 'run-other', suiteId: 'suite-2', suiteName: 'Other suite' },
    );
    const diffCmp = buildRunComparison(current, otherRun, catalog);
    expect(diffCmp.scopedToSharedTasks).toBe(false);
    const diffHtml = renderApp(createElement(RunComparisonCard, { comparison: diffCmp, onClose: noop }));
    expect(diffHtml).toContain('Different task sets, so scores may not match directly.');

    const disjointRun = makeRun(
      shared,
      shared.map((c) => makeTrial({ runId: 'run-disjoint', caseId: c.caseId, modelId: 'gemini-4-carbon', effort: 'high', status: 'passed' })),
      [{ modelId: 'gemini-4-carbon', effort: 'high' }],
      { runId: 'run-disjoint' },
    );
    const emptyCmp = buildRunComparison(current, disjointRun, catalog);
    expect(emptyCmp.rows).toHaveLength(0);
    const emptyHtml = renderApp(createElement(RunComparisonCard, { comparison: emptyCmp, onClose: noop }));
    expect(emptyHtml).toContain('No shared settings to compare');
    expectPlainCopy(emptyHtml);
  });
});

describe('Release 4 review fixes (results, RunBar export, useEvaluations, ties, budget_capped)', () => {
  const catalog = makeCatalog();

  it('I2: Export CSV button calls downloadExportFile and shows an inline error on failure or rejection', async () => {
    const cases = makeCases(2);
    const run1 = makeRun(
      cases,
      [makeTrial({ runId: 'run-1', caseId: 'case-0', modelId: 'gemini-4-hydrogen', status: 'passed' })],
      [{ modelId: 'gemini-4-hydrogen', effort: 'medium' }],
      { runId: 'run-1' },
    );
    exportMocks.downloadExportFile = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: 'You do not have access to this export.' })
      .mockRejectedValueOnce(new Error('Network offline.'));
    const onExportError = vi.fn();

    const mounted = mountHook(RunBar, {
      run: run1,
      runs: [run1],
      opening: false,
      onOpen: noop,
      onExportError,
    });
    const btn = findElement(mounted.current, (el) => el.props['data-testid'] === 'btn-export-eval-csv');
    expect(btn?.type).toBe('button');

    (btn!.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    mounted.flush();
    expect(exportMocks.calls[0]).toEqual(['/api/v1/evals/runs/run-1/export.csv', 'eval-run-run-1.csv']);
    expect(onExportError).toHaveBeenCalledWith('You do not have access to this export.');
    const errEl = findElement(mounted.current, (el) => el.props['data-testid'] === 'eval-export-error');
    expect(errEl?.props.children).toBe('You do not have access to this export.');

    (findElement(mounted.current, (el) => el.props['data-testid'] === 'btn-export-eval-csv')!.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    mounted.flush();
    expect(findElement(mounted.current, (el) => el.props['data-testid'] === 'eval-export-error')?.props.children).toBe(
      'Network offline.',
    );
    mounted.unmount();
  });

  it('I5/M6 & I7: removeSuite returns boolean and says "Task set hidden"; open() drops stale responses; keep() clears in-flight comparison; syncRunIdInUrl delegates to callback', async () => {
    const cases = makeCases(2);
    const makeSimpleRun = (runId: string) =>
      makeRun(
        cases,
        [makeTrial({ runId, caseId: 'case-0', modelId: 'gemini-4-hydrogen', status: 'passed' })],
        [{ modelId: 'gemini-4-hydrogen', effort: 'medium' }],
        { runId },
      );
    const run1 = makeSimpleRun('run-1');
    const run2 = makeSimpleRun('run-2');
    const run3 = makeSimpleRun('run-3');
    const overview = makeOverview(run1, [run1, run2, run3]);
    const pushToast = vi.fn();
    const onSyncRunId = vi.fn();

    let resolveRun2!: (res: Response) => void;
    let resolveRun3!: (res: Response) => void;
    let deleteCount = 0;
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/v1/evals/runs/run-2') return new Promise<Response>((r) => (resolveRun2 = r));
      if (url === '/api/v1/evals/runs/run-3') return new Promise<Response>((r) => (resolveRun3 = r));
      if (init?.method === 'DELETE') {
        deleteCount += 1;
        return deleteCount === 1
          ? Promise.resolve(new Response(JSON.stringify({ archived: true, deleted: false }), { status: 200 }))
          : Promise.resolve(new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }));
      }
      return Promise.resolve(new Response(JSON.stringify(run1), { status: 200 }));
    }) as typeof fetch;

    const { replaceCalls } = stubWindow('/models/evaluations', '?run=run-1');
    const hook = mountHook(
      () =>
        useEvaluations({
          initialOverview: overview,
          initialRun: run1,
          initialModels: catalog,
          requestedRunId: 'run-1',
          onSyncRunId,
        }),
      undefined,
      pushToast,
    );

    // Out-of-order open(): run-3 finishes before slow run-2 -> run-3 stays selected.
    const p2 = hook.current.open('run-2');
    const p3 = hook.current.open('run-3');
    resolveRun3(new Response(JSON.stringify(run3), { status: 200 }));
    await p3;
    hook.flush();
    expect(hook.current.run?.runId).toBe('run-3');
    resolveRun2(new Response(JSON.stringify(run2), { status: 200 }));
    await p2;
    hook.flush();
    expect(hook.current.run?.runId).toBe('run-3');
    expect(onSyncRunId).toHaveBeenCalledWith('run-3');
    expect(replaceCalls).toHaveLength(0);

    // keep() clears an in-flight comparison targeting the kept run.
    let resolveCompare!: (res: Response) => void;
    globalThis.fetch = vi.fn(() => new Promise<Response>((r) => (resolveCompare = r))) as typeof fetch;
    const cmpPromise = hook.current.compare('run-2');
    hook.current.keep(run2);
    hook.flush();
    expect(hook.current.compareRunId).toBeNull();
    resolveCompare(new Response(JSON.stringify(run2), { status: 200 }));
    await cmpPromise;
    hook.flush();
    expect(hook.current.compareRunId).toBeNull();
    expect(hook.current.compareRun).toBeNull();

    // removeSuite returns true on success with "Task set hidden" toast, false on failure.
    globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        deleteCount += 1;
        return deleteCount === 1
          ? Promise.resolve(new Response(JSON.stringify({ archived: true, deleted: false }), { status: 200 }))
          : Promise.resolve(new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }));
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    }) as typeof fetch;
    expect(await hook.current.removeSuite('suite-1')).toBe(true);
    expect(pushToast).toHaveBeenCalledWith({ variant: 'success', title: 'Task set hidden' });
    expect(await hook.current.removeSuite('suite-1')).toBe(false);
    hook.unmount();
  });

  it('I8: TradeoffCard and FailureCostCard do not highlight a sole winner on an unbroken tie', () => {
    const cases = makeCases(24);
    const pair: Array<{ modelId: string; effort: EvalEffort }> = [
      { modelId: 'gemini-4-hydrogen', effort: 'medium' },
      { modelId: 'gemini-4-neon', effort: 'medium' },
    ];
    const trials = [
      ...cases.map((c, i) =>
        makeTrial({ caseId: c.caseId, modelId: 'gemini-4-hydrogen', status: i < 13 ? 'passed' : 'failed', costUsd: 0.37 }),
      ),
      ...cases.map((c, i) =>
        makeTrial({ caseId: c.caseId, modelId: 'gemini-4-neon', status: i < 11 ? 'passed' : 'failed', costUsd: 0.37 }),
      ),
    ];
    const v = buildEvalView(makeRun(cases, trials, pair), catalog, null);
    expect(v.answer.qualityTied).toBe(true);
    expect(v.answer.pickedForCost).toBe(false);
    expect(effortSeries(v, 'cost').flatMap((s) => s.points).some((p) => p.ring)).toBe(false);

    const tradeoffHtml = renderApp(createElement(TradeoffCard, { view: v, span: 6 }));
    expect(tradeoffHtml).not.toContain('recommended likely range');

    stubWindow();
    const fcMounted = mountHook(FailureCostCard, { view: v, span: 6 });
    const freeHeight = findElement(fcMounted.current, (el) => typeof el.props.children === 'function');
    const chartEl = (freeHeight!.props.children as (h: number) => ReactElement<{ lines: Array<{ strong?: boolean }> }>)(288);
    expect(chartEl.props.lines.some((l) => l.strong)).toBe(false);
    fcMounted.unmount();
  });

  it('I8: keeps budget_capped-only settings and job types visible across WorkCard, sideBySide, SettingToggles, and buildRunComparison', () => {
    const bugCases = makeCases(2, 'suite-1', 'bug');
    const refCases = makeCases(2, 'suite-1', 'ref').map((c) => ({
      ...c,
      category: 'refactor',
      jobType: 'refactor' as const,
    }));
    const allCases = [...bugCases, ...refCases];
    const three: Array<{ modelId: string; effort: EvalEffort }> = [
      { modelId: 'gemini-4-hydrogen', effort: 'medium' },
      { modelId: 'gemini-4-neon', effort: 'medium' },
      { modelId: 'gemini-4-carbon', effort: 'high' },
    ];
    const trials: EvalTrial[] = [
      ...bugCases.map((c) => makeTrial({ runId: 'run-a', caseId: c.caseId, modelId: 'gemini-4-hydrogen', status: 'passed' })),
      ...bugCases.map((c) => makeTrial({ runId: 'run-a', caseId: c.caseId, modelId: 'gemini-4-neon', status: 'passed' })),
      ...bugCases.map((c) => makeTrial({ runId: 'run-a', caseId: c.caseId, modelId: 'gemini-4-carbon', effort: 'high', status: 'budget_capped', costUsd: 1.5 })),
      ...refCases.map((c) => makeTrial({ runId: 'run-a', caseId: c.caseId, modelId: 'gemini-4-carbon', effort: 'high', status: 'budget_capped', costUsd: 1.5 })),
    ];
    const runA = makeRun(allCases, trials, three, { runId: 'run-a' });
    const v = buildEvalView(runA, catalog, null);

    expect(sideBySide(v).map((r) => r.setting.modelId)).toContain('gemini-4-carbon');
    const answerHtml = renderApp(createElement(AnswerCard, { view: v, onOpen: noop }));
    expect(answerHtml).toContain('eval-pick-gemini-4-carbon|high');
    expect(answerHtml).toContain('No scored attempts');
    expectPlainCopy(answerHtml);

    const togglesHtml = renderApp(createElement(SettingToggles, { view: v, off: new Set<string>(), onChange: noop }));
    expect(togglesHtml).toContain('eval-toggle-gemini-4-carbon|high');
    expectPlainCopy(togglesHtml);

    const workHtml = renderApp(createElement(WorkCard, { view: v, onOpen: noop }));
    expect(workHtml).toContain('eval-work-refactor');
    expect(workHtml).toContain('2 stopped at limit');
    expectPlainCopy(workHtml);

    const runB = makeRun(
      allCases,
      allCases.map((c) => makeTrial({ runId: 'run-b', caseId: c.caseId, modelId: 'gemini-4-carbon', effort: 'high', status: 'passed' })),
      [{ modelId: 'gemini-4-carbon', effort: 'high' }],
      { runId: 'run-b' },
    );
    const cmp = buildRunComparison(runA, runB, catalog);
    expect(cmp.rows.map((r) => r.key)).toContain('gemini-4-carbon|high');
    const cmpHtml = renderApp(createElement(RunComparisonCard, { comparison: cmp, onClose: noop }));
    expect(cmpHtml).toContain('No scored attempts');
    expect(cmpHtml).toContain('Stopped at limit');
    expectPlainCopy(cmpHtml);
  });
});
