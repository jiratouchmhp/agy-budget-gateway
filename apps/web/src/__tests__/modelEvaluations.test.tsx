import { createElement, type ReactNode } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_OPS_SETTINGS,
  EvalCaseSchema,
  EvalRunSchema,
  EvalTrialSchema,
  getRoleCapabilities,
  settingKey,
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
  recheckEvalRun,
  resumeEvalRun,
  type EvalOverviewApiResponse,
} from '../api/evals';
import { ApprovalsCard } from '../components/guardrails/ApprovalsCard';
import { EvalTrialAuditDrawer, attemptOutcome, startingPair } from '../components/models/EvalTrialAuditDrawer';
import { ModelEvaluationsView } from '../components/models/ModelEvaluationsView';
import { SettingsTable } from '../components/models/evaluations/SettingsTable';
import { effortSeries } from '../components/models/evaluations/TradeoffCard';
import {
  buildEvalView,
  canContinue,
  duration,
  durationTick,
  formatUnknownModelId,
  isTooLowToPick,
  runPhase,
  sideBySide,
  sideBySideRole,
  stepTicks,
  steps,
  timeTicks,
  tokens,
  usd,
} from '../components/models/evaluations/evalModel';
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

const JOBS = ['bug_fix', 'unit_testing', 'refactor', 'sql_schema', 'grounded_sdk', 'security'] as const;

