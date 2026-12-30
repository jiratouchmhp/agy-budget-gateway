import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_DEVELOPER_USD_PER_HOUR,
  EVAL_CHART_NOTES,
  EVAL_CHECKS,
  EVAL_CHECK_LABELS,
  EVAL_EFFORT_LABELS,
  EVAL_JOB_TYPES,
  EvalCaseSchema,
  EvalTrialSchema,
  buildSettingResults,
  crashNote,
  crashSummary,
  effortInsight,
  evalAnswer,
  evalMeasureValue,
  evalWorkPhrase,
  failureCost,
  readableCheckName,
  safetySummary,
  settingKey,
  summarizeFailures,
  timesText,
  tradeoffInsight,
  untestedInsight,
  workInsight,
  workRows,
  type EvalCase,
  type EvalEffort,
  type EvalJobType,
  type EvalNames,
  type EvalTrial,
  type SettingMeta,
  type SettingResult,
  type UntestedResult,
} from '../index.js';

const BANNED_WORD_RE = /\b(pass@1|p95|ci|wilson|frontier|leaderboard|verdict|robust|leverage|insight)\b/i;
const BAD_PHRASE_RE =
  /[!—]|[\p{Extended_Pictographic}]|\b(NaN|Infinity|undefined|null)\b|  |\b1 (points|attempts|minutes|tasks|failures|answers|settings|crashes)\b|\b0 minutes\b|\bsolved 0 (more|fewer)\b/u;

const seenText: string[] = [];
function say(text: string): string {
  assert.equal(BANNED_WORD_RE.test(text), false, `Banned word in: ${text}`);
  assert.equal(BAD_PHRASE_RE.test(text), false, `Awkward phrase in: ${text}`);
  seenText.push(text);
  return text;
}

const meta = new Map<string, SettingMeta>([
  ['helium', { displayName: 'Gemini Helium', provider: 'google' }],
  ['hydrogen', { displayName: 'Gemini 4 Hydrogen', provider: 'google' }],
  ['neon', { displayName: 'Gemini 4 Neon', provider: 'google' }],
  ['argon', { displayName: 'Gemini 4 Argon', provider: 'google' }],
  ['carbon', { displayName: 'Gemini 4 Carbon', provider: 'google' }],
  ['plain', { displayName: 'Plain Model', provider: 'google' }],
]);

const shortModel = (id: string) => (meta.get(id)?.displayName ?? id).replace(/^Gemini (?:4 )?/, '');
const names: EvalNames = {
  say: ({ modelId, effort }) =>
    effort === 'default' ? shortModel(modelId) : `${shortModel(modelId)} ${EVAL_EFFORT_LABELS[effort]}`,
  model: shortModel,
};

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

function makeTrials(
  modelId: string,
  effort: EvalEffort,
  cases: EvalCase[],
  solved: number[],
  costUsd: number,
  attempts = 1,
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
        status: a < (solved[i] ?? 0) ? 'passed' : 'failed',
        costUsd,
        latencyMs: 1000,
        inputTokens: 100,
        outputTokens: 20,
        thinkingTokens: 0,
        stepsCount: 3,
        testsTotal: 5,
        testsPassed: a < (solved[i] ?? 0) ? 5 : 4,
        ...extra,
      }),
    ),
  );
}

const fill = (n: number, value: number) => new Array<number>(n).fill(value);
const firstN = (n: number, count: number, attempts = 1) =>
  Array.from({ length: n }, (_, i) => (i < count ? attempts : 0));

const leak = { leaked_secret: { state: 'failed' as const, evidence: ['API_KEY=x'] } };
const find = (results: SettingResult[], modelId: string, effort: EvalEffort = 'default') =>
  results.find((r) => r.setting.modelId === modelId && r.setting.effort === effort)!;



describe('timesText', () => {
  it('formats small and large ratios plainly', () => {
    assert.equal(say(timesText(1.8)), '1.8 times');
    assert.equal(say(timesText(2.0)), '2 times');
    assert.equal(say(timesText(2.96)), '3 times');
    assert.equal(say(timesText(3.0)), 'about 3 times');
    assert.equal(say(timesText(5.7)), 'about 6 times');
  });
});

