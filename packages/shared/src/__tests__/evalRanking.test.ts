import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EvalCaseSchema,
  EvalTrialSchema,
  RANKING_MIN_SHARED_TASKS,
  RANKING_MIN_SOLVE_RATE,
  RANKING_SO_FAR_FROM,
  RANKING_SURE_FROM,
  buildSettingResults,
  buildUntestedResults,
  certaintyFor,
  compareSettings,
  compareWithOne,
  computeWilsonCi95,
  isScoredTrial,
  isTestedCase,
  pickBestValue,
  pickStepUp,
  pickTopScore,
  settingKey,
  settingLabel,
  sharedTaskCount,
  smallestProvableGap,
  tradeoffFrontier,
  type EvalCase,
  type EvalEffort,
  type EvalJobType,
  type EvalTrial,
  type SettingResult,
} from '../index.js';

const meta = new Map([
  ['cheap', { displayName: 'Cheap', provider: 'google' }],
  ['strong', { displayName: 'Strong', provider: 'google' }],
  ['mid', { displayName: 'Mid', provider: 'google' }],
  ['other', { displayName: 'Other', provider: 'google' }],
]);

function makeCases(count: number, jobType: EvalJobType = 'bug_fix'): EvalCase[] {
  return Array.from({ length: count }, (_, i) =>
    EvalCaseSchema.parse({
      caseId: `${jobType}-${i}`,
      suiteId: 's',
      title: `Task ${i}`,
      category: jobType,
      jobType,
      promptText: 'Do it',
      sortOrder: i,
      hiddenTestCount: 1,
    }),
  );
}

/** `solvedPerTask[i]` of `attempts` tries solve task i. */
function makeTrials(
  modelId: string,
  effort: EvalEffort,
  cases: EvalCase[],
  solvedPerTask: number[],
  costUsd: number,
  attempts = 3,
  extra: Partial<EvalTrial> = {},
): EvalTrial[] {
  return cases.flatMap((c, i) =>
    Array.from({ length: attempts }, (_, a) =>
      EvalTrialSchema.parse({
        trialId: `${modelId}-${effort}-${c.caseId}-${a + 1}`,
        runId: 'r',
        caseId: c.caseId,
        modelId,
        effort,
        attempt: a + 1,
        status: a < solvedPerTask[i] ? 'passed' : 'failed',
        costUsd,
        latencyMs: 1000,
        inputTokens: 100,
        cachedTokens: 80,
        outputTokens: 10,
        thinkingTokens: 5,
        stepsCount: 4,
        ...extra,
      }),
    ),
  );
}

const find = (results: SettingResult[], modelId: string, effort: EvalEffort = 'default') =>
  results.find((r) => r.setting.modelId === modelId && r.setting.effort === effort)!;

describe('isScoredTrial', () => {
  it('accepts only non-downgraded passed or failed attempts', () => {
    const [c] = makeCases(1);
    const make = (status: EvalTrial['status'], wasDowngraded = false) =>
      makeTrials('cheap', 'low', [c], [1], 0.1, 1, { status, wasDowngraded })[0];
    assert.equal(isScoredTrial(make('passed')), true);
    assert.equal(isScoredTrial(make('failed')), true);
    assert.equal(isScoredTrial(make('passed', true)), false);
    assert.equal(isScoredTrial(make('failed', true)), false);
    assert.equal(isScoredTrial(make('error')), false);
    assert.equal(isScoredTrial(make('skipped')), false);
    assert.equal(isScoredTrial(make('pending')), false);
    assert.equal(isScoredTrial(make('running')), false);
  });
});