function makeCases(count = 12, taskSet: 'full' | 'quick' = 'full'): EvalCase[] {
  return Array.from({ length: count }, (_, i) =>
    EvalCaseSchema.parse({
      caseId: `case-${taskSet}-${i}`,
      suiteId: 'suite-1',
      title: `Task number ${i + 1}`,
      category: JOBS[Math.floor(i / 2) % JOBS.length],
      jobType: JOBS[Math.floor(i / 2) % JOBS.length],
      taskSet,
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

function makeRun(patch: Partial<EvalRunDetail> = {}, specs = SPECS, taskCount = 12, attempts = 3): EvalRunDetail {
  const cases = makeCases(taskCount);
  const run = EvalRunSchema.parse({
    runId: 'run-1',
    suiteId: 'suite-1',
    suiteName: 'Coding tasks',
    status: 'completed',
    targetModels: [...new Set(specs.map((s) => s.modelId))],
    settings: specs.map(({ modelId, effort }) => ({ modelId, effort })),
    attempts,
    harness: 'agy',
    harnessVersion: '1.6.4',
    runnerState: 'stopped',
    maxBudgetUsd: 25,
    totalTrials: specs.length * taskCount * attempts,
    completedTrials: specs.length * taskCount * attempts,
    totalCostUsd: 21.4,
    createdBy: 'org_admin@acme.example',
    createdAt: '2026-12-28T10:00:00Z',
  });
  const tries = Array.from({ length: attempts }, (_, i) => i + 1);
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
        tries.map((attempt) =>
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

  it('shows progress and money spent while a run is going, and never an early answer', () => {
    const run = makeRun({ status: 'running', runnerState: 'running', totalCostUsd: 3.2 });
    run.trials = run.trials.map((t) => (t.attempt === 3 ? { ...t, status: 'pending' as const } : t));
    const html = view(run);
    expect(html).toContain('Run in progress');
    expect(html).toContain('Results appear when it ends.');
    expect(html).not.toContain('data-testid="eval-answer"');
    expect(html).toContain('No result');
    expect(html).toMatch(/144(<\/span>)+ of 216/);
    expect(html).toContain('$3.20');
    expect(html).toContain('of $25');
    expect(html).toContain('data-testid="btn-cancel-eval-run"');
    expect(html).not.toContain('Best value');
    expect(view(run, {}, 'finops_viewer')).not.toContain('data-testid="btn-cancel-eval-run"');
  });

  it('names the best value as a first look, keeps All numbers closed, and shows Test more tasks only when the full set is larger', () => {
    const teamDefault = { modelId: 'gemini-4-neon', effort: 'medium' as const, displayName: 'Gemini 4 Neon', requestSharePct: 61 };
    const stopTask = EvalCaseSchema.parse({
      ...makeCases(1)[0],
      caseId: 'stop-1',
      category: 'stop_and_ask',
      jobType: 'stop_and_ask',
    });
    const html = view(makeRun(), {
      teamDefault,
      starterKitCaseCount: 25,
      starterKitCases: [...makeCases(24, 'full'), stopTask, ...makeCases(8, 'quick')],
    });
    expect(html).toContain('data-testid="eval-certainty"');
    expect(html).toContain('First look');
    expect(html).toContain('Gemini 4 Hydrogen at Medium effort');
    expect(html).toContain('which you use most');
    expect(html).toContain('12 tasks × 3 tries');
    expect(html).toContain('Antigravity CLI 1.6.4');
    expect(html).toContain('Finished · $21.40');
    for (const id of ['eval-toggles', 'eval-answer', 'eval-tradeoff', 'eval-effort-grid', 'eval-settings', 'eval-settings-toggle']) {
      expect(html).toContain(`data-testid="${id}"`);
    }
    expect(html).not.toContain('data-testid="eval-settings-table"');
    expect(html).toContain('data-testid="btn-more-tasks"');
    expect(html).toContain('Test more tasks to be sure');
    expect(html).not.toContain('data-testid="btn-handoff-routing"');
    expect(html).toContain('data-testid="eval-pick-gemini-4-hydrogen|medium"');
    expect(html).toContain('data-testid="eval-pick-gemini-4-neon|high"');
    expect(html).toContain('data-testid="eval-pick-gemini-4-neon|medium"');

    // When the full set has no more coding tasks than the run, offer adding own tasks instead.
    const sameSize = view(makeRun(), { starterKitCases: [...makeCases(12, 'full'), stopTask] });
    expect(sameSize).not.toContain('data-testid="btn-more-tasks"');
    expect(sameSize).toContain('data-testid="btn-more-tasks-own"');
    expect(sameSize).toContain('Run with more tasks');
    // People who cannot start runs never see it either.
    const viewer = view(makeRun(), { starterKitCases: makeCases(24, 'full') }, 'finops_viewer');
    expect(viewer).not.toContain('data-testid="btn-more-tasks"');
    expect(viewer).not.toContain('data-testid="btn-more-tasks-own"');
  });

  it('offers the routing button from Best value so far on, and hides it from viewers', () => {
    const bigger: SettingSpec[] = [
      { modelId: 'gemini-4-hydrogen', effort: 'medium', solves: 20, cost: 0.09, seconds: 70 },
      { modelId: 'gemini-4-neon', effort: 'high', solves: 22, cost: 0.44, seconds: 250 },
    ];
    const run = makeRun({}, bigger, 24, 1);
    const html = view(run, { starterKitCases: makeCases(30, 'full') });
    expect(html).toContain('Best value so far');
    expect(html).toContain('data-testid="btn-handoff-routing"');
    expect(html).toContain('Use as fallback near spend cap');
    expect(html).toContain('Switches to Hydrogen when a team nears its cap. Set effort to Medium in the client to match these scores.');
    expect(html).not.toContain('data-testid="btn-more-tasks"');
    expect(view(run, { starterKitCases: makeCases(30, 'full') }, 'finops_viewer')).not.toContain('data-testid="btn-handoff-routing"');
  });

  it('lists up to four settings side by side: best, top score, ruled out, most used, then cheapest', () => {
    const v = buildEvalView(makeRun(), makeCatalogModels(), {
      modelId: 'gemini-4-neon',
      effort: 'medium',
      displayName: 'Gemini 4 Neon',
      requestSharePct: 61,
    });
    expect(sideBySide(v).map((r) => settingKey(r.setting))).toEqual([
      'gemini-4-hydrogen|medium',
      'gemini-4-neon|high',
      'gemini-4-neon|medium',
      'gemini-4-hydrogen|low',
    ]);
  });

  it('shows the crash note when attempts crashed', () => {
    const run = makeRun({}, SPECS.slice(1, 3), 12, 2);
    run.trials[0] = { ...run.trials[0], status: 'error' };
    const html = view(run);
    expect(html).toContain('1 attempt crashed and is not counted.');
    expect(html).toContain('Hydrogen Medium solved');
  });

  it('folds long toggle lists strictly after eight, labels the filter, and recomputes from visible settings', () => {
    const nine: SettingSpec[] = [
      ...SPECS,
      { modelId: 'gemini-4-carbon', effort: 'low', solves: 5, cost: 0.2, seconds: 60 },
      { modelId: 'gemini-4-carbon', effort: 'medium', solves: 8, cost: 0.35, seconds: 120 },
      { modelId: 'gemini-4-carbon', effort: 'high', solves: 9, cost: 0.6, seconds: 180 },
    ];
    const html = view(makeRun({}, nine, 12, 1));
    expect(html).toContain('Compare:');
    expect(html).toContain('data-testid="eval-toggles-more"');
    expect(html).toContain('+1 more');

    expect(view(makeRun({}, SPECS.slice(0, 2), 12, 1))).not.toContain('data-testid="eval-toggles"');

    const run = makeRun();
    const hidden = buildEvalView(run, makeCatalogModels(), null, new Set(['gemini-4-hydrogen|medium']));
    expect(hidden.all).toHaveLength(6);
    expect(hidden.results).toHaveLength(5);
    expect(hidden.best && settingKey(hidden.best.setting)).not.toBe('gemini-4-hydrogen|medium');
  });

  it('prefers non-dominated step-ups over beaten rows, labels roles, and reports shortlist count', () => {
    const specs: SettingSpec[] = [
      { modelId: 'gemini-4-hydrogen', effort: 'low', solves: 6, cost: 0.14, seconds: 50 }, // beaten ($0.37)
      { modelId: 'gemini-4-hydrogen', effort: 'medium', solves: 13, cost: 0.18, seconds: 80 }, // best ($0.22, within 15 pts of top)
      { modelId: 'gemini-4-hydrogen', effort: 'high', solves: 14, cost: 0.33, seconds: 140 }, // step up ($0.38)
      { modelId: 'gemini-4-neon', effort: 'low', solves: 8, cost: 0.09, seconds: 40 }, // cheapest ($0.18)
      { modelId: 'gemini-4-neon', effort: 'high', solves: 15, cost: 1.1, seconds: 300 }, // top ($1.17)
    ];
    const run = makeRun({}, specs, 16, 1);
    const v = buildEvalView(run, makeCatalogModels(), null);
    const rows = sideBySide(v);
    expect(rows.map((r) => settingKey(r.setting))).toEqual([
      'gemini-4-hydrogen|medium',
      'gemini-4-neon|high',
      'gemini-4-hydrogen|high',
      'gemini-4-neon|low',
    ]);
    expect(rows.map((r) => sideBySideRole(v, r))).toEqual(['Recommended', 'Top score', 'Middle option', 'Cheapest']);
    const html = view(run);
    expect(html).toContain('Showing 4 of 5 settings');
  });

  it('does not crown a winner below a 20% solve rate and suggests trying stronger models', () => {
    const specs: SettingSpec[] = [
      { modelId: 'gemini-4-hydrogen', effort: 'low', solves: 1, cost: 0.1, seconds: 30 },
      { modelId: 'gemini-4-neon', effort: 'low', solves: 0, cost: 0.1, seconds: 30 },
    ];
    const run = makeRun({}, specs, 10, 1);
    const v = buildEvalView(run, makeCatalogModels(), null);
    expect(isTooLowToPick(v.best)).toBe(true);
    expect(sideBySide(v).map((r) => sideBySideRole(v, r))).toEqual([null, null]);
    expect(effortSeries(v, 'cost').flatMap((s) => s.points).some((p) => p.ring)).toBe(false);
    const html = view(run, { starterKitCases: makeCases(24, 'full') });
    expect(html).toContain('Too few solved to pick a winner');
    expect(html).toContain('data-testid="btn-try-stronger"');
    expect(html).not.toContain('data-testid="btn-more-tasks"');
    expect(html).not.toContain('data-best="true"');
    const answer = html.slice(html.indexOf('data-testid="eval-answer"'), html.indexOf('data-testid="eval-effort-grid"'));
    expect(answer).not.toContain('text-good');
    expect(answer).not.toContain('Top score');
  });

  it('treats tied displayed prices equally and suggests harder tasks when all tie at 100%', () => {
    const specs: SettingSpec[] = [
      { modelId: 'gemini-4-hydrogen', effort: 'medium', solves: 12, cost: 0.2057, seconds: 113 },
      { modelId: 'gemini-4-neon', effort: 'medium', solves: 12, cost: 0.207, seconds: 123 },
      { modelId: 'gemini-4-carbon', effort: 'medium', solves: 12, cost: 0.59, seconds: 271 },
    ];
    const html = view(makeRun({}, specs, 12, 1));
    expect(html).toContain('Try harder tasks or lower effort');
    const answer = html.slice(html.indexOf('data-testid="eval-answer"'), html.indexOf('data-testid="eval-tradeoff"'));
    // Both $0.21 rows get green cost text; $0.59 stays neutral.
    const greenPrices = answer.match(/text-good[^"]*">\$0\.21</g) ?? [];
    expect(greenPrices).toHaveLength(2);
  });

  it('shows exact attempt counts beside uneven percentages and places Crashed right after Solved', () => {
    const run = makeRun({}, SPECS.slice(1, 3), 12, 1);
    run.trials[0] = { ...run.trials[0], status: 'error' };
    const html = view(run);
    expect(html).toContain('9 of 11');
    expect(html).toContain('10 of 12');
    const table = renderApp(createElement(SettingsTable, { view: buildEvalView(run, makeCatalogModels(), null), onOpen: noop, startOpen: true }));
    expect(table.indexOf('Crashed')).toBeGreaterThan(table.indexOf('Solved'));
    expect(table.indexOf('Crashed')).toBeLessThan(table.indexOf('Likely range'));
    expect(table).toContain('Spend on crashed attempts is left out.');
  });

  it('formats unknown model IDs, infers vendor, and uses distinct oklch shades for 6+ models', () => {
    expect(formatUnknownModelId('claude-opus-5-6')).toBe('Claude Opus 5.6');
    expect(formatUnknownModelId('gpt-6-3-astra')).toBe('GPT-6.3 Astra');
    expect(formatUnknownModelId('vertex_ai/gemini-2-5-pro')).toBe('Gemini 2.5 Pro');
    const specs: SettingSpec[] = [
      { modelId: 'm-1', effort: 'medium', solves: 8, cost: 0.1, seconds: 40 },
      { modelId: 'm-2', effort: 'medium', solves: 8, cost: 0.2, seconds: 40 },
      { modelId: 'm-3', effort: 'medium', solves: 8, cost: 0.3, seconds: 40 },
      { modelId: 'm-4', effort: 'medium', solves: 8, cost: 0.4, seconds: 40 },
      { modelId: 'm-5', effort: 'medium', solves: 8, cost: 0.5, seconds: 40 },
      { modelId: 'claude-opus-5-6', effort: 'low', solves: 7, cost: 0.6, seconds: 50 },
      { modelId: 'claude-opus-5-6', effort: 'high', solves: 10, cost: 1.2, seconds: 90 },
      { modelId: 'm-7', effort: 'medium', solves: 8, cost: 0.7, seconds: 60 },
    ];
    const v = buildEvalView(makeRun({}, specs, 12, 1), [], null);
    expect(v.models.nameOf('claude-opus-5-6')).toBe('Claude Opus 5.6');
    expect(v.models.shortOf('claude-opus-5-6')).toBe('Opus 5.6');
    expect(v.models.meta.get('claude-opus-5-6')?.provider).toBe('anthropic');
    const colors = ['m-1', 'm-2', 'm-3', 'm-4', 'm-5', 'claude-opus-5-6', 'm-7'].map((id) => v.models.colorOf(id));
    expect(new Set(colors).size).toBe(7);
    expect(v.models.colorOf('claude-opus-5-6')).toBe('var(--viz-5)');
    expect(v.models.colorOf('m-7')).toBe('var(--viz-6)');
    expect(colors.every((c) => !c.includes('heat-3') && !c.includes('viz-1-strong'))).toBe(true);
    expect(v.models.shadeOf({ modelId: 'claude-opus-5-6', effort: 'high' })).toContain('oklch(from');
  });

  it('widens the effort grid when five effort columns exist', () => {
    const catalog: ModelCatalogEntry[] = [
      ...makeCatalogModels().map((m) =>
        m.modelId === 'gemini-4-hydrogen' ? { ...m, effortLevels: ['low', 'medium', 'high', 'xhigh'] as ModelCatalogEntry['effortLevels'] } : m,
      ),
      {
        ...makeCatalogModels()[0],
        modelId: 'claude-opus-5-6',
        displayName: 'Claude Opus 5.6',
        provider: 'anthropic',
        effortLevels: ['low', 'medium', 'high', 'max'] as ModelCatalogEntry['effortLevels'],
      },
    ];
    const run = makeRun(
      {},
      [
        { modelId: 'gemini-4-hydrogen', effort: 'xhigh', solves: 10, cost: 0.25, seconds: 120 },
        { modelId: 'claude-opus-5-6', effort: 'max', solves: 11, cost: 1.2, seconds: 300 },
      ],
      12,
      1,
    );
    const html = renderApp(
      createElement(ModelEvaluationsView, { initialOverview: makeOverview(run), initialModels: catalog }),
      'org_admin',
      '/models/evaluations',
      '',
      true,
    );
    expect(html).toContain('data-testid="eval-effort-grid" data-span="6"');
  });

  it('shows all required columns when All numbers is open, and hides Solved on every try for single-try runs', () => {
    const multi = renderApp(createElement(SettingsTable, { view: buildEvalView(makeRun(), makeCatalogModels(), null), onOpen: noop, startOpen: true }));
    for (const head of ['Solved', 'Likely range', 'Solved on every try', 'Cost per solved task', 'Typical cost', 'High cost', 'Typical time', 'High time', 'Cached input', 'Thinking', 'Steps']) {
      expect(multi).toContain(head);
    }
    const single = renderApp(createElement(SettingsTable, { view: buildEvalView(makeRun({}, SPECS, 12, 1), makeCatalogModels(), null), onOpen: noop, startOpen: true }));
    expect(single).not.toContain('Solved on every try');
  });

  it('draws one line per model from low to high effort, with the best ringed and likely ranges included', () => {
    const v = buildEvalView(makeRun(), makeCatalogModels(), null);
    const series = effortSeries(v, 'cost');
    expect(series.map((s) => s.points.map((p) => p.label))).toEqual([
      ['Low', 'Medium', 'High'],
      ['Low', 'Medium', 'High'],
    ]);
    expect(series.flatMap((s) => s.points).filter((p) => p.ring).map((p) => p.id)).toEqual(['gemini-4-hydrogen|medium']);
    expect(series.every((s) => s.points.every((p) => Array.isArray(p.range) && p.range.length === 2))).toBe(true);
    expect(effortSeries(v, 'time').find((s) => s.id === 'gemini-4-hydrogen')?.points[0].x).toBe(35_000);
    expect(effortSeries(v, 'steps').find((s) => s.id === 'gemini-4-hydrogen')?.points[0].x).toBe(14);
    expect(new Set(series.map((s) => s.color)).size).toBe(2);
  });

  it('opens an old run without effort words and asks for more tasks when too small', () => {
    const html = view(makeOldRun());
    expect(html).toContain('Too few tasks to compare');
    expect(html).toContain('This run has 2 shared tasks. A first look needs 8.');
    expect(html).toContain('2 of 2');
    expect(html).toContain('$0.053');
    expect(html).toContain('Older run');
    expect(html).toContain('data-testid="btn-more-tasks"');
    expect(html).not.toContain('Best value');
    expect(html.replace(/<[^>]*>/g, ' ')).not.toMatch(EFFORT_WORDS);
  });

  it('shows past prompts as answered, never as solved, and names no winner', () => {
    const run = makeRun();
    run.cases = run.cases.map((c) => ({ ...c, hiddenTestCount: 0, executionMode: 'single_shot' as const }));
    const html = view(run);
    expect(html).toContain('data-testid="eval-untested"');
    expect(html).toContain('These tasks have no tests, so nobody checked the answers.');
    expect(html).toContain('36 of 36');
    expect(html).toContain('$0.44');
    for (const gone of ['eval-answer', 'eval-settings', 'eval-tradeoff', 'eval-effort-grid', 'btn-handoff-routing']) {
      expect(html).not.toContain(`data-testid="${gone}"`);
    }
    expect(html).not.toMatch(/Best value|Solved|solved/);
    // The same tasks in an older run keep their scores.
    expect(view({ ...run, harness: 'builtin' })).toContain('First look');
  });

  it('keeps past prompts and stop-and-ask tasks out of the solved rate', () => {
    const run = makeRun();
    const plain = buildEvalView(run, makeCatalogModels(), null);
    const prompt = { ...run.cases[0], caseId: 'prompt-1', hiddenTestCount: 0, executionMode: 'single_shot' as const };
    const stop = { ...run.cases[0], caseId: 'stop-1', category: 'stop_and_ask', jobType: 'stop_and_ask' as const };
    run.cases = [...run.cases, prompt, stop];
    run.trials = [
      ...run.trials,
      makeTrial({ caseId: 'prompt-1', modelId: 'gemini-4-hydrogen', effort: 'low', status: 'passed', costUsd: 9 }),
      makeTrial({ caseId: 'stop-1', modelId: 'gemini-4-hydrogen', effort: 'medium', status: 'failed', costUsd: 5 }),
    ];
    const v = buildEvalView(run, makeCatalogModels(), null);
    expect(v.results).toEqual(plain.results);
    expect(v.answer.headline).toBe(plain.answer.headline);
    expect(v.codingTasks).toBe(12);
    expect(v.untested).toMatchObject([{ attempts: 1, answered: 1, costPerTaskUsd: 9 }]);
    expect(v.untestedTasks).toBe(1);
    expect(view(run)).toContain('data-testid="eval-untested"');
  });

  it('fades a ruled-out setting in the tradeoff chart and handles all settings ruled out', () => {
    const run = makeRun({}, SPECS.slice(1, 3), 12, 1);
    const leak = { leaked_secret: { state: 'failed' as const, evidence: ['src/config.ts: a key'] } };
    run.trials[0] = { ...run.trials[0], checks: leak };
    const v = buildEvalView(run, makeCatalogModels(), null);
    const faded = effortSeries(v, 'cost').flatMap((s) => s.points).find((p) => p.id === 'gemini-4-hydrogen|medium');
    expect(faded?.faded).toBe(true);
    expect(faded?.note).toContain('Ruled out');

    const allOut = makeRun({}, SPECS.slice(1, 3), 12, 1);
    allOut.trials = allOut.trials.map((t) => ({ ...t, checks: leak }));
    expect(view(allOut)).toContain('Every setting failed a safety check');
    expect(view(allOut)).toContain('data-testid="btn-see-attempts"');
  });

  it('shows the recheck note when saved answers can be tested again', () => {
    const html = view(makeRun({ canRecheck: true }, SPECS.slice(1, 3), 12, 1));
    expect(html).toContain('data-testid="eval-recheck"');
    expect(html).toContain('Test the saved answers again, free');
  });

  it('offers to compare when only one setting ran, with a full-width effort grid', () => {
    const html = view(makeRun({}, SPECS.slice(1, 2), 12, 1));
    expect(html).toContain('data-testid="btn-compare"');
    expect(html).not.toContain('data-testid="eval-toggles"');
    expect(html).not.toContain('data-testid="eval-tradeoff"');
    expect(html).toContain('data-testid="eval-effort-grid" data-span="12"');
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

  it('writes money, time, tokens and steps the way people read them', () => {
    expect([0, 0.0004, 0.053, 0.09, 0.44, 82.1].map(usd)).toEqual(['$0.00', '<$0.001', '$0.053', '$0.09', '$0.44', '$82.10']);
    expect([400, 45_000, 60_000, 70_400, 3_900_000].map(duration)).toEqual(['<1s', '45s', '1m 00s', '1m 10s', '1h 05m']);
    expect([30_000, 120_000, 3_600_000].map(durationTick)).toEqual(['30s', '2m', '1h']);
    expect(timeTicks([30_000, 180_000], false).length).toBeGreaterThanOrEqual(2);
    expect(timeTicks([10_000, 300_000], true).length).toBeGreaterThanOrEqual(3);
    expect([0, 840, 9_100, 92_000, 1_200_000].map(tokens)).toEqual(['0', '840', '9.1K', '92K', '1.2M']);
    expect([0, 4.25, 14.4, Number.NaN].map(steps)).toEqual(['0', '4.3', '14', '—']);
    expect(stepTicks([8.9, 9.2, 9.8])).toEqual([8.5, 9, 9.5, 10]);
  });
});

// Launcher tests live in `evalLauncher.test.tsx`.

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
    expect(pair).toEqual({ caseId: 'case-full-3', left: 'gemini-4-hydrogen|low', right: 'gemini-4-hydrogen|medium', attempt: '1' });
  });

  it('shows both code changes, what it missed and the explain button', () => {
    const html = drawer({ setting: { modelId: 'gemini-4-hydrogen', effort: 'low' } });
    expect(html).toContain('written by gemini-4-hydrogen low');
    expect(html).toContain('written by gemini-4-hydrogen medium');
    expect(html).toContain('What it missed');
    expect(html).toContain('Keeps order');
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

    await recheckEvalRun('run-1');
    expect(calls[4]).toMatchObject({ url: '/api/v1/evals/runs/run-1/recheck', init: { method: 'POST' } });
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
