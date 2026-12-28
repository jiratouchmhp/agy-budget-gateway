import { createElement, type ReactNode } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_OPS_SETTINGS,
  EvalCaseSchema,
  EvalLogCandidateSchema,
  EvalRunSchema,
  EvalTrialSchema,
  getRoleCapabilities,
  type EvalCase,
  type EvalEffort,
  type EvalRunDetail,
  type EvalTrial,
  type ModelCatalogEntry,
  type ModelRoutingRulesResponse,
  type OpsSettings,
  type UserRole,
} from '@agy/shared';

vi.mock('../components/SlideOverDrawer', () => ({
  SlideOverDrawer: ({
    open,
    title,
    testId,
    footer,
    children,
  }: {
    open: boolean;
    title: string;
    testId?: string;
    footer?: ReactNode;
    children?: ReactNode;
  }) =>
    open
      ? createElement(
          'div',
          { 'data-testid': testId ?? 'mock-drawer', 'aria-label': title },
          createElement('h2', null, title),
          children,
          footer ? createElement('footer', null, footer) : null,
        )
      : null,
}));

import {
  createEvalRun,
  explainEvalTrial,
  findFailedStart,
  getEvalLogCandidates,
  resumeEvalRun,
  type EvalOverviewApiResponse,
} from '../api/evals';
import { ApprovalsCard } from '../components/guardrails/ApprovalsCard';
import { EvalRunLauncherDrawer } from '../components/models/EvalRunLauncherDrawer';
import { EvalTrialAuditDrawer, attemptOutcome, startingPair } from '../components/models/EvalTrialAuditDrawer';
import { ModelEvaluationsView } from '../components/models/ModelEvaluationsView';
import { effortSeries } from '../components/models/evaluations/TradeoffCard';
import {
  buildEvalView,
  canContinue,
  duration,
  runPhase,
  tokens,
  usd,
} from '../components/models/evaluations/evalModel';
import { draftGoal } from '../components/models/evaluations/LogTasksPanel';
import { estimateRun, findSameSuite, runSize, toCaseInput, toDraft, untestedNote, usualEfforts } from '../components/models/evaluations/launcherModel';
import {
  ModelRoutingView,
  applyEvalRoutingHandoffDraft,
  createRoutingDraft,
  normalizeRoutingModels,
} from '../components/models/ModelRoutingView';
import { ToastProvider } from '../components/ToastProvider';
import { ModelsPage } from '../pages/ModelsPage';
import { RouterProvider } from '../router';
import { ALL_ROUTE_PARAMS, PAGES, allowedViews, parseRoute, routeHref } from '../routes';
import { SessionContext, type Session } from '../session';

const originalFetch = globalThis.fetch;
const originalWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  globalThis.fetch = originalFetch;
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

const noop = () => {};
const noopAsync = async () => {};

function stubWindow(pathname = '/models/evaluations', search = '', reducedMotion = false) {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: { pathname, search, hash: '', origin: 'https://console.acme.example' },
      history: { replaceState: noop, pushState: noop },
      addEventListener: noop,
      removeEventListener: noop,
      scrollTo: noop,
      matchMedia: (query?: string) => ({
        matches: reducedMotion && query === '(prefers-reduced-motion: reduce)',
        addEventListener: noop,
        removeEventListener: noop,
      }),
    },
  });
}