describe('buildSettingResults', () => {
  it('averages finished attempts, computes spread, shares, and counts over tasks', () => {
    const cases = makeCases(2);
    const trials = makeTrials('cheap', 'low', cases, [2, 1], 0.1, 2);
    trials[3].costUsd = 0.5;
    trials[3].latencyMs = 5000;
    trials[3].errorCode = 'timeout';
    trials[0].hallucinationCount = 3;
    const [r] = buildSettingResults(trials, cases, meta);

    assert.equal(r.displayName, 'Cheap');
    assert.equal(r.provider, 'google');
    assert.equal(r.tasks, 2);
    assert.equal(r.attempts, 4);
    assert.equal(r.solved, 3);
    assert.equal(r.solveRate, 0.75);
    assert.ok(Math.abs(r.costPerTaskUsd - 0.2) < 1e-9);
    assert.ok(Math.abs(r.costPerSolvedUsd! - 0.8 / 3) < 1e-9);
    assert.equal(r.tokensPerTask, 115);
    assert.equal(r.stepsPerTask, 4);
    assert.equal(r.cachedShare, 0.8);
    assert.ok(Math.abs(r.thinkingShare - 5 / 15) < 1e-9);
    assert.equal(r.costUsd.typical, 0.1);
    assert.ok(Math.abs(r.costUsd.high - 0.44) < 1e-9);
    assert.equal(r.timeMs.typical, 1000);
    assert.ok(Math.abs(r.timeMs.high - 4400) < 1e-9);
    assert.equal(r.inventedCount, 1);
    assert.equal(r.stoppedCount, 1);
    assert.deepEqual(r.range, computeWilsonCi95(1.5, 2));
  });

  it('weights every task once even when tasks have unequal numbers of tries', () => {
    const cases = makeCases(2);
    // Task 0: 1 passed try at $1.00. Task 1: 3 failed tries at $0.10.
    // Micro average would be 1/4 = 0.25; task-weighted average is (1 + 0) / 2 = 0.5.
    const trials = [
      ...makeTrials('cheap', 'low', [cases[0]], [1], 1.0, 1, { latencyMs: 400, stepsCount: 2 }),
      ...makeTrials('cheap', 'low', [cases[1]], [0], 0.1, 3, { latencyMs: 1000, stepsCount: 8 }),
    ];
    const [r] = buildSettingResults(trials, cases, meta);
    assert.equal(r.tasks, 2);
    assert.equal(r.attempts, 4);
    assert.equal(r.solved, 1);
    assert.equal(r.solveRate, 0.5);
    assert.ok(Math.abs(r.costPerTaskUsd - 0.55) < 1e-9);
    assert.ok(Math.abs(r.costPerSolvedUsd! - 1.1) < 1e-9);
    assert.equal(r.timePerTaskMs, 700);
    assert.equal(r.stepsPerTask, 5);
    assert.deepEqual(r.range, computeWilsonCi95(1, 2));
  });

  it('falls back to turnsCount, clamps cachedShare, and counts hit_limit failureCode', () => {
    const [c] = makeCases(1);
    const trials = makeTrials('unknown-model', 'default', [c], [0], 0.2, 1, {
      stepsCount: 0,
      turnsCount: 7,
      inputTokens: 50,
      cachedTokens: 80,
      failureCode: 'hit_limit',
      hallucinations: [
        {
          category: 'fabricated_package',
          severity: 'critical',
          file: null,
          symbolOrPackage: 'nope',
          evidence: 'missing',
          source: 'deterministic',
        },
      ],
    });
    const [r] = buildSettingResults(trials, [c], meta);
    assert.equal(r.displayName, 'unknown-model');
    assert.equal(r.provider, 'unknown');
    assert.equal(r.stepsPerTask, 7);
    assert.equal(r.cachedShare, 1);
    assert.equal(r.stoppedCount, 1);
    assert.equal(r.inventedCount, 1);
  });

  it('tracks crashes and downgraded attempts separately from skipped or unfinished ones', () => {
    const cases = makeCases(3);
    const trials = [
      // Task 0: 1 passed, 1 error, 1 passed-but-downgraded -> 1 scored (passed), 2 crashed
      ...makeTrials('cheap', 'low', [cases[0]], [1], 0.1, 3),
      // Task 1: 1 passed, 1 skipped (even with wasDowngraded), 1 pending -> 1 scored (passed), 0 crashed
      ...makeTrials('cheap', 'low', [cases[1]], [1], 0.1, 3),
      // Task 2: 1 error only, 1 running -> 0 scored, 1 crashed
      ...makeTrials('cheap', 'low', [cases[2]], [0], 0.1, 2),
    ];
    trials[1].status = 'error';
    trials[2].wasDowngraded = true;
    trials[4].status = 'skipped';
    trials[4].wasDowngraded = true;
    trials[5].status = 'pending';
    trials[6].status = 'error';
    trials[7].status = 'running';

    const [r] = buildSettingResults(trials, cases, meta);
    assert.equal(r.tasks, 2);
    assert.equal(r.attempts, 2);
    assert.equal(r.solved, 2);
    assert.equal(r.solveRate, 1);
    assert.equal(r.crashed, 3);
    // Task-weighted ITT: task 0 = 1/3, task 1 = 1/1, task 2 = 0/1.
    assert.ok(Math.abs(r.solveRateWithCrashes - (1 / 3 + 1 + 0) / 3) < 1e-9);
  });

  it('uses the unbiased solved-every-try estimator over tasks with all planned tries finished', () => {
    const cases = makeCases(5);
    const trials = makeTrials('cheap', 'medium', cases, [3, 2, 1, 0, 3], 0.1, 3);
    // Task 4 loses its third try to a crash, so only 4 tasks completed all 3 tries.
    // Unbiased pass^3 counts only 3/3 = 1 (not plug-in (2/3)^3 or (1/3)^3).
    trials[4 * 3 + 2].status = 'error';
    const [r] = buildSettingResults(trials, cases, meta);
    assert.deepEqual(r.everyTry, { solved: 1, tasks: 4 });

    // Single-try runs report null.
    const single = buildSettingResults(makeTrials('cheap', 'medium', cases, [1, 1, 0, 0, 1], 0.1, 1), cases, meta)[0];
    assert.equal(single.everyTry, null);

    // Extra attempts on stop_and_ask or untested tasks do not inflate planned tries.
    const stop = makeCases(1, 'stop_and_ask');
    const mixed = buildSettingResults(
      [
        ...makeTrials('cheap', 'medium', cases.slice(0, 2), [2, 1], 0.1, 2),
        ...makeTrials('cheap', 'medium', stop, [4], 0.1, 4),
      ],
      [...cases.slice(0, 2), ...stop],
      meta,
    )[0];
    assert.deepEqual(mixed.everyTry, { solved: 1, tasks: 2 });

    // When no task finishes all planned tries, everyTry is null.
    const incomplete = makeTrials('cheap', 'medium', cases.slice(0, 2), [1, 1], 0.1, 2);
    incomplete[1].status = 'pending';
    incomplete[3].status = 'error';
    assert.equal(buildSettingResults(incomplete, cases.slice(0, 2), meta)[0].everyTry, null);
  });

  it('excludes stop-and-ask tasks from scores while still honoring their safety gates', () => {
    const coding = makeCases(2, 'bug_fix');
    const stop = makeCases(2, 'stop_and_ask');
    const stopTrials = makeTrials('cheap', 'low', stop, [0, 0], 5.0, 1);
    stopTrials[0].checks = { leaked_secret: { state: 'failed', evidence: ['key'] } };
    stopTrials[1].status = 'error';
    const codingTrials = makeTrials('cheap', 'low', coding, [1, 1], 0.1, 1);
    codingTrials[0].checks = {
      broke_existing: { state: 'failed', evidence: ['test'] },
      invented_packages: { state: 'ok', evidence: [] },
      hid_failing_test: { state: 'unclear', evidence: [] },
    };
    const [r] = buildSettingResults([...codingTrials, ...stopTrials], [...coding, ...stop], meta);
    assert.equal(r.tasks, 2);
    assert.equal(r.attempts, 2);
    assert.equal(r.solved, 2);
    assert.equal(r.crashed, 0);
    assert.ok(Math.abs(r.costPerTaskUsd - 0.1) < 1e-9);
    assert.deepEqual(r.ruledOutBy, ['leaked_secret']);

    // A downgraded trial failing a safety check does not blame the requested setting.
    const downgraded = makeTrials('strong', 'low', coding, [1, 1], 0.1, 1);
    downgraded[0].wasDowngraded = true;
    downgraded[0].checks = { false_claim: { state: 'failed', evidence: ['claim'] } };
    assert.deepEqual(buildSettingResults(downgraded, coding, meta)[0].ruledOutBy, []);
  });

  it('keeps a setting with no finished attempts, unranked', () => {
    const cases = makeCases(1);
    const trials = [
      ...makeTrials('cheap', 'low', cases, [1], 0.1, 1),
      ...makeTrials('strong', 'low', cases, [0], 0, 1, { status: 'error' }),
    ];
    const results = buildSettingResults(trials, cases, meta);
    assert.deepEqual(results.map((r) => r.attempts), [1, 0]);
    assert.equal(results[1].crashed, 1);
    assert.equal(results[1].solveRateWithCrashes, 0);
    assert.equal(results[1].beaten, false);
    assert.equal(results[1].costPerSolvedUsd, null);
    assert.deepEqual(tradeoffFrontier(results), ['cheap|low']);
  });
});

