import React, { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_1P_MODEL_CATALOG,
  EVAL_HARD_MAX_BUDGET_USD,
  EvalCaseSchema,
  EvalRunSchema,
  type EvalCase,
  type EvalRunDetail,
  type EvalSuite,
  type EvalTrial,
  type ModelCatalogEntry,
} from '@agy/shared';

const mocks = vi.hoisted(() => ({
  requestJson: vi.fn(),
  createEvalRun: vi.fn(),
  createEvalSuite: vi.fn(),
  draftEvalTask: vi.fn(),
  fetchEvalPreflight: vi.fn(),
  findFailedStart: vi.fn(),
  getEvalRunDetail: vi.fn(),
  getEvalSuite: vi.fn(),
  restoreEvalSuite: vi.fn(),
  resumeEvalRun: vi.fn(),
  validateEvalTask: vi.fn(),
  pushToast: vi.fn(),
}));

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
  return {
    ...actual,
    requestJson: mocks.requestJson,
  };
});

vi.mock('../api/evals', () => ({
  createEvalRun: mocks.createEvalRun,
  createEvalSuite: mocks.createEvalSuite,
  draftEvalTask: mocks.draftEvalTask,
  fetchEvalPreflight: mocks.fetchEvalPreflight,
  findFailedStart: mocks.findFailedStart,
  getEvalRunDetail: mocks.getEvalRunDetail,
  getEvalSuite: mocks.getEvalSuite,
  restoreEvalSuite: mocks.restoreEvalSuite,
  resumeEvalRun: mocks.resumeEvalRun,
  validateEvalTask: mocks.validateEvalTask,
  isEvalRunActive: (status: string | null | undefined) =>
    status === 'queued' || status === 'running' || status === 'judging',
  getEvalRunExportCsvUrl: (runId: string) => `/api/v1/evals/runs/${encodeURIComponent(runId)}/export.csv`,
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
    testId,
    footer,
    children,
  }: {
    open: boolean;
    title: string;
    subtitle?: string;
    testId?: string;
    footer?: ReactNode;
    children?: ReactNode;
  }) =>
    open
      ? createElement(
          'div',
          { 'data-testid': testId ?? 'mock-drawer', 'aria-label': title },
          createElement('h2', null, title),
          subtitle ? createElement('p', null, subtitle) : null,
          children,
          footer ? createElement('footer', null, footer) : null,
        )
      : null,
}));

import type { EvalOverviewApiResponse } from '../api/evals';
import { EvalRunLauncherDrawer, type EvalRunLauncherDrawerProps } from '../components/models/EvalRunLauncherDrawer';
import { LaunchBar } from '../components/models/evaluations/LaunchBar';
import { RunEnded } from '../components/models/evaluations/RunStates';
import { TaskList, mergeTaskFiles } from '../components/models/evaluations/TaskList';
import { TaskSetsDrawer } from '../components/models/evaluations/TaskSetsDrawer';
import { EXAMPLE_TASK_TEST_CODE, TasksCard, createBlankTaskDraft } from '../components/models/evaluations/TasksCard';
import {
  classifyTaskDifficulty,
  estimateRun,
  estimatedTasksPerModel,
  findSameSuite,
  starterPicks,
  summarizeBudgetPreflight,
  toCaseInput,
  toDraft,
  toGridModels,
  validateTaskFileEntry,
} from '../components/models/evaluations/launcherModel';
import type { LaunchTasks } from '../components/models/evaluations/useLaunchTasks';

const noop = () => {};
const flushPromises = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const originalWindow = (globalThis as { window?: unknown }).window;

interface EffectEntry {
  create: () => void | (() => void);
  deps: readonly unknown[] | undefined;
  cleanup: void | (() => void);
}

function depsEqual(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return false;
  return prev.every((v, i) => Object.is(v, next[i]));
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
    const pending: Array<{ slot: number; create: () => void | (() => void); deps: readonly unknown[] | undefined }> = [];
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
          pending.push({ slot, create, deps });
        }
      },
      useLayoutEffect(create: () => void | (() => void), deps: readonly unknown[] | undefined) {
        dispatcher.useEffect(create, deps);
      },
      useContext<T>(ctx: React.Context<T> & { _currentValue?: T }) {
        return ctx._currentValue as T;
      },
      useId() {
        return `r4-id-${cursor++}`;
      },
      useSyncExternalStore<T>(_sub: unknown, getSnapshot: () => T) {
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

    for (const eff of pending) {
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
      if (guard > 20) throw new Error('Exceeded max render iterations');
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
    return `${textOf(props.title ?? '')} ${textOf(props.children)} ${textOf(props.footer ?? '')}`;
  }
  return '';
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

const BANNED_COPY_RE = /\b(Pass@1|p95|CI|verdict|leverage|seamless|robust|Plane\s+[ABC]|Redis|DPoP|MTD|EOM|OTLP)\b|[!—]/i;

function expectPlainCopy(text: string) {
  const match = BANNED_COPY_RE.exec(text);
  expect(match, `Unexpected jargon or banned punctuation "${match?.[0]}" in: ${text}`).toBeNull();
}

function stubWindow() {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: { pathname: '/models/evaluations', search: '', hash: '', origin: 'https://console.acme.example' },
      history: { replaceState: noop, pushState: noop },
      addEventListener: noop,
      removeEventListener: noop,
      scrollTo: noop,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      matchMedia: () => ({ matches: true, addEventListener: noop, removeEventListener: noop }),
    },
  });
}

function ready1pCatalog(): ModelCatalogEntry[] {
  return DEFAULT_1P_MODEL_CATALOG.map((m) => ({
    ...m,
    enabled: true,
    lifecycleStatus: 'active',
    wireProtocol: 'genai',
    egressBoundary: 'in_perimeter_gcp',
    lastLiveTestStatus: 'passed',
    routeSyncStatus: 'synced',
  }));
}

function makeCases(count: number, patch: Partial<EvalCase> = {}): EvalCase[] {
  return Array.from({ length: count }, (_, i) =>
    EvalCaseSchema.parse({
      caseId: `case-${i}`,
      suiteId: 'suite-1',
      title: `Task ${i + 1}`,
      category: 'bug_fix',
      jobType: 'bug_fix',
      language: 'typescript',
      promptText: 'Fix the function so that every test passes.',
      sortOrder: i,
      hiddenTestCount: 1,
      testRunner: 'node',
      ...patch,
    }),
  );
}

function makeSuite(patch: Partial<EvalSuite> = {}): EvalSuite {
  return {
    suiteId: 'suite-1',
    name: 'Core billing tasks',
    description: '',
    sourceMode: 'scratch',
    containsSocPrompt: false,
    sourceBuId: null,
    expiresAt: null,
    createdBy: 'admin@acme.example',
    createdAt: '2026-12-28T00:00:00Z',
    updatedAt: '2026-12-29T00:00:00Z',
    archivedAt: null,
    caseCount: 4,
    ...patch,
  };
}

