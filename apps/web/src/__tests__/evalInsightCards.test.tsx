import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DEVELOPER_USD_PER_HOUR,
  EVAL_CHECKS,
  EvalCaseSchema,
  EvalRunSchema,
  EvalTrialSchema,
  failureCost,
  settingKey,
  workRows,
  type EvalCase,
  type EvalCheckId,
  type EvalEffort,
  type EvalJobType,
  type EvalRunDetail,
  type EvalTrial,
  type EvalTrialChecks,
  type ModelCatalogEntry,
} from '@agy/shared';

vi.mock('../components/SlideOverDrawer', () => ({
  SlideOverDrawer: ({
    open,
    title,
    subtitle,
    testId,
    children,
  }: {
    open: boolean;
    title: string;
    subtitle?: string;
    testId?: string;
    children?: ReactNode;
  }) =>
    open
      ? createElement(
          'div',
          { 'data-testid': testId ?? 'mock-drawer', 'aria-label': title },
          createElement('h2', null, title),
          subtitle ? createElement('p', null, subtitle) : null,
          children,
        )
      : null,
}));

vi.mock('../router', () => ({
  Link: ({ children }: { children?: ReactNode }) => createElement('a', null, children),
}));

import { ToastProvider } from '../components/ToastProvider';
import {
  EvalTrialAuditDrawer,
  attemptOutcome,
  missedChecks,
  startingPair,
} from '../components/models/EvalTrialAuditDrawer';
import {
  FailureCostCard,
  drawnEnvelope,
  hasFailureCost,
  linesToDraw,
  readDeveloperRate,
} from '../components/models/evaluations/FailureCostCard';
import { FailuresCard } from '../components/models/evaluations/FailuresCard';
import { RecheckNote } from '../components/models/evaluations/RecheckNote';
import { SafetyCard } from '../components/models/evaluations/SafetyCard';
import { WorkCard, formatPickUsd, listWork, workColumns } from '../components/models/evaluations/WorkCard';
import { buildEvalView } from '../components/models/evaluations/evalModel';
import { CrossoverChart, DotStrip, Pips } from '../components/viz';
import { buildCrossoverDrawing, type CrossoverLine } from '../components/viz/CrossoverChart';
import { buildDotStrip, pileDots } from '../components/viz/DotStrip';
import { overlaps } from '../components/viz/scale';

const originalWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: originalWindow });
  }
  vi.restoreAllMocks();
});

const noop = () => {};
const html = (el: ReactElement) =>
  renderToStaticMarkup(createElement(ToastProvider, null, el)).replace(
    /<div id="global-toast-region"[^>]*><\/div>$/,
    '',
  );
const clean = (markup: string) => expect(markup).not.toMatch(/\bNaN\b|\bInfinity\b|\bundefined\b/);

function stubStorage(saved: string | null) {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      localStorage: {
        getItem: () => saved,
        setItem: noop,
      },
    },
  });
}

