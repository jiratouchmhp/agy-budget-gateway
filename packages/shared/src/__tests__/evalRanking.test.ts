import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EvalCaseSchema,
  EvalTrialSchema,
  answerText,
  buildSettingResults,
  buildUntestedResults,
  cheapestPerJob,
  compareSettings,
  effortSteps,
  isTestedCase,
  pickBestValue,
  pickTopScore,
  settingKey,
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

describe('buildSettingResults', () => {
  it('averages every finished attempt, failed ones included', () => {
    const cases = makeCases(2);
    const trials = makeTrials('cheap', 'low', cases, [2, 1], 0.1, 2);
    trials[3].costUsd = 0.5;
    trials[3].errorCode = 'timeout';
    trials[0].hallucinationCount = 3;
    const [r] = buildSettingResults(trials, cases, meta);

    assert.equal(r.displayName, 'Cheap');
    assert.equal(r.tasks, 2);
    assert.equal(r.attempts, 4);
    assert.equal(r.solved, 3);
    assert.equal(r.solveRate, 0.75);
    assert.ok(Math.abs(r.costPerTaskUsd - 0.2) < 1e-9);
    assert.ok(Math.abs(r.costPerSolvedUsd! - 0.8 / 3) < 1e-9);
    assert.equal(r.tokensPerTask, 115);
    assert.equal(r.stepsPerTask, 4);
    assert.equal(r.inventedCount, 1);
    assert.equal(r.stoppedCount, 1);
    assert.ok(r.range[0] < 0.75 && r.range[1] > 0.75);
  });

  it('leaves out error, skipped, unfinished and downgraded attempts', () => {
    const cases = makeCases(1);
    const trials = makeTrials('cheap', 'low', cases, [6], 0.1, 6);
    trials[0].status = 'error';
    trials[1].status = 'skipped';
    trials[2].status = 'pending';
    trials[3].status = 'running';
    trials[4].wasDowngraded = true;
    const [r] = buildSettingResults(trials, cases, meta);
    assert.equal(r.attempts, 1);
    assert.equal(r.solved, 1);
  });

  it('keeps a setting with no finished attempts, unranked', () => {
    const cases = makeCases(1);
    const trials = [
      ...makeTrials('cheap', 'low', cases, [1], 0.1, 1),
      ...makeTrials('strong', 'low', cases, [0], 0, 1, { status: 'error' }),
    ];
    const results = buildSettingResults(trials, cases, meta);
    assert.deepEqual(results.map((r) => r.attempts), [1, 0]);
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
  });

  it('ignores attempts only one setting finished', () => {
    const cases = makeCases(8);
    const strong = makeTrials('strong', 'default', cases, new Array(8).fill(3), 1);
    // Cheap solves its first try everywhere. Its failed tries have no partner to compare with.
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

describe('picks and answer', () => {
  const cases = makeCases(12);
  const run = (cheapSolved: number[], strongSolved: number[], cheapCost = 0.1, strongCost = 0.5) =>
    buildSettingResults(
      [
        ...makeTrials('cheap', 'medium', cases, cheapSolved, cheapCost),
        ...makeTrials('strong', 'high', cases, strongSolved, strongCost),
      ],
      cases,
      meta,
    );
  const fill = (n: number) => new Array<number>(12).fill(n);

  it('names a clear winner', () => {
    const results = run(fill(0), fill(3));
    assert.equal(settingKey(pickTopScore(results)!.setting), 'strong|high');
    assert.equal(settingKey(pickBestValue(results)!.setting), 'strong|high');
    const answer = answerText(results, { modelId: 'cheap', effort: 'medium' });
    assert.equal(answer.state, 'winner');
    assert.equal(answer.headline, 'Strong at High effort');
    assert.equal(
      answer.sentence,
      'It costs 400% more per task than Cheap at Medium effort, which your organization used most in the last 30 days. It solved 100% of attempts, and no setting scored higher.',
    );
  });

  it('takes the cheaper setting when the scores are too close to call', () => {
    const cheap = fill(3);
    cheap[0] = 1;
    const results = run(cheap, fill(3));
    assert.equal(settingKey(pickTopScore(results)!.setting), 'strong|high');
    assert.equal(settingKey(pickBestValue(results)!.setting), 'cheap|medium');
    const answer = answerText(results, { modelId: 'strong', effort: 'high' });
    assert.equal(answer.headline, 'Cheap at Medium effort');
    assert.equal(
      answer.sentence,
      'It costs 80% less per task than Strong at High effort, which your organization used most in the last 30 days. Strong at High effort solved 2 more of 36 attempts, too close to call, at about 5 times the cost.',
    );
    assert.ok(/^Your organization used this most in the last 30 days\./.test(answerText(results, { modelId: 'cheap', effort: 'medium' }).sentence));
  });

  it('does not pick a cheap setting that scores 20 points lower, even if the test cannot rule out luck', () => {
    // Eight attempts lost across three tasks: 22 points, p = 0.25.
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

  it('does not pick a setting that is close but clearly worse', () => {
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

  it('names no winner with too few tasks or attempts', () => {
    const few = makeCases(7);
    const fewTasks = buildSettingResults(
      [
        ...makeTrials('cheap', 'low', few, new Array(7).fill(0), 0.1, 4),
        ...makeTrials('strong', 'low', few, new Array(7).fill(4), 0.5, 4),
      ],
      few,
      meta,
    );
    assert.equal(pickBestValue(fewTasks), null);

    const oneTry = buildSettingResults(
      [
        ...makeTrials('cheap', 'low', cases, fill(0), 0.1, 1),
        ...makeTrials('strong', 'low', cases, fill(1), 0.5, 1),
      ],
      cases,
      meta,
    );
    assert.equal(pickBestValue(oneTry), null);
    const answer = answerText(oneTry);
    assert.equal(answer.state, 'not_enough');
    assert.ok(/12 shared tasks and as few as 12 attempts\./.test(answer.sentence), answer.sentence);
  });

  it('names no winner when a setting is missing results the others have', () => {
    const trials = [
      ...makeTrials('cheap', 'low', cases, fill(1), 0.1),
      ...makeTrials('strong', 'low', cases, fill(3), 0.5),
    ];
    for (const t of trials) {
      if (t.modelId === 'cheap' && Number(t.caseId.split('-')[1]) >= 7) t.status = 'error';
    }
    assert.equal(pickBestValue(buildSettingResults(trials, cases, meta)), null);
  });

  it('names no winner when every setting ties', () => {
    const results = run(fill(2), fill(2));
    assert.equal(pickBestValue(results), null);
    const answer = answerText(results);
    assert.equal(answer.state, 'not_enough');
    assert.equal(answer.headline, 'Every setting scored the same');
    assert.ok(/^Cheap at Medium effort was the cheapest\./.test(answer.sentence), answer.sentence);
  });

  it('says so when nothing was solved, and when there is nothing yet', () => {
    const results = run(fill(0), fill(0));
    assert.equal(pickTopScore(results), null);
    assert.equal(pickBestValue(results), null);
    assert.equal(answerText(results).state, 'none_solved');
    assert.equal(answerText([]).headline, 'No results yet');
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
});

describe('effortSteps', () => {
  it('judges each step up in effort order', () => {
    const cases = makeCases(12);
    const fill = (n: number) => new Array<number>(12).fill(n);
    const results = buildSettingResults(
      [
        ...makeTrials('cheap', 'xhigh', cases, fill(0), 0.8),
        ...makeTrials('cheap', 'low', cases, fill(1), 0.1),
        ...makeTrials('cheap', 'high', cases, fill(3), 0.4),
        ...makeTrials('cheap', 'medium', cases, fill(3), 0.2),
        ...makeTrials('strong', 'low', cases, fill(3), 0.2),
      ],
      cases,
      meta,
    );
    const steps = effortSteps(results, 'cheap');
    assert.deepEqual(
      steps.map((s) => [s.from.setting.effort, s.to.setting.effort, s.verdict]),
      [
        ['low', 'medium', 'worth_it'],
        ['medium', 'high', 'no_clear_gain'],
        ['high', 'xhigh', 'worse'],
      ],
    );
    assert.ok(Math.abs(steps[0].solvedDelta - 2 / 3) < 1e-9);
    assert.ok(Math.abs(steps[0].costDeltaUsd - 0.1) < 1e-9);
    assert.ok(Math.abs(steps[0].costRatio! - 2) < 1e-9);
    assert.deepEqual(effortSteps(results, 'strong'), []);
  });
});

describe('cheapestPerJob', () => {
  const bug = makeCases(2, 'bug_fix');
  const sec = makeCases(2, 'security');
  const ref = makeCases(1, 'refactor');
  const sql = makeCases(1, 'sql_schema');
  const cases = [...sec, ...bug, ...ref, ...sql];

  it('prefers the cheapest full solve, then the best available, then nothing', () => {
    const trials = [
      ...makeTrials('cheap', 'low', bug, [3, 3], 0.1),
      ...makeTrials('strong', 'low', bug, [3, 3], 0.5),
      ...makeTrials('cheap', 'low', sec, [3, 1], 0.1),
      ...makeTrials('strong', 'low', sec, [3, 2], 0.5),
      ...makeTrials('cheap', 'low', ref, [0], 0.1),
      ...makeTrials('strong', 'low', ref, [0], 0.5),
      ...makeTrials('strong', 'low', sql, [1], 0.5, 1),
    ];
    const jobs = cheapestPerJob(buildSettingResults(trials, cases, meta), trials, cases);
    assert.deepEqual(
      jobs.map((j) => [
        j.label,
        j.pick && settingKey(j.pick.setting),
        j.solved,
        j.attempts,
        j.bestAvailable,
      ]),
      [
        ['Fix a bug', 'cheap|low', 6, 6, false],
        ['Refactor across files', null, 0, 3, false],
        ['SQL and data', null, 0, 0, false],
        ['Fix a security hole', 'strong|low', 5, 6, true],
      ],
    );
    assert.ok(Math.abs(jobs[0].costUsd - 0.1) < 1e-9);
  });
});

describe('tradeoffFrontier', () => {
  it('keeps settings nothing else beats and flags the rest', () => {
    const cases = makeCases(4);
    const results = buildSettingResults(
      [
        ...makeTrials('cheap', 'low', cases, [1, 1, 1, 1], 0.1),
        ...makeTrials('cheap', 'high', cases, [2, 2, 2, 2], 0.3),
        ...makeTrials('strong', 'low', cases, [2, 2, 2, 2], 0.4),
        ...makeTrials('strong', 'high', cases, [3, 3, 3, 3], 0.9),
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

  it('never makes a winner, a score or a job pick from them', () => {
    const trials = both(untested, fill(0), fill(3));
    const results = buildSettingResults(trials, untested, meta);
    assert.deepEqual(results.map((r) => [r.attempts, r.solved, r.beaten]), [[0, 0, false], [0, 0, false]]);
    assert.equal(pickTopScore(results), null);
    assert.equal(pickBestValue(results), null);
    assert.notEqual(answerText(results).state, 'winner');
    assert.deepEqual(cheapestPerJob(results, trials, untested), []);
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
    assert.equal(cheapestPerJob(results, trials, untested, 'builtin').length, 1);
    assert.deepEqual(buildUntestedResults(trials, untested, meta, 'builtin'), []);
  });
});