function makeTrial(patch: Partial<EvalTrial> & Pick<EvalTrial, 'trialId' | 'caseId' | 'modelId'>): EvalTrial {
  return {
    runId: 'run-1',
    effort: 'medium',
    attempt: 1,
    status: 'passed',
    claimedBy: null,
    heartbeatAt: null,
    servedModel: patch.modelId,
    wasDowngraded: false,
    modelArmorVerdict: null,
    errorCode: null,
    blockCategory: null,
    turnsCount: 2,
    stepsCount: 2,
    observedEfforts: ['medium'],
    toolCallsCount: 1,
    toolErrorsCount: 0,
    inputTokens: 1000,
    cachedTokens: 0,
    outputTokens: 200,
    thinkingTokens: 0,
    costUsd: 0.37,
    latencyMs: 1200,
    ttftMs: 200,
    compilePassed: true,
    testsPassed: 1,
    testsTotal: 1,
    testsFailedNames: [],
    hallucinationCount: 0,
    hallucinations: [],
    deterministicScore: 100,
    judgeScore: null,
    judgeRubric: null,
    compositeScore: 100,
    finalDiff: null,
    finalOutputText: null,
    failureReason: null,
    explanation: null,
    ...patch,
  };
}

function makeStoppedRun(patch: Partial<EvalRunDetail> = {}): EvalRunDetail {
  const cases = makeCases(4);
  const base = EvalRunSchema.parse({
    runId: 'run-stopped-1',
    suiteId: 'suite-1',
    suiteName: 'Core billing tasks',
    status: 'completed',
    targetModels: ['gemini-4-hydrogen', 'gemini-helium'],
    settings: [
      { modelId: 'gemini-4-hydrogen', effort: 'medium' },
      { modelId: 'gemini-helium', effort: 'medium' },
    ],
    attempts: 1,
    harness: 'agy',
    harnessVersion: '1.6.4',
    runnerState: 'stopped',
    statusReason: 'Stopped at the spend limit for this run.',
    maxBudgetUsd: 10,
    totalTrials: 8,
    completedTrials: 4,
    totalCostUsd: 8.63,
    createdBy: 'admin@acme.example',
    createdAt: '2026-12-29T00:00:00Z',
  });
  return {
    ...base,
    suite: makeSuite({ cases }),
    cases,
    trials: [
      makeTrial({ trialId: 't-1', caseId: 'case-0', modelId: 'gemini-4-hydrogen', status: 'passed' }),
      makeTrial({ trialId: 't-2', caseId: 'case-0', modelId: 'gemini-helium', status: 'passed' }),
      makeTrial({ trialId: 't-3', caseId: 'case-1', modelId: 'gemini-4-hydrogen', status: 'skipped', costUsd: 0 }),
      makeTrial({ trialId: 't-4', caseId: 'case-1', modelId: 'gemini-helium', status: 'skipped', costUsd: 0 }),
    ],
    leaderboard: [],
    ...patch,
  };
}

function makeOverview(
  patch: Partial<EvalOverviewApiResponse> = {},
): EvalOverviewApiResponse {
  return {
    gatewayLive: true,
    socEnabled: true,
    socReplayAvailable: true,
    canRunEvaluations: true,
    canUseSocLogs: true,
    evalDefaultMaxBudgetUsd: 10,
    evalHardMaxBudgetUsd: EVAL_HARD_MAX_BUDGET_USD,
    starterKitCaseCount: 28,
    starterKitCases: [
      ...makeCases(28).map((c) => ({ ...c, taskSet: 'full' as const })),
      ...makeCases(8).map((c, i) => ({ ...c, caseId: `q-${i}`, title: `Quick ${i + 1}`, taskSet: 'quick' as const })),
    ],
    suites: [],
    recentRuns: [],
    latestRunDetail: null,
    runnerConfigured: true,
    teamDefault: null,
    costHistory: [],
    ...patch,
  } as EvalOverviewApiResponse;
}

function renderLauncher(
  props: Partial<EvalRunLauncherDrawerProps> = {},
  overviewPatch: Parameters<typeof makeOverview>[0] = {},
  catalog: readonly ModelCatalogEntry[] = ready1pCatalog(),
): string {
  stubWindow();
  return renderToStaticMarkup(
    createElement(EvalRunLauncherDrawer, {
      open: true,
      onClose: noop,
      overview: makeOverview(overviewPatch),
      catalogModels: catalog,
      onRunCreated: noop,
      ...props,
    }),
  );
}

const isStartDisabled = (html: string) => /<button[^>]*data-testid="btn-launch-eval-run"[^>]*disabled/.test(html);
const isPressed = (html: string, testId: string) =>
  new RegExp(`<button[^>]*data-testid="${testId}"[^>]*aria-pressed="true"`).test(html) ||
  new RegExp(`<button[^>]*aria-pressed="true"[^>]*data-testid="${testId}"`).test(html);

beforeEach(() => {
  vi.clearAllMocks();
  stubWindow();
  mocks.fetchEvalPreflight.mockResolvedValue({
    ok: true,
    blocked: false,
    scopes: [],
    blockingScopes: [],
    warnings: [],
    message: null,
  });
});

afterEach(() => {
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: originalWindow });
  }
});

