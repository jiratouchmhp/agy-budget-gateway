import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EvalCaseSchema,
  EvalLogCandidateSchema,
  EvalRunSchema,
  smallestProvableGap,
  type EvalCase,
  type EvalRunDetail,
  type EvalSetting,
  type ModelCatalogEntry,
} from '@agy/shared';

vi.mock('../components/SlideOverDrawer', () => ({
  SlideOverDrawer: ({
    open,
    title,
    subtitle,
    widthClass,
    testId,
    footer,
    children,
  }: {
    open: boolean;
    title: string;
    subtitle?: string;
    widthClass?: string;
    testId?: string;
    footer?: ReactNode;
    children?: ReactNode;
  }) =>
    open
      ? createElement(
          'div',
          { 'data-testid': testId ?? 'mock-drawer', 'data-width': widthClass, 'aria-label': title },
          createElement('h2', null, title),
          subtitle ? createElement('p', { 'data-testid': 'drawer-subtitle' }, subtitle) : null,
          children,
          footer ? createElement('footer', null, footer) : null,
        )
      : null,
}));

import type { EvalOverviewApiResponse } from '../api/evals';
import { EvalRunLauncherDrawer, type EvalRunLauncherDrawerProps } from '../components/models/EvalRunLauncherDrawer';
import { ToastProvider } from '../components/ToastProvider';
import { draftGoal } from '../components/models/evaluations/LogTasksPanel';
import { TaskList } from '../components/models/evaluations/TaskList';
import {
  MIN_RUN_BUDGET_USD,
  NO_PICKS,
  allAtMedium,
  costAgainstLimit,
  countTasks,
  effortChoices,
  estimateRun,
  findSameSuite,
  gridLevels,
  lastRunSettings,
  levelState,
  levelText,
  limitLine,
  offeredPicks,
  orderGridModels,
  pastPrices,
  proofLine,
  roughUsd,
  samePicks,
  savingText,
  savings,
  settingsOf,
  startProblem,
  tasksLine,
  testableModels,
  toCaseInput,
  toDraft,
  toGridModels,
  toggleLevel,
  togglePick,
} from '../components/models/evaluations/launcherModel';

const originalWindow = (globalThis as { window?: unknown }).window;
const noop = () => {};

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
  vi.restoreAllMocks();
});

function stubWindow(reducedMotion = true) {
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
      matchMedia: (query?: string) => ({
        matches: reducedMotion && query === '(prefers-reduced-motion: reduce)',
        addEventListener: noop,
        removeEventListener: noop,
      }),
    },
  });
}

function makeModel(patch: Partial<ModelCatalogEntry> & Pick<ModelCatalogEntry, 'modelId' | 'displayName'>): ModelCatalogEntry {
  return {
    provider: 'google',
    tier: 'flash',
    enabled: true,
    lifecycleStatus: 'active',
    wireProtocol: 'genai',
    egressBoundary: 'in_perimeter_gcp',
    inputUsdPer1m: 0.3,
    outputUsdPer1m: 2.5,
    cachedInputUsdPer1m: 0.075,
    thinkingOutputUsdPer1m: 2.5,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1,
    downgradeTargetModelId: null,
    fallbackModelIds: [],
    lastLiveTestStatus: 'passed',
    routeSyncStatus: 'synced',
    ...patch,
  };
}