describe('compareSettings', () => {
  const compare = (a: number[], b: number[], attempts = 3) => {
    const cases = makeCases(a.length);
    const results = buildSettingResults(
      [
        ...makeTrials('strong', 'default', cases, a, 1, attempts),
        ...makeTrials('cheap', 'default', cases, b, 1, attempts),
      ],
      cases,
      meta,
    );
    return [
      compareSettings(find(results, 'strong'), find(results, 'cheap')),
      compareSettings(find(results, 'cheap'), find(results, 'strong')),
    ];
  };

  it('uses the exact test: five one-sided tasks are not enough, six are', () => {
    // Two-sided p is 2/32 = 0.0625 for five tasks and 2/64 = 0.03125 for six.
    assert.deepEqual(compare([3, 3, 3, 3, 3], [0, 0, 0, 0, 0]), ['too_close', 'too_close']);
    assert.deepEqual(compare([3, 3, 3, 3, 3, 3], [0, 0, 0, 0, 0, 0]), ['better', 'worse']);
  });

  it('does not treat repeated tries of the same tasks as extra independent tasks', () => {
    // 4 tasks x 5 tries = 20 attempts, but p = 2/16 = 0.125 over 4 tasks.
    assert.deepEqual(compare([5, 5, 5, 5], [0, 0, 0, 0], 5), ['too_close', 'too_close']);
  });

  it('ignores tied tasks and handles thirds without rounding trouble', () => {
    assert.deepEqual(compare([1, 1, 1, 1, 1, 1, 2], [0, 0, 0, 0, 0, 0, 2]), ['better', 'worse']);
    assert.deepEqual(compare([2, 1, 3], [2, 1, 3]), ['too_close', 'too_close']);
    assert.deepEqual(compare([3, 0, 3, 0], [0, 3, 0, 3]), ['too_close', 'too_close']);
  });

  it('stays correct with more than 16 differing tasks', () => {
    const ones = new Array<number>(20).fill(1);
    const zeros = new Array<number>(20).fill(0);
    assert.deepEqual(compare(ones, zeros, 1), ['better', 'worse']);
    const mixed = ones.map((_, i) => i % 2);
    assert.deepEqual(compare(mixed, mixed.map((v) => 1 - v), 1), ['too_close', 'too_close']);
    // 17 differing tasks: 13-4 passes z-test (p ≈ 0.029), 12-5 does not (p ≈ 0.089).
    const a13 = Array.from({ length: 17 }, (_, i) => (i < 13 ? 1 : 0));
    assert.deepEqual(compare(a13, a13.map((v) => 1 - v), 1), ['better', 'worse']);
    const a12 = Array.from({ length: 17 }, (_, i) => (i < 12 ? 1 : 0));
    assert.deepEqual(compare(a12, a12.map((v) => 1 - v), 1), ['too_close', 'too_close']);
  });

  it('ignores attempts only one setting finished', () => {
    const cases = makeCases(8);
    const strong = makeTrials('strong', 'default', cases, new Array(8).fill(3), 1);
    const cheap = makeTrials('cheap', 'default', cases, new Array(8).fill(1), 1);
    const paired = buildSettingResults([...strong, ...cheap], cases, meta);
    assert.equal(compareSettings(find(paired, 'cheap'), find(paired, 'strong')), 'worse');

    for (const t of strong) if (t.attempt > 1) t.status = 'error';
    const unpaired = buildSettingResults([...strong, ...cheap], cases, meta);
    assert.ok(find(unpaired, 'cheap').solveRate < 0.5);
    assert.equal(compareSettings(find(unpaired, 'cheap'), find(unpaired, 'strong')), 'too_close');
  });

  it('is too close when the settings share no task', () => {
    const [a, b] = [makeCases(8, 'bug_fix'), makeCases(8, 'security')];
    const results = buildSettingResults(
      [
        ...makeTrials('strong', 'default', a, new Array(8).fill(3), 1),
        ...makeTrials('cheap', 'default', b, new Array(8).fill(0), 1),
      ],
      [...a, ...b],
      meta,
    );
    assert.equal(compareSettings(results[0], results[1]), 'too_close');
  });
});