describe('Item #73 (ev0): continue stopped run, starter model picks, and 8-task affordability gate', () => {
  it('shows Continue run with a limit input capped at $25, notes finished attempts are kept, and calls resumeEvalRun', async () => {
    const run = makeStoppedRun();
    const refreshed = { ...run, status: 'queued' as const, maxBudgetUsd: 22 };
    mocks.resumeEvalRun.mockResolvedValue({ ...run, status: 'queued', maxBudgetUsd: 22 });
    mocks.getEvalRunDetail.mockResolvedValue(refreshed);
    const onResumed = vi.fn();

    const html = renderToStaticMarkup(
      createElement(RunEnded, { run, busy: null, onResumed }),
    );
    expect(html).toContain('Stopped at the $10 spend cap');
    expect(html).toContain('Finished attempts are kept.');
    expect(html).toContain('Continue run');
    expect(html).toContain('data-testid="eval-resume-budget-input"');
    expect(html).toContain('max="25"');
    expectPlainCopy(stripTags(html));

    const mounted = mountComponent(RunEnded, { run, busy: null, onResumed });
    const input = byTestId(mounted.result(), 'eval-resume-budget-input');
    expect(input.props.max).toBe(25);

    // Entering a value above $25 disables the button.
    (input.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '30' } });
    mounted.flush();
    expect(byTestId(mounted.result(), 'btn-resume-eval-run').props.disabled).toBe(true);
    expect(textOf(mounted.result())).toContain('The highest allowed limit is $25.');

    // Entering a value <= current $10 cap disables the button.
    (byTestId(mounted.result(), 'eval-resume-budget-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '10' },
    });
    mounted.flush();
    expect(byTestId(mounted.result(), 'btn-resume-eval-run').props.disabled).toBe(true);

    // Valid higher limit calls resumeEvalRun(runId, maxBudgetUsd) and refreshes.
    (byTestId(mounted.result(), 'eval-resume-budget-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '22' },
    });
    mounted.flush();
    expect(byTestId(mounted.result(), 'btn-resume-eval-run').props.disabled).toBe(false);
    (byTestId(mounted.result(), 'btn-resume-eval-run').props.onClick as () => void)();
    await flushPromises();
    mounted.flush();

    expect(mocks.resumeEvalRun).toHaveBeenCalledTimes(1);
    expect(mocks.resumeEvalRun).toHaveBeenCalledWith('run-stopped-1', 22);
    expect(onResumed).toHaveBeenCalledWith(refreshed);
    mounted.unmount();
  });

  it('hides Continue run for viewers without permission and disables it when already at the hard cap', () => {
    const run = makeStoppedRun();
    const viewerHtml = renderToStaticMarkup(createElement(RunEnded, { run, busy: null }));
    expect(viewerHtml).not.toContain('data-testid="btn-resume-eval-run"');
    expect(viewerHtml).toContain('Finished attempts are kept.');

    const atCap = makeStoppedRun({ maxBudgetUsd: 25, totalCostUsd: 24.4 });
    const atCapHtml = renderToStaticMarkup(createElement(RunEnded, { run: atCap, busy: null, onResume: noop }));
    expect(atCapHtml).toContain('reached the $25 highest limit');
    expect(atCapHtml).toMatch(/<button[^>]*data-testid="btn-resume-eval-run"[^>]*disabled/);
  });

  it('preselects Hydrogen and Helium instead of the two most expensive models on a fresh catalog', () => {
    const catalog = ready1pCatalog();
    // Put expensive models first (matching newest-first sort).
    const grid = toGridModels([...catalog].reverse());
    const picks = starterPicks(grid, catalog);
    expect([...picks].sort()).toEqual(['gemini-4-hydrogen|medium', 'gemini-helium|medium']);

    const html = renderLauncher({}, { evalDefaultMaxBudgetUsd: 25 }, catalog);
    expect(isPressed(html, 'eval-effort-gemini-4-hydrogen-medium')).toBe(true);
    expect(isPressed(html, 'eval-effort-gemini-helium-medium')).toBe(true);
    expect(isPressed(html, 'eval-effort-gemini-4-argon-medium')).toBe(false);
    expect(isPressed(html, 'eval-effort-gemini-4-carbon-medium')).toBe(false);
  });

  it('disables Start run with an inline message when the limit cannot afford 8 tasks per model', () => {
    const html = renderLauncher(
      {
        initialSettings: [
          { modelId: 'gemini-4-argon', effort: 'medium' },
          { modelId: 'gemini-4-carbon', effort: 'medium' },
        ],
      },
      { evalDefaultMaxBudgetUsd: 10, evalHardMaxBudgetUsd: 25 },
    );
    expect(isStartDisabled(html)).toBe(true);
    expect(html).toContain('pays for about 5 tasks per model');
    expect(html).toContain('at least 8');
    expectPlainCopy(stripTags(html));
  });
});

describe('Item #74 (ev1): confirm before archiving a task set and show/restore hidden sets', () => {
  it('asks for confirmation before archiving, respects Cancel, and archives on confirm', async () => {
    const active = makeSuite({ suiteId: 's-1', name: 'Coding tasks 2' });
    const onArchive = vi.fn().mockResolvedValue(undefined);
    const mounted = mountComponent(TaskSetsDrawer, {
      open: true,
      suites: [active],
      canRun: true,
      onClose: noop,
      onRun: noop,
      onArchive,
    });

    // Clicking the archive icon does NOT call onArchive immediately.
    (byTestId(mounted.result(), 'btn-archive-suite-s-1').props.onClick as () => void)();
    mounted.flush();
    expect(onArchive).not.toHaveBeenCalled();

    const confirmBox = byTestId(mounted.result(), 'eval-archive-confirm-s-1');
    expect(textOf(confirmBox)).toContain('Hide this task set? Past runs and results stay safe.');
    expectPlainCopy(textOf(confirmBox));

    // Clicking Cancel dismisses without archiving.
    (byTestId(mounted.result(), 'btn-cancel-archive-suite-s-1').props.onClick as () => void)();
    mounted.flush();
    expect(onArchive).not.toHaveBeenCalled();
    expect(findElements(mounted.result(), (el) => el.props['data-testid'] === 'eval-archive-confirm-s-1')).toHaveLength(0);

    // Confirming calls onArchive once.
    (byTestId(mounted.result(), 'btn-archive-suite-s-1').props.onClick as () => void)();
    mounted.flush();
    await (byTestId(mounted.result(), 'btn-confirm-archive-suite-s-1').props.onClick as () => Promise<void>)();
    mounted.flush();
    expect(onArchive).toHaveBeenCalledTimes(1);
    expect(onArchive).toHaveBeenCalledWith('s-1');
    mounted.unmount();
  });

  it('toggles Show hidden sets, loads archived suites, and restores via restoreEvalSuite', async () => {
    const active = makeSuite({ suiteId: 's-active', name: 'Active set' });
    const archived = makeSuite({
      suiteId: 's-hidden',
      name: 'Old billing set',
      archivedAt: '2026-12-20T00:00:00Z',
    });
    const restored = { ...archived, archivedAt: null };
    mocks.requestJson.mockResolvedValue({ suites: [active, archived] });
    mocks.restoreEvalSuite.mockResolvedValue({ restored: true, suiteId: 's-hidden', suite: restored });
    const onRestored = vi.fn();

    const mounted = mountComponent(TaskSetsDrawer, {
      open: true,
      suites: [active],
      canRun: true,
      onClose: noop,
      onRun: noop,
      onArchive: vi.fn(),
      onRestored,
    });

    expect(findElements(mounted.result(), (el) => el.props['data-testid'] === 'eval-hidden-suites-section')).toHaveLength(0);
    await (byTestId(mounted.result(), 'eval-toggle-show-hidden').props.onChange as (e: { target: { checked: boolean } }) => Promise<void>)({
      target: { checked: true },
    });
    mounted.flush();

    expect(mocks.requestJson).toHaveBeenCalledWith('/api/v1/evals/suites?includeArchived=1');
    expect(textOf(byTestId(mounted.result(), 'eval-suite-archived-s-hidden'))).toContain('Old billing set');

    await (byTestId(mounted.result(), 'btn-restore-suite-s-hidden').props.onClick as () => Promise<void>)();
    mounted.flush();
    expect(mocks.restoreEvalSuite).toHaveBeenCalledWith('s-hidden');
    expect(onRestored).toHaveBeenCalledWith(restored);
    expect(findElements(mounted.result(), (el) => el.props['data-testid'] === 'eval-suite-archived-s-hidden')).toHaveLength(0);
    mounted.unmount();
  });
});