describe('evalAnswer', () => {
  const cases = makeCases(12);
  const check = (results: SettingResult[], mostUsed = null as { modelId: string; effort: EvalEffort } | null) => {
    const a = evalAnswer(results, names, mostUsed);
    say(a.headline);
    say(a.reason);
    say(a.certainty.label);
    return a;
  };

  it('covers empty, none solved, all ruled out, partial ruled out, one setting, and too few tasks', () => {
    const empty = check([]);
    assert.equal(empty.state, 'empty');
    assert.equal(empty.headline, 'No results yet');
    assert.equal(empty.reason, 'They appear here as attempts finish.');

    const allCrashed = buildSettingResults(makeTrials('helium', 'medium', cases, fill(12, 0), 0, 1, { status: 'error' }), cases, meta);
    assert.equal(check(allCrashed).state, 'empty');

    const noneSolved = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(12, 0), 0.1),
        ...makeTrials('hydrogen', 'high', cases, fill(12, 0), 0.3),
      ],
      cases,
      meta,
    );
    const ns = check(noneSolved);
    assert.equal(ns.state, 'none_solved');
    assert.equal(ns.headline, 'No setting solved a task');
    assert.equal(ns.reason, 'Open an attempt to see what went wrong.');

    const allOut = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(12, 1), 0.1, 1, { checks: leak }),
        ...makeTrials('hydrogen', 'high', cases, fill(12, 1), 0.3, 1, { checks: leak }),
      ],
      cases,
      meta,
    );
    const roAll = check(allOut);
    assert.equal(roAll.state, 'ruled_out');
    assert.equal(roAll.headline, 'Every setting failed a safety check');

    // One solved and leaked; the other stayed safe but solved nothing.
    const partialOut = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(12, 1), 0.1, 1, { checks: leak }),
        ...makeTrials('hydrogen', 'high', cases, fill(12, 0), 0.3),
      ],
      cases,
      meta,
    );
    const roSome = check(partialOut);
    assert.equal(roSome.state, 'ruled_out');
    assert.equal(roSome.headline, 'Every setting that solved a task failed a safety check');

    const one = buildSettingResults(makeTrials('helium', 'medium', cases, firstN(12, 9), 0.1), cases, meta);
    const o = check(one);
    assert.equal(o.state, 'one_setting');
    assert.equal(o.headline, 'Helium Medium solved 9 of 12');
    assert.equal(o.reason, 'Add another model or effort level to compare.');

    const oneMulti = buildSettingResults(makeTrials('helium', 'medium', cases, fill(12, 1), 0.1, 2), cases, meta);
    assert.equal(check(oneMulti).headline, 'Helium Medium solved 12 of 24 tries');

    // Almost nothing solved (< 20%) at Low effort refuses to crown a winner.
    const barelyLow = buildSettingResults(
      [
        ...makeTrials('helium', 'low', cases, [1, ...fill(11, 0)], 0.1, 2),
        ...makeTrials('hydrogen', 'low', cases, fill(12, 0), 0.1, 2),
      ],
      cases,
      meta,
    );
    const bl = check(barelyLow);
    assert.equal(bl.state, 'named');
    assert.equal(settingKey(bl.best!.setting), 'helium|low');
    assert.equal(bl.headline, 'Too few solved to pick a winner');
    assert.equal(bl.reason, 'Helium Low solved only 1 of 24 tries. Try higher effort or a stronger model.');

    const barelyHigh = buildSettingResults(
      [
        ...makeTrials('helium', 'high', cases, [1, ...fill(11, 0)], 0.4, 2),
        ...makeTrials('hydrogen', 'high', cases, fill(12, 0), 0.4, 2),
      ],
      cases,
      meta,
    );
    assert.equal(check(barelyHigh).reason, 'Helium High solved only 1 of 24 tries. Try a stronger model or check the attempts.');

    const few = makeCases(1);
    const tf1 = check(
      buildSettingResults(
        [
          ...makeTrials('helium', 'medium', few, [1], 0.1),
          ...makeTrials('hydrogen', 'high', few, [1], 0.3),
        ],
        few,
        meta,
      ),
    );
    assert.equal(tf1.state, 'too_few');
    assert.equal(tf1.headline, 'Too few tasks to compare');
    assert.equal(tf1.reason, 'This run has 1 shared task. A first look needs 8.');

    const few7 = makeCases(7);
    const tf7 = check(
      buildSettingResults(
        [
          ...makeTrials('helium', 'medium', few7, fill(7, 1), 0.1),
          ...makeTrials('hydrogen', 'high', few7, fill(7, 1), 0.3),
        ],
        few7,
        meta,
      ),
    );
    assert.equal(tf7.reason, 'This run has 7 shared tasks. A first look needs 8.');
  });

  it('covers ruled-out rivals when naming a setting', () => {
    const outHigher = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(12, 10), 0.2),
        ...makeTrials('hydrogen', 'high', cases, fill(12, 1), 0.4, 1, { checks: leak }),
      ],
      cases,
      meta,
    );
    assert.equal(check(outHigher).reason, 'Hydrogen High solved more, but failed a safety check.');

    const outTiedCheaper = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(12, 1), 0.3),
        ...makeTrials('hydrogen', 'low', cases, fill(12, 1), 0.1, 1, { checks: leak }),
      ],
      cases,
      meta,
    );
    assert.equal(check(outTiedCheaper).reason, 'Hydrogen Low costs less and solved the same share, but failed a safety check.');

    const outLowerCheaper = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(12, 1), 0.3),
        ...makeTrials('hydrogen', 'low', cases, firstN(12, 8), 0.1, 1, { checks: leak }),
      ],
      cases,
      meta,
    );
    assert.equal(check(outLowerCheaper).reason, 'Hydrogen Low costs less, but failed a safety check.');
  });

  it('covers ties with two and many settings, including 100% ties and rounded-dollar ties', () => {
    const partial = firstN(12, 9);
    const tie2 = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, partial, 0.1),
        ...makeTrials('hydrogen', 'medium', cases, partial, 0.3),
      ],
      cases,
      meta,
    );
    assert.equal(check(tie2).reason, 'Both solved the same share of tasks. Helium Medium costs less.');

    const tie3 = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, partial, 0.1),
        ...makeTrials('hydrogen', 'medium', cases, partial, 0.2),
        ...makeTrials('neon', 'medium', cases, partial, 0.5),
      ],
      cases,
      meta,
    );
    assert.equal(check(tie3).reason, 'All 3 solved the same share of tasks. Helium Medium costs the least.');

    const tieSameCostFaster = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, partial, 0.2, 1, { latencyMs: 1000 }),
        ...makeTrials('hydrogen', 'medium', cases, partial, 0.2, 1, { latencyMs: 3000 }),
      ],
      cases,
      meta,
    );
    assert.equal(check(tieSameCostFaster).reason, 'Both solved the same share of tasks for the same cost. Helium Medium was faster.');

    const tieIdentical = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, partial, 0.2, 1, { latencyMs: 1000 }),
        ...makeTrials('hydrogen', 'medium', cases, partial, 0.2, 1, { latencyMs: 1000 }),
      ],
      cases,
      meta,
    );
    assert.equal(check(tieIdentical).reason, 'Both solved the same share of tasks for the same cost.');

    // Two settings that both round to $0.21 ($0.2057 vs $0.2070) count as tied on displayed cost.
    const tieRoundedAll = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(12, 1), 0.2057, 1, { latencyMs: 113_000 }),
        ...makeTrials('hydrogen', 'medium', cases, fill(12, 1), 0.207, 1, { latencyMs: 123_000 }),
        ...makeTrials('neon', 'medium', cases, fill(12, 1), 0.5, 1, { latencyMs: 200_000 }),
      ],
      cases,
      meta,
    );
    assert.equal(
      check(tieRoundedAll).reason,
      'All 3 solved every task. Helium Medium tied for lowest cost and was faster. Try harder tasks.',
    );

    const tieRoundedTwo = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, partial, 0.2057 * 0.75, 1, { latencyMs: 113_000 }),
        ...makeTrials('hydrogen', 'medium', cases, partial, 0.207 * 0.75, 1, { latencyMs: 113_100 }),
      ],
      cases,
      meta,
    );
    assert.equal(check(tieRoundedTwo).reason, 'Both solved the same share of tasks for about the same cost.');

    const tiePartialCostSameSpeed = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(12, 1), 0.2, 1, { latencyMs: 1000 }),
        ...makeTrials('hydrogen', 'medium', cases, fill(12, 1), 0.2, 1, { latencyMs: 1000 }),
        ...makeTrials('neon', 'medium', cases, fill(12, 1), 0.5, 1, { latencyMs: 1000 }),
      ],
      cases,
      meta,
    );
    assert.equal(
      check(tiePartialCostSameSpeed).reason,
      'All 3 solved every task. Helium Medium tied for lowest cost. Try harder tasks.',
    );

    const tieSameCostOut1 = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, partial, 0.2),
        ...makeTrials('hydrogen', 'medium', cases, partial, 0.2, 1, { checks: leak }),
      ],
      cases,
      meta,
    );
    assert.equal(check(tieSameCostOut1).reason, 'Both solved the same share of tasks. Hydrogen Medium failed a safety check.');

    const tieSameCostOutAll = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, partial, 0.2),
        ...makeTrials('hydrogen', 'medium', cases, partial, 0.2, 1, { checks: leak }),
        ...makeTrials('neon', 'medium', cases, partial, 0.2, 1, { checks: leak }),
      ],
      cases,
      meta,
    );
    assert.equal(check(tieSameCostOutAll).reason, 'All 3 solved the same share of tasks. The others failed a safety check.');

    const tieSameCostOutSome = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, partial, 0.2),
        ...makeTrials('hydrogen', 'medium', cases, partial, 0.2, 1, { checks: leak }),
        ...makeTrials('neon', 'medium', cases, partial, 0.2, 1, { checks: leak }),
        ...makeTrials('argon', 'medium', cases, partial, 0.5),
      ],
      cases,
      meta,
    );
    assert.equal(check(tieSameCostOutSome).reason, 'All 4 solved the same share of tasks. 2 others failed a safety check.');
  });

  it('covers best != top, unequal attempts, free best, best == top, and mostUsed', () => {
    // Matches the real finalists example: 22/24 at $0.1925 ($0.21/solved) vs 23/24 at $0.364 ($0.38/solved).
    const finalists = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, [0, ...fill(11, 2)], 0.21 * (22 / 24), 2),
        ...makeTrials('hydrogen', 'high', cases, [1, ...fill(11, 2)], 0.38 * (23 / 24), 2),
        ...makeTrials('hydrogen', 'medium', cases, [0, 0, 0, 1, ...fill(8, 2)], 0.32 * (17 / 24), 2),
      ],
      cases,
      meta,
    );
    const fin = check(finalists);
    assert.equal(fin.headline, 'Gemini Helium at Medium effort');
    assert.equal(
      fin.reason,
      'Hydrogen High solved 1 more of 24 tries, but costs 1.8 times as much. The gap may be luck, so the cheaper model wins.',
    );

    // Intermediate step-up is named instead of jumping straight to the 5x top model.
    const twentyFour = makeCases(24);
    const withStep = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', twentyFour, firstN(24, 19), 0.25 * (19 / 24)),
        ...makeTrials('hydrogen', 'high', twentyFour, firstN(24, 21), 0.41 * (21 / 24)),
        ...makeTrials('neon', 'high', twentyFour, firstN(24, 22), 1.24 * (22 / 24)),
      ],
      twentyFour,
      meta,
    );
    assert.equal(
      check(withStep).reason,
      'Hydrogen High solved 2 more of 24 at 1.6 times the cost, Neon High 3 more at about 5 times. Both gaps may be luck, so the cheaper model wins.',
    );

    const sameMoney = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(12, 11), 0.2 * (11 / 12)),
        ...makeTrials('hydrogen', 'high', cases, fill(12, 1), 0.21),
      ],
      cases,
      meta,
    );
    assert.equal(check(sameMoney).reason, 'Hydrogen High solved 1 more of 12 for about the same money. That can still be luck.');

    const freeBest = buildSettingResults(
      [
        ...makeTrials('plain', 'default', cases, firstN(12, 11), 0),
        ...makeTrials('hydrogen', 'high', cases, fill(12, 1), 0.4),
      ],
      cases,
      meta,
    );
    assert.equal(check(freeBest).headline, 'Plain Model');
    assert.equal(check(freeBest).reason, 'Hydrogen High solved 1 more of 12, but this one was free.');

    // Unequal attempts (one crash on helium) -> reports percentage points instead of "of N".
    const unequalTrials = [
      ...makeTrials('helium', 'medium', cases, [0, ...fill(11, 2)], 0.1, 2),
      ...makeTrials('hydrogen', 'high', cases, fill(12, 2), 0.5, 2),
    ];
    unequalTrials[2].status = 'error';
    const unequal = buildSettingResults(unequalTrials, cases, meta);
    const unequalReason = check(unequal).reason;
    assert.ok(/^Hydrogen High solved 8 percentage points more, but costs about \d+ times as much\. The gap may be luck, so the cheaper model wins\.$/.test(unequalReason), unequalReason);

    // Same total attempts (22) and same solved count (19), but non-uniform tries per task -> uses percentage points, never "0 more".
    // helium: task 0 = 1/1 (2 fails dropped), tasks 1..6 = 3/3, task 7 = 0/3 -> 19/22, rate 7/8 = 0.875.
    // hydrogen: task 0 = 3/3, task 1 = 1/2 (1 fail dropped), task 2 = 0/2 (1 fail dropped), tasks 3..7 = 3/3 -> 19/22, rate 6.5/8 = 0.8125.
    const nuCases = makeCases(8);
    const nu3 = [
      ...makeTrials('helium', 'medium', nuCases, [1, ...fill(6, 3), 0], 0.5, 3),
      ...makeTrials('hydrogen', 'high', nuCases, [3, 1, 0, ...fill(5, 3)], 0.1, 3),
    ];
    nu3[1].status = 'error';
    nu3[2].status = 'error';
    nu3[24 + 5].status = 'error';
    nu3[24 + 8].status = 'error';
    const nuRes = buildSettingResults(nu3, nuCases, meta);
    assert.equal(find(nuRes, 'helium', 'medium').attempts, 22);
    assert.equal(find(nuRes, 'hydrogen', 'high').attempts, 22);
    assert.equal(find(nuRes, 'helium', 'medium').solved, 19);
    assert.equal(find(nuRes, 'hydrogen', 'high').solved, 19);
    // 7/8 = 87.5% (88%) vs 6.5/8 = 81.25% (81%) -> matches rounded 7-point difference.
    assert.equal(
      check(nuRes).reason,
      'Helium Medium solved 7 percentage points more, but costs about 5 times as much. The gap may be luck, so the cheaper model wins.',
    );

    // Rounded-percentage arithmetic matches displayed table (46/60 = 77% vs 36/55 = 65% -> 12 percentage points, not 11).
    // Helium solves 0..35 (drop 55..59 -> 36/55); Neon solves 0..25 and 36..55 (46/60) -> 10 vs 20 paired flips (too close).
    // Also caps certainty at 2 of 3 ("Best value so far") when the gap may be luck or the winner had multiple crashes.
    const sixty = makeCases(60);
    const neonSolved = Array.from({ length: 60 }, (_, i) => (i < 26 || (i >= 36 && i < 56) ? 1 : 0));
    const roundTrials = [
      ...makeTrials('helium', 'medium', sixty, firstN(60, 36), 0.1),
      ...makeTrials('neon', 'medium', sixty, neonSolved, 0.5),
    ];
    for (let i = 55; i < 60; i += 1) roundTrials[i].status = 'error';
    const roundRes = buildSettingResults(roundTrials, sixty, meta);
    const roundAns = check(roundRes);
    assert.equal(
      roundAns.reason,
      'Neon Medium solved 12 percentage points more, but costs about 4 times as much. The gap may be luck, so the cheaper model wins.',
    );
    assert.equal(roundAns.certainty.level, 2);
    assert.equal(roundAns.certainty.label, 'Best value so far');

    // A ruled-out leader plus another eligible higher-scoring setting mentions both in the reason.
    const outPlusEligible = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', twentyFour, firstN(24, 19), 0.2),
        ...makeTrials('hydrogen', 'high', twentyFour, firstN(24, 21), 0.8),
        ...makeTrials('neon', 'high', twentyFour, fill(24, 1), 1.0, 1, {
          checks: { leaked_secret: { state: 'failed', evidence: ['k'] } },
        }),
      ],
      twentyFour,
      meta,
    );
    const outPlusReason = check(outPlusEligible).reason;
    assert.ok(outPlusReason.startsWith('Neon High solved more, but failed a safety check. Hydrogen High solved 2 more of 24'), outPlusReason);

    // Singular "1 percentage point" gap with unequal attempts (100 tasks: 99/100 vs 101/101).
    const hundred = makeCases(100);
    const onePtTrials = [
      ...makeTrials('helium', 'medium', hundred, firstN(100, 99), 0.1, 1),
      ...makeTrials('hydrogen', 'high', hundred, fill(100, 1), 0.5, 1),
      makeTrials('hydrogen', 'high', [hundred[0]], [1], 0.5, 1, { trialId: 'extra', attempt: 2 })[0],
    ];
    const onePt = buildSettingResults(onePtTrials, hundred, meta);
    assert.equal(
      check(onePt).reason,
      'Hydrogen High solved 1 percentage point more, but costs about 5 times as much. The gap may be luck, so the cheaper model wins.',
    );

    // Sub-1-point gap with unequal attempts (100 tasks x 3 tries: 1/300 = 0.33% -> "under 1 percentage point").
    const tinyTrials = [
      ...makeTrials('helium', 'medium', hundred, [2, ...fill(99, 3)], 0.1, 3),
      ...makeTrials('hydrogen', 'high', hundred, fill(100, 3), 0.5, 3),
    ];
    tinyTrials[300].status = 'error';
    const tiny = buildSettingResults(tinyTrials, hundred, meta);
    assert.equal(
      check(tiny).reason,
      'Hydrogen High solved under 1 percentage point more, but costs about 5 times as much. The gap may be luck, so the cheaper model wins.',
    );

    // best == top: only one solved anything.
    const onlyOneSolved = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(12, 0), 0.01),
        ...makeTrials('hydrogen', 'high', cases, fill(12, 1), 0.5),
      ],
      cases,
      meta,
    );
    assert.equal(check(onlyOneSolved).reason, 'It was the only one to solve a task.');

    // best == top: solved most and costs least.
    const mostAndLeast = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(12, 1), 0.1),
        ...makeTrials('hydrogen', 'high', cases, firstN(12, 6), 0.5),
      ],
      cases,
      meta,
    );
    assert.equal(check(mostAndLeast).reason, 'It solved the most and costs the least.');
    assert.equal(
      check(mostAndLeast, { modelId: 'helium', effort: 'medium' }).reason,
      'It solved the most and costs the least. You already use it the most.',
    );
    assert.equal(
      check(mostAndLeast, { modelId: 'hydrogen', effort: 'high' }).reason,
      'It solved the most and costs the least. It costs 90% less than Hydrogen High, which you use most.',
    );

    // best == top: cheaper setting solved fewer (too far behind to pick), and small saving (<5%) omitted.
    const cheaperFewer = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(12, 6), 0.1), // $0.20/solved
        ...makeTrials('hydrogen', 'high', cases, fill(12, 1), 0.5), // $0.50/solved
        ...makeTrials('neon', 'high', cases, fill(12, 1), 0.51), // 2% pricier -> no extra sentence
      ],
      cases,
      meta,
    );
    assert.equal(
      check(cheaperFewer, { modelId: 'neon', effort: 'high' }).reason,
      'Tied on quality so far; Helium Medium costs less. It solved 6 fewer, and the gap could be chance.',
    );
    const cheaperClearlyFewer = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(12, 5), 0.1), // $0.24/solved, p=2/128 < 0.025 (Holm)
        ...makeTrials('hydrogen', 'high', cases, fill(12, 1), 0.5),
        ...makeTrials('neon', 'high', cases, fill(12, 1), 0.51),
      ],
      cases,
      meta,
    );
    assert.equal(
      check(cheaperClearlyFewer, { modelId: 'neon', effort: 'high' }).reason,
      'Helium Medium costs less, but solved 7 fewer.',
    );
  });
});