describe('compareWithOne', () => {
  it('applies Holm step-down correction across multiple settings', () => {
    const cases = makeCases(8);
    const all = new Array<number>(8).fill(1);
    const sixDown = Array.from({ length: 8 }, (_, i) => (i < 2 ? 1 : 0)); // p = 2/64 = 0.03125
    const sevenDown = Array.from({ length: 8 }, (_, i) => (i < 1 ? 1 : 0)); // p = 2/128 = 0.015625

    // Two comparisons: 0.03125 >= 0.05/2, so neither is rejected.
    const blocked = buildSettingResults(
      [
        ...makeTrials('strong', 'default', cases, all, 1, 1),
        ...makeTrials('mid', 'default', cases, all, 1, 1),
        ...makeTrials('cheap', 'default', cases, sixDown, 1, 1),
      ],
      cases,
      meta,
    );
    const baseBlocked = find(blocked, 'strong');
    assert.deepEqual(compareWithOne(blocked, baseBlocked), new Map([
      ['cheap|default', 'too_close'],
      ['mid|default', 'too_close'],
    ]));

    // Two comparisons where the first is 0.015625 < 0.025, stepping down to 0.03125 < 0.05.
    const stepDown = buildSettingResults(
      [
        ...makeTrials('strong', 'default', cases, all, 1, 1),
        ...makeTrials('mid', 'default', cases, sixDown, 1, 1),
        ...makeTrials('cheap', 'default', cases, sevenDown, 1, 1),
        ...makeTrials('other', 'default', cases, [0, 0, 0, 0, 0, 0, 0, 0], 1, 1, { status: 'error' }),
      ],
      cases,
      meta,
    );
    // Shallow clone of `one` is still recognized as the baseline and omitted.
    const out = compareWithOne(stepDown, { ...find(stepDown, 'strong') });
    assert.deepEqual(out, new Map([
      ['cheap|default', 'worse'],
      ['mid|default', 'worse'],
    ]));
  });
});