describe('Item #75 (ev3): fixed example task and own-code upload/paste form', () => {
  it('wraps the example task check inside test(...) so a correct answer passes', () => {
    expect(EXAMPLE_TASK_TEST_CODE).toContain("test('returns uppercase output', () => {");
    const draft = createBlankTaskDraft(1);
    expect(draft.testCode).toBe(EXAMPLE_TASK_TEST_CODE);
    expect(draft.workspaceFiles?.map((f) => f.path)).toEqual(['package.json', 'src/index.ts']);
  });

  it('rejects traversal paths, absolute paths, duplicates, binary bytes, and oversize files', () => {
    expect(validateTaskFileEntry('../secret.ts', 'x', new Set(), 0, 0).ok).toBe(false);
    expect(validateTaskFileEntry('/etc/passwd', 'x', new Set(), 0, 0).ok).toBe(false);
    expect(validateTaskFileEntry('src/index.ts', 'x', new Set(['src/index.ts']), 1, 10).ok).toBe(false);
    expect(validateTaskFileEntry('bin.dat', 'a\0b', new Set(), 0, 0).ok).toBe(false);
    expect(validateTaskFileEntry('big.ts', 'a'.repeat(256 * 1024 + 1), new Set(), 0, 0).ok).toBe(false);

    const ok = validateTaskFileEntry('./src/calc.ts', 'export const x = 1;', new Set(), 0, 0);
    expect(ok).toEqual({ ok: true, path: 'src/calc.ts', bytes: 19 });
  });

  it('renders Upload files (<input type="file" multiple>) and Paste files form and adds a task with testFiles alias', async () => {
    let editedTasks: ReturnType<typeof createBlankTaskDraft>[] = [];
    const launchTasks = {
      set: 'own',
      choose: noop,
      ready: {
        full: { tasks: [], name: 'Starter', suiteId: null, logs: null, hasPrompts: false },
        quick: { tasks: [], name: 'Quick', suiteId: null, logs: null, hasPrompts: false },
      },
      own: { tasks: [], name: '', suiteId: null, logs: null, hasPrompts: false },
      current: { tasks: [], name: '', suiteId: null, logs: null, hasPrompts: false },
      chosen: [],
      opening: null,
      open: async () => {},
      edit: (change: (prev: typeof editedTasks) => typeof editedTasks) => {
        editedTasks = change(editedTasks);
      },
      keepCheck: noop,
      takeLogTasks: noop,
      rename: noop,
      giveReason: noop,
      keepSaved: noop,
      name: 'Own tasks',
    } as unknown as LaunchTasks;

    const uploadHtml = renderToStaticMarkup(
      createElement(TasksCard, {
        tasks: launchTasks,
        suites: [],
        editing: true,
        onEditing: noop,
        canUsePrompts: false,
        initialPanel: 'upload',
      }),
    );
    expect(uploadHtml).toContain('Upload files');
    expect(uploadHtml).toContain('Paste files');
    expect(uploadHtml).toMatch(/<input[^>]*type="file"[^>]*multiple=""[^>]*data-testid="eval-own-upload-starter"|<input[^>]*data-testid="eval-own-upload-starter"[^>]*multiple/);
    expect(uploadHtml).toMatch(/<input[^>]*type="file"[^>]*multiple=""[^>]*data-testid="eval-own-upload-tests"|<input[^>]*data-testid="eval-own-upload-tests"[^>]*multiple/);
    expectPlainCopy(stripTags(uploadHtml));

    // Paste starter + Python test file via the interactive form.
    const mounted = mountComponent(TasksCard, {
      tasks: launchTasks,
      suites: [],
      editing: true,
      onEditing: noop,
      canUsePrompts: false,
      initialPanel: 'paste',
    });
    (byTestId(mounted.result(), 'eval-own-title-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Fix tax rounding' },
    });
    (byTestId(mounted.result(), 'eval-own-prompt-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Round cents half up in tax.py.' },
    });
    (byTestId(mounted.result(), 'eval-own-paste-path').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'tax.py' },
    });
    (byTestId(mounted.result(), 'eval-own-paste-content').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'def round_tax(v):\n    return round(v, 2)\n' },
    });
    mounted.flush();
    (byTestId(mounted.result(), 'btn-own-paste-add').props.onClick as () => void)();
    mounted.flush();

    (byTestId(mounted.result(), 'eval-own-paste-kind').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'test' },
    });
    (byTestId(mounted.result(), 'eval-own-paste-path').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'test_tax.py' },
    });
    (byTestId(mounted.result(), 'eval-own-paste-content').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'from tax import round_tax\nassert round_tax(1.005) == 1.01\n' },
    });
    mounted.flush();
    (byTestId(mounted.result(), 'btn-own-paste-add').props.onClick as () => void)();
    mounted.flush();

    (byTestId(mounted.result(), 'btn-own-add-task').props.onClick as () => void)();
    mounted.flush();

    expect(editedTasks).toHaveLength(1);
    const payload = toCaseInput(editedTasks[0], 0);
    expect(payload.language).toBe('python');
    expect(payload.testRunner).toBe('python');
    expect(payload.workspaceFiles).toEqual([{ path: 'tax.py', content: 'def round_tax(v):\n    return round(v, 2)\n' }]);
    expect(payload.testFiles).toEqual([
      { path: 'test_tax.py', content: 'from tax import round_tax\nassert round_tax(1.005) == 1.01\n' },
    ]);
    expect(payload).not.toHaveProperty('hiddenTests');
    mounted.unmount();

    // Upload files via <input type="file" multiple>.
    const uploadMounted = mountComponent(TasksCard, {
      tasks: launchTasks,
      suites: [],
      editing: true,
      onEditing: noop,
      canUsePrompts: false,
      initialPanel: 'upload',
    });
    const fakeFile = { name: 'util.ts', text: async () => 'export const sum = (a: number, b: number) => a + b;\n' };
    (
      byTestId(uploadMounted.result(), 'eval-own-upload-starter').props.onChange as (e: {
        target: { files: unknown[]; value: string };
      }) => void
    )({ target: { files: [fakeFile], value: 'C:\\fakepath\\util.ts' } });
    await flushPromises();
    uploadMounted.flush();
    expect(renderToStaticMarkup(byTestId(uploadMounted.result(), 'eval-own-starter-list'))).toContain('util.ts');
    uploadMounted.unmount();

    // Expanded TaskList renders editable textareas (not read-only <pre>) and file upload inputs.
    const blank = createBlankTaskDraft(1);
    const listHtml = renderToStaticMarkup(
      createElement(TaskList, {
        tasks: [blank],
        focusTaskId: blank.localId,
        onToggle: noop,
        onChange: noop,
        onRemove: noop,
        onChecked: noop,
      }),
    );
    expect(listHtml).not.toContain('<pre');
    expect(listHtml).toContain(`data-testid="eval-task-upload-starter-${blank.localId}"`);
    expect(listHtml).toContain(`data-testid="eval-task-file-content-${blank.localId}-src/index.ts"`);
    expect(mergeTaskFiles([{ rawPath: 'a.ts', content: '1' }], [], [], 'starter').added).toHaveLength(1);
  });
});