function makeSession(role: UserRole = 'org_admin'): Session {
  return {
    capabilities: {
      modelGardenMaasOnly: true,
      allowManagedVaultApiKeys: false,
      gcpProjectId: 'acme-ai-prod',
      billingCycleStartDay: 1,
      orgTimeZone: 'UTC',
      authMode: 'oidc_sso',
    } as Session['capabilities'],
    whoAmI: {
      authenticated: true,
      role,
      email: `${role}@acme.example`,
      displayName: role,
    } as unknown as Session['whoAmI'],
    health: null,
    authMethods: null,
    authMethod: 'oidc',
    localAuthEnabled: false,
    role,
    can: getRoleCapabilities(role),
    access: { role, canTestModels: true, modelGardenMaasOnly: true },
    userId: `usr-${role}`,
    email: `${role}@acme.example`,
    teamId: 'tm-core',
    buId: 'bu-eng',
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

function renderApp(
  node: ReactNode,
  role: UserRole = 'org_admin',
  pathname = '/models/evaluations',
  search = '',
  reducedMotion = false,
): string {
  stubWindow(pathname, search, reducedMotion);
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

function makeCatalogModels(): ModelCatalogEntry[] {
  return [
    {
      modelId: 'gemini-4-carbon',
      displayName: 'Gemini 4 Carbon',
      provider: 'google',
      tier: 'frontier',
      enabled: true,
      lifecycleStatus: 'active',
      wireProtocol: 'genai',
      egressBoundary: 'in_perimeter_gcp',
      inputUsdPer1m: 5.0,
      outputUsdPer1m: 20.0,
      cachedInputUsdPer1m: 1.25,
      thinkingOutputUsdPer1m: 20.0,
      longContextThreshold: 1_000_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: null,
      fallbackModelIds: [],
      lastLiveTestStatus: 'passed',
      routeSyncStatus: 'synced',
    },
    {
      modelId: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      provider: 'google',
      tier: 'pro',
      enabled: true,
      lifecycleStatus: 'active',
      wireProtocol: 'genai',
      egressBoundary: 'in_perimeter_gcp',
      inputUsdPer1m: 1.25,
      outputUsdPer1m: 10.0,
      cachedInputUsdPer1m: 0.3125,
      thinkingOutputUsdPer1m: 10.0,
      longContextThreshold: 1_000_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: null,
      fallbackModelIds: [],
      lastLiveTestStatus: 'passed',
      routeSyncStatus: 'synced',
    },
    {
      modelId: 'gemini-4-hydrogen',
      displayName: 'Gemini 4 Hydrogen',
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
    },
    {
      modelId: 'gpt-5-external',
      displayName: 'GPT-5 External',
      provider: 'openai',
      tier: 'frontier',
      enabled: true,
      lifecycleStatus: 'active',
      wireProtocol: 'openai',
      deploymentBackend: 'external_provider_key',
      egressBoundary: 'external_egress',
      inputUsdPer1m: 4.0,
      outputUsdPer1m: 16.0,
      cachedInputUsdPer1m: 1.0,
      thinkingOutputUsdPer1m: 16.0,
      longContextThreshold: 200_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: null,
      fallbackModelIds: [],
      lastLiveTestStatus: 'passed',
      routeSyncStatus: 'synced',
    },
  ];
}

const JOBS = ['bug_fix', 'unit_testing', 'refactor', 'sql_schema', 'grounded_sdk', 'security'];

function makeCases(count = 12): EvalCase[] {
  return Array.from({ length: count }, (_, i) =>
    EvalCaseSchema.parse({
      caseId: `case-${i}`,
      suiteId: 'suite-1',
      title: `Task number ${i + 1}`,
      category: JOBS[Math.floor(i / 2) % JOBS.length],
      jobType: JOBS[Math.floor(i / 2) % JOBS.length],
      language: 'python',
      promptText: 'Fix it so that every test passes.',
      sortOrder: i,
      hiddenTestCount: 1,
      testRunner: 'python',
    }),
  );
}

function makeTrial(patch: Partial<EvalTrial> & Pick<EvalTrial, 'caseId' | 'modelId' | 'status'>): EvalTrial {
  const effort = patch.effort ?? 'default';
  const attempt = patch.attempt ?? 1;
  return EvalTrialSchema.parse({
    trialId: `${patch.caseId}-${patch.modelId}-${effort}-${attempt}`,
    runId: 'run-1',
    costUsd: 0.1,
    latencyMs: 60_000,
    ...patch,
  });
}

interface SettingSpec {
  modelId: string;
  effort: EvalEffort;
  /** Tasks this setting solves, from the easiest. */
  solves: number;
  cost: number;
  seconds: number;
}

const SPECS: SettingSpec[] = [
  { modelId: 'gemini-4-hydrogen', effort: 'low', solves: 3, cost: 0.04, seconds: 35 },
  { modelId: 'gemini-4-hydrogen', effort: 'medium', solves: 10, cost: 0.09, seconds: 70 },
  { modelId: 'gemini-4-hydrogen', effort: 'high', solves: 10, cost: 0.19, seconds: 140 },
  { modelId: 'gemini-4-neon', effort: 'low', solves: 4, cost: 0.1, seconds: 60 },
  { modelId: 'gemini-4-neon', effort: 'medium', solves: 10, cost: 0.21, seconds: 110 },
  { modelId: 'gemini-4-neon', effort: 'high', solves: 11, cost: 0.44, seconds: 250 },
];

function makeRun(patch: Partial<EvalRunDetail> = {}, specs = SPECS): EvalRunDetail {
  const cases = makeCases();
  const run = EvalRunSchema.parse({
    runId: 'run-1',
    suiteId: 'suite-1',
    suiteName: 'Coding tasks',
    status: 'completed',
    targetModels: [...new Set(specs.map((s) => s.modelId))],
    settings: specs.map(({ modelId, effort }) => ({ modelId, effort })),
    attempts: 3,
    harness: 'agy',
    harnessVersion: '1.6.4',
    runnerState: 'stopped',
    maxBudgetUsd: 25,
    totalTrials: specs.length * 36,
    completedTrials: specs.length * 36,
    totalCostUsd: 21.4,
    createdBy: 'org_admin@acme.example',
    createdAt: '2026-12-28T10:00:00Z',
  });
  return {
    ...run,
    cases,
    suite: {
      suiteId: 'suite-1',
      name: 'Coding tasks',
      description: '',
      sourceMode: 'scratch',
      containsSocPrompt: false,
      sourceBuId: null,
      expiresAt: null,
      createdBy: 'org_admin@acme.example',
      createdAt: '2026-12-28T10:00:00Z',
      updatedAt: '2026-12-28T10:00:00Z',
      cases,
    },
    trials: specs.flatMap((s) =>
      cases.flatMap((c, i) =>
        [1, 2, 3].map((attempt) =>
          makeTrial({
            caseId: c.caseId,
            modelId: s.modelId,
            effort: s.effort,
            attempt,
            status: i < s.solves ? 'passed' : 'failed',
            costUsd: s.cost,
            latencyMs: s.seconds * 1000,
            inputTokens: 40_000,
            outputTokens: 1_000,
            stepsCount: 14,
            testsPassed: i < s.solves ? 4 : 2,
            testsTotal: 4,
            testsFailedNames: i < s.solves ? [] : ['test_keeps_order', 'test_empty_cursor'],
            finalDiff: `--- a/page.py\n+++ b/page.py\n-old\n+written by ${s.modelId} ${s.effort}`,
          }),
        ),
      ),
    ),
    leaderboard: [],
    ...patch,
  };
}

/** A run from before evaluations moved to the Antigravity CLI: no effort, one attempt, two tasks. */
function makeOldRun(): EvalRunDetail {
  const base = makeRun();
  const old: Array<[string, number, number]> = [
    ['gemini-4-hydrogen', 0.053, 22],
    ['gemini-4-carbon', 0.06, 25],
    ['gemini-4-neon', 0.121, 36],
  ];
  return {
    ...base,
    harness: 'builtin',
    harnessVersion: null,
    runnerState: null,
    attempts: 1,
    totalTrials: 6,
    completedTrials: 6,
    totalCostUsd: 0.47,
    cases: base.cases.slice(0, 2),
    targetModels: old.map(([id]) => id),
    settings: old.map(([modelId]) => ({ modelId, effort: 'default' as const })),
    trials: old.flatMap(([modelId, costUsd, seconds]) =>
      base.cases.slice(0, 2).map((c) =>
        makeTrial({ caseId: c.caseId, modelId, status: 'passed', costUsd, latencyMs: seconds * 1000, turnsCount: 5 }),
      ),
    ),
  };
}

function makeOverview(run: EvalRunDetail | null, patch: Partial<EvalOverviewApiResponse> = {}): EvalOverviewApiResponse {
  return {
    gatewayLive: true,
    socEnabled: true,
    socReplayAvailable: true,
    canRunEvaluations: true,
    canUseSocLogs: true,
    evalDefaultMaxBudgetUsd: 10,
    evalHardMaxBudgetUsd: 25,
    starterKitCaseCount: 12,
    starterKitCases: makeCases(),
    suites: run ? [run.suite] : [],
    recentRuns: run ? [run] : [],
    latestRunDetail: run,
    runnerConfigured: true,
    teamDefault: null,
    costHistory: [],
    ...patch,
  };
}

const view = (run: EvalRunDetail | null, patch: Partial<EvalOverviewApiResponse> = {}, role: UserRole = 'org_admin') =>
  renderApp(
    createElement(ModelEvaluationsView, {
      initialOverview: makeOverview(run, patch),
      initialModels: makeCatalogModels(),
    }),
    role,
    '/models/evaluations',
    '',
    true,
  );

const launcher = (props: Partial<Parameters<typeof EvalRunLauncherDrawer>[0]> = {}, patch: Partial<EvalOverviewApiResponse> = {}) =>
  renderApp(
    createElement(EvalRunLauncherDrawer, {
      open: true,
      onClose: noop,
      overview: makeOverview(null, patch),
      catalogModels: makeCatalogModels(),
      onRunCreated: noop,
      ...props,
    }),
  );

const EFFORT_WORDS = /\b(Low|Medium|High|XHigh|Max|Default)\b/;

describe('Evaluations page', () => {
  it('invites a first run, and hides the buttons from people who cannot run one', () => {
    const html = view(null);
    expect(html).toContain('data-testid="eval-empty"');
    expect(html).toContain('Run the 12-task comparison');
    expect(view(null, {}, 'finops_viewer')).not.toContain('data-testid="eval-empty-start-scratch"');
  });

  it('says what is missing when the test runner is not configured, and still opens finished runs', () => {
    const none = view(null, { runnerConfigured: false });
    expect(none).toContain('Set up the test runner first');
    expect(none).toContain('Operations &gt; Evaluation runner');
    expect(none).not.toContain('data-testid="eval-empty"');

    const old = view(makeRun(), { runnerConfigured: false });
    expect(old).toContain('New evaluations are off');
    expect(old).toContain('data-testid="eval-answer"');
    // An API from before the upgrade does not send the field at all.
    expect(view(null, { runnerConfigured: undefined })).toContain('Set up the test runner first');
  });

  it('shows a starting run without results', () => {
    const run = makeRun({ status: 'queued', runnerState: 'starting', completedTrials: 0, totalCostUsd: 0 });
    run.trials = run.trials.map((t) => ({ ...t, status: 'pending' as const }));
    const html = view(run);
    expect(html).toContain('data-testid="eval-starting"');
    expect(html).toContain('You can close this page');
    expect(html).not.toContain('data-testid="eval-answer"');
  });

  it('shows progress and money spent while a run is going, and never an early winner', () => {
    const run = makeRun({ status: 'running', runnerState: 'running', totalCostUsd: 3.2 });
    run.trials = run.trials.map((t) => (t.attempt === 3 ? { ...t, status: 'pending' as const } : t));
    const html = view(run);
    expect(html).toContain('Run in progress');
    expect(html).toContain('Results appear when it ends.');
    expect(html).not.toContain('winner');
    expect(html).toContain('No result');
    expect(html).toMatch(/144(<\/span>)+ of 216/);
    expect(html).toContain('$3.20');
    expect(html).toContain('of $25');
    expect(html).toContain('data-testid="btn-cancel-eval-run"');
    expect(html).not.toContain('Best value on these tasks');
    expect(view(run, {}, 'finops_viewer')).not.toContain('data-testid="btn-cancel-eval-run"');
  });

  it('names the winner, the top score and what the team uses today', () => {
    const teamDefault = { modelId: 'gemini-4-neon', effort: 'medium' as const, displayName: 'Gemini 4 Neon', requestSharePct: 61 };
    const html = view(makeRun(), { teamDefault });
    expect(html).toContain('Best value on these tasks');
    expect(html).toContain('Gemini 4 Hydrogen at Medium effort');
    expect(html).toContain('Highest score');
    expect(html).toContain('Most used in your organization');
    expect(html).toContain('which your organization used most in the last 30 days');
    expect(html).not.toMatch(/your team/i);
    expect(html).toContain('57% less per task');
    expect(html).toContain('12 tasks × 3 attempts');
    expect(html).toContain('Antigravity CLI 1.6.4');
    expect(html).toContain('Finished · $21.40');
    for (const id of ['eval-tradeoff', 'eval-effort-worth', 'eval-jobs', 'eval-settings']) {
      expect(html).toContain(`data-testid="${id}"`);
    }
    expect(html).toContain('All settings, ranked');
    expect(html).toContain('data-beaten="true"');
    expect(html).toContain('data-testid="btn-handoff-routing"');
    expect(html).toContain('Use Hydrogen when a budget runs low');
    expect(html).toContain('Effort is not changed.');
    expect(html).not.toContain('fallback model');
    expect(html).toContain('Attempts solved');
    expect(html).not.toContain('Tasks solved');
    expect(html).toContain('another setting is as good or better on both score and cost');
  });

  it('uses the fastest good setting for the third card when the team setting was not tested', () => {
    const v = buildEvalView(makeRun(), makeCatalogModels(), {
      modelId: 'gemini-4-carbon',
      effort: 'high',
      displayName: 'Gemini 4 Carbon',
      requestSharePct: 80,
    });
    // Medium is both the best value and the fastest, so the two titles share one card.
    expect(v.cards.map((c) => c.title)).toEqual(['Best value, fastest with a similar score', 'Highest score']);
    expect(v.cards[0].highlight).toBe(true);
  });

  it('says which steps in effort pay off', () => {
    const html = view(makeRun());
    const step = (id: string) => html.slice(html.indexOf(`data-testid="eval-step-${id}"`)).slice(0, 1600);
    expect(step('medium')).toContain('Solves more');
    expect(step('medium')).toContain('+21 solved');
    expect(step('high')).toContain('No clear gain');
    expect(html).toContain('2,000 tasks');
    expect(html).toContain('$180');
  });

  it('draws one line per model from low to high effort, with the winner ringed', () => {
    const v = buildEvalView(makeRun(), makeCatalogModels(), null);
    const series = effortSeries(v, 'cost');
    expect(series.map((s) => s.points.map((p) => p.label))).toEqual([
      ['Low', 'Medium', 'High'],
      ['Low', 'Medium', 'High'],
    ]);
    expect(series.flatMap((s) => s.points).filter((p) => p.ring).map((p) => p.id)).toEqual(['gemini-4-hydrogen|medium']);
    expect(effortSeries(v, 'time').find((s) => s.id === 'gemini-4-hydrogen')?.points[0].x).toBe(35_000);
    expect(new Set(series.map((s) => s.color)).size).toBe(2);
  });

  it('opens an old run as a small run without effort words', () => {
    const html = view(makeOldRun());
    expect(html).toContain('Not enough results to pick a winner');
    expect(html).toContain('All three models solved both tasks');
    expect(html).toContain('Cheapest and fastest');
    expect(html).toContain('2 of 2');
    expect(html).toContain('$0.053');
    expect(html).toContain('Older run');
    expect(html).toContain('Run the 12-task comparison');
    expect(html).not.toContain('Best value');
    expect(html).not.toContain('ranked');
    expect(html).not.toContain('data-testid="eval-effort-worth"');
    expect(html.replace(/<[^>]*>/g, ' ')).not.toMatch(EFFORT_WORDS);
  });

  it('shows past prompts as answered, never as solved, and names no winner', () => {
    const run = makeRun();
    run.cases = run.cases.map((c) => ({ ...c, hiddenTestCount: 0, executionMode: 'single_shot' as const }));
    const html = view(run);
    expect(html).toContain('data-testid="eval-untested"');
    expect(html).toContain('Answered, not tested');
    expect(html).toContain('no tests, so this run cannot say which setting is better');
    expect(html).toContain('36 of 36');
    expect(html).toContain('$0.44');
    for (const gone of ['eval-settings', 'eval-tradeoff', 'eval-effort-worth', 'eval-jobs', 'btn-handoff-routing']) {
      expect(html).not.toContain(`data-testid="${gone}"`);
    }
    expect(html).not.toMatch(/Best value|Solved|solved/);
    // The same tasks in an older run keep their scores.
    expect(view({ ...run, harness: 'builtin' })).toContain('Best value on these tasks');
  });

  it('keeps past prompts out of the score when other tasks have tests', () => {
    const run = makeRun();
    const plain = buildEvalView(run, makeCatalogModels(), null);
    const prompt = { ...run.cases[0], caseId: 'prompt-1', hiddenTestCount: 0, executionMode: 'single_shot' as const };
    run.cases = [...run.cases, prompt];
    run.trials = [...run.trials, makeTrial({ caseId: 'prompt-1', modelId: 'gemini-4-hydrogen', effort: 'low', status: 'passed', costUsd: 9 })];
    const v = buildEvalView(run, makeCatalogModels(), null);
    expect(v.results).toEqual(plain.results);
    expect(v.headline).toBe(plain.headline);
    expect(v.untested).toMatchObject([{ attempts: 1, answered: 1, costPerTaskUsd: 9 }]);
    expect(v.untestedTasks).toBe(1);
    expect(view(run)).toContain('1 task without tests');
  });

  it('gives a cheapest or fastest label only to the lowest number of the whole run', () => {
    const specs: SettingSpec[] = [
      { modelId: 'gemini-4-neon', effort: 'low', solves: 4, cost: 0.3, seconds: 100 },
      { modelId: 'gemini-4-neon', effort: 'medium', solves: 4, cost: 0.4, seconds: 110 },
      { modelId: 'gemini-4-neon', effort: 'high', solves: 4, cost: 0.5, seconds: 120 },
      { modelId: 'gemini-4-hydrogen', effort: 'low', solves: 3, cost: 0.03, seconds: 20 },
    ];
    const small = makeRun({}, specs);
    small.cases = small.cases.slice(0, 4);
    small.trials = small.trials.filter((t) => small.cases.some((c) => c.caseId === t.caseId) && t.attempt === 1);
    const v = buildEvalView(small, makeCatalogModels(), null);
    expect(v.best).toBeNull();
    expect(v.cards.map((c) => c.title)).toEqual(['', '', '']);
  });

  it('gives no verdict, no monthly cost and only an early look without a winner', () => {
    const run = makeRun({ attempts: 1 });
    run.trials = run.trials.filter((t) => t.attempt === 1);
    const html = view(run);
    expect(html).toContain('What more effort changed');
    expect(html).toContain('do not plan spend with these numbers');
    expect(html).not.toMatch(/Solves more|Solves less|No clear gain|Worth it|Monthly cost/);
    expect(html).toContain('Early look by type of work');
    expect(html).not.toContain('Cheapest setting for each type of work');
  });

  it('says when no setting solved every task of a job type', () => {
    const run = makeRun({}, SPECS.filter((s) => s.solves !== 11));
    run.trials = run.trials.map((t) => (t.caseId === 'case-0' && t.attempt === 1 ? { ...t, status: 'failed' as const } : t));
    const html = view(run);
    const job = html.slice(html.indexOf('data-testid="eval-job-bug_fix"')).slice(0, 1500);
    expect(html).toContain('Cheapest setting for each type of work');
    expect(job).toContain('No setting solved all of these. Best so far:');
    expect(job).toContain('5 of 6 solved');
    expect(html).not.toContain('attempts per job type');
  });

  it('counts the tasks of the run in the headline, not only those that finished', () => {
    const run = makeRun({ statusReason: 'Stopped at the spend limit for this run.' }, SPECS.slice(1, 3));
    run.trials = run.trials.map((t) =>
      ['case-0', 'case-1'].includes(t.caseId) ? t : { ...t, status: 'skipped' as const },
    );
    expect(buildEvalView(run, makeCatalogModels(), null).headline).toBe('Both settings solved the 2 tasks that finished, of 12');
  });

  it('explains a run whose test runner is gone and offers to continue it', () => {
    const run = makeRun({ status: 'running', runnerState: 'stopped' });
    run.trials = run.trials.map((t) => (t.attempt === 3 ? { ...t, status: 'pending' as const } : t));
    const html = view(run);
    expect(html).toContain('The test runner stopped');
    expect(html).toContain('Finished attempts are kept. Continue the run to do the rest.');
    expect(html).toContain('data-testid="btn-resume-eval-run"');
    expect(html).toContain('Paused');
    const viewer = view(run, {}, 'finops_viewer');
    expect(viewer).toContain('Someone who can start evaluations can continue it.');
    expect(viewer).not.toContain('data-testid="btn-resume-eval-run"');
    // The same before the first attempt began.
    const queued = { ...run, status: 'queued' as const, completedTrials: 0, trials: run.trials.map((t) => ({ ...t, status: 'pending' as const })) };
    expect(view(queued)).toContain('data-testid="btn-resume-eval-run"');
  });

  it('promises results after a cancel only when some attempt finished', () => {
    const run = makeRun({ status: 'canceled' });
    run.trials = run.trials.map((t) => (t.attempt === 3 ? { ...t, status: 'skipped' as const } : t));
    expect(view(run)).toContain('The results below cover the attempts that finished.');
    run.trials = run.trials.map((t) => ({ ...t, status: 'skipped' as const }));
    const html = view(run);
    expect(html).toContain('216 attempts did not run. No attempt finished.');
    expect(html).not.toContain('results below');
  });

  it('says so when nothing was solved', () => {
    const run = makeRun();
    run.trials = run.trials.map((t) => ({ ...t, status: 'failed' as const }));
    const html = view(run);
    expect(html).toContain('No setting solved a task');
    expect(html).toContain('data-testid="btn-see-attempts"');
    expect(html).not.toContain('Best value');
    expect(html).not.toContain('data-testid="eval-tradeoff"');
  });

  it('explains a run that stopped at the spend cap and keeps its results', () => {
    const run = makeRun({ statusReason: 'Stopped at the spend limit for this run.' });
    run.trials = run.trials.map((t) => (t.attempt === 3 ? { ...t, status: 'skipped' as const } : t));
    const html = view(run);
    expect(html).toContain('Stopped at the $25 spend cap');
    expect(html).toContain('72 attempts did not run');
    expect(html).toContain('data-testid="eval-answer"');
    expect(html).toContain('72 attempts ended without a result');
  });

  it('gives the reason when a run did not start, with a way to try again', () => {
    const run = makeRun({ status: 'failed', statusReason: 'The job was not found.', completedTrials: 0 });
    run.trials = run.trials.map((t) => ({ ...t, status: 'pending' as const }));
    const html = view(run);
    expect(html).toContain('The run did not start');
    expect(html).toContain('The job was not found.');
    expect(html).toContain('Try again');
    expect(html).not.toContain('data-testid="eval-answer"');
    expect(canContinue(run)).toBe(true);
    expect(canContinue({ ...run, status: 'canceled' })).toBe(false);
    expect(canContinue({ ...run, harness: 'builtin' })).toBe(false);
  });

  it('tells the states of a run apart', () => {
    const run = makeRun();
    expect(runPhase(run)).toBe('finished');
    expect(runPhase({ ...run, status: 'canceled' })).toBe('canceled');
    expect(runPhase({ ...run, status: 'failed', statusReason: 'Lost' })).toBe('failed');
    expect(runPhase({ ...run, status: 'failed', completedTrials: 0, trials: [] })).toBe('failed_to_start');
    expect(runPhase({ ...run, status: 'running' })).toBe('running');
  });

  it('writes money, time and tokens the way people read them', () => {
    expect([0, 0.0004, 0.053, 0.09, 0.44, 82.1].map(usd)).toEqual(['$0.00', '<$0.001', '$0.053', '$0.09', '$0.44', '$82.10']);
    expect([400, 45_000, 60_000, 70_400, 3_900_000].map(duration)).toEqual(['<1s', '45s', '1m 00s', '1m 10s', '1h 05m']);
    expect([0, 840, 9_100, 92_000, 1_200_000].map(tokens)).toEqual(['0', '840', '9.1K', '92K', '1.2M']);
  });
});

describe('Evaluation launcher', () => {
  it('lists the tasks with their job type and never shows hidden tests', () => {
    const html = launcher();
    expect(html).toContain('data-testid="eval-launcher-step-1"');
    expect(html).toContain('Task number 1');
    expect(html).toContain('Fix a bug');
    expect(html).toContain('1 hidden test file');
    expect(html).toContain('12 tasks chosen');
  });

  it('offers usage and redacted prompts as a source, and asks for a reason before showing prompts', () => {
    const candidate = EvalLogCandidateSchema.parse({
      candidateId: 'cand-1',
      source: 'logs_soc',
      eventTs: '2026-12-27T09:00:00Z',
      servedModel: 'gemini-4-carbon',
      suggestedTitle: 'Fix currency rounding',
    });
    const html = launcher({ initialSourceMode: 'logs', initialLogSource: 'logs_soc', initialLogCandidates: [candidate] });
    expect(html).toContain('Past prompts have no tests. You can compare cost and time, not quality.');
    expect(html).toContain('data-testid="eval-soc-access-reason"');
    expect(html).toContain('data-testid="eval-log-candidate-cand-1"');
    const usageOnly = launcher({ initialSourceMode: 'logs' }, { socReplayAvailable: false });
    expect(usageOnly).not.toContain('data-testid="eval-submode-soc"');
  });

  it('starts with Low, Medium and High on and XHigh off, and counts the attempts', () => {
    const html = launcher({ initialStep: 2, initialEfforts: { 'gemini-4-neon': ['low', 'medium', 'high'] } });
    const pressed = (level: string) =>
      new RegExp(`aria-pressed="(true|false)" data-testid="eval-effort-gemini-4-neon-${level}"`).exec(html)?.[1];
    expect(['low', 'medium', 'high', 'xhigh'].map(pressed)).toEqual(['true', 'true', 'true', 'false']);
    expect(html).toContain('108 attempts');
    expect(html).toContain('12 tasks × 3 settings × 3 attempts');
    expect(html).toContain('Big enough to name a winner');
    expect(usualEfforts(makeCatalogModels().find((m) => m.modelId === 'gemini-4-neon')!)).toEqual(['low', 'medium', 'high']);
    expect(usualEfforts({ ...makeCatalogModels()[0], effortLevels: ['high'] })).toEqual(['high']);
    expect(usualEfforts({ ...makeCatalogModels()[0], modelId: 'text-embedding-9' })).toEqual(['default']);
  });

  it('shows only the hard cap when there is no past price', () => {
    const html = launcher({ initialStep: 2 });
    expect(html).toContain('No past price for these settings yet');
    expect(html).toContain('Costs at most');
    expect(html).toContain('One attempt may spend up to $1.50');
    expect(html).not.toContain('Likely cost');
  });

  it('estimates from past prices and warns when the cap is too low', () => {
    const html = launcher(
      { initialStep: 2, initialEfforts: { 'gemini-4-neon': ['medium', 'high'] } },
      {
        costHistory: [
          { modelId: 'gemini-4-neon', effort: 'medium', avgCostUsd: 0.2, attempts: 36 },
          { modelId: 'gemini-4-neon', effort: 'high', avgCostUsd: 0.4, attempts: 36 },
        ],
      },
    );
    expect(html).toContain('About $21.60');
    expect(html).toContain('This cap will probably stop the run early.');
    expect(html).toContain('Use $24');
  });

  it('says when a run is too small to name a winner', () => {
    expect(launcher({ initialStep: 2, initialAttempts: '1' })).toContain('Three attempts per task would be enough.');
    expect(launcher({ initialStep: 2 }, { starterKitCases: makeCases(3) })).toContain('Use at least 8 tasks and 24 attempts per setting.');
    expect(runSize(12, 6, 3)).toEqual({ total: 216, perSetting: 36, canRank: true, attemptsNeeded: 2 });
    expect(runSize(12, 1, 3).canRank).toBe(false);
    expect(runSize(7, 6, 5).canRank).toBe(false);
  });

  it('keeps the start button off without a test runner', () => {
    const html = launcher({ initialStep: 2 }, { runnerConfigured: false });
    expect(html).toContain('The test runner is not set up');
    expect(html).toMatch(/<button[^>]*data-testid="btn-launch-eval-run"[^>]*disabled/);
    expect(launcher({ initialStep: 2 })).not.toMatch(/<button[^>]*data-testid="btn-launch-eval-run"[^>]*disabled/);
  });

  it('never calls a run of past prompts big enough', () => {
    const prompts = makeCases().map((c) => ({ ...c, hiddenTestCount: 0, executionMode: 'single_shot' as const }));
    const html = launcher({ initialStep: 2 }, { starterKitCases: prompts });
    expect(html).toContain('data-can-rank="false"');
    expect(html).toContain('Past prompts have no tests. You can compare cost and time, not quality.');
    expect(launcher({}, { starterKitCases: prompts })).toContain('Not tested');
    expect(launcher()).not.toContain('Not tested');
    expect(runSize(12, 2, 3, 4)).toEqual({ total: 72, perSetting: 12, canRank: false, attemptsNeeded: null });
    expect(untestedNote([...makeCases(8), prompts[0]])).toBe(
      '1 of 9 tasks have no tests. They show cost and time, and do not count toward a winner.',
    );
    expect(untestedNote(makeCases(2))).toBeNull();
  });

  it('calls a partial price a lower limit and warns about the cap', () => {
    const priced = (attempts: number) =>
      launcher(
        { initialStep: 2, initialEfforts: { 'gemini-4-neon': ['low', 'medium', 'high'] } },
        { costHistory: [{ modelId: 'gemini-4-neon', effort: 'low', avgCostUsd: 0.04, attempts }] },
      );
    expect(priced(12)).toContain('At least $1.44');
    expect(priced(12)).toContain('2 of 3 settings have no past price yet');
    expect(priced(12)).toContain('The cap may stop this run before there is a winner.');
    // One past attempt is not a price.
    expect(priced(1)).toContain('No past price for these settings yet');
    expect(priced(1)).toContain('data-testid="eval-cap-unknown"');
  });

  it('tells what the drafting model gets, and hides raw error codes', () => {
    const candidate = EvalLogCandidateSchema.parse({
      candidateId: 'cand-2',
      source: 'logs_telemetry',
      eventTs: '2026-12-27T09:00:00Z',
      servedModel: 'gemini-4-carbon',
      suggestedTitle: 'Python session, 4 turns',
      errorCode: 'HTTP_429',
    });
    const html = launcher({ initialSourceMode: 'logs', initialLogCandidates: [candidate] });
    expect(html).toMatch(/error codes and the short\s+repository name\. Never what a developer wrote\./);
    expect(html).toContain('Had errors');
    expect(html).not.toContain('HTTP_429');
    expect(draftGoal({ ...candidate, repoSlug: 'acme/secret-billing', programmingLanguage: 'python' })).toBe(
      'Create a realistic self-contained python coding task like a ide session.',
    );
  });

  it('finds the saved copy of the same tasks instead of saving another', () => {
    const cases = makeCases(3);
    const suite = { ...makeRun().suite, name: 'Starter tasks', cases: cases.map((c) => ({ ...c, caseId: `copy-${c.caseId}` })).reverse() };
    expect(findSameSuite([suite], 'Starter tasks', cases)?.suiteId).toBe('suite-1');
    expect(findSameSuite([suite], 'Other name', cases)).toBeNull();
    expect(findSameSuite([suite], 'Starter tasks', cases.slice(1))).toBeNull();
    expect(findSameSuite([suite], 'Starter tasks', [{ ...cases[0], promptText: 'Changed' }, cases[1], cases[2]])).toBeNull();
    expect(launcher()).not.toContain('Coding tasks');
  });

  it('prices only settings that ran before', () => {
    const settings = [
      { modelId: 'a', effort: 'low' as const },
      { modelId: 'a', effort: 'high' as const },
    ];
    const history = [{ modelId: 'a', effort: 'low' as const, avgCostUsd: 0.05, attempts: 4 }];
    expect(estimateRun(settings, 10, 2, history)).toEqual({ usd: 1, priced: 1, unpriced: 1 });
  });

  it('names the task whose hidden tests the server must copy, and nothing else', () => {
    const [starter] = makeCases(1);
    const sent = toCaseInput(toDraft(starter), 4);
    expect(sent).toMatchObject({ caseId: 'case-0', hiddenTestCount: 1, sortOrder: 4 });
    expect(sent).not.toHaveProperty('hiddenTests');
    expect(sent).not.toHaveProperty('localId');
    expect(toCaseInput(toDraft({ ...starter, hiddenTestCount: 0 }), 0)).not.toHaveProperty('caseId');
  });
});

describe('Comparing two attempts', () => {
  const run = makeRun();
  const v = buildEvalView(run, makeCatalogModels(), null);
  const drawer = (start: Parameters<typeof EvalTrialAuditDrawer>[0]['start'], r = run, canExplain = true) =>
    renderApp(
      createElement(EvalTrialAuditDrawer, {
        run: r,
        view: buildEvalView(r, makeCatalogModels(), null),
        start,
        onClose: noop,
        canExplain,
        onExplained: noop,
      }),
    );

  it('starts on a task where the two settings differ', () => {
    const pair = startingPair(v, run, { setting: { modelId: 'gemini-4-hydrogen', effort: 'low' } });
    expect(pair).toEqual({ caseId: 'case-3', left: 'gemini-4-hydrogen|low', right: 'gemini-4-hydrogen|medium', attempt: '1' });
  });

  it('shows both code changes, the hidden tests that failed and the explain button', () => {
    const html = drawer({ setting: { modelId: 'gemini-4-hydrogen', effort: 'low' } });
    expect(html).toContain('written by gemini-4-hydrogen low');
    expect(html).toContain('written by gemini-4-hydrogen medium');
    expect(html).toContain('Hidden tests that failed');
    expect(html).toContain('test_keeps_order');
    expect(html).toContain('2 of 4');
    expect(html).toContain('data-testid="btn-explain-left"');
    expect(html).toContain('Uses one paid model call.');
    expect(html).not.toContain('data-testid="btn-explain-right"');
    expect(drawer({ setting: { modelId: 'gemini-4-hydrogen', effort: 'low' } }, run, false)).not.toContain('btn-explain');
    expect(drawer(null)).toBe(renderApp(null));
  });

  it('shows a saved explanation instead of the button', () => {
    const explained = { ...run, trials: run.trials.map((t) => ({ ...t, explanation: 'It dropped the last row.' })) };
    const html = drawer({ setting: { modelId: 'gemini-4-hydrogen', effort: 'low' } }, explained);
    expect(html).toContain('It dropped the last row.');
    expect(html).toContain('Likely reason, written by AI');
    expect(html).not.toContain('data-testid="btn-explain-left"');
  });

  it('shows the note on a pass that needs a look', () => {
    const note = 'Check this pass by hand. src/a.ts uses the test tools outside a test.';
    const noted = { ...run, trials: run.trials.map((t) => ({ ...t, status: 'passed' as const, failureReason: note })) };
    expect(drawer({ setting: { modelId: 'gemini-4-hydrogen', effort: 'low' } }, noted)).toContain(note);
  });

  it('says how an attempt ended', () => {
    const t = run.trials[0];
    expect(attemptOutcome({ ...t, status: 'failed', errorCode: 'timeout' }).label).toBe('Ran out of time');
    expect(attemptOutcome({ ...t, status: 'failed', errorCode: 'spend_limit' }).label).toBe('Hit its spend limit');
    expect(attemptOutcome({ ...t, wasDowngraded: true }).label).toContain('Not counted');
    expect(attemptOutcome(null).label).toBe('Not run');
    expect(attemptOutcome({ ...t, status: 'passed' }, false).label).toBe('Answered, not tested');
    const untested = { ...run, cases: run.cases.map((c) => ({ ...c, hiddenTestCount: 0 })) };
    const html = drawer({ setting: { modelId: 'gemini-4-hydrogen', effort: 'low' } }, untested);
    expect(html).toContain('Answered, not tested');
    expect(html).not.toContain('btn-explain');
  });
});

describe('Evaluations: API client, routes and handoffs', () => {
  it('sends settings and attempts, and calls resume and explain', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      const body = url.endsWith('/explain')
        ? { explanation: ' It dropped the last row. ' }
        : url.includes('/log-candidates')
          ? { source: 'soc', candidates: [], total: 0 }
          : url.endsWith('/resume')
            ? { run: makeRun({ status: 'queued' }) }
            : makeRun();
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;

    const input = {
      suiteId: 'suite-1',
      settings: [{ modelId: 'gemini-4-neon', effort: 'high' as const }],
      attempts: 3,
      maxBudgetUsd: 10,
    };
    expect((await createEvalRun(input)).runId).toBe('run-1');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual(input);
    expect((await resumeEvalRun('run-1')).status).toBe('queued');
    expect(calls[1]).toMatchObject({ url: '/api/v1/evals/runs/run-1/resume', init: { method: 'POST' } });
    expect(await explainEvalTrial('t/1')).toBe('It dropped the last row.');
    expect(calls[2].url).toBe('/api/v1/evals/trials/t%2F1/explain');

    await getEvalLogCandidates({ source: 'logs_soc', onlyErrors: true }, { accessReason: 'Compare models' });
    expect(calls[3].url).toContain('highErrorOnly=true');
    expect((calls[3].init?.headers as Record<string, string>)['X-AGY-Access-Reason']).toBe('Compare models');
  });

  it('finds the saved run when the runner did not start', async () => {
    const failed = makeRun({ status: 'failed', statusReason: 'No runner' });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ error: 'No runner', code: 'EVAL_RUNNER_START_FAILED' }), { status: 502 });
      }
      return new Response(JSON.stringify(String(input).includes('?') ? { runs: [failed] } : failed), { status: 200 });
    }) as typeof fetch;
    const err = await createEvalRun({ suiteId: 'suite-1', settings: [], attempts: 1 }).catch((e: unknown) => e);
    expect((await findFailedStart(err, 'suite-1'))?.runId).toBe('run-1');
    expect(await findFailedStart(new Error('No runner'), 'suite-1')).toBeNull();
  });

  it('registers models/evaluations route with RBAC gating and handoff query parameters', () => {
    expect(PAGES.models.views.some((v) => v.id === 'evaluations' && v.label === 'Evaluations')).toBe(true);
    expect(ALL_ROUTE_PARAMS).toContain('action');
    expect(ALL_ROUTE_PARAMS).toContain('targetModel');
    expect(ALL_ROUTE_PARAMS).toContain('sourceModel');
    expect(ALL_ROUTE_PARAMS).toContain('shiftPct');
    expect(ALL_ROUTE_PARAMS).toContain('evalRun');

    for (const role of ['org_admin', 'bu_admin', 'team_manager', 'finops_viewer'] as const) {
      expect(
        allowedViews('models', { role, canTestModels: true }).some((v) => v.id === 'evaluations'),
      ).toBe(true);
    }
    for (const role of ['security_auditor', 'developer'] as const) {
      expect(
        allowedViews('models', { role, canTestModels: true }).some((v) => v.id === 'evaluations'),
      ).toBe(false);
    }

    const parsed = parseRoute(
      '/models/routing',
      '?action=apply_downgrade&targetModel=gemini-4-hydrogen&sourceModel=gemini-4-carbon&evalRun=run-eval-1',
    );
    expect(parsed).toEqual({
      page: 'models',
      view: 'routing',
      params: {
        action: 'apply_downgrade',
        targetModel: 'gemini-4-hydrogen',
        sourceModel: 'gemini-4-carbon',
        evalRun: 'run-eval-1',
      },
    });
    expect(
      routeHref({
        page: 'savings',
        view: 'plan',
        params: { targetModel: 'gemini-4-neon', shiftPct: '50', evalRun: 'run-eval-1' },
      }),
    ).toBe('/savings/plan?targetModel=gemini-4-neon&shiftPct=50&evalRun=run-eval-1');
  });

  it('indexes Models → Evaluations keywords in CommandSearchModal', () => {
    const src = readFileSync(
      resolve(import.meta.dirname, '../components/CommandSearchModal.tsx'),
      'utf8',
    );
    expect(src).toContain("'models/evaluations'");
    for (const kw of ['benchmark', 'hallucination', 'coding eval', 'compare models', 'expert agent']) {
      expect(src).toContain(kw);
    }
  });

  it('renders ModelsPage Evaluations tab with New evaluation CTA for runners and hides it for finops_viewer', () => {
    const adminHtml = renderApp(createElement(ModelsPage), 'org_admin', '/models/evaluations');
    expect(adminHtml).toContain('data-testid="models-page"');
    expect(adminHtml).toContain('Evaluations');
    expect(adminHtml).toContain('data-testid="btn-new-evaluation"');

    const viewerHtml = renderApp(createElement(ModelsPage), 'finops_viewer', '/models/evaluations');
    expect(viewerHtml).toContain('Evaluations');
    expect(viewerHtml).not.toContain('data-testid="btn-new-evaluation"');
  });

  it('pre-fills ModelRoutingView draft and shows Callout banner from evaluation handoff URL params', () => {
    const catalog = makeCatalogModels();
    const rules: ModelRoutingRulesResponse = {
      autoDowngradeEnabled: false,
      downgradeThresholdPct: 90,
      defaultDowngradeModelId: null,
      defaultFallbackModelIds: [],
      items: catalog.map((m) => ({
        modelId: m.modelId,
        displayName: m.displayName,
        provider: m.provider,
        tier: m.tier,
        enabled: m.enabled,
        inputUsdPer1m: m.inputUsdPer1m,
        outputUsdPer1m: m.outputUsdPer1m,
        downgradeTargetModelId: null,
        fallbackModelIds: [],
      })),
    };
    const normalized = normalizeRoutingModels(rules, catalog);
    const baseDraft = createRoutingDraft(rules, normalized);

    const handoff = applyEvalRoutingHandoffDraft(baseDraft, normalized, {
      action: 'apply_downgrade',
      targetModel: 'gemini-4-hydrogen',
      sourceModel: 'gemini-4-carbon',
      evalRun: 'run-eval-1',
    });
    expect(handoff).not.toBeNull();
    expect(handoff?.mode).toBe('override');
    expect(handoff?.draft.autoDowngradeEnabled).toBe(true);
    expect(handoff?.draft.overrides['gemini-4-carbon'].downgradeTargetModelId).toBe(
      'gemini-4-hydrogen',
    );

    const html = renderApp(
      createElement(ModelRoutingView, { initialRules: rules, initialModels: catalog }),
      'org_admin',
      '/models/routing',
      '?action=apply_downgrade&targetModel=gemini-4-hydrogen&sourceModel=gemini-4-carbon&evalRun=run-eval-1',
    );
    expect(html).toContain('data-testid="routing-eval-handoff-banner"');
    expect(html).toContain('Pre-filled from model evaluation');
    expect(html).toContain('Gemini 4 Carbon');
    expect(html).toContain('Gemini 4 Hydrogen');
    expect(html).toContain('data-testid="routing-sticky-save-bar"');
  });

  it('renders Default eval budget and Max eval budget cap inputs inside ApprovalsCard', () => {
    const settings: OpsSettings = {
      ...DEFAULT_OPS_SETTINGS,
      evalDefaultMaxBudgetUsd: 3.5,
      evalHardMaxBudgetUsd: 40,
      updatedAt: '2026-12-27T12:00:00Z',
    };
    const html = renderApp(
      createElement(ApprovalsCard, {
        settings,
        canEdit: true,
        onSaved: noop,
        onStale: noopAsync,
      }),
      'org_admin',
      '/budgets/policies',
    );
    expect(html).toContain('Default eval budget (USD)');
    expect(html).toContain('Max eval budget cap (USD)');
    expect(html).toContain('data-testid="ops-eval-default-budget"');
    expect(html).toContain('data-testid="ops-eval-hard-cap"');
    expect(html).toContain('value="3.5"');
    expect(html).toContain('value="40"');
  });
});