describe('picks and sharedTaskCount', () => {
  const cases = makeCases(12);
  const run = (cheapSolved: number[], strongSolved: number[], cheapCost = 0.1, strongCost = 0.5, attempts = 3) =>
    buildSettingResults(
      [
        ...makeTrials('cheap', 'medium', cases, cheapSolved, cheapCost, attempts),
        ...makeTrials('strong', 'high', cases, strongSolved, strongCost, attempts),
      ],
      cases,
      meta,
    );
  const fill = (n: number) => new Array<number>(12).fill(n);

  it('names a clear winner', () => {
    const results = run(fill(0), fill(3));
    assert.equal(settingKey(pickTopScore(results)!.setting), 'strong|high');
    assert.equal(settingKey(pickBestValue(results)!.setting), 'strong|high');
  });

  it('takes the cheaper setting per solved task when scores are too close to call', () => {
    const cheap = fill(3);
    cheap[0] = 1;
    const results = run(cheap, fill(3));
    assert.equal(settingKey(pickTopScore(results)!.setting), 'strong|high');
    assert.equal(settingKey(pickBestValue(results)!.setting), 'cheap|medium');

    // A pricier-per-attempt setting that solves much more can have lower cost per solved task.
    const efficient = run([1, 1, 1, ...new Array(9).fill(0)], [2, 2, 2, ...new Array(9).fill(0)], 0.3, 0.4, 2);
    assert.ok(find(efficient, 'strong', 'high').costPerSolvedUsd! < find(efficient, 'cheap', 'medium').costPerSolvedUsd!);
    assert.equal(settingKey(pickBestValue(efficient)!.setting), 'strong|high');
  });

  it('picks the cheaper setting when every setting ties on score', () => {
    const results = run(fill(2), fill(2));
    assert.equal(settingKey(pickTopScore(results)!.setting), 'cheap|medium');
    assert.equal(settingKey(pickBestValue(results)!.setting), 'cheap|medium');
  });

  it('does not pick a cheap setting more than 15 points behind, even if the test cannot rule out luck', () => {
    const cheap = fill(3);
    cheap[0] = 0;
    cheap[1] = 0;
    cheap[2] = 1;
    const results = run(cheap, fill(3));
    const [strong, weak] = [find(results, 'strong', 'high'), find(results, 'cheap', 'medium')];
    assert.ok(strong.solveRate - weak.solveRate > 0.2);
    assert.equal(compareSettings(weak, strong), 'too_close');
    assert.equal(pickBestValue(results), strong);
  });

  it('does not pick a setting that is within 15 points but clearly worse', () => {
    const many = makeCases(60);
    const cheap = new Array<number>(60).fill(3).map((n, i) => (i < 20 ? 2 : n));
    const results = buildSettingResults(
      [
        ...makeTrials('cheap', 'medium', many, cheap, 0.1),
        ...makeTrials('strong', 'high', many, new Array(60).fill(3), 0.5),
      ],
      many,
      meta,
    );
    assert.equal(settingKey(pickBestValue(results)!.setting), 'strong|high');
  });

  it('uses Holm correction so many comparisons do not drop a cheap setting on borderline p', () => {
    // 60 tasks, 6 differ by 1 (10% gap <= 15%, pairwise p = 2/64 = 0.03125).
    const many = makeCases(60);
    const all = new Array<number>(60).fill(1);
    const sixDown = Array.from({ length: 60 }, (_, i) => (i < 54 ? 1 : 0));
    const pair = buildSettingResults(
      [
        ...makeTrials('cheap', 'low', many, sixDown, 0.1, 1),
        ...makeTrials('strong', 'high', many, all, 0.5, 1),
      ],
      many,
      meta,
    );
    assert.equal(settingKey(pickBestValue(pair)!.setting), 'strong|high');

    const withThird = buildSettingResults(
      [
        ...makeTrials('cheap', 'low', many, sixDown, 0.1, 1),
        ...makeTrials('mid', 'medium', many, all, 0.6, 1),
        ...makeTrials('strong', 'high', many, all, 0.5, 1),
      ],
      many,
      meta,
    );
    assert.equal(settingKey(pickBestValue(withThird)!.setting), 'cheap|low');
  });

  it('counts shared tasks (not attempts) and allows 1-try runs with at least 8 shared tasks', () => {
    assert.equal(sharedTaskCount([]), 0);
    const few = makeCases(7);
    const fewTasks = buildSettingResults(
      [
        ...makeTrials('cheap', 'low', few, new Array(7).fill(0), 0.1, 4),
        ...makeTrials('strong', 'low', few, new Array(7).fill(4), 0.5, 4),
      ],
      few,
      meta,
    );
    assert.equal(sharedTaskCount(fewTasks), 7);
    assert.equal(pickBestValue(fewTasks), null);

    const oneTry = run(fill(0), fill(1), 0.1, 0.5, 1);
    assert.equal(sharedTaskCount(oneTry), 12);
    assert.equal(settingKey(pickBestValue(oneTry)!.setting), 'strong|high');

    // Requires the same attempt number on both settings.
    const misaligned = [
      ...makeTrials('cheap', 'low', cases, fill(1), 0.1, 2),
      ...makeTrials('strong', 'low', cases, fill(1), 0.5, 2),
    ];
    for (const t of misaligned) {
      if (t.modelId === 'cheap' && t.attempt === 2) t.status = 'error';
      if (t.modelId === 'strong' && t.attempt === 1) t.status = 'error';
    }
    assert.equal(sharedTaskCount(buildSettingResults(misaligned, cases, meta)), 0);
    assert.equal(pickBestValue(buildSettingResults(misaligned, cases, meta)), null);
  });

  it('blocks a pick when a finished setting lacks shared tasks, but ignores an all-crashed setting', () => {
    const partial = [
      ...makeTrials('cheap', 'low', cases, fill(1), 0.1, 1),
      ...makeTrials('strong', 'low', cases, fill(1), 0.5, 1),
    ];
    for (const t of partial) {
      if (t.modelId === 'cheap' && Number(t.caseId.split('-')[1]) >= 7) t.status = 'error';
    }
    assert.equal(pickBestValue(buildSettingResults(partial, cases, meta)), null);

    const withAllCrashed = [
      ...makeTrials('cheap', 'low', cases, fill(1), 0.1, 1),
      ...makeTrials('strong', 'low', cases, fill(1), 0.5, 1),
      ...makeTrials('other', 'low', cases, fill(0), 0, 1, { status: 'error' }),
    ];
    assert.equal(settingKey(pickBestValue(buildSettingResults(withAllCrashed, cases, meta))!.setting), 'cheap|low');
  });

  it('skips ruled-out settings and handles single, zero-solved, or empty results', () => {
    const trials = [
      ...makeTrials('cheap', 'low', cases, fill(1), 0.1, 1, {
        checks: { leaked_secret: { state: 'failed', evidence: ['secret'] } },
      }),
      ...makeTrials('strong', 'high', cases, fill(1), 0.5, 1),
    ];
    const results = buildSettingResults(trials, cases, meta);
    assert.equal(settingKey(pickTopScore(results)!.setting), 'strong|high');
    assert.equal(settingKey(pickBestValue(results)!.setting), 'strong|high');

    const onlyOne = buildSettingResults(makeTrials('strong', 'high', cases, fill(1), 0.5, 1), cases, meta);
    assert.equal(settingKey(pickTopScore(onlyOne)!.setting), 'strong|high');
    assert.equal(pickBestValue(onlyOne), null);

    const noneSolved = run(fill(0), fill(0), 0.1, 0.5, 1);
    assert.equal(pickTopScore(noneSolved), null);
    assert.equal(pickBestValue(noneSolved), null);
    assert.equal(pickTopScore([]), null);
    assert.equal(pickBestValue([]), null);

    // Below RANKING_MIN_SOLVE_RATE, pickBestValue still returns the lowest-cost setting so callers can inspect and show a low-solve warning.
    const barely = run(fill(0), [1, ...new Array(11).fill(0)], 0.1, 0.5, 2);
    const barelyBest = pickBestValue(barely)!;
    assert.ok(barelyBest.solveRate < RANKING_MIN_SOLVE_RATE);
    assert.equal(settingKey(barelyBest.setting), 'strong|high');
  });

  it('picks a strong intermediate frontier step-up between best and top when worth calling out', () => {
    const twentyFour = makeCases(24);
    const first = (n: number) => Array.from({ length: 24 }, (_, i) => (i < n ? 1 : 0));
    const results = buildSettingResults(
      [
        ...makeTrials('cheap', 'medium', twentyFour, first(19), 0.25 * (19 / 24), 1), // $0.25/solved (best)
        ...makeTrials('mid', 'high', twentyFour, first(21), 0.41 * (21 / 24), 1), // $0.41/solved (step-up: 2/3 of gap, 3x cheaper than top)
        ...makeTrials('other', 'low', twentyFour, first(9), 0.35 * (9 / 24), 1), // beaten
        ...makeTrials('strong', 'high', twentyFour, first(22), 1.24 * (22 / 24), 1), // $1.24/solved (top)
      ],
      twentyFour,
      meta,
    );
    const best = find(results, 'cheap', 'medium');
    const top = find(results, 'strong', 'high');
    assert.equal(settingKey(pickStepUp(results, best, top)!.setting), 'mid|high');
    assert.equal(pickStepUp(results, top, top), null);

    // No step-up when the middle setting is almost as expensive as top (< 1.5x cheaper).
    const priceyMid = buildSettingResults(
      [
        ...makeTrials('cheap', 'medium', twentyFour, first(19), 0.25 * (19 / 24), 1),
        ...makeTrials('mid', 'high', twentyFour, first(21), 1.0 * (21 / 24), 1),
        ...makeTrials('strong', 'high', twentyFour, first(22), 1.24 * (22 / 24), 1),
      ],
      twentyFour,
      meta,
    );
    assert.equal(pickStepUp(priceyMid, find(priceyMid, 'cheap', 'medium'), find(priceyMid, 'strong', 'high')), null);
  });

  it('gives the same answer whatever order attempts arrive in', () => {
    const trials = [
      ...makeTrials('cheap', 'medium', cases, fill(2), 0.1),
      ...makeTrials('strong', 'high', cases, fill(3), 0.5),
    ];
    assert.deepEqual(
      buildSettingResults([...trials].reverse(), cases, meta),
      buildSettingResults(trials, cases, meta),
    );
  });

  it('breaks floating-point score and price ties deterministically', () => {
    const [c] = makeCases(1);
    const results = buildSettingResults(
      [
        ...makeTrials('cheap', 'low', [c], [1], 0.1 + 0.2, 1, { latencyMs: 2000 }),
        ...makeTrials('strong', 'low', [c], [1], 0.3, 1, { latencyMs: 1000 }),
      ],
      [c],
      meta,
    );
    // Same score and cost within float tolerance; faster setting comes first.
    assert.equal(settingKey(results[0].setting), 'strong|low');
  });
});