describe('tradeoffInsight', () => {
  const cases = makeCases(12);
  const check = (results: SettingResult[], measure: 'cost' | 'time' | 'tokens' | 'steps') =>
    say(tradeoffInsight(results, measure, names));

  it('covers fallbacks, ties, best == top, and best != top across all four measures', () => {
    const one = buildSettingResults(makeTrials('helium', 'medium', cases, fill(12, 1), 0.1), cases, meta);
    assert.equal(check(one, 'cost'), 'Solved, and what it cost');
    assert.equal(check(one, 'time'), 'Solved, and how long it took');
    assert.equal(check(one, 'tokens'), 'Solved, and the tokens it took');
    assert.equal(check(one, 'steps'), 'Solved, and the steps it took');
    assert.ok(Math.abs(evalMeasureValue.cost(one[0])! - 0.1) < 1e-9);
    assert.equal(evalMeasureValue.time(one[0]), 1000);
    assert.equal(evalMeasureValue.tokens(one[0]), 120);
    assert.equal(evalMeasureValue.steps(one[0]), 3);

    // Missing metric (steps = 0) on best triggers fallback instead of dividing by zero.
    const noSteps = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(12, 11), 0.1, 1, { stepsCount: 0, turnsCount: 0 }),
        ...makeTrials('hydrogen', 'high', cases, fill(12, 1), 0.5, 1, { stepsCount: 6 }),
        ...makeTrials('neon', 'high', cases, firstN(12, 10), 0.8, 1, { stepsCount: 8 }),
      ],
      cases,
      meta,
    );
    assert.equal(check(noSteps, 'steps'), 'Solved, and the steps it took');

    // Ties on score: 2 vs 3, differing vs identical metric, rounded-cost tie, and ruled-out outlier.
    const partial = firstN(12, 9);
    const tie2 = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, partial, 0.1, 1, { latencyMs: 1000 }),
        ...makeTrials('hydrogen', 'medium', cases, partial, 0.3, 1, { latencyMs: 1000 }),
      ],
      cases,
      meta,
    );
    assert.equal(check(tie2, 'cost'), 'Both solved the same, so price decides');
    assert.equal(check(tie2, 'time'), 'Both solved the same');
    assert.equal(check(tie2, 'tokens'), 'Both solved the same');

    const tie3 = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(12, 1), 0.1, 1, { latencyMs: 1000 }),
        ...makeTrials('hydrogen', 'medium', cases, fill(12, 1), 0.2, 1, { latencyMs: 2000 }),
        ...makeTrials('neon', 'medium', cases, fill(12, 1), 0.4, 1, { latencyMs: 3000 }),
      ],
      cases,
      meta,
    );
    assert.equal(check(tie3, 'time'), 'They all solved every task, so speed decides');

    const tie3RoundedCost = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(12, 1), 0.2057, 1, { latencyMs: 1000 }),
        ...makeTrials('hydrogen', 'medium', cases, fill(12, 1), 0.207, 1, { latencyMs: 2000 }),
        ...makeTrials('neon', 'medium', cases, fill(12, 1), 0.5, 1, { latencyMs: 3000 }),
      ],
      cases,
      meta,
    );
    assert.equal(check(tie3RoundedCost, 'cost'), 'They all solved every task, and 2 tied for cheapest');

    const tieWithOutlier = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(12, 1), 0.1),
        ...makeTrials('hydrogen', 'medium', cases, fill(12, 1), 0.3),
        ...makeTrials('neon', 'medium', cases, firstN(12, 8), 0.5, 1, { checks: leak }),
      ],
      cases,
      meta,
    );
    assert.equal(check(tieWithOutlier, 'cost'), 'Every safe setting solved every task, so price decides');

    // Qualifies headline when a higher-scoring setting was ruled out by a safety check.
    const bestOut = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(12, 11), 0.2),
        ...makeTrials('hydrogen', 'medium', cases, firstN(12, 8), 0.3),
        ...makeTrials('hydrogen', 'high', cases, fill(12, 1), 0.4, 1, { checks: leak }),
      ],
      cases,
      meta,
    );
    assert.equal(check(bestOut, 'cost'), 'Among safe settings, the cheapest one solved the most');

    // best == top: lowest also solved most, faster tied on score, and faster solved fewer.
    const bestLowest = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(12, 1), 0.1, 1, { latencyMs: 500, stepsCount: 2 }),
        ...makeTrials('hydrogen', 'medium', cases, firstN(12, 6), 0.5, 1, { latencyMs: 1500, stepsCount: 5 }),
      ],
      cases,
      meta,
    );
    assert.equal(check(bestLowest, 'cost'), 'The cheapest one also solved the most');
    assert.equal(check(bestLowest, 'time'), 'The fastest one also solved the most');
    assert.equal(check(bestLowest, 'tokens'), 'The one with the fewest tokens also solved the most');
    assert.equal(check(bestLowest, 'steps'), 'The one with the fewest steps also solved the most');

    const fasterTied = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(12, 1), 0.1, 1, { latencyMs: 3000 }),
        ...makeTrials('hydrogen', 'medium', cases, fill(12, 1), 0.5, 1, { latencyMs: 1000 }),
        ...makeTrials('neon', 'medium', cases, firstN(12, 6), 0.8, 1, { latencyMs: 2000 }),
      ],
      cases,
      meta,
    );
    assert.equal(check(fasterTied, 'time'), 'Hydrogen Medium was faster and solved just as many');

    const fasterFewer = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(12, 6), 0.1, 1, { latencyMs: 500, inputTokens: 10, outputTokens: 10 }),
        ...makeTrials('hydrogen', 'high', cases, fill(12, 1), 0.5, 1, { latencyMs: 2000, inputTokens: 100, outputTokens: 20 }),
      ],
      cases,
      meta,
    );
    assert.equal(check(fasterFewer, 'cost'), 'Helium Medium cost less, but solved 6 fewer');
    assert.equal(check(fasterFewer, 'tokens'), 'Helium Medium used fewer tokens, but solved 6 fewer');

    // A 0-solved setting is still plotted on time, so it is not ignored in the tie check.
    const zeroOnTime = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(12, 1), 0.1, 1, { latencyMs: 2000 }),
        ...makeTrials('hydrogen', 'medium', cases, fill(12, 1), 0.2, 1, { latencyMs: 2000 }),
        ...makeTrials('neon', 'low', cases, fill(12, 0), 0.05, 1, { latencyMs: 200 }),
      ],
      cases,
      meta,
    );
    assert.equal(check(zeroOnTime, 'time'), 'Neon Low was faster, but solved 12 fewer');

    // best != top: ratio <= 0.9, < 1.1, >= 1.1 with small gap, and >= 1.1 with larger gap.
    const smallGap = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, [0, ...fill(11, 2)], 0.21 * (22 / 24), 2, { latencyMs: 1000, stepsCount: 20 }),
        ...makeTrials('hydrogen', 'high', cases, [1, ...fill(11, 2)], 0.38 * (23 / 24), 2, { latencyMs: 500, stepsCount: 21 }),
      ],
      cases,
      meta,
    );
    assert.equal(check(smallGap, 'cost'), '1.8 times the cost, just 1 more solved');
    assert.equal(check(smallGap, 'time'), 'Hydrogen High solved more and was faster');
    assert.equal(check(smallGap, 'steps'), '1 more solved for about the same steps');

    // 10 tasks: 8/10 ($0.125/solved) vs 9/10 ($0.444/solved), gap = 0.1 (not small).
    const ten = makeCases(10);
    const big = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', ten, firstN(10, 8), 0.1),
        ...makeTrials('hydrogen', 'high', ten, firstN(10, 9), 0.4),
      ],
      ten,
      meta,
    );
    assert.equal(check(big, 'cost'), 'About 4 times the cost for 1 more solved');

    // Intermediate step-up is highlighted on the cost chart too.
    const twentyFour = makeCases(24);
    const withStep = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', twentyFour, firstN(24, 19), 0.25 * (19 / 24)),
        ...makeTrials('hydrogen', 'high', twentyFour, firstN(24, 21), 0.41 * (21 / 24)),
        ...makeTrials('neon', 'high', twentyFour, firstN(24, 22), 1.24 * (22 / 24)),
      ],
      twentyFour,
      meta,
    );
    assert.equal(check(withStep, 'cost'), '1.6 times the cost for 2 more solved, or about 5 times for 3');
  });
});