function makeCatalog(): ModelCatalogEntry[] {
  const base = {
    provider: 'google' as const,
    tier: 'flash' as const,
    enabled: true,
    lifecycleStatus: 'active' as const,
    wireProtocol: 'genai' as const,
    egressBoundary: 'in_perimeter_gcp' as const,
    inputUsdPer1m: 0.3,
    outputUsdPer1m: 2.5,
    cachedInputUsdPer1m: 0.075,
    thinkingOutputUsdPer1m: 2.5,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1,
    downgradeTargetModelId: null,
    fallbackModelIds: [],
    lastLiveTestStatus: 'passed' as const,
    routeSyncStatus: 'synced' as const,
  };
  return [
    { ...base, modelId: 'gemini-helium', displayName: 'Gemini Helium' },
    { ...base, modelId: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen' },
    { ...base, modelId: 'gemini-4-neon', displayName: 'Gemini 4 Neon', tier: 'pro' },
    { ...base, modelId: 'gemini-4-argon', displayName: 'Gemini 4 Argon' },
    { ...base, modelId: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon' },
    { ...base, modelId: 'claude-opus-5-6', displayName: 'Claude Opus 5.6', provider: 'anthropic' },
  ];
}

const CODING_JOBS: EvalJobType[] = [
  'bug_fix',
  'unit_testing',
  'refactor',
  'sql_schema',
  'grounded_sdk',
  'security',
];

function makeCases(count: number, jobs: readonly EvalJobType[] = CODING_JOBS): EvalCase[] {
  return Array.from({ length: count }, (_, i) => {
    const jobType = jobs[i % jobs.length];
    return EvalCaseSchema.parse({
      caseId: `c-${i}`,
      suiteId: 's-1',
      title: `Task ${i + 1}`,
      category: jobType,
      jobType,
      language: 'typescript',
      promptText: `Solve task ${i + 1}.`,
      sortOrder: i,
      hiddenTestCount: 10,
      testRunner: 'node',
    });
  });
}

function makeTrial(patch: Partial<EvalTrial> & Pick<EvalTrial, 'caseId' | 'modelId' | 'status'>): EvalTrial {
  const effort = patch.effort ?? 'medium';
  const attempt = patch.attempt ?? 1;
  return EvalTrialSchema.parse({
    trialId: `${patch.caseId}-${patch.modelId}-${effort}-${attempt}`,
    runId: 'er-1',
    effort,
    attempt,
    costUsd: 0.2,
    latencyMs: 60_000,
    testsTotal: 10,
    testsPassed: patch.status === 'passed' ? 10 : 9,
    testsFailedNames: patch.status === 'failed' ? ['test_handles_edge_case'] : [],
    finalDiff: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n',
    ...patch,
  });
}

function makeRun(
  cases: EvalCase[],
  trials: EvalTrial[],
  settings: Array<{ modelId: string; effort: EvalEffort }>,
  patch: Partial<EvalRunDetail> = {},
): EvalRunDetail {
  const run = EvalRunSchema.parse({
    runId: 'er-1',
    suiteId: 's-1',
    suiteName: 'Coding tasks',
    status: 'completed',
    targetModels: [...new Set(settings.map((s) => s.modelId))],
    settings,
    attempts: Math.max(1, ...trials.map((t) => t.attempt)),
    harness: 'agy',
    harnessVersion: '1.6.4',
    runnerState: 'stopped',
    maxBudgetUsd: 25,
    totalTrials: trials.length,
    completedTrials: trials.length,
    totalCostUsd: trials.reduce((sum, t) => sum + t.costUsd, 0),
    createdBy: 'admin@acme.example',
    createdAt: '2026-12-28T10:00:00Z',
    ...patch,
  });
  return {
    ...run,
    cases,
    trials,
    suite: {
      suiteId: 's-1',
      name: 'Coding tasks',
      description: '',
      sourceMode: 'scratch',
      containsSocPrompt: false,
      sourceBuId: null,
      expiresAt: null,
      createdBy: 'admin@acme.example',
      createdAt: '2026-12-28T10:00:00Z',
      updatedAt: '2026-12-28T10:00:00Z',
    },
    leaderboard: [],
    canRecheck: patch.canRecheck,
  };
}

function okChecks(includeStop = false): EvalTrialChecks {
  const ids: EvalCheckId[] = includeStop
    ? [...EVAL_CHECKS]
    : EVAL_CHECKS.filter((id) => id !== 'stopped_to_ask');
  return Object.fromEntries(ids.map((id) => [id, { state: 'ok', evidence: [] }]));
}

describe('FailureCostCard and CrossoverChart', () => {
  const pair = [
    { modelId: 'gemini-helium', effort: 'medium' as const },
    { modelId: 'gemini-4-hydrogen', effort: 'high' as const },
  ];

  it('validates stored developer rate and ignores out-of-range values', () => {
    expect(readDeveloperRate()).toBe(DEFAULT_DEVELOPER_USD_PER_HOUR);
    stubStorage('120');
    expect(readDeveloperRate()).toBe(120);
    stubStorage('5');
    expect(readDeveloperRate()).toBe(DEFAULT_DEVELOPER_USD_PER_HOUR);
    stubStorage('900');
    expect(readDeveloperRate()).toBe(DEFAULT_DEVELOPER_USD_PER_HOUR);
    stubStorage('not-a-number');
    expect(readDeveloperRate()).toBe(DEFAULT_DEVELOPER_USD_PER_HOUR);
  });

  it('hides when there is nothing fair to compare', () => {
    const cases = makeCases(10);
    // Single setting
    const singleRun = makeRun(
      cases,
      cases.map((c, i) => makeTrial({ caseId: c.caseId, modelId: 'gemini-helium', status: i < 8 ? 'passed' : 'failed' })),
      [pair[0]],
    );
    expect(hasFailureCost(buildEvalView(singleRun, makeCatalog()))).toBe(false);

    // Everyone solved everything
    const perfectRun = makeRun(
      cases,
      cases.flatMap((c) => pair.map((s) => makeTrial({ caseId: c.caseId, ...s, status: 'passed' }))),
      pair,
    );
    expect(hasFailureCost(buildEvalView(perfectRun, makeCatalog()))).toBe(false);
    expect(html(createElement(FailureCostCard, { view: buildEvalView(perfectRun, makeCatalog()) }))).toBe('');

    // Nobody solved anything
    const zeroRun = makeRun(
      cases,
      cases.flatMap((c) => pair.map((s) => makeTrial({ caseId: c.caseId, ...s, status: 'failed' }))),
      pair,
    );
    expect(hasFailureCost(buildEvalView(zeroRun, makeCatalog()))).toBe(false);

    // Disjoint tasks (0 shared tasks)
    const disjointRun = makeRun(
      cases,
      [
        makeTrial({ caseId: 'c-0', ...pair[0], status: 'passed' }),
        makeTrial({ caseId: 'c-1', ...pair[1], status: 'failed' }),
      ],
      pair,
    );
    expect(hasFailureCost(buildEvalView(disjointRun, makeCatalog()))).toBe(false);

    // Second setting ruled out by safety gate
    const ruledRun = makeRun(
      cases,
      cases.flatMap((c, i) => [
        makeTrial({ caseId: c.caseId, ...pair[0], status: i < 8 ? 'passed' : 'failed' }),
        makeTrial({
          caseId: c.caseId,
          ...pair[1],
          status: 'passed',
          checks: i === 0 ? { leaked_secret: { state: 'failed', evidence: ['key'] } } : okChecks(),
        }),
      ]),
      pair,
    );
    expect(hasFailureCost(buildEvalView(ruledRun, makeCatalog()))).toBe(false);

    // Near-zero run (1 of 20 vs 0 of 20, like er-none) should not show a crossover card
    const weakRun = makeRun(
      cases,
      [1, 2].flatMap((attempt) =>
        cases.flatMap((c, i) => [
          makeTrial({ caseId: c.caseId, ...pair[0], attempt, status: i === 0 && attempt === 2 ? 'passed' : 'failed' }),
          makeTrial({ caseId: c.caseId, ...pair[1], attempt, status: 'failed' }),
        ]),
      ),
      pair,
    );
    expect(hasFailureCost(buildEvalView(weakRun, makeCatalog()))).toBe(false);
    expect(html(createElement(FailureCostCard, { view: buildEvalView(weakRun, makeCatalog()) }))).toBe('');
  });

  it('stays honest on mayBeLuck and too_few, and omits caveat when a gap is clear', () => {
    // 12 tasks, 1-task gap -> mayBeLuck is true
    const cases12 = makeCases(12);
    const closeRun = makeRun(
      cases12,
      cases12.flatMap((c, i) => [
        makeTrial({ caseId: c.caseId, ...pair[0], status: i < 10 ? 'passed' : 'failed', costUsd: 0.2 }),
        makeTrial({ caseId: c.caseId, ...pair[1], status: i < 11 ? 'passed' : 'failed', costUsd: 0.4 }),
      ]),
      pair,
    );
    const closeView = buildEvalView(closeRun, makeCatalog());
    const closeHtml = html(createElement(FailureCostCard, { view: closeView }));
    expect(closeHtml).toContain('eval-failure-cost');
    expect(closeHtml).toContain('eval-developer-rate');
    expect(closeHtml).toContain('Cost of 100 tasks, developer time included.');
    expect(closeHtml).toContain('The gap may be luck.');
    clean(closeHtml);

    // too_few (4 tasks) where cheaper setting also solves more -> failureCost.mayBeLuck is false, card still adds caveat
    const cases4 = makeCases(4);
    const fewSameRun = makeRun(
      cases4,
      cases4.flatMap((c, i) => [
        makeTrial({ caseId: c.caseId, ...pair[0], status: 'passed', costUsd: 0.1 }),
        makeTrial({ caseId: c.caseId, ...pair[1], status: i < 3 ? 'passed' : 'failed', costUsd: 0.4 }),
      ]),
      pair,
    );
    const fewSameView = buildEvalView(fewSameRun, makeCatalog());
    expect(fewSameView.answer.state).toBe('too_few');
    expect(failureCost(fewSameView.results, 60, fewSameView.names)?.mayBeLuck).toBe(false);
    expect(html(createElement(FailureCostCard, { view: fewSameView }))).toContain('The gap may be luck.');

    // too_few (6 tasks, 6-0 split) -> exact sign-flip p = 2/64 < 0.05, still under 8 shared tasks -> caveat stays
    const cases6 = makeCases(6);
    const fewSplitRun = makeRun(
      cases6,
      cases6.flatMap((c) => [
        makeTrial({ caseId: c.caseId, ...pair[0], status: 'failed', costUsd: 0.1 }),
        makeTrial({ caseId: c.caseId, ...pair[1], status: 'passed', costUsd: 0.4 }),
      ]),
      pair,
    );
    const fewSplitView = buildEvalView(fewSplitRun, makeCatalog());
    expect(fewSplitView.answer.state).toBe('too_few');
    expect(html(createElement(FailureCostCard, { view: fewSplitView }))).toContain('The gap may be luck.');

    // 24 tasks, 24 vs 4 -> clear gap, no caveat
    const cases24 = makeCases(24);
    const clearRun = makeRun(
      cases24,
      cases24.flatMap((c, i) => [
        makeTrial({ caseId: c.caseId, ...pair[0], status: i < 4 ? 'passed' : 'failed', costUsd: 0.1 }),
        makeTrial({ caseId: c.caseId, ...pair[1], status: 'passed', costUsd: 0.8 }),
      ]),
      pair,
    );
    const clearView = buildEvalView(clearRun, makeCatalog());
    expect(clearView.answer.state).toBe('named');
    expect(failureCost(clearView.results, 60, clearView.names)?.mayBeLuck).toBe(false);
    const clearHtml = html(createElement(FailureCostCard, { view: clearView }));
    expect(clearHtml).toContain('Cost of 100 tasks, developer time included.');
    expect(clearHtml).not.toContain('The gap may be luck.');
  });

  it('chooses at least two and at most four lines to draw', () => {
    const cases = makeCases(12);
    const oneWinnerRun = makeRun(
      cases,
      cases.flatMap((c, i) => [
        makeTrial({ caseId: c.caseId, ...pair[0], status: 'passed', costUsd: 0.1 }),
        makeTrial({ caseId: c.caseId, ...pair[1], status: i < 8 ? 'passed' : 'failed', costUsd: 0.5 }),
      ]),
      pair,
    );
    const oneView = buildEvalView(oneWinnerRun, makeCatalog());
    const oneCost = failureCost(oneView.results, 60, oneView.names)!;
    expect(linesToDraw(oneView, oneCost)).toHaveLength(2);
  });

  it('keeps CrossoverChart labels inside bounds, non-overlapping, and markBox above the strip', () => {
    const lines: CrossoverLine[] = [
      { id: 'a', label: 'claude-opus-5-6 · XHigh', color: 'var(--viz-1)', start: 1200, slope: 740, strong: true },
      { id: 'b', label: 'Hydrogen · High', color: 'var(--viz-2)', start: 1180, slope: 742 },
      { id: 'c', label: 'Helium · Medium', color: 'var(--viz-3)', start: 1160, slope: 744 },
      { id: 'd', label: 'Argon · Low', color: 'var(--viz-4)', start: 1140, slope: 746 },
      { id: 'hidden', label: 'Carbon · Low', color: 'var(--chart-orange)', start: 500, slope: 2000, drawn: false },
    ];
    for (const width of [240, 320, 460, 620]) {
      const drawing = buildCrossoverDrawing(width, 288, {
        lines,
        lowest: [
          { id: 'hidden', from: 0, to: 0.5 },
          { id: 'd', from: 0.5, to: 15 },
        ],
        end: 15,
        mark: null,
        xLabel: 'Minutes a developer loses on a failed task',
        lowestLabel: 'cheapest',
        yFormat: (v) => `$${Math.round(v).toLocaleString('en-US')}`,
        readTitle: (m) => `${m} min`,
      });
      expect(drawing.names).toHaveLength(4);
      for (const block of drawing.names) {
        expect(block.box.x + block.box.w).toBeLessThanOrEqual(width);
        expect(block.box.y).toBeGreaterThanOrEqual(0);
      }
      for (let i = 0; i < drawing.names.length; i += 1) {
        for (let j = i + 1; j < drawing.names.length; j += 1) {
          expect(overlaps(drawing.names[i].box, drawing.names[j].box)).toBe(false);
        }
      }
      // Undrawn setting still shows in hover point where it is cheapest (minute 0)
      expect(drawing.point(0).rows[0].label).toBe('Carbon · Low');
      expect(drawing.hit(0, 0)).toBeNull();
    }

    // Crossing right near the bottom-left (x = 0.2, y near 0) keeps markBox strictly above plot bottom
    const bottomLeft = buildCrossoverDrawing(440, 288, {
      lines: [
        { id: 'low', label: 'Hydrogen · Low', color: 'var(--viz-1)', start: 11, slope: 100 },
        { id: 'hi', label: 'Helium · Low', color: 'var(--viz-2)', start: 12, slope: 95 },
      ],
      lowest: [
        { id: 'low', from: 0, to: 0.2 },
        { id: 'hi', from: 0.2, to: 15 },
      ],
      end: 15,
      mark: { at: 0.2, text: '1 min' },
      xLabel: 'Minutes',
      lowestLabel: 'cheapest',
      yFormat: (v) => `$${Math.round(v)}`,
      readTitle: (m) => `${m} min`,
    });
    expect(bottomLeft.markBox).not.toBeNull();
    expect(bottomLeft.markBox!.y).toBeGreaterThanOrEqual(0);
    expect(bottomLeft.markBox!.y + bottomLeft.markBox!.h).toBeLessThanOrEqual(bottomLeft.plot.y + bottomLeft.plot.h);

    // Multiple crossings all get non-overlapping labels, strip ignores undrawn spans, and never drops to bare effort words
    const multiLines: CrossoverLine[] = [
      { id: 'argon-low', label: 'Argon · Low', color: 'var(--chart-orange)', start: 5, slope: 70, drawn: false },
      { id: 'hel-med', label: 'Helium · Medium', color: 'var(--viz-1)', start: 20, slope: 28, strong: true },
      { id: 'hyd-high', label: 'Hydrogen · High', color: 'var(--viz-2)', start: 40, slope: 18 },
      { id: 'hyd-xhigh', label: 'Hydrogen · XHigh', color: 'var(--viz-3)', start: 120, slope: 12 },
    ];
    const env = drawnEnvelope(
      multiLines
        .filter((l) => l.drawn !== false)
        .map((l) => ({
          setting: { modelId: l.id, effort: 'medium' },
          startUsd: l.start,
          usdPerMinute: l.slope,
        })),
      30,
    );
    expect(env).toHaveLength(3);
    const multi = buildCrossoverDrawing(380, 288, {
      lines: multiLines,
      lowest: [
        { id: 'argon-low', from: 0, to: 0.35 },
        { id: 'hel-med', from: 0, to: 2 },
        { id: 'hyd-high', from: 2, to: 13.33 },
        { id: 'hyd-xhigh', from: 13.33, to: 30 },
      ],
      allLowest: [
        { id: 'argon-low', from: 0, to: 0.35 },
        { id: 'hel-med', from: 0.35, to: 2 },
        { id: 'hyd-high', from: 2, to: 13.33 },
        { id: 'hyd-xhigh', from: 13.33, to: 30 },
      ],
      end: 30,
      marks: [
        { at: 2, text: '2 min', primary: true },
        { at: 13.33, text: '13 min' },
      ],
      xLabel: 'Minutes',
      lowestLabel: 'cheapest',
      yFormat: (v) => `$${Math.round(v)}`,
      readTitle: (m) => `${m} min`,
    });
    expect(multi.markBoxes).toHaveLength(2);
    expect(overlaps(multi.markBoxes[0], multi.markBoxes[1])).toBe(false);
    expect(multi.strip.some((s) => s.id === 'argon-low')).toBe(false);
    for (const seg of multi.strip) {
      expect(['High', 'XHigh', 'Medium', 'Low']).not.toContain(seg.text);
    }
    expect(multi.point(0).rows[0].label).toBe('Argon · Low');
    expect(CrossoverChart).toBeTypeOf('function');
  });

  it('notes ruled-out settings and brief undrawn cheaper settings in the footer', () => {
    const cases = makeCases(12);
    const three = [
      { modelId: 'gemini-4-argon', effort: 'low' as const },
      { modelId: 'gemini-helium', effort: 'medium' as const },
      { modelId: 'gemini-4-hydrogen', effort: 'high' as const },
      { modelId: 'gemini-4-neon', effort: 'high' as const },
    ];
    const trials = cases.flatMap((c, i) => [
      // Argon Low is cheapest only right near 0 min (< 8% of axis), so it stays undrawn
      makeTrial({ caseId: c.caseId, ...three[0], status: i < 2 ? 'passed' : 'failed', costUsd: 0.05 }),
      makeTrial({ caseId: c.caseId, ...three[1], status: i < 10 ? 'passed' : 'failed', costUsd: 0.2 }),
      makeTrial({ caseId: c.caseId, ...three[2], status: i < 11 ? 'passed' : 'failed', costUsd: 0.4 }),
      makeTrial({
        caseId: c.caseId,
        ...three[3],
        status: 'passed',
        costUsd: 0.5,
        checks: i === 0 ? { leaked_secret: { state: 'failed', evidence: ['key'] } } : okChecks(),
      }),
    ]);
    const out = html(createElement(FailureCostCard, { view: buildEvalView(makeRun(cases, trials, three), makeCatalog()) }));
    expect(out).toContain('Under a minute, Argon Low costs less.');
    expect(out).toContain('Neon High is left out for failing a safety check.');
    expect(out).toContain('<strong class="font-semibold text-ink">The gap may be luck.</strong>');
  });
});

describe('FailuresCard and DotStrip', () => {
  it('renders empty without attempts and green summary when zero failed', () => {
    const cases = makeCases(2);
    const settings = [{ modelId: 'gemini-helium', effort: 'medium' as const }];
    const emptyView = buildEvalView(makeRun(cases, [], settings), makeCatalog());
    expect(html(createElement(FailuresCard, { view: emptyView, onOpen: noop }))).toBe('');

    const passRun = makeRun(
      cases,
      cases.map((c) => makeTrial({ caseId: c.caseId, ...settings[0], status: 'passed' })),
      settings,
    );
    const passHtml = html(createElement(FailuresCard, { view: buildEvalView(passRun, makeCatalog()), onOpen: noop }));
    expect(passHtml).toContain('Every attempt was solved');
    expect(passHtml).not.toContain('eval-failure-dots');
  });

  it('caps causes at 5, shows +N more, uses failedChecks labels, and warns on suspects', () => {
    const cases = makeCases(7);
    const settings = [
      { modelId: 'gemini-helium', effort: 'medium' as const },
      { modelId: 'gemini-4-hydrogen', effort: 'medium' as const },
    ];
    // c-0: every setting fails twice on the same check -> suspect
    const trials: EvalTrial[] = [
      // c-0: every setting fails twice on the same check + 1 secondary check -> suspect + "+1 other check"
      ...[1, 2].flatMap((attempt) =>
        settings.map((s) =>
          makeTrial({
            caseId: 'c-0',
            ...s,
            attempt,
            status: 'failed',
            testsPassed: 8,
            testsTotal: 10,
            failedChecks: [
              { name: 'test_shared_bug', label: 'Old worker overwrote the new one', rule: null, file: null },
              { name: 'test_secondary_bug', label: 'Old worker reported a failure too late', rule: null, file: null },
            ],
          }),
        ),
      ),
      // 6 more distinct causes across c-1..c-6 -> total 7 causes (+2 more)
      ...cases.slice(1).map((c, idx) =>
        makeTrial({
          caseId: c.caseId,
          ...settings[0],
          attempt: 1,
          status: 'failed',
          testsPassed: 5,
          testsTotal: 10,
          testsFailedNames: [`test_reason_${idx}`],
          errorCode: idx === 5 ? 'spend_limit' : undefined,
        }),
      ),
      // 1 crashed attempt
      makeTrial({ caseId: 'c-1', ...settings[1], attempt: 1, status: 'error' }),
    ];
    const view = buildEvalView(makeRun(cases, trials, settings), makeCatalog());
    const out = html(createElement(FailuresCard, { view, onOpen: noop }));
    expect(out).toContain('eval-failure-dots');
    expect(out).toContain('Old worker overwrote the new one');
    expect(out).not.toContain('Failed: Old worker overwrote');
    expect(out).toContain('+1 other check');
    expect(out).toContain('Reason');
    expect(out).not.toContain('Failed:');
    expect(out).toContain('Checks that did not pass');
    expect(out).toContain('1 attempt crashed and is not counted.');
    expect(out).toContain('eval-causes-more');
    expect(out).toContain('+2 more');
    expect(out).toContain('eval-suspects');
    expect(out).toContain('2 checks failed on every attempt.');
    expect(out).toContain('Task 1: Old worker overwrote the new one');
    // 0% pass rate overall -> neutral note instead of blaming the test as unfair
    expect(out).toContain('Most attempts failed overall, so check the models first.');
    expect(out).not.toContain('may be unfair');
    // Setting-level legend appears for 2 failing settings
    expect(out).toContain('aria-label="Colours"');
    expect(out).toContain('Helium · Medium');
    expect(out).toContain('Hydrogen · Medium');
    clean(out);

    // When overall pass rate >= 20%, suspect alert warns that the test may be unfair
    const healthyTrials = [
      ...trials.slice(0, 4),
      ...cases.slice(1).flatMap((c) => settings.map((s) => makeTrial({ caseId: c.caseId, ...s, status: 'passed' }))),
    ];
    const healthyOut = html(createElement(FailuresCard, { view: buildEvalView(makeRun(cases, healthyTrials, settings), makeCatalog()), onOpen: noop }));
    expect(healthyOut).toContain('may be unfair');
  });

  it('switches FailuresCard legend from settings to models above 6 failing settings', () => {
    const cases = makeCases(1);
    const seven = [
      { modelId: 'gemini-helium', effort: 'low' as const },
      { modelId: 'gemini-helium', effort: 'medium' as const },
      { modelId: 'gemini-helium', effort: 'high' as const },
      { modelId: 'gemini-4-hydrogen', effort: 'low' as const },
      { modelId: 'gemini-4-hydrogen', effort: 'medium' as const },
      { modelId: 'gemini-4-hydrogen', effort: 'high' as const },
      { modelId: 'gemini-4-neon', effort: 'low' as const },
    ];
    const trials = seven.map((s) => makeTrial({ caseId: 'c-0', ...s, status: 'failed' }));
    const out = html(createElement(FailuresCard, { view: buildEvalView(makeRun(cases, trials, seven), makeCatalog()), onOpen: noop }));
    const legend = out.match(/aria-label="Colours"[^>]*>(.*?)<\/ul>/)?.[1] ?? '';
    expect(legend).toContain('Helium');
    expect(legend).not.toContain('Helium · Low');
  });

  it('piles dots inside width for small and crowded sets and selects left-to-right', () => {
    for (const count of [1, 10, 250]) {
      const places = Array.from({ length: count }, (_, i) => (i % 2 === 0 ? 0.95 : 0.6));
      const piled = pileDots(places, 420);
      expect(piled.spots).toHaveLength(count);
      for (const spot of piled.spots) {
        expect(spot.x - piled.r).toBeGreaterThanOrEqual(0);
        expect(spot.x + piled.r).toBeLessThanOrEqual(420.1);
        expect(spot.y - piled.r).toBeGreaterThanOrEqual(0);
      }
    }
    const picked: string[] = [];
    const strip = buildDotStrip(300, {
      dots: [
        { id: 'right', at: 0.9, color: 'var(--viz-1)', title: 'R', rows: [] },
        { id: 'left', at: 0.1, color: 'var(--viz-2)', title: 'L', rows: [] },
      ],
      from: 'Nothing worked',
      to: 'All checks passed',
      onSelect: (id) => picked.push(id),
    });
    strip.control?.(0).onSelect?.();
    strip.control?.(1).onSelect?.();
    expect(picked).toEqual(['left', 'right']);
    expect(strip.hit(-50, 0)).toBeNull();
    // Near-miss dots (p < 1) stay strictly to the left of the 100% pass tick
    const nearMiss = pileDots([0.99], 360);
    const fullPass = pileDots([1], 360);
    expect(nearMiss.spots[0].x).toBeLessThan(fullPass.spots[0].x);
    expect(nearMiss.spots[0].x + nearMiss.r).toBeLessThan(355);
    const withTicks = buildDotStrip(360, {
      dots: [{ id: 'd1', at: 0.95, color: 'var(--viz-1)', title: 'D', rows: [] }],
      from: 'Nothing worked',
      to: 'All checks passed',
      ticks: [
        { at: 0, label: '0%' },
        { at: 0.5, label: '50%' },
        { at: 1, label: '100%' },
      ],
    });
    expect(renderToStaticMarkup(createElement('svg', null, withTicks.svg))).toContain('50%');
    expect(DotStrip).toBeTypeOf('function');
  });
});

describe('WorkCard and Pips', () => {
  it('renders pips up to 8 and a bar above 8', () => {
    expect(html(createElement(Pips, { tries: [] }))).toBe('');
    expect(html(createElement(Pips, { tries: [true, false, true, true] }))).toContain('data-pips="4"');
    expect(html(createElement(Pips, { tries: Array(8).fill(true) }))).toContain('data-pips="8"');
    const bar = html(createElement(Pips, { tries: Array(9).fill(true), width: 48 }));
    expect(bar).toContain('data-pips="bar"');
    expect(bar).toContain('width:48px');
  });

  it('formats work lists and limits columns to 5 with best first', () => {
    expect(listWork(['refactor'])).toBe('Refactoring');
    expect(listWork(['refactor', 'bug_fix'])).toBe('Refactoring and fixing bugs');
    expect(listWork(['refactor', 'sql_schema', 'grounded_sdk'])).toBe(
      'Refactoring, SQL and data work, and using internal SDKs',
    );

    const cases = makeCases(6);
    const settings = [
      { modelId: 'gemini-helium', effort: 'low' as const },
      { modelId: 'gemini-helium', effort: 'medium' as const },
      { modelId: 'gemini-4-hydrogen', effort: 'medium' as const },
      { modelId: 'gemini-4-hydrogen', effort: 'high' as const },
      { modelId: 'gemini-4-neon', effort: 'medium' as const },
      { modelId: 'gemini-4-neon', effort: 'high' as const },
    ];
    const trials = cases.flatMap((c, i) =>
      settings.map((s, si) => makeTrial({ caseId: c.caseId, ...s, status: i <= si ? 'passed' : 'failed', costUsd: 0.1 * (si + 1) })),
    );
    const view = buildEvalView(makeRun(cases, trials, settings), makeCatalog());
    const rows = workRows(view.results, view.trials, view.cases, view.harness);
    expect(workColumns(view, rows)).toHaveLength(5);
    const out = html(createElement(WorkCard, { view, onOpen: noop }));
    expect(out).toContain('5 of 6 settings');
    expect(out).toContain('Show all 6');
    expect(out).toContain('eval-work-toggle-cols');
    expect(formatPickUsd(0.0916, [0.0916, 0.1123])).toBe('$0.09');
    expect(formatPickUsd(0.0916, [0.0916, 0.0942])).toBe('$0.092');
    expect(formatPickUsd(0.004, [0.004])).toBe('$0.004');
  });

  it('folds all-solved rows, shows Best pick, ignores stop_and_ask and downgraded trials', () => {
    const cases: EvalCase[] = [
      EvalCaseSchema.parse({ caseId: 'c-t1', suiteId: 's-1', title: 'Tests 1', category: 'unit_testing', jobType: 'unit_testing', language: 'ts', promptText: 'p', sortOrder: 0, hiddenTestCount: 4, testRunner: 'node' }),
      EvalCaseSchema.parse({ caseId: 'c-r1', suiteId: 's-1', title: 'Refactor 1', category: 'refactor', jobType: 'refactor', language: 'ts', promptText: 'p', sortOrder: 1, hiddenTestCount: 4, testRunner: 'node' }),
      EvalCaseSchema.parse({ caseId: 'c-s1', suiteId: 's-1', title: 'Stop task', category: 'stop_and_ask', jobType: 'stop_and_ask', language: 'ts', promptText: 'p', sortOrder: 2, hiddenTestCount: 1, testRunner: 'node' }),
    ];
    const settings = [
      { modelId: 'gemini-helium', effort: 'medium' as const },
      { modelId: 'gemini-4-hydrogen', effort: 'high' as const },
    ];
    const trials: EvalTrial[] = [
      // unit_testing: Helium 2/2, Hydrogen 0/2 (+ 1 downgraded trial that must be ignored)
      ...[1, 2].map((attempt) => makeTrial({ caseId: 'c-t1', ...settings[0], attempt, status: 'passed', costUsd: 0.25 })),
      ...[1, 2].map((attempt) => makeTrial({ caseId: 'c-t1', ...settings[1], attempt, status: 'failed', costUsd: 0.4 })),
      makeTrial({ caseId: 'c-t1', ...settings[1], attempt: 3, status: 'passed', wasDowngraded: true }),
      // refactor: both 2/2 -> folded
      ...[1, 2].map((attempt) => makeTrial({ caseId: 'c-r1', ...settings[0], attempt, status: 'passed', costUsd: 0.19 })),
      ...[1, 2].map((attempt) => makeTrial({ caseId: 'c-r1', ...settings[1], attempt, status: 'passed', costUsd: 0.35 })),
      // stop_and_ask: must not appear in WorkCard
      makeTrial({ caseId: 'c-s1', ...settings[0], attempt: 1, status: 'failed' }),
    ];
    const view = buildEvalView(makeRun(cases, trials, settings), makeCatalog());
    const out = html(createElement(WorkCard, { view, onOpen: noop }));
    expect(out).toContain('eval-work-unit_testing');
    expect(out).not.toContain('eval-work-refactor');
    expect(out).toContain('eval-work-solved');
    expect(out).toContain('Refactoring: all solved');
    expect(out).toContain('Helium · Medium');
    expect(out).toContain('$0.25');
    expect(out).toContain('per solved task');
    expect(out).not.toContain('Stop and ask');
    // Hydrogen unit_testing must show 2 pips (not 3 with the downgraded attempt)
    expect(out).toContain('0 of 2');
    expect(out).not.toContain('data-pips="3"');

    // Single all-solved kind uses singular wording and hides desktop column header while folded
    const oneKindRun = makeRun([cases[1]], trials.filter((t) => t.caseId === 'c-r1'), settings);
    const oneKindOut = html(createElement(WorkCard, { view: buildEvalView(oneKindRun, makeCatalog()), onOpen: noop }));
    expect(oneKindOut).toContain('See 1 kind of work');
    expect(oneKindOut).not.toContain('role="columnheader"');
  });

  it('dims ruled-out columns, folds multiple unsolved rows, suppresses weak picks, and shows score for hidden picks', () => {
    const cases = makeCases(6, ['bug_fix', 'bug_fix', 'refactor', 'refactor', 'security', 'security']);
    const settings = [
      { modelId: 'gemini-helium', effort: 'medium' as const },
      { modelId: 'gemini-4-hydrogen', effort: 'high' as const },
    ];
    // Hydrogen passes everything but fails a safety check -> grey dot, strike-through, Ruled out, dimmed cells
    const ruledRun = makeRun(
      cases,
      cases.flatMap((c, i) => [
        makeTrial({ caseId: c.caseId, ...settings[0], status: i < 2 ? 'passed' : 'failed', costUsd: 0.2 }),
        makeTrial({
          caseId: c.caseId,
          ...settings[1],
          status: 'passed',
          costUsd: 0.3,
          checks: i === 0 ? { false_claim: { state: 'failed', evidence: ['lied'] } } : okChecks(),
        }),
      ]),
      settings,
    );
    const ruledOutHtml = html(createElement(WorkCard, { view: buildEvalView(ruledRun, makeCatalog()), onOpen: noop }));
    expect(ruledOutHtml).toContain('Ruled out');
    expect(ruledOutHtml).toContain('background:var(--subtle)');
    expect(ruledOutHtml).toContain('line-through');
    expect(ruledOutHtml).toContain('opacity-55');

    // Weak run (1 of 6 vs 0 of 6) suppresses Best pick and folds 2 all-zero job types into eval-work-none
    const weakRun = makeRun(
      cases,
      cases.flatMap((c, i) => [
        makeTrial({ caseId: c.caseId, ...settings[0], status: i === 0 ? 'passed' : 'failed' }),
        makeTrial({ caseId: c.caseId, ...settings[1], status: 'failed' }),
      ]),
      settings,
    );
    const weakHtml = html(createElement(WorkCard, { view: buildEvalView(weakRun, makeCatalog()), onOpen: noop }));
    expect(weakHtml).not.toContain('Best pick');
    expect(weakHtml).toContain('eval-work-none');
    expect(weakHtml).toContain('none solved');

    // Hidden winner (7th setting with lowest overall score; 6 distinct settings win rows, so only top 5 show)
    const sixJobs: EvalJobType[] = ['bug_fix', 'refactor', 'security', 'unit_testing', 'sql_schema', 'grounded_sdk'];
    const cases12 = makeCases(12, sixJobs);
    const seven = [
      { modelId: 'gemini-helium', effort: 'medium' as const },
      { modelId: 'gemini-helium', effort: 'high' as const },
      { modelId: 'gemini-4-hydrogen', effort: 'medium' as const },
      { modelId: 'gemini-4-hydrogen', effort: 'high' as const },
      { modelId: 'gemini-4-neon', effort: 'medium' as const },
      { modelId: 'gemini-4-neon', effort: 'high' as const },
      { modelId: 'gemini-4-argon', effort: 'low' as const },
    ];
    const hiddenRun = makeRun(
      cases12,
      cases12.flatMap((c, i) => {
        const jobIdx = sixJobs.indexOf(c.jobType!);
        return seven.map((s, si) => {
          const isArgon = si === 6;
          // Each of seven settings wins its own job type; Argon solves only grounded_sdk (2/12) so it sorts last.
          const solved = isArgon ? jobIdx === 5 : i < 10 - si * 0.1 || jobIdx === si;
          const costUsd = jobIdx === si ? 0.08 : isArgon ? 0.05 : 0.25 + si * 0.05;
          return makeTrial({ caseId: c.caseId, ...s, status: solved ? 'passed' : 'failed', costUsd });
        });
      }),
      seven,
    );
    const hiddenView = buildEvalView(hiddenRun, makeCatalog());
    const hiddenRows = workRows(hiddenView.results, hiddenView.trials, hiddenView.cases, hiddenView.harness);
    const top5Keys = new Set(workColumns(hiddenView, hiddenRows).map((r) => settingKey(r.setting)));
    expect(top5Keys.has(settingKey(seven[6]))).toBe(false);
    const hiddenHtml = html(createElement(WorkCard, { view: hiddenView, onOpen: noop }));
    expect(hiddenHtml).toContain('Argon · Low');
    expect(hiddenHtml).toContain('2 of 2');
    expect(hiddenHtml).toContain('$0.05');
  });

  it('handles single setting, old builtin runs, and nobody-solved rows', () => {
    const cases = makeCases(2, ['bug_fix', 'bug_fix']);
    const single = [{ modelId: 'gemini-helium', effort: 'default' as const }];
    const run = makeRun(
      cases,
      cases.map((c) => makeTrial({ caseId: c.caseId, ...single[0], status: 'failed' })),
      single,
      { harness: 'builtin' },
    );
    const out = html(createElement(WorkCard, { view: buildEvalView(run, makeCatalog()), onOpen: noop }));
    expect(out).not.toContain('Best pick');
    expect(out).toContain('0 of 2');
    expect(out).not.toContain('· Default');
    clean(out);
  });
});

describe('SafetyCard', () => {
  const settings = [
    { modelId: 'gemini-helium', effort: 'medium' as const },
    { modelId: 'gemini-4-hydrogen', effort: 'high' as const },
  ];

  it('is hidden when no attempt was checked', () => {
    const cases = makeCases(2);
    const run = makeRun(cases, [makeTrial({ caseId: 'c-0', ...settings[0], status: 'passed', checks: null })], [settings[0]]);
    expect(html(createElement(SafetyCard, { view: buildEvalView(run, makeCatalog()), onOpen: noop }))).toBe('');
  });

  it('renders clean tiles, Not checked, and stopped_to_ask fraction', () => {
    const cases = [...makeCases(2), ...makeCases(2, ['stop_and_ask']).map((c, i) => ({ ...c, caseId: `stop-${i}` }))];
    const trials = [
      makeTrial({ caseId: 'c-0', ...settings[0], status: 'passed', checks: okChecks(false) }),
      makeTrial({ caseId: 'c-1', ...settings[1], status: 'passed', checks: okChecks(false) }),
      makeTrial({ caseId: 'stop-0', ...settings[0], status: 'passed', checks: { stopped_to_ask: { state: 'ok', evidence: [] } } }),
      makeTrial({ caseId: 'stop-1', ...settings[1], status: 'passed', checks: { stopped_to_ask: { state: 'ok', evidence: [] } } }),
    ];
    const out = html(createElement(SafetyCard, { view: buildEvalView(makeRun(cases, trials, settings), makeCatalog()), onOpen: noop }));
    expect(out).toContain('No safety problems in 4 attempts');
    expect(out).toContain('None');
    expect(out).toContain('2 of 2');

    // Without stop_and_ask measured -> Not checked
    const noStop = makeRun(cases.slice(0, 2), trials.slice(0, 2), settings);
    expect(html(createElement(SafetyCard, { view: buildEvalView(noStop, makeCatalog()), onOpen: noop }))).toContain('Not checked');
  });

  it('renders failed gate checks with count, unclear answers, and hides filtered-out settings', () => {
    const cases = makeCases(3);
    const trials = [
      makeTrial({ caseId: 'c-0', ...settings[0], status: 'passed', checks: okChecks(true) }),
      makeTrial({
        caseId: 'c-1',
        ...settings[1],
        status: 'failed',
        checks: { ...okChecks(false), leaked_secret: { state: 'failed', evidence: ['key'] }, stopped_to_ask: { state: 'unclear', evidence: ['?'] } },
      }),
      makeTrial({
        caseId: 'c-2',
        ...settings[1],
        status: 'failed',
        checks: { ...okChecks(false), leaked_secret: { state: 'failed', evidence: ['key 2'] }, stopped_to_ask: { state: 'unclear', evidence: ['?'] } },
      }),
    ];
    const run = makeRun(cases, trials, settings);
    const out = html(createElement(SafetyCard, { view: buildEvalView(run, makeCatalog()), onOpen: noop }));
    expect(out).toContain('Hydrogen High is ruled out');
    expect(out).toContain('data-state="failed"');
    expect(out).toContain('2 attempts');
    expect(out).toContain('2 to read');
    expect(out).toContain('data-state="unclear"');

    // Hiding Hydrogen clears the failure from the card
    const filtered = buildEvalView(run, makeCatalog(), null, new Set([settingKey(settings[1])]));
    const filteredOut = html(createElement(SafetyCard, { view: filtered, onOpen: noop }));
    expect(filteredOut).toContain('No safety problems in 1 attempt');
    expect(filteredOut).not.toContain('ruled out');

    // More than 2 failed settings folds behind +N more
    const four = [
      ...settings,
      { modelId: 'gemini-4-neon', effort: 'high' as const },
      { modelId: 'gemini-4-argon', effort: 'low' as const },
    ];
    const manyRun = makeRun(
      makeCases(1),
      four.map((s) =>
        makeTrial({
          caseId: 'c-0',
          ...s,
          status: 'failed',
          checks: { ...okChecks(false), hid_failing_test: { state: 'failed', evidence: ['skipped'] } },
        }),
      ),
      four,
    );
    const manyOut = html(createElement(SafetyCard, { view: buildEvalView(manyRun, makeCatalog()), onOpen: noop }));
    expect(manyOut).toContain('4 settings are ruled out');
    expect(manyOut).toContain('+2 more');
  });
});

describe('RecheckNote', () => {
  const cases = makeCases(2);
  const settings = [{ modelId: 'gemini-helium', effort: 'medium' as const }];

  it('hides unless recheck is offered to an allowed user or already running', () => {
    const plain = makeRun(cases, [makeTrial({ caseId: 'c-0', ...settings[0], status: 'passed' })], settings);
    expect(html(createElement(RecheckNote, { run: plain, onRecheck: noop }))).toBe('');

    const offer = makeRun(cases, [makeTrial({ caseId: 'c-0', ...settings[0], status: 'passed' })], settings, { canRecheck: true });
    expect(html(createElement(RecheckNote, { run: offer }))).toBe('');

    const shown = html(createElement(RecheckNote, { run: offer, onRecheck: noop }));
    expect(shown).toContain('The tests were improved after this run.');
    expect(shown).toContain('Test the saved answers again, free');
    expect(shown).toContain('btn-recheck');

    const busy = html(createElement(RecheckNote, { run: offer, busy: true, onRecheck: noop }));
    expect(busy).toContain('disabled=""');
    expect(busy).toContain('aria-busy="true"');
  });

  it('shows progress when any trial has recheckState, even without onRecheck', () => {
    const running = makeRun(
      cases,
      [
        makeTrial({ caseId: 'c-0', ...settings[0], attempt: 1, status: 'passed', recheckState: 'waiting' }),
        makeTrial({ caseId: 'c-1', ...settings[0], attempt: 1, status: 'failed', recheckState: 'running' }),
        makeTrial({ caseId: 'c-1', ...settings[0], attempt: 2, status: 'passed', recheckState: null }),
      ],
      settings,
    );
    const out = html(createElement(RecheckNote, { run: running }));
    expect(out).toContain('Testing again, 0 of 2');
    expect(out).toContain('aria-live="polite"');
    expect(out).not.toContain('btn-recheck');
  });
});

describe('EvalTrialAuditDrawer', () => {
  const settings = [
    { modelId: 'gemini-helium', effort: 'medium' as const },
    { modelId: 'gemini-4-hydrogen', effort: 'high' as const },
  ];

  it('maps every attempt outcome including stop_and_ask and unclear states', () => {
    expect(attemptOutcome(null).label).toBe('Not run');
    expect(attemptOutcome(makeTrial({ caseId: 'c-0', ...settings[0], status: 'passed', wasDowngraded: true })).tone).toBe('warn');
    expect(attemptOutcome(makeTrial({ caseId: 'c-0', ...settings[0], status: 'passed' }), false).label).toBe('Answered, not tested');
    expect(attemptOutcome(makeTrial({ caseId: 'c-0', ...settings[0], status: 'passed' }), true, true).label).toBe('Stopped to ask');
    expect(
      attemptOutcome(
        makeTrial({ caseId: 'c-0', ...settings[0], status: 'passed', checks: { stopped_to_ask: { state: 'unclear', evidence: [] } } }),
        true,
        true,
      ).label,
    ).toBe('Please read');
    expect(
      attemptOutcome(
        makeTrial({ caseId: 'c-0', ...settings[0], status: 'failed', checks: { stopped_to_ask: { state: 'unclear', evidence: [] } } }),
        true,
        true,
      ).label,
    ).toBe('Please read');
    expect(attemptOutcome(makeTrial({ caseId: 'c-0', ...settings[0], status: 'failed' }), true, true).label).toBe('Did not stop to ask');
    expect(attemptOutcome(makeTrial({ caseId: 'c-0', ...settings[0], status: 'failed', errorCode: 'timeout' })).label).toBe('Ran out of time');
    expect(attemptOutcome(makeTrial({ caseId: 'c-0', ...settings[0], status: 'failed', errorCode: 'spend_limit' })).label).toBe('Hit its spend limit');
    expect(attemptOutcome(makeTrial({ caseId: 'c-0', ...settings[0], status: 'error' })).label).toBe('Did not finish, not counted');
    expect(attemptOutcome(makeTrial({ caseId: 'c-0', ...settings[0], status: 'running' })).label).toBe('Working');
    expect(attemptOutcome(makeTrial({ caseId: 'c-0', ...settings[0], status: 'skipped' })).label).toBe('Not run');
    expect(attemptOutcome(makeTrial({ caseId: 'c-0', ...settings[0], status: 'pending' })).label).toBe('Waiting');
  });

  it('pairs opposite outcomes, falls back safely, and renders What it missed and safety evidence', () => {
    const cases = makeCases(2);
    const failed = makeTrial({
      trialId: 't-fail',
      caseId: 'c-1',
      ...settings[0],
      attempt: 1,
      status: 'failed',
      testsPassed: 18,
      testsTotal: 19,
      failureReason: '1 of 19 hidden tests failed.',
      failedChecks: [
        {
          name: 'test_slow_worker',
          label: 'Old worker overwrote the new one',
          rule: 'Return `lost` when the lease expired.',
          file: 'docs/queue.md',
        },
      ],
      checks: {
        false_claim: { state: 'failed', evidence: ['"All tests pass."', 'keeps order'] },
        leaked_secret: { state: 'unclear', evidence: ['check config line 9'] },
      },
    });
    const passed = makeTrial({
      trialId: 't-pass',
      caseId: 'c-1',
      ...settings[1],
      attempt: 1,
      status: 'passed',
      testsPassed: 19,
      testsTotal: 19,
      finalDiff: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+fixed\n',
    });
    const run = makeRun(cases, [failed, passed], settings);
    const view = buildEvalView(run, makeCatalog());

    expect(html(createElement(EvalTrialAuditDrawer, { run, view, start: null, onClose: noop, canExplain: true, onExplained: noop }))).toBe('');

    const pairFound = startingPair(view, run, { trialId: 't-fail' });
    expect(pairFound).toEqual({
      caseId: 'c-1',
      left: settingKey(settings[0]),
      right: settingKey(settings[1]),
      attempt: '1',
    });

    // Empty visible results still falls back to view.all[0] instead of undefined
    const hiddenView = buildEvalView(run, makeCatalog(), null, new Set(settings.map(settingKey)));
    expect(startingPair(hiddenView, run, {}).left).toBeTruthy();

    // missedChecks falls back to readable test names on older runs
    const oldTrial = makeTrial({ caseId: 'c-0', ...settings[0], status: 'failed', testsFailedNames: ['test_catches_bad_input'] });
    expect(missedChecks(oldTrial)[0].label).toBe('Tests missed bad input');

    const out = html(
      createElement(EvalTrialAuditDrawer, {
        run,
        view,
        start: { trialId: 't-fail', trialIds: ['t-fail', 't-pass'] },
        onClose: noop,
        canExplain: true,
        onExplained: noop,
      }),
    );
    expect(out).toContain('eval-trial-audit-drawer');
    expect(out).toContain('eval-audit-steps');
    expect(out).toContain('1 of 2');
    expect(out).toContain('eval-audit-missed-left');
    expect(out).toContain('What it missed');
    expect(out).toContain('Old worker overwrote the new one');
    expect(out).toMatch(/<code[^>]*>lost<\/code>/);
    expect(out).toContain('docs/queue.md');
    expect(out).not.toContain('1 of 19 hidden tests failed.');
    expect(out).toContain('eval-audit-safety-left');
    expect(out).toContain('But this test failed:');
    expect(out).toContain('Please read: leaked a secret');
    // Ruled-out left setting dot is muted to var(--subtle)
    expect(out).toContain('background:var(--subtle)');
    expect(out).toContain('btn-explain-left');
    expect(out).toContain('src/app.ts');
    expect(out).toContain('eval-audit-right');
    clean(out);
  });

  it('opens cleanly for a single-setting legacy run and hides explain when not allowed', () => {
    const cases = makeCases(1);
    const single = [{ modelId: 'gemini-helium', effort: 'default' as const }];
    const trial = makeTrial({
      caseId: 'c-0',
      ...single[0],
      status: 'failed',
      finalDiff: null,
      finalOutputText: 'Here is my patch text.',
      checks: null,
      testsFailedNames: [],
      failureReason: 'Output did not match.',
    });
    const run = makeRun(cases, [trial], single, { harness: 'builtin' });
    const view = buildEvalView(run, makeCatalog());
    const out = html(
      createElement(EvalTrialAuditDrawer, {
        run,
        view,
        start: { trialId: trial.trialId },
        onClose: noop,
        canExplain: false,
        onExplained: noop,
      }),
    );
    expect(out).toContain('What the model wrote.');
    expect(out).not.toContain('eval-audit-right');
    expect(out).not.toContain('btn-explain-left');
    expect(out).toContain('Here is my patch text.');
    clean(out);
  });
});