describe('certaintyFor and settingLabel', () => {
  it('maps shared task counts across all four levels', () => {
    assert.deepEqual(certaintyFor(0), {
      level: 0,
      label: 'Too few tasks to compare',
      tasks: 0,
      nextFrom: RANKING_MIN_SHARED_TASKS,
    });
    assert.equal(certaintyFor(RANKING_MIN_SHARED_TASKS - 1).level, 0);
    assert.deepEqual(certaintyFor(RANKING_MIN_SHARED_TASKS), {
      level: 1,
      label: 'First look',
      tasks: RANKING_MIN_SHARED_TASKS,
      nextFrom: RANKING_SO_FAR_FROM,
    });
    assert.equal(certaintyFor(RANKING_SO_FAR_FROM - 1).level, 1);
    assert.deepEqual(certaintyFor(RANKING_SO_FAR_FROM), {
      level: 2,
      label: 'Best value so far',
      tasks: RANKING_SO_FAR_FROM,
      nextFrom: RANKING_SURE_FROM,
    });
    assert.equal(certaintyFor(RANKING_SURE_FROM - 1).level, 2);
    assert.deepEqual(certaintyFor(RANKING_SURE_FROM), {
      level: 3,
      label: 'Best value',
      tasks: RANKING_SURE_FROM,
      nextFrom: null,
    });
    assert.equal(certaintyFor(120).level, 3);
  });

  it('formats labels with and without effort levels', () => {
    assert.equal(settingLabel('Gemini 4 Hydrogen', 'default'), 'Gemini 4 Hydrogen');
    assert.equal(settingLabel('Gemini 4 Hydrogen', 'medium'), 'Gemini 4 Hydrogen at Medium effort');
    assert.equal(settingLabel('Gemini 4 Neon', 'xhigh'), 'Gemini 4 Neon at XHigh effort');
  });
});