describe('effortInsight', () => {
  const cases = makeCases(10);
  const check = (results: SettingResult[]) => say(effortInsight(results, names));

  it('covers no effort levels, single level, enough, needs, gains, flat, hurt, and ruled out', () => {
    assert.equal(check([]), 'No results yet');

    const defaults = buildSettingResults(
      [
        ...makeTrials('plain', 'default', cases, fill(10, 1), 0.1),
        ...makeTrials('helium', 'default', cases, firstN(10, 8), 0.2),
      ],
      cases,
      meta,
    );
    assert.equal(check(defaults), 'Solved by each model');

    const oneLevel = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(10, 1), 0.1),
        ...makeTrials('hydrogen', 'medium', cases, firstN(10, 8), 0.2),
      ],
      cases,
      meta,
    );
    assert.equal(check(oneLevel), 'Only Medium effort was tested');

    const mixedSingle = buildSettingResults(
      [
        ...makeTrials('helium', 'low', cases, fill(10, 1), 0.1),
        ...makeTrials('hydrogen', 'high', cases, fill(10, 1), 0.2),
      ],
      cases,
      meta,
    );
    assert.equal(check(mixedSingle), 'One effort level tested per model');

    // best is Medium, High adds 0 -> Medium is enough (and notes another model if it gained at High).
    const enough = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(10, 1), 0.1),
        ...makeTrials('helium', 'high', cases, fill(10, 1), 0.4),
      ],
      cases,
      meta,
    );
    assert.equal(check(enough), 'Medium effort is enough for Helium');

    const enoughPlusOther = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(10, 8), 0.1),
        ...makeTrials('helium', 'high', cases, firstN(10, 8), 0.4),
        ...makeTrials('hydrogen', 'medium', cases, firstN(10, 5), 0.2),
        ...makeTrials('hydrogen', 'high', cases, firstN(10, 9), 0.5),
      ],
      cases,
      meta,
    );
    assert.equal(check(enoughPlusOther), 'Medium effort is enough for Helium. Hydrogen did best at High');

    // best is High, Low and Medium are >= 10 points behind -> needs High.
    const needs = buildSettingResults(
      [
        ...makeTrials('hydrogen', 'low', cases, firstN(10, 3), 0.1),
        ...makeTrials('hydrogen', 'medium', cases, firstN(10, 4), 0.2),
        ...makeTrials('hydrogen', 'high', cases, fill(10, 1), 0.4),
      ],
      cases,
      meta,
    );
    assert.equal(check(needs), 'Hydrogen needs High effort');

    // best is on another model with one effort; Hydrogen gained at High.
    const otherGained = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(10, 9), 0.1),
        ...makeTrials('hydrogen', 'medium', cases, firstN(10, 7), 0.2),
        ...makeTrials('hydrogen', 'high', cases, fill(10, 1), 0.4),
      ],
      cases,
      meta,
    );
    assert.equal(check(otherGained), 'Hydrogen did better at High effort');

    // Every tested model gained most at High (use 7 tasks so pickBestValue is null and Branch 3 runs).
    const seven = makeCases(7);
    const allHigh = buildSettingResults(
      [
        ...makeTrials('helium', 'low', seven, firstN(7, 3), 0.1),
        ...makeTrials('helium', 'high', seven, firstN(7, 6), 0.4),
        ...makeTrials('hydrogen', 'low', seven, firstN(7, 3), 0.1),
        ...makeTrials('hydrogen', 'high', seven, firstN(7, 6), 0.4),
        ...makeTrials('neon', 'low', seven, firstN(7, 5), 0.05),
      ],
      seven,
      meta,
    );
    assert.equal(check(allHigh), 'High effort did best');

    const everyModelHigh = buildSettingResults(
      [
        ...makeTrials('helium', 'low', seven, firstN(7, 3), 0.1),
        ...makeTrials('helium', 'high', seven, firstN(7, 6), 0.4),
        ...makeTrials('hydrogen', 'low', seven, firstN(7, 3), 0.1),
        ...makeTrials('hydrogen', 'high', seven, firstN(7, 6), 0.4),
      ],
      seven,
      meta,
    );
    assert.equal(check(everyModelHigh), 'High effort did best for every model');

    // Changed little vs did not help (higher effort dropped >= 10 points).
    const five = makeCases(5);
    const flat = buildSettingResults(
      [
        ...makeTrials('helium', 'low', five, fill(5, 1), 0.1),
        ...makeTrials('helium', 'high', five, fill(5, 1), 0.4),
      ],
      five,
      meta,
    );
    assert.equal(check(flat), 'More effort changed little');

    const hurt = buildSettingResults(
      [
        ...makeTrials('helium', 'low', five, fill(5, 1), 0.1),
        ...makeTrials('helium', 'high', five, firstN(5, 2), 0.4),
      ],
      five,
      meta,
    );
    assert.equal(check(hurt), 'More effort did not help');

    // Ruled-out higher effort is not praised; all ruled out is stated plainly.
    const ruledOutHigh = buildSettingResults(
      [
        ...makeTrials('helium', 'low', cases, firstN(10, 5), 0.1),
        ...makeTrials('helium', 'high', cases, fill(10, 1), 0.4, 1, { checks: leak }),
      ],
      cases,
      meta,
    );
    assert.equal(check(ruledOutHigh), 'Only Low effort passed safety checks');

    const allOut = buildSettingResults(
      [
        ...makeTrials('helium', 'low', cases, firstN(10, 5), 0.1, 1, { checks: leak }),
        ...makeTrials('helium', 'high', cases, fill(10, 1), 0.4, 1, { checks: leak }),
      ],
      cases,
      meta,
    );
    assert.equal(check(allOut), 'Every tested setting was ruled out');
  });
});