describe('Item #77 (ev4): pre-flight budget warning at >= 90%', () => {
  it('shows a red warning banner and blocks Start run when an enclosing budget is >= 90% used', () => {
    const banner = summarizeBudgetPreflight({
      preflight: {
        ok: false,
        blocked: true,
        scopes: [
          {
            scopeType: 'team',
            scopeId: 't-eng',
            scopeName: 'Platform',
            spentUsd: 92,
            effectiveLimitUsd: 100,
            uncapped: false,
            utilizationPct: 92,
            enforcementMode: 'enforce',
            blocking: true,
          },
        ],
        warnings: [],
      },
      limitUsd: 10,
    });
    expect(banner?.severity).toBe('blocked');
    expect(banner?.lines.join(' ')).toContain('92%');
    expect(banner?.lines.join(' ')).toContain('stopped or switched to a cheaper model');
    expect(banner?.blockProblem).toBeTruthy();

    const html = renderLauncher(
      {},
      {
        evalDefaultMaxBudgetUsd: 25,
        budgetBlocked: true,
        budgetWarnings: [
          {
            scope: 'bu_monthly',
            scopeType: 'bu',
            scopeId: 'bu-core',
            scopeName: 'Engineering',
            severity: 'blocking',
            utilizationPct: 94,
            projectedUtilizationPct: 99,
            message: 'Engineering monthly budget is 94% used.',
          },
        ],
      },
    );
    expect(html).toContain('data-testid="eval-budget-preflight-warning"');
    expect(html).toContain('94% used (99% with this run)');
    expect(html).toContain('stopped or switched to a cheaper model');
    expect(isStartDisabled(html)).toBe(true);
    expectPlainCopy(stripTags(html));
  });

  it('calls fetchEvalPreflight on launcher mount, warns on shadow >= 90%, and returns null when healthy', async () => {
    expect(
      summarizeBudgetPreflight({
        preflight: {
          ok: true,
          blocked: false,
          scopes: [
            {
              scopeType: 'org',
              scopeId: 'org-1',
              scopeName: 'Acme',
              spentUsd: 20,
              effectiveLimitUsd: 500,
              uncapped: false,
              utilizationPct: 4,
              enforcementMode: 'enforce',
              blocking: false,
            },
          ],
          warnings: [],
        },
        limitUsd: 25,
      }),
    ).toBeNull();

    // Renders amber warning (non-blocking) when >= 90% in shadow mode.
    const shadow = summarizeBudgetPreflight({
      preflight: {
        ok: true,
        blocked: false,
        scopes: [
          {
            scopeType: 'team',
            scopeId: 't-1',
            scopeName: 'Core',
            spentUsd: 93,
            effectiveLimitUsd: 100,
            uncapped: false,
            utilizationPct: 93,
            enforcementMode: 'shadow',
            blocking: false,
          },
        ],
        warnings: [],
      },
      limitUsd: 5,
    });
    expect(shadow?.severity).toBe('warning');
    expect(shadow?.blockProblem).toBeNull();

    // Mounting the inner Launcher calls fetchEvalPreflight() and renders the warning after resolving.
    mocks.fetchEvalPreflight.mockResolvedValueOnce({
      ok: false,
      blocked: true,
      scopes: [
        {
          scopeType: 'team',
          scopeId: 't-core',
          scopeName: 'Core',
          spentUsd: 91,
          effectiveLimitUsd: 100,
          uncapped: false,
          utilizationPct: 91,
          enforcementMode: 'enforce',
          blocking: true,
        },
      ],
      blockingScopes: [],
      warnings: [],
      message: null,
    });
    const wrapper = EvalRunLauncherDrawer({
      open: true,
      onClose: noop,
      overview: makeOverview({ evalDefaultMaxBudgetUsd: 25 }),
      catalogModels: ready1pCatalog(),
      onRunCreated: noop,
    }) as ReactElement<EvalRunLauncherDrawerProps>;
    const LauncherFn = wrapper.type as (props: EvalRunLauncherDrawerProps) => ReactElement;
    const mounted = mountComponent(LauncherFn, wrapper.props);
    await Promise.resolve();
    await Promise.resolve();
    mounted.flush();
    expect(mocks.fetchEvalPreflight).toHaveBeenCalledTimes(1);
    const callout = byTestId(mounted.result(), 'eval-budget-preflight-warning');
    expect(callout.props.tone).toBe('bad');
    expect(textOf(callout)).toContain('91%');
    mounted.unmount();
  });
});

describe('Item #80: per-task estimate using catalog prices and per-model attempt caps', () => {
  it('estimates each task individually by size, difficulty, and effort with catalog fallback', () => {
    const catalog = ready1pCatalog();
    const quickTask = toDraft({
      title: 'Small quick task',
      category: 'bug_fix',
      language: 'typescript',
      executionMode: 'agent_workspace',
      promptText: 'Fix typo.',
      taskSet: 'quick',
      workspaceFiles: [{ path: 'a.ts', content: 'export const a = 1;' }],
      testCode: null,
      allowedPackages: [],
      expectedTools: [],
      baseline: null,
    });
    const largeTask = toDraft({
      title: 'Large refactor task',
      category: 'refactor',
      language: 'typescript',
      executionMode: 'agent_workspace',
      promptText: 'Refactor the whole pipeline across modules.',
      workspaceFiles: [{ path: 'pipeline.ts', content: 'x'.repeat(40_000) }],
      testCode: null,
      allowedPackages: [],
      expectedTools: [],
      baseline: null,
    });

    expect(classifyTaskDifficulty(quickTask)).toBe('quick');
    expect(classifyTaskDifficulty(largeTask)).toBe('hard');

    const est = estimateRun(
      [
        { modelId: 'gemini-4-hydrogen', effort: 'medium' },
        { modelId: 'gemini-4-argon', effort: 'high' },
      ],
      2,
      1,
      new Map(),
      { catalog, taskItems: [quickTask, largeTask] },
    );
    expect(est.priced).toBe(2);
    expect(est.unpriced).toBe(0);
    expect(est.catalogPriced).toBe(2);
    expect(est.perTask).toHaveLength(2);
    expect(est.perTask![1].totalUsd).toBeGreaterThan(est.perTask![0].totalUsd * 2);
    expect(est.maxPerAttemptUsd).toBeGreaterThan(est.minPerAttemptUsd!);
    expect(estimatedTasksPerModel(est, 2, est.perTask![0].totalUsd + 0.01)).toBe(1);

    // Per-task summary and per-model attempt cap note render inside the launcher.
    const html = renderLauncher(
      {
        initialSettings: [
          { modelId: 'gemini-4-hydrogen', effort: 'medium' },
          { modelId: 'gemini-4-argon', effort: 'medium' },
        ],
      },
      { evalDefaultMaxBudgetUsd: 25 },
      catalog,
    );
    expect(html).toContain('data-testid="eval-cost-breakdown"');
    expect(html).toContain('Per-task estimate:');
    expect(html).toContain('View per-task estimates');
    expect(html).toContain('data-testid="eval-attempt-cap-note"');
    expect(html).toContain('Per-attempt limit scales by model:');
    expectPlainCopy(stripTags(html));
  });

  it('skips archived suites when checking findSameSuite', () => {
    const cases = makeCases(1);
    const archived = makeSuite({ suiteId: 's-arch', name: 'Starter', archivedAt: '2026-12-20T00:00:00Z', cases });
    expect(findSameSuite([archived], 'Starter', cases)).toBeNull();
  });
});