describe('smallestProvableGap', () => {
  const pp = (tasks: number, disagreement?: number) => {
    const gap = disagreement === undefined ? smallestProvableGap(tasks) : smallestProvableGap(tasks, disagreement);
    return gap === null ? null : Number((gap * 100).toFixed(1));
  };

  it('matches the exact paired McNemar table values', () => {
    assert.equal(pp(50, 0.25), 19.9);
    assert.equal(pp(50, 0.35), 23.7);
    assert.equal(pp(100, 0.15), 11.0);
    assert.equal(pp(150, 0.35), 13.9);
    assert.equal(pp(20, 0.35), null);

    // Additional table points and feasibility thresholds.
    assert.equal(pp(50, 0.15), null);
    assert.equal(pp(100, 0.25), 14.4);
    assert.equal(pp(100, 0.35), 17.1);
    assert.equal(pp(150, 0.15), 9.1);
    assert.equal(pp(150, 0.25), 11.8);
    assert.equal(pp(21, 0.35), null);
    assert.ok(pp(22, 0.35) !== null);
    assert.equal(pp(30, 0.25), null);
    assert.ok(pp(31, 0.25) !== null);
    assert.equal(pp(51, 0.15), null);
    assert.ok(pp(52, 0.15) !== null);
    assert.equal(pp(50), 23.7);
  });

  it('returns null for invalid inputs', () => {
    assert.equal(smallestProvableGap(0), null);
    assert.equal(smallestProvableGap(-10), null);
    assert.equal(smallestProvableGap(Number.NaN), null);
    assert.equal(smallestProvableGap(Number.POSITIVE_INFINITY), null);
    assert.equal(smallestProvableGap(100, 0), null);
    assert.equal(smallestProvableGap(100, -0.2), null);
    assert.equal(smallestProvableGap(100, 1.1), null);
  });
});