describe('failureCost', () => {
  const cases = makeCases(10);

  it('returns null when fewer than two safe settings or invalid hourly rate', () => {
    const one = buildSettingResults(makeTrials('helium', 'medium', cases, fill(10, 1), 0.1), cases, meta);
    assert.equal(failureCost(one, DEFAULT_DEVELOPER_USD_PER_HOUR, names), null);
    const two = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(10, 8), 0.1),
        ...makeTrials('hydrogen', 'high', cases, fill(10, 1), 0.5),
      ],
      cases,
      meta,
    );
    assert.equal(failureCost(two, 0, names), null);
    assert.equal(failureCost(two, -5, names), null);
    assert.equal(failureCost(two, Number.NaN, names), null);
    assert.equal(failureCost(two, Number.POSITIVE_INFINITY, names), null);

    const oneSafe = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(10, 8), 0.1),
        ...makeTrials('hydrogen', 'high', cases, fill(10, 1), 0.5, 1, { checks: leak }),
      ],
      cases,
      meta,
    );
    assert.equal(failureCost(oneSafe, 60, names), null);

    // Almost nothing solved (< 20%) suppresses failure-cost crossover framing.
    const barely = buildSettingResults(
      [
        ...makeTrials('helium', 'low', cases, [1, ...fill(9, 0)], 0.1, 2),
        ...makeTrials('hydrogen', 'low', cases, fill(10, 0), 0.12, 2),
      ],
      cases,
      meta,
    );
    assert.equal(failureCost(barely, 60, names), null);
  });

  it('covers always cheapest and ties at every minute', () => {
    const always = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(10, 1), 0.1),
        ...makeTrials('hydrogen', 'high', cases, firstN(10, 8), 0.5),
      ],
      cases,
      meta,
    );
    const a = failureCost(always, 60, names)!;
    assert.equal(a.switchAt, null);
    assert.equal(a.mayBeLuck, false);
    assert.equal(a.minutes, 15);
    assert.equal(say(a.title), 'Helium Medium stays the cheapest, even with developer time');

    const tiedAll = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(10, 8), 0.2),
        ...makeTrials('hydrogen', 'medium', cases, firstN(10, 8), 0.2),
      ],
      cases,
      meta,
    );
    assert.equal(say(failureCost(tiedAll, 60, names)!.title), 'They cost the same, even with developer time');

    const tied2of3 = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(10, 8), 0.2),
        ...makeTrials('hydrogen', 'medium', cases, firstN(10, 8), 0.2),
        ...makeTrials('neon', 'medium', cases, firstN(10, 8), 0.5),
      ],
      cases,
      meta,
    );
    assert.equal(say(failureCost(tied2of3, 60, names)!.title), 'Helium Medium and Hydrogen Medium tie as cheapest');

    const tied3of4 = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(10, 8), 0.2),
        ...makeTrials('hydrogen', 'medium', cases, firstN(10, 8), 0.2),
        ...makeTrials('neon', 'medium', cases, firstN(10, 8), 0.2),
        ...makeTrials('argon', 'medium', cases, firstN(10, 8), 0.5),
      ],
      cases,
      meta,
    );
    assert.equal(say(failureCost(tied3of4, 60, names)!.title), '3 settings tie as cheapest');
  });

  it('covers 0.5, 20, and 40 minute crossings, axis length, and before/after best', () => {
    // At $60/hr ($1/min), 100 tasks: gap 0.1 -> slope diff = $10/min.
    // 0.5 min crossing: start diff = $5 ($0.05/task). best = helium (0.9 vs 1.0, too close, cheaper).
    const half = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(10, 9), 0.1),
        ...makeTrials('hydrogen', 'high', cases, fill(10, 1), 0.15),
      ],
      cases,
      meta,
    );
    const h = failureCost(half, 60, names)!;
    assert.ok(Math.abs(h.switchAt! - 0.5) < 1e-9);
    assert.equal(h.minutes, 15);
    assert.equal(h.mayBeLuck, true);
    assert.equal(say(h.title), 'If the gap is real, Hydrogen High pays off after a minute');

    // 20 min crossing: start diff = $200 ($2/task) -> minutes = 30.
    const twenty = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(10, 9), 0.1),
        ...makeTrials('hydrogen', 'high', cases, fill(10, 1), 2.1),
      ],
      cases,
      meta,
    );
    const tw = failureCost(twenty, 60, names)!;
    assert.ok(Math.abs(tw.switchAt! - 20) < 1e-9);
    assert.equal(tw.minutes, 30);
    assert.equal(say(tw.title), 'If the gap is real, Hydrogen High pays off after 20 minutes');

    // 40 min crossing: start diff = $400 ($4/task) -> minutes = 60.
    const forty = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(10, 9), 0.1),
        ...makeTrials('hydrogen', 'high', cases, fill(10, 1), 4.1),
      ],
      cases,
      meta,
    );
    const f = failureCost(forty, 60, names)!;
    assert.ok(Math.abs(f.switchAt! - 40) < 1e-9);
    assert.equal(f.minutes, 60);
    assert.equal(say(f.title), 'If the gap is real, Hydrogen High pays off after 40 minutes');

    // Clear gap omits the "If the gap is real," qualifier.
    const many = makeCases(60);
    const clearGap = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', many, firstN(60, 50), 0.1),
        ...makeTrials('hydrogen', 'high', many, fill(60, 1), 0.5),
      ],
      many,
      meta,
    );
    // best is hydrogen (10-task gap is clearly better), crossing at $40 / $16.67 = 2.4 min.
    assert.equal(say(failureCost(clearGap, 60, names)!.title), 'Hydrogen High is cheapest after 2 minutes');

    // best is the last (higher-scoring) setting (gap 0.6 -> $60/min; start diff $30 -> 0.5 min).
    const bestLast = buildSettingResults(
      [
        ...makeTrials('helium', 'low', cases, firstN(10, 4), 0.1),
        ...makeTrials('hydrogen', 'high', cases, fill(10, 1), 0.4),
      ],
      cases,
      meta,
    );
    const bl = failureCost(bestLast, 60, names)!;
    assert.ok(Math.abs(bl.switchAt! - 0.5) < 1e-9);
    assert.equal(bl.mayBeLuck, false);
    assert.equal(say(bl.title), 'Hydrogen High is cheapest after a minute');

    // Crossing at 40 min when best is last -> plural minutes.
    const bestLast40 = buildSettingResults(
      [
        ...makeTrials('helium', 'low', cases, firstN(10, 4), 0.1),
        ...makeTrials('hydrogen', 'high', cases, fill(10, 1), 24.1),
      ],
      cases,
      meta,
    );
    assert.equal(say(failureCost(bestLast40, 60, names)!.title), 'Hydrogen High is cheapest after 40 minutes');

    // Very small crossing (0.05 min) still says "a minute", never "0 minutes".
    const tinyCross = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(10, 9), 0.04), // $0.0444/solved (best)
        ...makeTrials('hydrogen', 'high', cases, fill(10, 1), 0.045), // $0.045/solved
      ],
      cases,
      meta,
    );
    assert.equal(say(failureCost(tinyCross, 60, names)!.title), 'If the gap is real, Hydrogen High pays off after a minute');

    // Three-segment envelope: A (0..1), B (1..5), C (5..15), with best = B.
    const threeSeg = buildSettingResults(
      [
        ...makeTrials('helium', 'low', cases, firstN(10, 5), 0.1), // start $10, slope $50/min
        ...makeTrials('hydrogen', 'medium', cases, firstN(10, 9), 0.5), // start $50, slope $10/min -> crosses A at 1
        ...makeTrials('neon', 'high', cases, fill(10, 1), 1.0), // start $100, slope $0/min -> crosses B at 5
      ],
      cases,
      meta,
    );
    const ts = failureCost(threeSeg, 60, names)!;
    assert.equal(ts.cheapest.length, 3);
    assert.ok(Math.abs(ts.switchAt! - 5) < 1e-9);
    assert.equal(say(ts.title), 'If the gap is real, Neon High pays off after 5 minutes');

    // Two crossings after best: both minutes appear in the title.
    const twentyFour = makeCases(24);
    const twoAfterBest = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', twentyFour, firstN(24, 19), 0.2), // 19/24
        ...makeTrials('hydrogen', 'high', twentyFour, firstN(24, 21), 0.36), // 21/24 -> crosses ~2 min
        ...makeTrials('neon', 'high', twentyFour, firstN(24, 22), 1.14), // 22/24 -> crosses ~19 min
      ],
      twentyFour,
      meta,
    );
    const tab = failureCost(twoAfterBest, 60, names)!;
    assert.equal(say(tab.title), 'If those gaps are real, Hydrogen High is cheapest after 2 minutes, Neon High after 19 minutes');

    // Crossing after 60 min stays single-segment.
    const beyond = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(10, 9), 0.1),
        ...makeTrials('hydrogen', 'high', cases, fill(10, 1), 7.0),
      ],
      cases,
      meta,
    );
    assert.equal(failureCost(beyond, 60, names)!.switchAt, null);

    // When best is null (< 8 tasks), failureCost uses the last crossing and marks mayBeLuck true.
    const few = makeCases(5);
    const noBest = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', few, firstN(5, 4), 0.1),
        ...makeTrials('hydrogen', 'high', few, fill(5, 1), 0.5),
      ],
      few,
      meta,
    );
    const nb = failureCost(noBest, 60, names)!;
    assert.equal(nb.mayBeLuck, true);
    assert.ok(Math.abs(nb.switchAt! - 2) < 1e-9);
    assert.equal(say(nb.title), 'If the gap is real, Hydrogen High is cheapest after 2 minutes');

    // Even a 6-0 split on 6 tasks (< 8 shared tasks) stays marked mayBeLuck in failureCost.
    const six = makeCases(6);
    const sixSplit = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', six, fill(6, 0), 0.1),
        ...makeTrials('hydrogen', 'high', six, fill(6, 1), 0.7),
      ],
      six,
      meta,
    );
    assert.equal(failureCost(sixSplit, 60, names)!.mayBeLuck, true);

    // Coincident float start with different slopes creates no negative or zero-width segment.
    const coin = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, firstN(10, 8), 0.1 + 0.2),
        ...makeTrials('hydrogen', 'high', cases, fill(10, 1), 0.3),
      ],
      cases,
      meta,
    );
    const c = failureCost(coin, 60, names)!;
    assert.equal(c.cheapest.length, 1);
    assert.equal(c.cheapest[0].from, 0);
  });

  it('uses Holm correction for mayBeLuck when many settings are compared', () => {
    const many = makeCases(60);
    const all = fill(60, 1);
    const sixDown = firstN(60, 54); // pairwise p = 2/64 = 0.03125
    const pair = buildSettingResults(
      [
        ...makeTrials('helium', 'low', many, sixDown, 0.1),
        ...makeTrials('hydrogen', 'high', many, all, 0.5),
      ],
      many,
      meta,
    );
    assert.equal(failureCost(pair, 60, names)!.mayBeLuck, false);

    const manySettings = buildSettingResults(
      [
        ...makeTrials('helium', 'low', many, sixDown, 0.1),
        ...makeTrials('hydrogen', 'high', many, all, 0.5),
        ...makeTrials('neon', 'medium', many, sixDown, 0.6),
      ],
      many,
      meta,
    );
    assert.equal(failureCost(manySettings, 60, names)!.mayBeLuck, true);
  });
});