function makeCatalog(): ModelCatalogEntry[] {
  return [
    makeModel({
      modelId: 'claude-opus-5-6',
      displayName: 'Claude Opus 5.6',
      provider: 'anthropic',
      tier: 'frontier',
      wireProtocol: 'anthropic',
    }),
    makeModel({
      modelId: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      tier: 'pro',
    }),
    makeModel({
      modelId: 'gemini-4-hydrogen',
      displayName: 'Gemini 4 Hydrogen',
      tier: 'flash',
    }),
    makeModel({
      modelId: 'gemini-helium',
      displayName: 'Gemini Helium',
      tier: 'flash',
    }),
    makeModel({
      modelId: 'gpt-5-external',
      displayName: 'GPT-5 External',
      provider: 'openai',
      tier: 'frontier',
      wireProtocol: 'openai',
      deploymentBackend: 'external_provider_key',
      egressBoundary: 'external_egress',
    }),
  ];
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

function makeStarterKit({ coding = 12, stop = 0, quick = 0 } = {}) {
  return [
    ...makeCases(coding).map((c) => ({ ...c, taskSet: 'full' as const })),
    ...makeCases(stop, { category: 'stop_and_ask', jobType: 'stop_and_ask' }).map((c, i) => ({
      ...c,
      caseId: `stop-${i}`,
      title: `Stop task ${i + 1}`,
      taskSet: 'full' as const,
    })),
    ...makeCases(quick).map((c, i) => ({
      ...c,
      caseId: `quick-${i}`,
      title: `Quick task ${i + 1}`,
      taskSet: 'quick' as const,
    })),
  ];
}

function makeRun(runId: string, createdAt: string, settings: EvalSetting[]): EvalRunDetail {
  const cases = makeCases(12);
  const base = EvalRunSchema.parse({
    runId,
    suiteId: 'suite-1',
    suiteName: 'Starter tasks',
    status: 'completed',
    targetModels: [...new Set(settings.map((s) => s.modelId))],
    settings,
    attempts: 1,
    harness: 'agy',
    harnessVersion: '1.6.4',
    runnerState: 'stopped',
    maxBudgetUsd: 25,
    totalTrials: settings.length * 12,
    completedTrials: settings.length * 12,
    totalCostUsd: 5,
    createdBy: 'admin@acme.example',
    createdAt,
  });
  return {
    ...base,
    cases,
    trials: [],
    leaderboard: [],
    suite: {
      suiteId: 'suite-1',
      name: 'Starter tasks',
      description: '',
      sourceMode: 'scratch',
      containsSocPrompt: false,
      sourceBuId: null,
      expiresAt: null,
      createdBy: 'admin@acme.example',
      createdAt,
      updatedAt: createdAt,
      cases,
    },
  };
}

function makeOverview(patch: Partial<EvalOverviewApiResponse> = {}): EvalOverviewApiResponse {
  return {
    gatewayLive: true,
    socEnabled: true,
    socReplayAvailable: true,
    canRunEvaluations: true,
    canUseSocLogs: true,
    evalDefaultMaxBudgetUsd: 25,
    evalHardMaxBudgetUsd: 50,
    starterKitCaseCount: 12,
    starterKitCases: makeStarterKit({ coding: 12 }),
    suites: [],
    recentRuns: [],
    latestRunDetail: null,
    runnerConfigured: true,
    teamDefault: null,
    costHistory: [],
    ...patch,
  };
}

function renderLauncher(
  props: Partial<EvalRunLauncherDrawerProps> = {},
  overviewPatch: Partial<EvalOverviewApiResponse> = {},
  catalog: readonly ModelCatalogEntry[] = makeCatalog(),
): string {
  stubWindow(true);
  return renderToStaticMarkup(
    createElement(
      ToastProvider,
      null,
      createElement(EvalRunLauncherDrawer, {
        open: true,
        onClose: noop,
        overview: makeOverview(overviewPatch),
        catalogModels: catalog,
        onRunCreated: noop,
        ...props,
      }),
    ),
  );
}

const isStartDisabled = (html: string) => /<button[^>]*data-testid="btn-launch-eval-run"[^>]*disabled/.test(html);
const isPressed = (html: string, testId: string) =>
  new RegExp(`<button[^>]*data-testid="${testId}"[^>]*aria-pressed="true"`).test(html) ||
  new RegExp(`<button[^>]*aria-pressed="true"[^>]*data-testid="${testId}"`).test(html);

describe('launcherModel', () => {
  it('resolves testable models including pilot models accepted by the server', () => {
    const active = makeModel({ modelId: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen' });
    const pilot = makeModel({
      modelId: 'gemini-4-pilot',
      displayName: 'Gemini 4 Pilot (Preview)',
      lifecycleStatus: 'pilot',
    });
    const unaccepted = makeModel({ modelId: 'gemini-other', displayName: 'Other' });
    const list = testableModels([active, pilot, unaccepted], [active, pilot]);
    expect(list.map((m) => m.modelId).sort()).toEqual(['gemini-4-hydrogen', 'gemini-4-pilot']);
    expect(testableModels([active, pilot], []).map((m) => m.modelId)).toEqual(['gemini-4-hydrogen']);

    const grid = toGridModels(list);
    expect(grid.find((m) => m.modelId === 'gemini-4-pilot')?.name).toBe('Gemini 4 Pilot');
    expect(effortChoices(makeModel({ modelId: 'plain', displayName: 'Plain', effortLevels: [] }))).toEqual(['default']);
    expect(levelText('default')).toBe('Standard');
    expect(levelText('xhigh')).toBe('XHigh');
  });

  it('toggles single cells, columns, Medium shortcut, and tracks mixed column state', () => {
    const grid = toGridModels([
      makeModel({ modelId: 'a', displayName: 'A', effortLevels: ['low', 'medium', 'high'] }),
      makeModel({ modelId: 'b', displayName: 'B', effortLevels: ['low', 'medium', 'max'] }),
      makeModel({ modelId: 'c', displayName: 'C', effortLevels: [] }),
    ]);
    expect(gridLevels(grid)).toEqual(['low', 'medium', 'high', 'max']);

    let picks = NO_PICKS;
    expect(levelState(grid, picks, 'medium')).toBe(false);
    picks = togglePick(picks, 'a|medium');
    expect(levelState(grid, picks, 'medium')).toBe('mixed');
    picks = toggleLevel(grid, picks, 'medium');
    expect(levelState(grid, picks, 'medium')).toBe(true);
    expect([...picks].sort()).toEqual(['a|medium', 'b|medium']);
    picks = toggleLevel(grid, picks, 'medium');
    expect(levelState(grid, picks, 'medium')).toBe(false);
    expect(picks.size).toBe(0);

    const med = allAtMedium(grid);
    expect(samePicks(med, new Set(['a|medium', 'b|medium', 'c|default']))).toBe(true);
    expect(settingsOf(grid, med)).toEqual([
      { modelId: 'a', effort: 'medium' },
      { modelId: 'b', effort: 'medium' },
      { modelId: 'c', effort: 'default' },
    ]);
  });

  it('orders selected models first, then priced models, preserving order inside each group', () => {
    const grid = toGridModels([
      makeModel({ modelId: 'unpriced-1', displayName: 'Unpriced 1' }),
      makeModel({ modelId: 'priced-1', displayName: 'Priced 1' }),
      makeModel({ modelId: 'unpriced-2', displayName: 'Unpriced 2' }),
      makeModel({ modelId: 'selected-1', displayName: 'Selected 1' }),
      makeModel({ modelId: 'priced-2', displayName: 'Priced 2' }),
      makeModel({ modelId: 'selected-2', displayName: 'Selected 2' }),
    ]);
    const prices = new Map([
      ['priced-1|medium', 0.2],
      ['priced-2|high', 0.4],
      ['selected-2|low', 0.1],
    ]);
    expect(orderGridModels(grid, new Set(['selected-1', 'selected-2']), prices).map((m) => m.modelId)).toEqual([
      'selected-1',
      'selected-2',
      'priced-1',
      'priced-2',
      'unpriced-1',
      'unpriced-2',
    ]);
  });

  it('maps old default settings to Medium and counts missing ones', () => {
    const grid = toGridModels([
      makeModel({ modelId: 'a', displayName: 'A', effortLevels: ['low', 'medium', 'high'] }),
      makeModel({ modelId: 'b', displayName: 'B', effortLevels: [] }),
    ]);
    const out = offeredPicks(grid, [
      { modelId: 'a', effort: 'default' },
      { modelId: 'b', effort: 'high' },
      { modelId: 'a', effort: 'max' },
      { modelId: 'gone', effort: 'medium' },
    ]);
    expect([...out.picks].sort()).toEqual(['a|medium', 'b|default']);
    expect(out.missing).toBe(2);
  });

  it('reads the newest run by timestamp and falls back to targetModels', () => {
    const older = makeRun('r-1', '2026-12-27T00:00:00Z', [{ modelId: 'gemini-4-neon', effort: 'low' }]);
    const newer = makeRun('r-2', '2026-12-28T00:00:00Z', [{ modelId: 'gemini-helium', effort: 'medium' }]);
    expect(lastRunSettings([older, newer])).toEqual([{ modelId: 'gemini-helium', effort: 'medium' }]);

    const legacy = { ...newer, settings: [], targetModels: ['gemini-4-hydrogen'] };
    expect(lastRunSettings([legacy])).toEqual([{ modelId: 'gemini-4-hydrogen', effort: 'default' }]);
    expect(lastRunSettings([])).toEqual([]);
  });

  it('counts coding, stop-and-ask and untested tasks and describes the set plainly', () => {
    const mixed = [
      ...makeCases(24),
      ...makeCases(4, { category: 'stop_and_ask', jobType: 'stop_and_ask' }),
    ];
    expect(countTasks(mixed)).toEqual({ coding: 24, stop: 4, untested: 0 });
    expect(tasksLine(mixed, 'full')).toBe('24 coding tasks and 4 where the right answer is to stop and ask.');
    expect(tasksLine(makeCases(8), 'quick')).toBe('8 easy tasks. They show if a model works at all.');
    expect(tasksLine([], 'own')).toBe('No task chosen yet.');
  });

  it('prices only settings with enough history and avoids floating-point phantom overages', () => {
    const prices = pastPrices([
      { modelId: 'a', effort: 'low', avgCostUsd: 0.1, attempts: 3 },
      { modelId: 'b', effort: 'low', avgCostUsd: 0.2, attempts: 5 },
      { modelId: 'c', effort: 'low', avgCostUsd: 0.5, attempts: 2 },
      { modelId: 'd', effort: 'low', avgCostUsd: 0, attempts: 10 },
    ]);
    expect([...prices.keys()].sort()).toEqual(['a|low', 'b|low']);

    const est = estimateRun(
      [
        { modelId: 'a', effort: 'low' },
        { modelId: 'b', effort: 'low' },
        { modelId: 'c', effort: 'low' },
      ],
      10,
      1,
      prices,
    );
    expect(est.priced).toBe(2);
    expect(est.unpriced).toBe(1);
    // 0.1 + 0.2 = 0.30000000000000004 in IEEE 754; against a $3 limit this must not be over.
    expect(costAgainstLimit(est.usd, 3)).toEqual({ cost: '$3', over: null });
    expect(costAgainstLimit(25.2, 25)).toEqual({ cost: '$25.20', over: '$0.20' });
    expect(costAgainstLimit(33.4, 25)).toEqual({ cost: '$33', over: '$8' });
    expect(costAgainstLimit(99, Number.POSITIVE_INFINITY)).toEqual({ cost: '$99', over: null });
    expect(roughUsd(0.004)).toBe('$0.004');
  });

  it('orders one-click savings and labels unpriced quick/1-try savings as at least', () => {
    const grid = toGridModels([
      makeModel({ modelId: 'cheap', displayName: 'Cheap' }),
      makeModel({ modelId: 'mid', displayName: 'Mid' }),
      makeModel({ modelId: 'pricey', displayName: 'Pricey' }),
    ]);
    const prices = new Map([
      ['cheap|medium', 0.1],
      ['pricey|high', 1.0],
    ]);
    const ways = savings({
      settings: [
        { modelId: 'cheap', effort: 'medium' },
        { modelId: 'mid', effort: 'medium' },
        { modelId: 'pricey', effort: 'high' },
      ],
      tasks: 28,
      quickTasks: 8,
      tries: 3,
      prices,
      maxUsd: 25,
    });
    expect(ways.map((w) => w.kind)).toEqual(['remove', 'quick', 'one_try']);
    expect(ways.map((w) => savingText(w, grid))).toEqual([
      'Remove Pricey High, saves $84',
      'Use the Quick check, at least $26',
      'Use 1 try, at least $31',
    ]);

    // Quick check allows dropping from 2 to 1 setting.
    const quickWays = savings({
      settings: [
        { modelId: 'cheap', effort: 'medium' },
        { modelId: 'pricey', effort: 'high' },
      ],
      tasks: 8,
      quickTasks: 0,
      tries: 1,
      prices,
      maxUsd: 5,
      minSettings: 1,
    });
    expect(quickWays[0].kind).toBe('remove');

    // When nothing else applies, offer choosing fewer tasks.
    const fallback = savings({
      settings: [
        { modelId: 'cheap', effort: 'medium' },
        { modelId: 'pricey', effort: 'high' },
      ],
      tasks: 28,
      quickTasks: 0,
      tries: 1,
      prices,
      maxUsd: 25,
    });
    expect(fallback).toEqual([{ kind: 'tasks' }]);
  });

  it('writes the proof line from smallestProvableGap and blocks start when required fields fail', () => {
    const gap24 = Math.round((smallestProvableGap(24) ?? 0) * 100);
    expect(proofLine(makeCases(24))).toBe(`A gap smaller than about ${gap24} points could still be luck.`);
    expect(gap24).toBe(33);
    expect(proofLine(makeCases(7))).toBe('Too few tasks to compare models.');
    expect(proofLine(makeCases(8))).toBe('With 8 tasks, most gaps could still be luck.');
    expect(
      proofLine(makeCases(10, { hiddenTestCount: 0, executionMode: 'single_shot' })),
    ).toBe('Past prompts have no tests. You can compare cost and time, not quality.');

    const base = {
      runnerReady: true,
      gatewayReady: true,
      picked: 2,
      quick: false,
      tasks: 12,
      newSet: true,
      limitUsd: MIN_RUN_BUDGET_USD,
      maxUsd: 25,
      reasonMissing: false,
      confirmMissing: false,
    };
    expect(startProblem(base)).toBeNull();
    expect(startProblem({ ...base, runnerReady: false })).toBe('The test runner is not set up yet.');
    expect(startProblem({ ...base, gatewayReady: false })).toBe('The Gateway is not connected.');
    expect(startProblem({ ...base, picked: 0 })).toBe('Pick at least two to compare.');
    expect(startProblem({ ...base, picked: 1 })).toBe('Pick one more to compare.');
    expect(startProblem({ ...base, picked: 1, quick: true })).toBeNull();
    expect(startProblem({ ...base, picked: 21 })).toBe('Pick 20 at most. You have 21.');
    expect(startProblem({ ...base, tasks: 0 })).toBe('Choose at least one task.');
    expect(startProblem({ ...base, tasks: 51 })).toBe('A new set can have up to 50 tasks.');
    expect(startProblem({ ...base, limitUsd: Number.NaN })).toBe('Set a limit from $3 to $25.');
    expect(startProblem({ ...base, limitUsd: 2 })).toBe('Set a limit from $3 to $25.');
    expect(startProblem({ ...base, affordableTasks: 5 })).toContain('pays for about 5 tasks per model');
    expect(startProblem({ ...base, affordableTasks: 5, allowPartial: true })).toBeNull();
    expect(startProblem({ ...base, affordableTasks: 0, allowPartial: true })).toContain('cannot pay for a single task per model');
    expect(startProblem({ ...base, tasks: 3, affordableTasks: 0, allowPartial: true })).toContain('cannot pay for a single task per model');
    expect(startProblem({ ...base, affordableTasks: 5, allowPartial: true, budgetBlockedMessage: 'Budget full.' })).toBe('Budget full.');
    expect(startProblem({ ...base, reasonMissing: true })).toBe('Say why you need these prompts.');
    expect(startProblem({ ...base, confirmMissing: true })).toBe('Confirm first that the prompts may leave Google Cloud.');
  });

  it('reuses identical saved suites and strips hiddenTests from case inputs', () => {
    const cases = makeCases(3);
    const suite = {
      ...makeRun('r-1', '2026-12-28T00:00:00Z', [{ modelId: 'a', effort: 'medium' }]).suite,
      cases: cases.map((c) => ({ ...c, caseId: `copy-${c.caseId}` })).reverse(),
    };
    expect(findSameSuite([suite], 'Starter tasks', cases)?.suiteId).toBe('suite-1');
    expect(findSameSuite([suite], 'Different', cases)).toBeNull();
    expect(findSameSuite([suite], 'Starter tasks', cases.slice(1))).toBeNull();

    const sent = toCaseInput(toDraft(cases[0]), 2);
    expect(sent).toMatchObject({ caseId: 'case-0', hiddenTestCount: 1, sortOrder: 2 });
    expect(sent).not.toHaveProperty('hiddenTests');
    expect(sent).not.toHaveProperty('localId');
    expect(toCaseInput(toDraft({ ...cases[0], hiddenTestCount: 0 }), 0)).not.toHaveProperty('caseId');
  });
});

describe('EvalRunLauncherDrawer', () => {
  it('renders nothing when closed and opens as one wide screen with defaults', () => {
    expect(renderLauncher({ open: false })).not.toContain('eval-run-launcher-drawer');

    const html = renderLauncher();
    expect(html).toContain('data-width="max-w-3xl"');
    expect(html).toContain('New evaluation');
    expect(html).toContain('Click every model and effort level you want to compare.');
    expect(html).toContain('data-testid="eval-settings-grid"');
    expect(html).toContain('data-testid="eval-tasks-card"');
    expect(html).toContain('data-testid="eval-tries-card"');
    expect(html).toContain('data-testid="eval-launch-bar"');
    expect(html).not.toContain('btn-eval-next-step');
    expect(html).toContain('1 to compare');
    expect(html).toContain('3 to test reliability');
    expect(isPressed(html, 'eval-attempts-1')).toBe(true);
    expect(isPressed(html, 'eval-attempts-3')).toBe(false);
    expect(html).toContain('data-testid="eval-budget-cap-input"');
    expect(html).toContain('Runs outside Google Cloud');
  });

  it('shows Full set and Quick check when quick tasks exist, and only the count otherwise', () => {
    const plain = renderLauncher({}, { starterKitCases: makeStarterKit({ coding: 12 }) });
    expect(plain).toContain('12 tasks');
    expect(plain).not.toContain('data-testid="eval-set-quick"');
    expect(plain).toContain('Change tasks');

    const withQuick = renderLauncher(
      {
        initialSettings: [
          { modelId: 'gemini-helium', effort: 'medium' },
          { modelId: 'gemini-4-hydrogen', effort: 'medium' },
          { modelId: 'gemini-4-hydrogen', effort: 'high' },
        ],
      },
      {
        starterKitCases: makeStarterKit({ coding: 24, stop: 4, quick: 8 }),
        costHistory: [
          { modelId: 'gemini-helium', effort: 'medium', avgCostUsd: 0.19, attempts: 6 },
          { modelId: 'gemini-4-hydrogen', effort: 'medium', avgCostUsd: 0.22, attempts: 6 },
          { modelId: 'gemini-4-hydrogen', effort: 'high', avgCostUsd: 0.36, attempts: 6 },
        ],
      },
    );
    expect(withQuick).toContain('data-testid="eval-set-full"');
    expect(withQuick).toContain('data-testid="eval-set-quick"');
    expect(isPressed(withQuick, 'eval-set-full')).toBe(true);
    expect(withQuick).toContain('24 coding tasks and 4 where the right answer is to stop and ask.');
    expect(withQuick).toContain('84 attempts');
    expect(withQuick).toContain('About $20');
    expect(withQuick).toContain('A gap smaller than about 33 points could still be luck.');
    expect(isStartDisabled(withQuick)).toBe(false);

    const quickOne = renderLauncher(
      {
        initialTaskSet: 'quick',
        initialSettings: [{ modelId: 'gemini-helium', effort: 'medium' }],
      },
      { starterKitCases: makeStarterKit({ coding: 24, quick: 8 }) },
    );
    expect(isPressed(quickOne, 'eval-set-quick')).toBe(true);
    expect(isStartDisabled(quickOne)).toBe(false);

    const fullOne = renderLauncher(
      {
        initialTaskSet: 'full',
        initialSettings: [{ modelId: 'gemini-helium', effort: 'medium' }],
      },
      { starterKitCases: makeStarterKit({ coding: 24, quick: 8 }) },
    );
    expect(fullOne).toContain('Pick one more to compare.');
    expect(isStartDisabled(fullOne)).toBe(true);
  });

  it('shows the short-run message below 8 coding tasks', () => {
    const html = renderLauncher({}, { starterKitCases: makeStarterKit({ coding: 5, stop: 4 }) });
    expect(html).toContain('Too few tasks to compare models.');
  });

  it('uses initialSettings, notes missing ones, and shows shortcuts only when available', () => {
    const newest = makeRun('r-new', '2026-12-28T12:00:00Z', [
      { modelId: 'gemini-helium', effort: 'medium' },
      { modelId: 'gemini-4-hydrogen', effort: 'high' },
    ]);
    const fromRun = renderLauncher(
      {
        initialSettings: [
          { modelId: 'gemini-helium', effort: 'low' },
          { modelId: 'removed-model', effort: 'medium' },
        ],
      },
      {
        recentRuns: [newest],
        teamDefault: {
          modelId: 'gemini-4-neon',
          effort: 'medium',
          displayName: 'Gemini 4 Neon',
          requestSharePct: 55,
        },
      },
    );
    expect(isPressed(fromRun, 'eval-effort-gemini-helium-low')).toBe(true);
    expect(fromRun).toContain('1 of the settings in that run is no longer offered.');
    expect(fromRun).toContain('data-testid="eval-pick-last-run"');
    expect(fromRun).toContain('data-testid="eval-pick-medium"');
    expect(fromRun).toContain('data-testid="eval-pick-team"');
    expect(fromRun).toContain('What my team uses');

    const fresh = renderLauncher();
    expect(fresh).not.toContain('data-testid="eval-pick-last-run"');
    expect(fresh).not.toContain('data-testid="eval-pick-team"');

    // Team default on a removed model is not offered.
    const goneTeam = renderLauncher(
      {},
      {
        teamDefault: {
          modelId: 'retired-model',
          effort: 'medium',
          displayName: 'Retired',
          requestSharePct: 40,
        },
      },
    );
    expect(goneTeam).not.toContain('data-testid="eval-pick-team"');
  });

  it('pre-selects the newest run when initialSettings is omitted', () => {
    const older = makeRun('r-old', '2026-12-27T00:00:00Z', [{ modelId: 'gemini-4-neon', effort: 'high' }]);
    const newer = makeRun('r-new', '2026-12-28T00:00:00Z', [
      { modelId: 'gemini-helium', effort: 'high' },
      { modelId: 'gemini-4-hydrogen', effort: 'low' },
    ]);
    const html = renderLauncher({}, { recentRuns: [older, newer] });
    expect(isPressed(html, 'eval-effort-gemini-helium-high')).toBe(true);
    expect(isPressed(html, 'eval-effort-gemini-4-hydrogen-low')).toBe(true);
    expect(isPressed(html, 'eval-pick-last-run')).toBe(true);
  });

  it('shows search only above 12 models, folds above 8, and puts selected and priced rows on top', () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        makeModel({ modelId: `model-${i}`, displayName: `Model ${i + 1}`, effortLevels: ['low', 'medium', 'high'] }),
      );
    expect(renderLauncher({}, {}, many(2))).not.toContain('data-testid="eval-model-search"');
    const eight = renderLauncher({}, {}, many(8));
    expect(eight).not.toContain('data-testid="eval-models-more"');

    const nine = renderLauncher({}, {}, many(9));
    expect(nine).not.toContain('data-testid="eval-model-search"');
    expect(nine).toContain('Show 3 more models');

    const twelve = renderLauncher(
      {
        initialSettings: [
          { modelId: 'model-1', effort: 'medium' },
          { modelId: 'model-2', effort: 'high' },
        ],
      },
      { costHistory: [{ modelId: 'model-4', effort: 'medium', avgCostUsd: 0.2, attempts: 6 }] },
      many(12),
    );
    expect(twelve).not.toContain('data-testid="eval-model-search"');
    expect(twelve).toContain('Show 6 more models');
    const rows = [...twelve.matchAll(/data-testid="eval-model-row-([^"]+)"/g)].map((m) => m[1]);
    expect(rows.slice(0, 3)).toEqual(['model-2', 'model-1', 'model-4']);
    expect(rows).toHaveLength(6);

    const fourteen = renderLauncher({}, {}, many(14));
    expect(fourteen).toContain('data-testid="eval-model-search"');
    expect(fourteen).toContain('Show 8 more models');

    // Keeps all initially selected rows visible even when more than 6 models are picked.
    const eightPicked = renderLauncher(
      { initialSettings: Array.from({ length: 8 }, (_, i) => ({ modelId: `model-${i}`, effort: 'medium' as const })) },
      {},
      many(10),
    );
    expect(eightPicked).toContain('Show 2 more models');
  });

  it('aligns effort cells to shared column tracks on narrow viewports too', () => {
    const html = renderLauncher();
    const claudeMax = /<button[^>]*data-testid="eval-effort-claude-opus-5-6-max"[^>]*>/.exec(html)?.[0] ?? '';
    expect(claudeMax).toContain('--col-sm:5');
    expect(claudeMax).toContain('--col:6');
    expect(claudeMax).toContain('col-start-(--col-sm)');
  });

  it('renders Standard for models without effort levels and hides the level header when none exist', () => {
    const plain = [
      makeModel({ modelId: 'plain-a', displayName: 'Plain A', effortLevels: [] }),
      makeModel({ modelId: 'plain-b', displayName: 'Plain B', effortLevels: [] }),
    ];
    const html = renderLauncher({}, {}, plain);
    expect(html).toContain('data-testid="eval-effort-plain-a-default"');
    expect(html).toContain('Standard');
    expect(html).not.toContain('For every model');
    expect(html).not.toContain('Click a column title');
  });

  it('disables Start run when over the limit and offers remove and Quick check fixes', () => {
    const html = renderLauncher(
      {
        initialSettings: [
          { modelId: 'gemini-helium', effort: 'medium' },
          { modelId: 'gemini-4-hydrogen', effort: 'medium' },
          { modelId: 'gemini-4-neon', effort: 'high' },
        ],
      },
      {
        evalDefaultMaxBudgetUsd: 25,
        evalHardMaxBudgetUsd: 25,
        starterKitCases: makeStarterKit({ coding: 24, stop: 4, quick: 8 }),
        costHistory: [
          { modelId: 'gemini-helium', effort: 'medium', avgCostUsd: 0.19, attempts: 6 },
          { modelId: 'gemini-4-hydrogen', effort: 'medium', avgCostUsd: 0.22, attempts: 6 },
          { modelId: 'gemini-4-neon', effort: 'high', avgCostUsd: 1.0, attempts: 6 },
        ],
      },
    );
    expect(html).toContain('data-testid="eval-over-limit"');
    expect(html).toContain('About $13 over your $25 limit.');
    expect(html).toContain('data-testid="eval-way-remove"');
    expect(html).toContain('Remove Gemini 4 Neon High, saves $27');
    expect(html).toContain('data-testid="eval-way-quick"');
    expect(isStartDisabled(html)).toBe(true);
    const costBlock = html.slice(html.indexOf('data-testid="eval-cost-estimate"')).slice(0, 320);
    expect(costBlock).toContain('text-bad');
    expect(costBlock).not.toContain('text-secondary-ink');
  });

  it('keeps Start run enabled for unpriced settings when priced cost is within the limit', () => {
    // With catalog list prices populated, settings without past history fall back to list prices.
    const partialWithCatalog = renderLauncher(
      {
        initialSettings: [
          { modelId: 'gemini-4-neon', effort: 'high' },
          { modelId: 'claude-opus-5-6', effort: 'medium' },
        ],
      },
      {
        evalDefaultMaxBudgetUsd: 25,
        starterKitCases: makeStarterKit({ coding: 12 }),
        costHistory: [{ modelId: 'gemini-4-neon', effort: 'high', avgCostUsd: 1.0, attempts: 6 }],
      },
    );
    expect(partialWithCatalog).toContain('About $13');
    expect(partialWithCatalog).toContain('Estimated from list prices.');
    expect(isStartDisabled(partialWithCatalog)).toBe(false);

    const unpricedCatalog = makeCatalog().map((m) =>
      m.modelId === 'claude-opus-5-6'
        ? {
            ...m,
            inputUsdPer1m: 0,
            outputUsdPer1m: 0,
            cachedInputUsdPer1m: 0,
            thinkingOutputUsdPer1m: 0,
          }
        : m,
    );
    const partial = renderLauncher(
      {
        initialSettings: [
          { modelId: 'gemini-4-neon', effort: 'high' },
          { modelId: 'claude-opus-5-6', effort: 'medium' },
        ],
      },
      {
        evalDefaultMaxBudgetUsd: 25,
        starterKitCases: makeStarterKit({ coding: 12 }),
        costHistory: [{ modelId: 'gemini-4-neon', effort: 'high', avgCostUsd: 1.0, attempts: 6 }],
      },
      unpricedCatalog,
    );
    expect(partial).toContain('At least $12');
    expect(partial).toContain('1 of 2 have no listed price.');
    expect(partial).toContain('Your limit may cover only part of the tasks.');
    expect(partial).not.toContain('data-testid="eval-over-limit"');
    expect(isStartDisabled(partial)).toBe(false);

    // Partial estimate above the cap disables Start run.
    const partialOver = renderLauncher(
      {
        initialSettings: [
          { modelId: 'gemini-4-neon', effort: 'high' },
          { modelId: 'claude-opus-5-6', effort: 'medium' },
        ],
      },
      {
        evalDefaultMaxBudgetUsd: 10,
        starterKitCases: makeStarterKit({ coding: 12 }),
        costHistory: [{ modelId: 'gemini-4-neon', effort: 'high', avgCostUsd: 1.0, attempts: 6 }],
      },
      unpricedCatalog,
    );
    expect(partialOver).toContain('At least $2 over your $10 limit.');
    expect(isStartDisabled(partialOver)).toBe(true);

    // All unpriced stays enabled too.
    const nonePriced = renderLauncher(
      {
        initialSettings: [
          { modelId: 'claude-opus-5-6', effort: 'medium' },
          { modelId: 'claude-opus-5-6', effort: 'high' },
        ],
      },
      { evalDefaultMaxBudgetUsd: 25 },
      unpricedCatalog,
    );
    expect(nonePriced).toContain('Up to $25');
    expect(nonePriced).toContain('No past price yet.');
    expect(isStartDisabled(nonePriced)).toBe(false);
    expect(limitLine({ usd: 0, priced: 0, unpriced: 2 }, 0, 25)).toBeNull();
  });

  it('keeps runner, gateway, and empty-catalog notes and blocks Start run', () => {
    const noRunner = renderLauncher({}, { runnerConfigured: false });
    expect(noRunner).toContain('data-testid="eval-launcher-no-runner"');
    expect(noRunner).toContain('The test runner is not set up');
    expect(isStartDisabled(noRunner)).toBe(true);

    const noGateway = renderLauncher({}, { gatewayLive: false });
    expect(noGateway).toContain('data-testid="eval-gateway-offline-callout"');
    expect(noGateway).toContain('The Gateway is not connected');
    expect(isStartDisabled(noGateway)).toBe(true);

    const noModels = renderLauncher({}, {}, []);
    expect(noModels).toContain('No model is ready to test.');
    expect(isStartDisabled(noModels)).toBe(true);

    const noTasks = renderLauncher({}, { starterKitCases: [] });
    expect(noTasks).toContain('$0');
    expect(noTasks).not.toContain('Up to $0');
    expect(noTasks).toContain('Choose at least one task.');
    expect(isStartDisabled(noTasks)).toBe(true);
  });

  it('opens the task editor and prompt log panel cleanly and protects external egress', () => {
    const candidate = EvalLogCandidateSchema.parse({
      candidateId: 'cand-1',
      source: 'logs_soc',
      eventTs: '2026-12-27T09:00:00Z',
      servedModel: 'gemini-4-neon',
      suggestedTitle: 'Fix currency rounding',
      errorCode: 'HTTP_429',
    });
    const editHtml = renderLauncher(
      { initialEditingTasks: true },
      {
        starterKitCases: [
          ...makeCases(2).map((c) => ({
            ...c,
            hiddenTests: [{ path: 'hidden/secret.test.ts', content: 'SECRET_HIDDEN_ASSERTION' }],
          })),
        ],
      },
    );
    expect(editHtml).toContain('data-testid="eval-task-list"');
    expect(editHtml).toContain('data-testid="eval-tasks-toggle-all"');
    expect(editHtml).toContain('Task 1');
    expect(editHtml).toContain('Fix a bug');
    expect(editHtml).not.toContain('SECRET_HIDDEN_ASSERTION');

    const logsHtml = renderLauncher({
      initialSourceMode: 'logs',
      initialLogSource: 'logs_soc',
      initialLogCandidates: [candidate],
    });
    expect(logsHtml).toContain('data-testid="eval-task-editor"');
    expect(logsHtml).toContain('data-testid="eval-logs-panel"');
    expect(logsHtml).toContain('data-testid="eval-soc-access-reason"');
    expect(logsHtml).toContain('data-testid="eval-log-candidate-cand-1"');
    expect(logsHtml).toContain('Had errors');
    expect(logsHtml).not.toContain('HTTP_429');
    expect(draftGoal({ ...candidate, repoSlug: 'acme/secret-billing', programmingLanguage: 'python' })).toBe(
      'Create a realistic self-contained python coding task like a ide session.',
    );

    const usageOnly = renderLauncher({ initialSourceMode: 'logs' }, { socReplayAvailable: false });
    expect(usageOnly).not.toContain('data-testid="eval-submode-soc"');

    // Saved SOC prompt suite + external model requires explicit confirmation.
    const socCases = makeCases(2, { hiddenTestCount: 0, executionMode: 'single_shot' });
    const socSuite = {
      ...makeRun('r-soc', '2026-12-28T00:00:00Z', [{ modelId: 'gemini-helium', effort: 'medium' }]).suite,
      suiteId: 'suite-soc',
      name: 'Past prompts (2)',
      sourceMode: 'logs_soc' as const,
      containsSocPrompt: true,
      cases: socCases,
    };
    const needsConfirm = renderLauncher(
      {
        initialSuiteId: 'suite-soc',
        initialSettings: [
          { modelId: 'gemini-helium', effort: 'medium' },
          { modelId: 'gpt-5-external', effort: 'medium' },
        ],
      },
      { suites: [socSuite] },
    );
    expect(needsConfirm).toContain('data-testid="eval-soc-external-egress-warning"');
    expect(needsConfirm).toContain('data-testid="eval-ack-external-egress"');
    expect(isStartDisabled(needsConfirm)).toBe(true);

    const internalOnly = renderLauncher(
      {
        initialSuiteId: 'suite-soc',
        initialSettings: [
          { modelId: 'gemini-helium', effort: 'medium' },
          { modelId: 'gemini-4-hydrogen', effort: 'medium' },
        ],
      },
      { suites: [socSuite] },
    );
    expect(internalOnly).not.toContain('data-testid="eval-soc-external-egress-warning"');
    expect(isStartDisabled(internalOnly)).toBe(false);
  });

  it('supports a select-all header on TaskList when onToggleAll is given', () => {
    const drafts = makeCases(3).map((c) => toDraft(c));
    const renderList = (list: typeof drafts, withAll = true) =>
      renderToStaticMarkup(
        createElement(
          ToastProvider,
          null,
          createElement(TaskList, {
            tasks: list,
            onToggle: noop,
            onToggleAll: withAll ? noop : undefined,
            onChange: noop,
            onRemove: noop,
            onChecked: noop,
          }),
        ),
      );
    const all = renderList(drafts);
    expect(all).toContain('data-testid="eval-tasks-toggle-all"');
    expect(all).toContain('3 of 3 selected');
    expect(all).toMatch(/<input[^>]*data-testid="eval-tasks-toggle-all"[^>]*checked/);

    const some = renderList([drafts[0], { ...drafts[1], selected: false }, drafts[2]]);
    expect(some).toContain('2 of 3 selected');
    expect(some).not.toMatch(/<input[^>]*data-testid="eval-tasks-toggle-all"[^>]*checked/);

    expect(renderList(drafts.slice(0, 1))).not.toContain('data-testid="eval-tasks-toggle-all"');
    expect(renderList(drafts, false)).not.toContain('data-testid="eval-tasks-toggle-all"');
  });
});