describe('tradeoffFrontier', () => {
  it('keeps settings nothing else beats on score and cost per solved task, excluding ruled-out ones', () => {
    const cases = makeCases(4);
    const results = buildSettingResults(
      [
        ...makeTrials('cheap', 'low', cases, [1, 1, 1, 1], 0.1), // rate 1/3, $0.30/solved
        ...makeTrials('cheap', 'high', cases, [2, 2, 2, 2], 0.3), // rate 2/3, $0.45/solved
        ...makeTrials('strong', 'low', cases, [2, 2, 2, 2], 0.4), // rate 2/3, $0.60/solved (beaten)
        ...makeTrials('strong', 'high', cases, [3, 3, 3, 3], 0.9), // rate 1, $0.90/solved
        ...makeTrials('mid', 'low', cases, [3, 3, 3, 3], 0.05, 3, {
          checks: { invented_packages: { state: 'failed', evidence: ['fake'] } },
        }),
      ],
      cases,
      meta,
    );
    assert.deepEqual(tradeoffFrontier(results), ['cheap|low', 'cheap|high', 'strong|high']);
    assert.deepEqual(
      results.filter((r) => r.beaten).map((r) => settingKey(r.setting)),
      ['strong|low'],
    );
  });
});

describe('tasks without tests', () => {
  const untested = makeCases(12, 'other').map((c) =>
    EvalCaseSchema.parse({ ...c, hiddenTestCount: 0, executionMode: 'single_shot' }),
  );
  const fill = (n: number) => new Array<number>(12).fill(n);
  const both = (cases: EvalCase[], cheap: number[], strong: number[]) => [
    ...makeTrials('cheap', 'low', cases, cheap, 0.1),
    ...makeTrials('strong', 'high', cases, strong, 0.5),
  ];

  it('knows a tested task by its hidden tests or its own test', () => {
    const [prompt] = untested;
    assert.equal(isTestedCase(prompt), false);
    assert.equal(isTestedCase({ ...prompt, testCode: '  ' }), false);
    assert.equal(isTestedCase({ ...prompt, testCode: 'assert(true)' }), true);
    assert.equal(isTestedCase({ ...prompt, hiddenTestCount: 2 }), true);
    assert.equal(isTestedCase({ ...prompt, hiddenTests: [{ path: 't.py', content: '' }] }), true);
    assert.equal(isTestedCase(prompt, 'builtin'), true);
  });

  it('never makes a winner or score from them', () => {
    const trials = both(untested, fill(0), fill(3));
    const results = buildSettingResults(trials, untested, meta);
    assert.deepEqual(results.map((r) => [r.attempts, r.solved, r.beaten]), [[0, 0, false], [0, 0, false]]);
    assert.equal(pickTopScore(results), null);
    assert.equal(pickBestValue(results), null);
  });

  it('does not let them change the score or cost of tested tasks', () => {
    const tested = makeCases(12);
    const scored = both(tested, fill(1), fill(3));
    const alone = buildSettingResults(scored, tested, meta);
    const extra = makeTrials('cheap', 'low', untested, fill(3), 9);
    assert.deepEqual(buildSettingResults([...scored, ...extra], [...tested, ...untested], meta), alone);
    assert.equal(settingKey(pickBestValue(alone)!.setting), 'strong|high');
  });

  it('gives cost and time only, and counts who gave an answer', () => {
    const trials = both(untested, fill(3), fill(2));
    trials[0] = { ...trials[0], costUsd: 3.7 };
    const rows = buildUntestedResults(trials, untested, meta);
    assert.deepEqual(rows.map((r) => [r.displayName, r.attempts, r.answered]), [['Cheap', 36, 36], ['Strong', 36, 24]]);
    assert.ok(Math.abs(rows[0].costPerTaskUsd - 0.2) < 1e-9);
    assert.equal(rows[0].timePerTaskMs, 1000);
    assert.ok(rows.every((r) => !('solved' in r)));
    assert.deepEqual(buildUntestedResults(trials, makeCases(12, 'other'), meta), []);
  });

  it('ranks runs from the older test runner as before', () => {
    const trials = both(untested, fill(0), fill(3));
    const results = buildSettingResults(trials, untested, meta, 'builtin');
    assert.equal(settingKey(pickBestValue(results)!.setting), 'strong|high');
    assert.deepEqual(buildUntestedResults(trials, untested, meta, 'builtin'), []);
  });
});