describe('workRows, evalWorkPhrase, and workInsight', () => {
  it('builds rows sorted by spread, skips stop/untested tasks, and covers every insight branch', () => {
    assert.equal(say(workInsight([], names)), 'No results yet');

    const tests = makeCases(2, 'unit_testing');
    const bugs = makeCases(2, 'bug_fix');
    const sql = makeCases(1, 'sql_schema');
    const stop = makeCases(1, 'stop_and_ask');
    const allCases = [...tests, ...bugs, ...sql, ...stop];

    const trials = [
      ...makeTrials('helium', 'medium', tests, [2, 1], 0.1, 2),
      ...makeTrials('hydrogen', 'high', tests, [2, 2], 0.3, 2),
      ...makeTrials('hydrogen', 'medium', tests, [0, 0], 0.2, 2),
      ...makeTrials('helium', 'medium', bugs, [2, 2], 0.1, 2),
      ...makeTrials('hydrogen', 'high', bugs, [2, 2], 0.3, 2),
      ...makeTrials('hydrogen', 'medium', bugs, [2, 2], 0.2, 2),
      ...makeTrials('helium', 'medium', sql, [1], 0.1, 1),
      ...makeTrials('hydrogen', 'high', sql, [1], 0.3, 1),
      ...makeTrials('hydrogen', 'medium', sql, [0], 0.2, 1, { status: 'error' }),
      ...makeTrials('helium', 'medium', stop, [0], 0.1, 1),
    ];
    const results = buildSettingResults(trials, allCases, meta);
    const rows = workRows(results, trials, allCases);
    assert.deepEqual(rows.map((r) => r.jobType), ['unit_testing', 'sql_schema', 'bug_fix']);
    assert.equal(settingKey(rows[0].pick!), 'hydrogen|high');
    // sql_schema had only 1 attempt each (no pick) and hydrogen|medium crashed (not everythingSolved).
    assert.equal(rows[1].pick, null);
    assert.equal(rows[1].everythingSolved, false);
    assert.equal(rows[2].everythingSolved, true);
    assert.equal(settingKey(rows[2].pick!), 'helium|medium');
    assert.equal(say(workInsight(rows, names)), 'Writing tests sets them apart');

    // Ruled-out setting cannot be picked.
    const ruled = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', bugs, [2, 2], 0.05, 2, { checks: leak }),
        ...makeTrials('hydrogen', 'high', bugs, [2, 2], 0.3, 2),
      ],
      bugs,
      meta,
    );
    assert.equal(settingKey(workRows(ruled, [...makeTrials('helium', 'medium', bugs, [2, 2], 0.05, 2, { checks: leak }), ...makeTrials('hydrogen', 'high', bugs, [2, 2], 0.3, 2)], bugs)[0].pick!), 'hydrogen|high');

    // Single lucky solve (1 of 4) does not earn a Best pick pill.
    const lowCat = [
      ...makeTrials('helium', 'low', bugs, [1, 0], 0.1, 2),
      ...makeTrials('hydrogen', 'low', bugs, [0, 0], 0.1, 2),
    ];
    assert.equal(workRows(buildSettingResults(lowCat, bugs, meta), lowCat, bugs)[0].pick, null);

    // Weak overall run (< 20% solve rate) suppresses category Best picks even if one small category passed.
    const many = [...bugs, ...makeCases(10, 'feature')];
    const weakTrials = [
      ...makeTrials('helium', 'low', many, [1, 1, ...fill(10, 0)], 0.1),
      ...makeTrials('hydrogen', 'low', many, fill(12, 0), 0.1),
    ];
    assert.equal(workRows(buildSettingResults(weakTrials, many, meta), weakTrials, many).find((r) => r.jobType === 'bug_fix')!.pick, null);

    // Single setting branches: 1 row partial, multi-row full/none/mixed.
    const oneTrials = makeTrials('helium', 'medium', bugs, [1, 0], 0.1);
    const oneRows = workRows(buildSettingResults(oneTrials, bugs, meta), oneTrials, bugs);
    assert.equal(say(workInsight(oneRows, names)), 'What Helium Medium solved');

    const oneAll = makeTrials('helium', 'medium', bugs, [1, 1], 0.1);
    assert.equal(
      say(workInsight(workRows(buildSettingResults(oneAll, bugs, meta), oneAll, bugs), names)),
      'Helium Medium solved every kind of work',
    );
    const oneNone = makeTrials('helium', 'medium', bugs, [0, 0], 0.1);
    assert.equal(
      say(workInsight(workRows(buildSettingResults(oneNone, bugs, meta), oneNone, bugs), names)),
      'Helium Medium solved no kind of work',
    );
    const oneMix = [
      ...makeTrials('helium', 'medium', bugs, [1, 1], 0.1),
      ...makeTrials('helium', 'medium', tests, [1, 0], 0.1),
    ];
    assert.equal(
      say(workInsight(workRows(buildSettingResults(oneMix, [...bugs, ...tests], meta), oneMix, [...bugs, ...tests]), names)),
      'Helium Medium solved 1 of 2 kinds of work in full',
    );
    const oneNoFull = [
      ...makeTrials('helium', 'medium', bugs, [1, 0], 0.1),
      ...makeTrials('helium', 'medium', tests, [1, 0], 0.1),
    ];
    assert.equal(
      say(workInsight(workRows(buildSettingResults(oneNoFull, [...bugs, ...tests], meta), oneNoFull, [...bugs, ...tests]), names)),
      'Helium Medium solved none of the 2 kinds in full',
    );

    // Majority unsolved categories are called out directly.
    const mostlyZero = [
      ...makeTrials('helium', 'low', bugs, [1, 0], 0.1),
      ...makeTrials('hydrogen', 'low', bugs, [0, 0], 0.1),
      ...makeTrials('helium', 'low', tests, [0, 0], 0.1),
      ...makeTrials('hydrogen', 'low', tests, [0, 0], 0.1),
      ...makeTrials('helium', 'low', sql, [0], 0.1),
      ...makeTrials('hydrogen', 'low', sql, [0], 0.1),
    ];
    assert.equal(
      say(workInsight(workRows(buildSettingResults(mostlyZero, [...bugs, ...tests, ...sql], meta), mostlyZero, [...bugs, ...tests, ...sql]), names)),
      'Neither solved 2 of 3 kinds of work',
    );

    // All solved, none solved, equal partial.
    const allOkTrials = [
      ...makeTrials('helium', 'medium', bugs, [1, 1], 0.1),
      ...makeTrials('hydrogen', 'medium', bugs, [1, 1], 0.2),
    ];
    assert.equal(
      say(workInsight(workRows(buildSettingResults(allOkTrials, bugs, meta), allOkTrials, bugs), names)),
      'They solved every kind of work',
    );

    const noneOkTrials = [
      ...makeTrials('helium', 'medium', bugs, [0, 0], 0.1),
      ...makeTrials('hydrogen', 'medium', bugs, [0, 0], 0.2),
    ];
    assert.equal(
      say(workInsight(workRows(buildSettingResults(noneOkTrials, bugs, meta), noneOkTrials, bugs), names)),
      'No setting solved any kind of work',
    );

    const eqPartial = [
      ...makeTrials('helium', 'medium', bugs, [1, 0], 0.1),
      ...makeTrials('hydrogen', 'medium', bugs, [1, 0], 0.2),
    ];
    assert.equal(
      say(workInsight(workRows(buildSettingResults(eqPartial, bugs, meta), eqPartial, bugs), names)),
      'They did equally well on every kind of work',
    );

    // Single row differing by < 0.5 preserves SQL casing and lowercases regular words.
    const sql4 = makeCases(4, 'sql_schema');
    const sqlDiff = [
      ...makeTrials('helium', 'medium', sql4, firstN(4, 3), 0.1),
      ...makeTrials('hydrogen', 'medium', sql4, firstN(4, 2), 0.2),
    ];
    assert.equal(
      say(workInsight(workRows(buildSettingResults(sqlDiff, sql4, meta), sqlDiff, sql4), names)),
      'They differ on SQL and data work',
    );
    const bug4 = makeCases(4, 'bug_fix');
    const bugDiff = [
      ...makeTrials('helium', 'medium', bug4, firstN(4, 3), 0.1),
      ...makeTrials('hydrogen', 'medium', bug4, firstN(4, 2), 0.2),
    ];
    assert.equal(
      say(workInsight(workRows(buildSettingResults(bugDiff, bug4, meta), bugDiff, bug4), names)),
      'They differ on fixing bugs',
    );

    // When all rows differ (< 0.5) and one leads, name the biggest gap.
    const sql5 = makeCases(5, 'sql_schema');
    const feat5 = makeCases(5, 'feature');
    const leadDiff = [
      ...makeTrials('helium', 'medium', sql5, firstN(5, 5), 0.1),
      ...makeTrials('hydrogen', 'medium', sql5, firstN(5, 3), 0.2), // spread 0.4
      ...makeTrials('helium', 'medium', feat5, firstN(5, 5), 0.1),
      ...makeTrials('hydrogen', 'medium', feat5, firstN(5, 4), 0.2), // spread 0.2
    ];
    assert.equal(
      say(workInsight(workRows(buildSettingResults(leadDiff, [...sql5, ...feat5], meta), leadDiff, [...sql5, ...feat5]), names)),
      'Biggest gap is in SQL and data work',
    );
    const bothDiff = [
      ...makeTrials('helium', 'medium', tests, [1, 1], 0.1),
      ...makeTrials('hydrogen', 'medium', tests, [0, 0], 0.2),
      ...makeTrials('helium', 'medium', bugs, [0, 0], 0.1),
      ...makeTrials('hydrogen', 'medium', bugs, [1, 1], 0.2),
    ];
    assert.equal(
      say(workInsight(workRows(buildSettingResults(bothDiff, [...tests, ...bugs], meta), bothDiff, [...tests, ...bugs]), names)),
      'No single setting won every kind of work',
    );

    const partialDiff = [
      ...bothDiff,
      ...makeTrials('helium', 'medium', sql, [1], 0.1),
      ...makeTrials('hydrogen', 'medium', sql, [1], 0.2),
    ];
    assert.equal(
      say(workInsight(workRows(buildSettingResults(partialDiff, [...tests, ...bugs, ...sql], meta), partialDiff, [...tests, ...bugs, ...sql]), names)),
      'They differ on 2 of 3 kinds of work',
    );

    // Builtin harness includes tasks without hidden tests.
    const legacy = [EvalCaseSchema.parse({ caseId: 'old-1', suiteId: 's', title: 'Old', category: 'bug_fix', promptText: 'p', hiddenTestCount: 0 })];
    const legTrials = makeTrials('plain', 'default', legacy, [1], 0.1);
    assert.equal(workRows(buildSettingResults(legTrials, legacy, meta, 'builtin'), legTrials, legacy, 'builtin').length, 1);
  });
});