describe('Release 4 review fixes (launcher, files, RunStates, TaskSetsDrawer, preflight)', () => {
  it('B2: shows "Run what fits" when over limit, sends allowPartial: true when checked, and resets when limit is sufficient or closed', async () => {
    const savedRun = makeStoppedRun({ runId: 'run-partial-1', status: 'queued', maxBudgetUsd: 10 });
    const suite = makeSuite({ suiteId: 'suite-partial', cases: makeCases(12) });
    mocks.createEvalRun.mockResolvedValue(savedRun);
    const onRunCreated = vi.fn();
    const onClose = vi.fn();

    const overview = makeOverview({
      evalDefaultMaxBudgetUsd: 10,
      evalHardMaxBudgetUsd: 25,
      suites: [suite],
      costHistory: [
        { modelId: 'gemini-4-argon', effort: 'medium', avgCostUsd: 0.7, attempts: 6 },
        { modelId: 'gemini-4-carbon', effort: 'medium', avgCostUsd: 0.7, attempts: 6 },
      ],
    });
    const settings = [
      { modelId: 'gemini-4-argon', effort: 'medium' as const },
      { modelId: 'gemini-4-carbon', effort: 'medium' as const },
    ];

    // Default SSR renders unchecked "Run what fits" checkbox and disabled Start run.
    const html = renderLauncher(
      { initialSuiteId: 'suite-partial', initialSettings: settings },
      overview,
    );
    expect(html).toContain('data-testid="eval-allow-partial"');
    expect(html).toContain('Run what fits');
    expect(html).toContain('Starts the run and stops once the limit is reached.');
    expect(html).not.toMatch(/<input[^>]*data-testid="eval-allow-partial"[^>]*checked/);
    expect(isStartDisabled(html)).toBe(true);
    expectPlainCopy(stripTags(html));

    // Checking allowPartial in Launcher enables Start run and submits allowPartial: true.
    const wrapper = EvalRunLauncherDrawer({
      open: true,
      onClose,
      overview,
      catalogModels: ready1pCatalog(),
      initialSuiteId: 'suite-partial',
      initialSettings: settings,
      onRunCreated,
    }) as ReactElement<EvalRunLauncherDrawerProps>;
    const LauncherFn = wrapper.type as (props: EvalRunLauncherDrawerProps) => ReactElement;
    const mounted = mountComponent(LauncherFn, wrapper.props);
    const getBar = () => findElements(mounted.result(), (el) => el.type === LaunchBar)[0];

    expect(getBar().props.showAllowPartial).toBe(true);
    expect(getBar().props.allowPartial).toBe(false);
    expect(getBar().props.problem).toBeTruthy();

    (getBar().props.onAllowPartial as (v: boolean) => void)(true);
    mounted.flush();
    expect(getBar().props.allowPartial).toBe(true);
    expect(getBar().props.problem).toBeNull();
    const enabledBarHtml = renderToStaticMarkup(createElement(LaunchBar, getBar().props as Parameters<typeof LaunchBar>[0]));
    expect(isStartDisabled(enabledBarHtml)).toBe(false);

    // Raising the limit high enough resets allowPartial to false.
    (getBar().props.onLimit as (v: string) => void)('25');
    mounted.flush();
    expect(getBar().props.showAllowPartial).toBe(false);
    expect(getBar().props.allowPartial).toBe(false);

    // Lowering the limit again shows it unchecked; re-checking and starting sends allowPartial: true.
    (getBar().props.onLimit as (v: string) => void)('10');
    mounted.flush();
    expect(getBar().props.showAllowPartial).toBe(true);
    expect(getBar().props.allowPartial).toBe(false);
    (getBar().props.onAllowPartial as (v: boolean) => void)(true);
    mounted.flush();

    // Closing resets allowPartial.
    const drawerEl = byTestId(mounted.result(), 'eval-run-launcher-drawer');
    (drawerEl.props.onClose as () => void)();
    mounted.flush();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(getBar().props.allowPartial).toBe(false);

    // Re-check and launch.
    (getBar().props.onAllowPartial as (v: boolean) => void)(true);
    mounted.flush();
    (getBar().props.onStart as () => void)();
    await flushPromises();
    mounted.flush();

    expect(mocks.createEvalRun).toHaveBeenCalledTimes(1);
    expect(mocks.createEvalRun.mock.calls[0][0]).toMatchObject({
      suiteId: 'suite-partial',
      maxBudgetUsd: 10,
      allowPartial: true,
    });
    expect(onRunCreated).toHaveBeenCalledWith(savedRun);
    mounted.unmount();

    // When pre-flight blocks, Start run remains disabled even if allowPartial is checked.
    const blockedWrapper = EvalRunLauncherDrawer({
      open: true,
      onClose: noop,
      overview: { ...overview, budgetBlocked: true },
      catalogModels: ready1pCatalog(),
      initialSuiteId: 'suite-partial',
      initialSettings: settings,
      onRunCreated: noop,
    }) as ReactElement<EvalRunLauncherDrawerProps>;
    const blockedMounted = mountComponent(LauncherFn, blockedWrapper.props);
    const blockedBar = () => findElements(blockedMounted.result(), (el) => el.type === LaunchBar)[0];
    (blockedBar().props.onAllowPartial as (v: boolean) => void)(true);
    blockedMounted.flush();
    expect(blockedBar().props.problem).toContain('monthly budget');
    blockedMounted.unmount();
  });

  it('B4: shows "Ready (runs in runner)" instead of "Tests already pass" when baselineTestsTotal is 0 and valid', () => {
    const pyTask = {
      ...createBlankTaskDraft(1),
      language: 'python',
      validation: {
        valid: true,
        compilePassed: true,
        baselineCompiles: true,
        compileDiagnostics: [],
        baselineTestsPassed: 0,
        baselineTestsTotal: 0,
        baselineFailsAsExpected: false,
        hallucinations: [],
        durationMs: 12,
        warnings: [],
        error: null,
      },
    };
    const pyHtml = renderToStaticMarkup(
      createElement(TaskList, {
        tasks: [pyTask],
        onToggle: noop,
        onChange: noop,
        onRemove: noop,
        onChecked: noop,
      }),
    );
    expect(pyHtml).toContain('Ready (runs in runner)');
    expect(pyHtml).not.toContain('Tests already pass');
    expectPlainCopy(stripTags(pyHtml));

    const alreadyPassingTask = {
      ...createBlankTaskDraft(2),
      validation: {
        ...pyTask.validation,
        baselineTestsPassed: 2,
        baselineTestsTotal: 2,
        baselineFailsAsExpected: false,
      },
    };
    const passHtml = renderToStaticMarkup(
      createElement(TaskList, {
        tasks: [alreadyPassingTask],
        onToggle: noop,
        onChange: noop,
        onRemove: noop,
        onChecked: noop,
      }),
    );
    expect(passHtml).toContain('Tests already pass');
  });

  it('I1 & M1: caps files at 250,000 bytes, collapses /./, rejects .git, skips file.text() when file.size > 250,000, and checks inline edits', async () => {
    expect(validateTaskFileEntry('edge.ts', 'a'.repeat(250_000), new Set(), 0, 0).ok).toBe(true);
    expect(validateTaskFileEntry('over.ts', 'a'.repeat(250_001), new Set(), 0, 0).ok).toBe(false);
    expect(validateTaskFileEntry('src/./nested/./a.ts', 'x', new Set(), 0, 0)).toEqual({
      ok: true,
      path: 'src/nested/a.ts',
      bytes: 1,
    });
    expect(validateTaskFileEntry('src/./a.ts', 'x', new Set(['src/a.ts']), 1, 1).ok).toBe(false);
    expect(validateTaskFileEntry('.git/config', 'x', new Set(), 0, 0).ok).toBe(false);
    expect(validateTaskFileEntry('sub/.git/HEAD', 'x', new Set(), 0, 0).ok).toBe(false);
    expect(validateTaskFileEntry('.gitignore', 'node_modules\n', new Set(), 0, 0).ok).toBe(true);

    const launchTasks = {
      set: 'own',
      choose: noop,
      ready: {
        full: { tasks: [], name: 'Starter', suiteId: null, logs: null, hasPrompts: false },
        quick: { tasks: [], name: 'Quick', suiteId: null, logs: null, hasPrompts: false },
      },
      own: { tasks: [], name: '', suiteId: null, logs: null, hasPrompts: false },
      current: { tasks: [], name: '', suiteId: null, logs: null, hasPrompts: false },
      chosen: [],
      opening: null,
      open: async () => {},
      edit: noop,
      keepCheck: noop,
      takeLogTasks: noop,
      rename: noop,
      giveReason: noop,
      keepSaved: noop,
      name: 'Own tasks',
    } as unknown as LaunchTasks;

    const textSpy = vi.fn(async () => 'should not be read');
    const hugeFile = { name: 'huge.ts', size: 250_001, text: textSpy };

    const cardMounted = mountComponent(TasksCard, {
      tasks: launchTasks,
      suites: [],
      editing: true,
      onEditing: noop,
      canUsePrompts: false,
      initialPanel: 'upload',
    });
    (
      byTestId(cardMounted.result(), 'eval-own-upload-starter').props.onChange as (e: {
        target: { files: unknown[]; value: string };
      }) => void
    )({ target: { files: [hugeFile], value: 'huge.ts' } });
    await flushPromises();
    cardMounted.flush();
    expect(textSpy).not.toHaveBeenCalled();
    expect(textOf(byTestId(cardMounted.result(), 'eval-own-files-error'))).toContain('250,000');
    cardMounted.unmount();

    const blank = createBlankTaskDraft(1);
    const onChange = vi.fn();
    const listMounted = mountComponent(TaskList, {
      tasks: [blank],
      focusTaskId: blank.localId,
      onToggle: noop,
      onChange,
      onRemove: noop,
      onChecked: noop,
    });
    (
      byTestId(listMounted.result(), `eval-task-upload-starter-${blank.localId}`).props.onChange as (e: {
        target: { files: unknown[]; value: string };
      }) => void
    )({ target: { files: [hugeFile], value: 'huge.ts' } });
    await flushPromises();
    listMounted.flush();
    expect(textSpy).not.toHaveBeenCalled();
    expect(textOf(byTestId(listMounted.result(), `eval-task-file-error-${blank.localId}`))).toContain('250,000');

    // Inline edit exceeding 250,000 chars is blocked and does not call onChange.
    (
      byTestId(listMounted.result(), `eval-task-file-content-${blank.localId}-src/index.ts`).props.onChange as (e: {
        target: { value: string };
      }) => void
    )({ target: { value: 'x'.repeat(250_001) } });
    listMounted.flush();
    expect(onChange).not.toHaveBeenCalled();
    expect(textOf(byTestId(listMounted.result(), `eval-task-file-error-${blank.localId}`))).toContain('250,000');
    listMounted.unmount();
  });

  it('I4 & M5: RunEnded rejects 10.004 on a $10 cap, calls onRefresh on failure, and allows retrying a failed run at the saved cap', async () => {
    const run = makeStoppedRun({ maxBudgetUsd: 10, totalCostUsd: 8.63 });
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    mocks.resumeEvalRun.mockRejectedValueOnce(new Error('Runner failed to start.'));

    const mounted = mountComponent(RunEnded, { run, busy: null, onResumed: noop, onRefresh });
    (byTestId(mounted.result(), 'eval-resume-budget-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '10.004' },
    });
    mounted.flush();
    expect(byTestId(mounted.result(), 'btn-resume-eval-run').props.disabled).toBe(true);

    (byTestId(mounted.result(), 'eval-resume-budget-input').props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '20' },
    });
    mounted.flush();
    expect(byTestId(mounted.result(), 'btn-resume-eval-run').props.disabled).toBe(false);
    (byTestId(mounted.result(), 'btn-resume-eval-run').props.onClick as () => void)();
    await flushPromises();
    mounted.flush();

    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(textOf(byTestId(mounted.result(), 'eval-resume-error'))).toContain('Runner failed to start.');

    // Simulate refreshed failed run at the saved $20 cap: retry at $20 is allowed and omits maxBudgetUsd.
    const failedRun = makeStoppedRun({ status: 'failed', maxBudgetUsd: 20, totalCostUsd: 8.63 });
    mocks.resumeEvalRun.mockResolvedValueOnce({ ...failedRun, status: 'queued' });
    mocks.getEvalRunDetail.mockResolvedValueOnce({ ...failedRun, status: 'queued' });
    mounted.rerender({ run: failedRun, busy: null, onResumed: noop, onRefresh });
    expect(byTestId(mounted.result(), 'eval-resume-budget-input').props.value).toBe('20');
    expect(byTestId(mounted.result(), 'btn-resume-eval-run').props.disabled).toBe(false);
    // Error from prior failed attempt remains visible after same-run refresh.
    expect(textOf(byTestId(mounted.result(), 'eval-resume-error'))).toContain('Runner failed to start.');

    (byTestId(mounted.result(), 'btn-resume-eval-run').props.onClick as () => void)();
    await flushPromises();
    mounted.flush();
    expect(mocks.resumeEvalRun).toHaveBeenLastCalledWith('run-stopped-1', undefined);
    mounted.unmount();
  });

  it('I5 & M6: TaskSetsDrawer does not show green Hidden banner when onDelete fails, and clears state on close', async () => {
    const active = makeSuite({ suiteId: 's-fail', name: 'Protected set' });
    const archived = makeSuite({ suiteId: 's-arch', name: 'Archived set', archivedAt: '2026-12-20T00:00:00Z' });
    mocks.requestJson.mockResolvedValue({ suites: [active, archived] });
    const onDelete = vi.fn().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('Permission denied.'));

    const mounted = mountComponent(TaskSetsDrawer, {
      open: true,
      suites: [active],
      canRun: true,
      onClose: noop,
      onRun: noop,
      onDelete,
    });

    (byTestId(mounted.result(), 'btn-archive-suite-s-fail').props.onClick as () => void)();
    mounted.flush();
    (byTestId(mounted.result(), 'btn-confirm-archive-suite-s-fail').props.onClick as () => void)();
    await flushPromises();
    mounted.flush();

    expect(findElements(mounted.result(), (el) => el.props['data-testid'] === 'eval-suites-notice' || el.props.testId === 'eval-suites-notice')).toHaveLength(0);
    expect(textOf(byTestId(mounted.result(), 'eval-suites-error'))).toContain('Could not hide');
    expect(byTestId(mounted.result(), 'eval-suite-item-s-fail')).toBeTruthy();

    // Also on thrown error:
    (byTestId(mounted.result(), 'btn-confirm-archive-suite-s-fail').props.onClick as () => void)();
    await flushPromises();
    mounted.flush();
    expect(findElements(mounted.result(), (el) => el.props['data-testid'] === 'eval-suites-notice' || el.props.testId === 'eval-suites-notice')).toHaveLength(0);
    expect(textOf(byTestId(mounted.result(), 'eval-suites-error'))).toContain('Permission denied.');

    // Load hidden sets, then close and reopen: fetchedArchived/showHidden/error reset.
    (byTestId(mounted.result(), 'eval-toggle-show-hidden').props.onChange as (e: { target: { checked: boolean } }) => void)({
      target: { checked: true },
    });
    await flushPromises();
    mounted.flush();
    expect(byTestId(mounted.result(), 'eval-suite-archived-s-arch')).toBeTruthy();

    mounted.rerender({ open: false, suites: [active], canRun: true, onClose: noop, onRun: noop, onDelete });
    mounted.rerender({ open: true, suites: [active], canRun: true, onClose: noop, onRun: noop, onDelete });
    expect(findElements(mounted.result(), (el) => el.props.testId === 'eval-suites-error')).toHaveLength(0);
    expect(findElements(mounted.result(), (el) => el.props['data-testid'] === 'eval-hidden-suites-section')).toHaveLength(0);
    mounted.unmount();
  });

  it('I6, M2 & M9: summarizeBudgetPreflight respects autoDowngradeEnabled: false, omits $0 projection, avoids lower-limit hint when already tight, and says monitoring mode', () => {
    const noDowngradeWarn = summarizeBudgetPreflight({
      preflight: {
        ok: true,
        blocked: false,
        autoDowngradeEnabled: false,
        scopes: [
          {
            scopeType: 'team',
            scopeId: 't-1',
            scopeName: 'Core',
            spentUsd: 92,
            effectiveLimitUsd: 100,
            uncapped: false,
            utilizationPct: 92,
            downgradePct: 90,
            hardStopPct: 100,
            enforcementMode: 'enforce',
            blocking: false,
          },
        ],
      },
      limitUsd: 5,
    });
    expect(noDowngradeWarn?.severity).toBe('warning');
    expect(noDowngradeWarn?.blockProblem).toBeNull();

    const noDowngradeHardStop = summarizeBudgetPreflight({
      preflight: {
        autoDowngradeEnabled: false,
        scopes: [
          {
            scopeType: 'team',
            scopeId: 't-1',
            scopeName: 'Core',
            spentUsd: 92,
            effectiveLimitUsd: 100,
            uncapped: false,
            utilizationPct: 92,
            downgradePct: 90,
            hardStopPct: 100,
            enforcementMode: 'enforce',
          },
        ],
      },
      limitUsd: 10,
    });
    expect(noDowngradeHardStop?.severity).toBe('blocked');
    expect(noDowngradeHardStop?.blockProblem).toContain('lower the run limit');

    // Already tight with $0 limit does not print "$0" or suggest lowering the run limit.
    const zeroLimit = summarizeBudgetPreflight({
      preflight: {
        scopes: [
          {
            scopeType: 'team',
            scopeId: 't-1',
            scopeName: 'Core',
            spentUsd: 85,
            effectiveLimitUsd: 100,
            uncapped: false,
            utilizationPct: 85,
            downgradePct: 80,
            hardStopPct: 100,
            enforcementMode: 'enforce',
          },
        ],
      },
      limitUsd: 0,
    });
    expect(zeroLimit?.severity).toBe('blocked');
    const zeroText = zeroLimit?.lines.join(' ') ?? '';
    expect(zeroText).not.toContain('$0');
    expect(zeroText).not.toContain('lower the run limit');
    expect(zeroLimit?.blockProblem).not.toContain('lower the run limit');

    // Shadow enforcement renders "monitoring mode" rather than "shadow mode".
    const monitoring = summarizeBudgetPreflight({
      preflight: {
        scopes: [
          {
            scopeType: 'team',
            scopeId: 't-1',
            scopeName: 'Core',
            spentUsd: 95,
            effectiveLimitUsd: 100,
            uncapped: false,
            utilizationPct: 95,
            enforcementMode: 'shadow',
          },
        ],
      },
      limitUsd: 5,
    });
    expect(monitoring?.lines.join(' ')).toContain('monitoring mode');
    expect(monitoring?.lines.join(' ')).not.toContain('shadow mode');
  });
});