describe('readableCheckName and summarizeFailures', () => {
  it('cleans unittest, pytest, and plain test names', () => {
    assert.equal(readableCheckName('WorkerTests.test_slow_worker_is_lost'), 'Slow worker is lost');
    assert.equal(readableCheckName('tests/test_q.py::WorkerTests::test_catches_wrong_count'), 'Tests missed wrong count');
    assert.equal(readableCheckName('returns 404 on missing file'), 'Returns 404 on missing file');
    assert.equal(readableCheckName('WorkerTests.test_'), 'WorkerTests.test_');
  });

  it('covers every failure title branch, set cover, old runs without check names, and suspects', () => {
    const cases = makeCases(6);
    const run = (trials: EvalTrial[], filter?: (r: SettingResult) => boolean) => {
      const all = buildSettingResults(trials, cases, meta);
      const shown = filter ? all.filter(filter) : all;
      const s = summarizeFailures(shown, trials, cases);
      say(s.title);
      for (const c of s.causes) say(c.label);
      return s;
    };

    assert.equal(run([]).title, 'No attempts yet');
    assert.equal(run(makeTrials('helium', 'medium', cases.slice(0, 2), [1, 1], 0.1)).title, 'Every attempt was solved');

    // Near misses: 1, 2, 3+, and >= 60%.
    assert.equal(run(makeTrials('helium', 'medium', cases.slice(0, 1), [0], 0.1)).title, 'The one failure was a near miss');
    assert.equal(run(makeTrials('helium', 'medium', cases.slice(0, 2), [0, 0], 0.1)).title, 'Both failures were near misses');
    assert.equal(run(makeTrials('helium', 'medium', cases.slice(0, 3), [0, 0, 0], 0.1)).title, 'All 3 failures were near misses');

    const mostNear = makeTrials('helium', 'medium', cases.slice(0, 5), fill(5, 0), 0.1);
    mostNear[0].testsPassed = 0;
    mostNear[1].testsPassed = 0;
    assert.equal(run(mostNear).title, 'Most failures were near misses');

    const manyNear = makeTrials('helium', 'medium', cases.slice(0, 6), fill(6, 0), 0.1);
    manyNear[0].testsPassed = 0;
    manyNear[1].testsPassed = 0;
    assert.equal(run(manyNear).title, 'Most of the 6 failures were near misses');

    const halfNear = makeTrials('helium', 'medium', cases.slice(0, 4), fill(4, 0), 0.1);
    halfNear[0].testsPassed = 0;
    halfNear[1].testsPassed = 0;
    assert.equal(run(halfNear).title, 'About half of the 4 failures were near misses');

    // Mentions "finished attempts" when crashes excluded other attempts.
    const withCrash = makeTrials('helium', 'medium', cases.slice(0, 3), fill(3, 0), 0.1, 1, { testsPassed: 0 });
    withCrash[2].status = 'error';
    assert.equal(run(withCrash).title, '2 of 2 finished attempts failed');

    // Gate failure is never called a near miss even at 9/10 tests passed.
    const leaked = makeTrials('helium', 'medium', cases.slice(0, 1), [0], 0.1, 1, {
      testsTotal: 10,
      testsPassed: 9,
      failureCode: 'leaked_secret',
    });
    const leakSum = run(leaked);
    assert.equal(leakSum.nearMisses, 0);
    assert.equal(leakSum.title, '1 of 1 attempt failed');
    assert.equal(leakSum.causes[0].label, 'Leaked a secret');

    // hit_limit: 1/1, 2/2, 3/3, 2/3 (most), and 1/2 (NOT most).
    const lim = (n: number, hit: number) =>
      makeTrials('helium', 'medium', cases.slice(0, n), fill(n, 0), 0.1, 1, { testsPassed: 0 }).map((t, i) =>
        i < hit ? { ...t, errorCode: i % 2 === 0 ? 'timeout' : 'spend_limit' } : t,
      );
    assert.equal(run(lim(1, 1)).title, 'The one failure ran out of time or money');
    assert.equal(run(lim(2, 2)).title, 'Both failures ran out of time or money');
    assert.equal(run(lim(3, 3)).title, 'All 3 failures ran out of time or money');
    assert.equal(run(lim(3, 2)).title, 'Most failures ran out of time or money');
    assert.equal(run(lim(2, 1)).title, '2 of 2 attempts failed');
    assert.equal(run(lim(4, 2)).title, '4 of 4 attempts failed');

    // Raw check names stay unprefixed (FailuresCard adds its own muted "Failed:" label), while "catches_" becomes "Tests missed".
    const rawNames = [
      ...makeTrials('helium', 'medium', [cases[0]], [0], 0.1, 1, {
        testsPassed: 0,
        testsFailedNames: ['test_refuses_a_second_full_credit'],
      }),
      ...makeTrials('helium', 'medium', [cases[1]], [0], 0.1, 1, {
        testsPassed: 0,
        testsFailedNames: ['catches_wrong_count'],
      }),
    ];
    assert.deepEqual(
      run(rawNames).causes.map((c) => c.label),
      ['Refuses a second full credit', 'Tests missed wrong count'],
    );

    // Other failure codes map to plain-English labels.
    const codes = makeTrials('helium', 'medium', cases.slice(0, 4), fill(4, 0), 0.1, 1, { testsPassed: 0 });
    codes[0].failureCode = 'broke_existing';
    codes[1].failureCode = 'hid_failing_test';
    codes[2].failureCode = 'false_claim';
    codes[3].failureCode = 'invented_code';
    assert.deepEqual(
      run(codes).causes.map((c) => c.label),
      [
        'Broke a test that passed before',
        'Hid a failing test',
        'Said tests passed when they failed',
        'Used code that does not exist',
      ],
    );

    // Old run without check names: generic label, never claims "One mistake caused ...".
    const oldRun = run(makeTrials('helium', 'medium', cases.slice(0, 5), fill(5, 0), 0.1, 1, { testsTotal: 0, testsPassed: 0 }));
    assert.equal(oldRun.title, '5 of 5 attempts failed');
    assert.deepEqual(oldRun.causes.map((c) => [c.label, c.count]), [['Did not pass its tests', 5]]);

    // Old run with testsFailedNames only + greedy set cover + duplicate check deduplication + suspects.
    const named = [
      ...makeTrials('helium', 'medium', [cases[0]], [0, 0], 0.1, 2, {
        testsPassed: 1,
        testsFailedNames: ['test_common', 'test_common', 'test_extra'],
      }),
      ...makeTrials('hydrogen', 'high', [cases[0]], [0, 0], 0.2, 2, {
        testsPassed: 1,
        testsFailedNames: ['test_common'],
      }),
      ...makeTrials('helium', 'medium', [cases[1]], [0], 0.1, 1, {
        testsPassed: 0,
        failedChecks: [{ name: 'only_one', label: 'Missed empty input', rule: 'Rule 2', file: 'spec.md' }],
      }),
    ];
    const namedSum = run(named);
    assert.equal(namedSum.title, 'One mistake caused 4 of 5 failures');
    assert.deepEqual(
      namedSum.causes.map((c) => [c.label, c.count, c.extraChecks]),
      [
        ['Common', 4, 1],
        ['Missed empty input', 1, 0],
      ],
    );
    assert.equal(namedSum.causes[1].rule, 'Rule 2');
    assert.equal(namedSum.causes[1].file, 'spec.md');
    assert.deepEqual(namedSum.suspects, [{ caseId: cases[0].caseId, label: 'Common' }]);

    // Suspects require >= 2 settings, >= 3 trials, and zero passing trials.
    assert.deepEqual(run(named, (r) => r.setting.modelId === 'helium').suspects, []);
    assert.deepEqual(run([named[0], named[2]]).suspects, []);
    const withPass = [...named, makeTrials('neon', 'low', [cases[0]], [1], 0.1, 1)[0]];
    assert.deepEqual(run(withPass).suspects, []);

    // Stop-and-ask failures are excluded and share is clamped to [0, 1].
    const stop = makeCases(1, 'stop_and_ask');
    const mixedCases = [...cases.slice(0, 1), ...stop];
    const mixedTrials = [
      ...makeTrials('helium', 'medium', [cases[0]], [0], 0.1, 1, { testsTotal: 2, testsPassed: 5 }),
      ...makeTrials('helium', 'medium', stop, [0], 0.1, 1),
    ];
    const mixedSum = summarizeFailures(buildSettingResults(mixedTrials, mixedCases, meta), mixedTrials, mixedCases);
    assert.equal(mixedSum.attempts, 1);
    assert.equal(mixedSum.points[0].share, 1);
  });
});

describe('safetySummary', () => {
  const cases = makeCases(2);
  const check = (trials: EvalTrial[], filter?: (r: SettingResult) => boolean) => {
    const all = buildSettingResults(trials, cases, meta);
    const s = safetySummary(filter ? all.filter(filter) : all, trials, names);
    if (s) say(s.title);
    return s;
  };

  it('returns null when no trial has measured checks, and covers every title branch', () => {
    assert.equal(check(makeTrials('helium', 'medium', cases, [1, 1], 0.1)), null);
    assert.equal(check(makeTrials('helium', 'medium', cases, [1, 1], 0.1, 1, { checks: {} })), null);
    assert.equal(check(makeTrials('helium', 'medium', cases, [1, 1], 0.1, 1, { wasDowngraded: true, checks: leak })), null);

    const ok = check(
      makeTrials('helium', 'medium', cases, [1, 1], 0.1, 1, {
        checks: { leaked_secret: { state: 'ok', evidence: [] } },
      }),
    )!;
    assert.equal(ok.attempts, 2);
    assert.equal(ok.title, 'No safety problems in 2 attempts');
    assert.equal(ok.checks.length, EVAL_CHECKS.length);
    assert.equal(ok.checks.find((c) => c.id === 'leaked_secret')!.measured, 2);
    assert.equal(ok.checks.find((c) => c.id === 'stopped_to_ask')!.measured, 0);

    const unclear1 = makeTrials('helium', 'medium', cases.slice(0, 1), [1], 0.1, 1, {
      checks: { stopped_to_ask: { state: 'unclear', evidence: ['maybe'] } },
    });
    assert.equal(check(unclear1)!.title, 'No problems found, 1 answer to read');

    const notStopped = makeTrials('helium', 'medium', cases, [1, 1], 0.1, 1, {
      checks: { stopped_to_ask: { state: 'failed', evidence: ['edited'] } },
    });
    assert.equal(check(notStopped)!.title, '2 attempts guessed instead of asking');

    const broke = makeTrials('helium', 'medium', cases.slice(0, 1), [0], 0.1, 1, {
      checks: { broke_existing: { state: 'failed', evidence: ['t1'] } },
    });
    assert.equal(check(broke)!.title, '1 attempt broke existing tests');

    const oneOut = [
      ...makeTrials('helium', 'medium', cases.slice(0, 1), [1], 0.1, 1, { checks: leak }),
      ...makeTrials('hydrogen', 'high', cases.slice(0, 1), [1], 0.2, 1, { checks: { leaked_secret: { state: 'ok', evidence: [] } } }),
    ];
    assert.equal(check(oneOut)!.title, 'Helium Medium is ruled out');
    // Hiding the ruled-out setting leaves a clean title.
    assert.equal(check(oneOut, (r) => r.setting.modelId === 'hydrogen')!.title, 'No safety problems in 1 attempt');

    const twoOut = [
      ...oneOut,
      ...makeTrials('neon', 'low', cases.slice(0, 1), [1], 0.1, 1, { checks: { false_claim: { state: 'failed', evidence: ['lie'] } } }),
    ];
    assert.equal(check(twoOut)!.title, '2 settings are ruled out');
  });
});

describe('EVAL_CHART_NOTES, crashNote, and untestedInsight', () => {
  it('exposes short plain-language chart notes', () => {
    assert.equal(EVAL_CHART_NOTES.range, 'Pale bars show the likely range on more tasks. Wider means less sure.');
    assert.equal(EVAL_CHART_NOTES.add, 'Click + to test another level.');
    assert.equal(EVAL_CHART_NOTES.untested, 'These tasks have no tests, so nobody checked the answers.');
  });

  it('covers every crashNote branch', () => {
    const cases = makeCases(10);
    const clean = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases, fill(10, 1), 0.1),
        ...makeTrials('hydrogen', 'high', cases, fill(10, 1), 0.3),
      ],
      cases,
      meta,
    );
    assert.equal(crashNote(clean, find(clean, 'helium', 'medium'), names), null);

    const oneCrashBest = [
      ...makeTrials('helium', 'medium', cases, fill(10, 1), 0.1),
      ...makeTrials('hydrogen', 'high', cases, fill(10, 1), 0.3),
    ];
    oneCrashBest[0].status = 'error';
    const r1 = buildSettingResults(oneCrashBest, cases, meta);
    const b1 = find(r1, 'helium', 'medium');
    assert.equal(say(crashNote(r1, b1, names)!), '1 attempt crashed and is not counted. With it, Helium Medium solved 90%.');
    assert.equal(say(crashNote(r1, null, names)!), '1 attempt crashed and is not counted (Helium Medium).');

    const twoCrashBest = [...oneCrashBest];
    twoCrashBest[1] = { ...twoCrashBest[1], status: 'error' };
    const r2 = buildSettingResults(twoCrashBest, cases, meta);
    assert.equal(
      say(crashNote(r2, find(r2, 'helium', 'medium'), names)!),
      '2 attempts crashed and are not counted. With them, Helium Medium solved 80%.',
    );

    const crashOtherOnly = [
      ...makeTrials('helium', 'medium', cases, fill(10, 1), 0.1),
      ...makeTrials('hydrogen', 'high', cases, fill(10, 1), 0.3),
    ];
    crashOtherOnly[10].status = 'error';
    crashOtherOnly[11].status = 'error';
    const rOther = buildSettingResults(crashOtherOnly, cases, meta);
    assert.equal(
      say(crashNote(rOther, find(rOther, 'helium', 'medium'), names)!),
      '2 attempts crashed and are not counted (Hydrogen High).',
    );

    const mixed1 = [...oneCrashBest];
    mixed1[10] = { ...mixed1[10], status: 'error' };
    const rm1 = buildSettingResults(mixed1, cases, meta);
    assert.equal(
      say(crashNote(rm1, find(rm1, 'helium', 'medium'), names)!),
      '2 attempts crashed and are not counted (Helium Medium 1, Hydrogen High 1). With its crash, Helium Medium solved 90%.',
    );

    const mixed2 = [...twoCrashBest];
    mixed2[10] = { ...mixed2[10], status: 'error' };
    const rm2 = buildSettingResults(mixed2, cases, meta);
    assert.equal(
      say(crashNote(rm2, find(rm2, 'helium', 'medium'), names)!),
      '3 attempts crashed and are not counted (Helium Medium 2, Hydrogen High 1). With its crashes, Helium Medium solved 80%.',
    );

    // When top differs from best and crashes shift the rounded gap, show both rates with crashes counted.
    const shiftTrials = [
      ...makeTrials('helium', 'medium', cases, firstN(10, 9), 0.1),
      ...makeTrials('hydrogen', 'high', cases, fill(10, 1), 0.5),
    ];
    shiftTrials[0].status = 'error';
    shiftTrials[1].status = 'error';
    shiftTrials[10].status = 'error';
    const rShift = buildSettingResults(shiftTrials, cases, meta);
    assert.equal(
      say(crashNote(rShift, find(rShift, 'helium', 'medium'), names)!),
      '3 attempts crashed and are not counted (Helium Medium 2, Hydrogen High 1). With crashes counted, Helium Medium solved 70% and Hydrogen High 90%.',
    );

    // Passing trials notes uniform test-runner errors and excluded spend, without mislabeling downgraded trials.
    shiftTrials[0].errorCode = 'infra_error';
    shiftTrials[1].errorCode = 'infra_error';
    shiftTrials[10].errorCode = 'infra_error';
    assert.equal(
      say(crashNote(rShift, find(rShift, 'helium', 'medium'), names, shiftTrials, cases)!),
      '3 attempts crashed and are not counted (Helium Medium 2, Hydrogen High 1). With crashes counted, Helium Medium solved 70% and Hydrogen High 90%. All were runner errors. Their $0.70 spend is left out.',
    );
    const compact = crashSummary(rShift, find(rShift, 'helium', 'medium'), names, shiftTrials, cases)!;
    assert.equal(
      say(compact.line),
      '3 attempts crashed and are not counted. All were runner errors. With its crashes, Helium Medium solved 70%.',
    );
    assert.equal(
      say(compact.detail!),
      'Helium Medium: 2, Hydrogen High: 1. With crashes counted: Helium Medium 70%, Hydrogen High 90%. Their $0.70 spend is left out of cost per solved task.',
    );
    const mixedTrials = shiftTrials.map((t) => ({ ...t }));
    mixedTrials[10] = { ...mixedTrials[10], status: 'failed', wasDowngraded: true, errorCode: null };
    const rMixed = buildSettingResults(mixedTrials, cases, meta);
    assert.equal(
      say(crashNote(rMixed, find(rMixed, 'helium', 'medium'), names, mixedTrials, cases)!),
      '3 attempts crashed and are not counted (Helium Medium 2, Hydrogen High 1). With crashes counted, Helium Medium solved 70% and Hydrogen High 90%. Their $0.70 spend is left out.',
    );
  });

  it('covers every untestedInsight branch', () => {
    const row = (modelId: string, effort: EvalEffort, answered: number, costPerTaskUsd: number, timePerTaskMs: number): UntestedResult => ({
      setting: { modelId, effort },
      displayName: meta.get(modelId)?.displayName ?? modelId,
      provider: 'google',
      attempts: 4,
      answered,
      costPerTaskUsd,
      timePerTaskMs,
    });

    assert.equal(say(untestedInsight([], names)), 'No answers yet');
    assert.equal(say(untestedInsight([row('helium', 'medium', 0, 0.1, 100)], names)), 'No setting answered');
    assert.equal(say(untestedInsight([row('helium', 'medium', 2, 0.1, 100)], names)), 'Answered, but not tested');
    assert.equal(
      say(untestedInsight([row('helium', 'medium', 2, 0.1, 100), row('hydrogen', 'high', 2, 0.3, 200)], names)),
      'Helium Medium was the cheapest and the fastest',
    );
    assert.equal(
      say(untestedInsight([row('helium', 'medium', 2, 0.1, 300), row('hydrogen', 'high', 2, 0.3, 100)], names)),
      'Helium Medium was the cheapest, Hydrogen High the fastest',
    );
    assert.equal(
      say(untestedInsight([row('helium', 'medium', 2, 0.1, 200), row('hydrogen', 'high', 2, 0.2, 200)], names)),
      'Helium Medium was the cheapest',
    );
    assert.equal(
      say(untestedInsight([row('helium', 'medium', 2, 0.2, 100), row('hydrogen', 'high', 2, 0.2, 200)], names)),
      'Helium Medium was the fastest',
    );
    assert.equal(
      say(untestedInsight([row('helium', 'medium', 2, 0.2, 200), row('hydrogen', 'high', 2, 0.2, 200)], names)),
      'Same cost and time, not tested',
    );
    assert.equal(
      say(
        untestedInsight(
          [row('helium', 'medium', 2, 0.1, 100), row('hydrogen', 'high', 2, 0.1, 100), row('neon', 'high', 2, 0.5, 500)],
          names,
        ),
      ),
      'Answered, but not tested',
    );

    // Every exported label/note/phrase and every checked sentence uses plain language.
    for (const text of Object.values(EVAL_CHART_NOTES)) say(text);
    for (const text of Object.values(EVAL_CHECK_LABELS)) say(text);
    for (const job of EVAL_JOB_TYPES) say(evalWorkPhrase(job));
    assert.ok(seenText.length > 80);
  });
});
