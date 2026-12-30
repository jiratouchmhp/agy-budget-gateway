import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_MODEL_PRICING_MAP,
  DEFAULT_OPS_SETTINGS,
  EVAL_ATTEMPT_CAP_MULTIPLIER,
  EVAL_DEFAULT_EXPECTED_COST_USD,
  EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
  EVAL_DEFAULT_TASK_TOKENS,
  EVAL_DIFFICULTY_WEIGHTS,
  EVAL_EFFORT_LABELS,
  EVAL_HARD_MAX_BUDGET_USD,
  EVAL_MAX_COST_PER_ATTEMPT_USD,
  EVAL_MAX_WORKSPACE_FILE_CHARS,
  EVAL_MIN_COST_PER_ATTEMPT_USD,
  EVAL_MIN_PRICED_ATTEMPTS,
  EvalBudgetPreflightWarningSchema,
  EvalCaseSchema,
  EvalModelComparisonRowSchema,
  EvalSuiteSchema,
  EvalTaskFileSchema,
  EvalTrialSchema,
  EvalTrialStatusSchema,
  EvalWorkspaceFileSchema,
  ResumeEvalRunInputSchema,
  buildDeterministicEvalVerdict,
  buildSettingResults,
  classifyEvalTaskDifficulty,
  computeExpectedAttemptCostUsd,
  computeModelEvalLeaderboard,
  computePerAttemptBudgetUsd,
  estimateTaskCostUsd,
  evalAnswer,
  getEvalTaskDifficultyWeight,
  hasPositiveModelPricing,
  isScoredTrial,
  settingKey,
  summarizeFailures,
  type EvalCase,
  type EvalEffort,
  type EvalNames,
  type EvalTrial,
  type SettingMeta,
} from '../index.js';

const BANNED_WORD_RE = /\b(pass@1|p95|ci|p-value|wilson|frontier|leaderboard|verdict|robust|leverage|seamless|insight)\b/i;
const BAD_PHRASE_RE = /[!—]|[\p{Extended_Pictographic}]|\b(NaN|Infinity|undefined|null)\b|  /u;

function assertPlainEnglish(text: string): void {
  assert.equal(BANNED_WORD_RE.test(text), false, `Banned jargon in: ${text}`);
  assert.equal(BAD_PHRASE_RE.test(text), false, `Disallowed punctuation/token in: ${text}`);
}

const meta = new Map<string, SettingMeta>([
  ['helium', { displayName: 'Gemini Helium', provider: 'google' }],
  ['hydrogen', { displayName: 'Gemini 4 Hydrogen', provider: 'google' }],
  ['neon', { displayName: 'Gemini 4 Neon', provider: 'google' }],
]);

const shortModel = (id: string) => (meta.get(id)?.displayName ?? id).replace(/^Gemini (?:4 )?/, '');
const names: EvalNames = {
  say: ({ modelId, effort }) =>
    effort === 'default' ? shortModel(modelId) : `${shortModel(modelId)} ${EVAL_EFFORT_LABELS[effort]}`,
  model: shortModel,
};

function makeCases(count: number): EvalCase[] {
  return Array.from({ length: count }, (_, i) =>
    EvalCaseSchema.parse({
      caseId: `c-${i}`,
      suiteId: 's-1',
      title: `Task ${i}`,
      category: 'bug_fix',
      jobType: 'bug_fix',
      promptText: 'Fix the issue.',
      sortOrder: i,
      hiddenTestCount: 1,
    }),
  );
}

function makeTrials(
  modelId: string,
  effort: EvalEffort,
  cases: readonly EvalCase[],
  solvedFlags: readonly number[],
  costUsd: number,
  extra: Partial<EvalTrial> = {},
): EvalTrial[] {
  return cases.map((c, i) =>
    EvalTrialSchema.parse({
      trialId: `${modelId}-${effort}-${c.caseId}`,
      runId: 'r-1',
      caseId: c.caseId,
      modelId,
      effort,
      attempt: 1,
      status: solvedFlags[i] ? 'passed' : 'failed',
      costUsd,
      latencyMs: 1_000,
      inputTokens: 100,
      outputTokens: 20,
      testsTotal: 4,
      testsPassed: solvedFlags[i] ? 4 : 2,
      ...extra,
    }),
  );
}

describe('Release 4 Stage 1 shared contracts', () => {
  it('keeps evalHardMaxBudgetUsd anchored at 25 USD and supports archivedAt + ResumeEvalRunInputSchema', () => {
    assert.equal(EVAL_HARD_MAX_BUDGET_USD, 25);
    assert.equal(DEFAULT_OPS_SETTINGS.evalHardMaxBudgetUsd, 25);
    assert.equal(EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD, 1.5);
    assert.equal(EVAL_MIN_COST_PER_ATTEMPT_USD, 1.0);
    assert.equal(EVAL_MAX_COST_PER_ATTEMPT_USD, 8.0);
    assert.equal(EVAL_ATTEMPT_CAP_MULTIPLIER, 4.0);

    const activeSuite = EvalSuiteSchema.parse({
      suiteId: 'es-1',
      name: 'Core suite',
      sourceMode: 'scratch',
      createdBy: 'admin@acme.example',
      createdAt: '2026-12-30T00:00:00.000Z',
      updatedAt: '2026-12-30T00:00:00.000Z',
    });
    assert.equal(activeSuite.archivedAt, undefined);

    const archivedSuite = EvalSuiteSchema.parse({
      ...activeSuite,
      archivedAt: '2026-12-30T01:00:00.000Z',
    });
    assert.equal(archivedSuite.archivedAt, '2026-12-30T01:00:00.000Z');

    assert.deepEqual(ResumeEvalRunInputSchema.parse({}), {});
    assert.deepEqual(ResumeEvalRunInputSchema.parse({ maxBudgetUsd: 20 }), { maxBudgetUsd: 20 });
    assert.equal(ResumeEvalRunInputSchema.safeParse({ maxBudgetUsd: 0 }).success, false);
    assert.equal(ResumeEvalRunInputSchema.safeParse({ maxBudgetUsd: -5 }).success, false);
    assert.equal(ResumeEvalRunInputSchema.safeParse({ maxBudgetUsd: 501 }).success, false);
  });

  it('scales per-attempt caps and expected/task cost estimates from catalog pricing (#78, #80)', () => {
    const haiku = DEFAULT_MODEL_PRICING_MAP['claude-haiku-5-5'];
    const hydrogen = DEFAULT_MODEL_PRICING_MAP['gemini-4-hydrogen'];
    const neon = DEFAULT_MODEL_PRICING_MAP['gemini-4-neon'];
    const carbon = DEFAULT_MODEL_PRICING_MAP['gemini-4-carbon'];
    const opus = DEFAULT_MODEL_PRICING_MAP['claude-opus-5-5'];
    const astra = DEFAULT_MODEL_PRICING_MAP['gpt-6.3-astra'];

    assert.equal(computePerAttemptBudgetUsd(null), 1.5);
    assert.equal(computePerAttemptBudgetUsd(undefined, 'high'), 1.5);
    assert.equal(computeExpectedAttemptCostUsd(null), 0.375);
    assert.equal(estimateTaskCostUsd(null, 'standard'), 0);

    // Clamp bounds and expected model ranges
    assert.equal(EVAL_DEFAULT_EXPECTED_COST_USD, 0.375);
    assert.equal(computePerAttemptBudgetUsd(haiku, 'medium'), 1.0);
    assert.equal(computePerAttemptBudgetUsd({ inputUsdPer1m: 0, outputUsdPer1m: 0 }), 1.5);
    assert.equal(estimateTaskCostUsd({ inputUsdPer1m: 0, outputUsdPer1m: 0 }, 'hard', 'high'), 0);
    assert.equal(computeExpectedAttemptCostUsd({ inputUsdPer1m: 0, outputUsdPer1m: 0 }), 0.375);
    assert.equal(hasPositiveModelPricing(null), false);
    assert.equal(hasPositiveModelPricing(undefined), false);
    assert.equal(hasPositiveModelPricing({ inputUsdPer1m: 0, outputUsdPer1m: 0 }), false);
    assert.equal(hasPositiveModelPricing({ inputUsdPer1m: -1, outputUsdPer1m: Number.NaN }), false);
    assert.equal(hasPositiveModelPricing({ inputUsdPer1m: Number.POSITIVE_INFINITY, outputUsdPer1m: 0 }), false);
    assert.equal(hasPositiveModelPricing({ inputUsdPer1m: 0, outputUsdPer1m: 0, cachedInputUsdPer1m: 0.1 }), true);
    assert.equal(hasPositiveModelPricing({ inputUsdPer1m: 0, outputUsdPer1m: 0, thinkingOutputUsdPer1m: 1 }), true);
    assert.equal(computeExpectedAttemptCostUsd({ inputUsdPer1m: 0, outputUsdPer1m: 0, cachedInputUsdPer1m: 0.1 }, { inputTokens: 0 }), 0.375);

    const hydrogenMedCap = computePerAttemptBudgetUsd(hydrogen, 'medium');
    assert.ok(hydrogenMedCap >= 1.0 && hydrogenMedCap <= 1.5, `Hydrogen med cap=${hydrogenMedCap}`);
    assert.equal(computePerAttemptBudgetUsd(hydrogen, 'low'), 1.0);

    const neonHighCap = computePerAttemptBudgetUsd(neon, 'high');
    const carbonMedCap = computePerAttemptBudgetUsd(carbon, 'medium');
    const opusHighCap = computePerAttemptBudgetUsd(opus, 'high');
    assert.ok(neonHighCap >= 3.0 && neonHighCap <= 6.0, `Neon high cap=${neonHighCap}`);
    assert.ok(carbonMedCap >= 3.0 && carbonMedCap <= 6.0, `Carbon med cap=${carbonMedCap}`);
    assert.ok(opusHighCap >= 3.0 && opusHighCap <= 6.0, `Opus high cap=${opusHighCap}`);
    assert.equal(computePerAttemptBudgetUsd(astra, 'high'), 8.0);
    assert.ok(computePerAttemptBudgetUsd(astra, 'medium') <= 8.0);
    assert.ok(computePerAttemptBudgetUsd(astra, 'medium') >= 6.0);

    // Expected cost stays far below worst-case cap and tracks measured benchmark ranges
    const hydrogenExp = computeExpectedAttemptCostUsd(hydrogen, 'standard', 'medium');
    const carbonExp = computeExpectedAttemptCostUsd(carbon, 'standard', 'medium');
    assert.ok(hydrogenExp >= 0.3 && hydrogenExp <= 0.45, `Hydrogen expected=${hydrogenExp}`);
    assert.ok(carbonExp >= 0.85 && carbonExp <= 1.15, `Carbon expected=${carbonExp}`);

    // Exact token estimate matches manual catalog math (250k cached + 50k uncached + 20k output)
    const explicit = estimateTaskCostUsd(hydrogen, {
      cachedInputTokens: 250_000,
      inputTokens: 50_000,
      outputTokens: 20_000,
    });
    assert.equal(explicit, Number(((250_000 * 0.075 + 50_000 * 1.5 + 20_000 * 7.5) / 1_000_000).toFixed(6)));
    assert.equal(
      estimateTaskCostUsd(hydrogen, EVAL_DEFAULT_TASK_TOKENS, 'medium'),
      computeExpectedAttemptCostUsd(hydrogen, 'standard', 'medium'),
    );

    // Difficulty & effort monotonicity
    const easy = estimateTaskCostUsd(neon, 'easy', 'low');
    const std = estimateTaskCostUsd(neon, 'standard', 'medium');
    const hard = estimateTaskCostUsd(neon, 'hard', 'high');
    assert.ok(easy < std && std < hard);

    // Default cached rate (10% of input) and thinking rate (output rate) when omitted
    const minimal = estimateTaskCostUsd(
      { inputUsdPer1m: 10, outputUsdPer1m: 20 },
      { inputTokens: 100_000, cachedInputTokens: 100_000, outputTokens: 10_000, thinkingTokens: 10_000 },
    );
    assert.equal(minimal, Number(((100_000 * 10 + 100_000 * 1 + 20_000 * 20) / 1_000_000).toFixed(6)));
  });

  it('keeps budget_capped distinct from failed in EvalTrialStatus, ranking, failures, and leaderboard (#78)', () => {
    assert.equal(EvalTrialStatusSchema.parse('budget_capped'), 'budget_capped');
    const cases = makeCases(3);
    const trials: EvalTrial[] = [
      EvalTrialSchema.parse({
        trialId: 't-pass',
        runId: 'r-1',
        caseId: 'c-0',
        modelId: 'neon',
        effort: 'high',
        status: 'passed',
        costUsd: 0.9,
      }),
      EvalTrialSchema.parse({
        trialId: 't-fail',
        runId: 'r-1',
        caseId: 'c-1',
        modelId: 'neon',
        effort: 'high',
        status: 'failed',
        costUsd: 1.1,
      }),
      EvalTrialSchema.parse({
        trialId: 't-cap',
        runId: 'r-1',
        caseId: 'c-2',
        modelId: 'neon',
        effort: 'high',
        status: 'budget_capped',
        errorCode: 'spend_limit',
        failureCode: 'hit_limit',
        costUsd: 1.5,
      }),
    ];

    assert.equal(isScoredTrial(trials[0]), true);
    assert.equal(isScoredTrial(trials[1]), true);
    assert.equal(isScoredTrial(trials[2]), false);

    const [row] = buildSettingResults(trials, cases, meta);
    assert.equal(row.tasks, 2);
    assert.equal(row.attempts, 2);
    assert.equal(row.solved, 1);
    assert.equal(row.solveRate, 0.5);
    assert.equal(row.crashed, 0);
    assert.equal(row.budgetCappedCount, 1);
    assert.equal(row.stoppedCount, 1);

    const failures = summarizeFailures([row], trials, cases);
    assert.equal(failures.failed, 1);
    assert.equal(failures.attempts, 2);

    const lbMeta = new Map([['neon', { displayName: 'Gemini 4 Neon', provider: 'google', tier: 'pro' }]]);
    const [lb] = computeModelEvalLeaderboard(trials, lbMeta);
    assert.ok(EvalModelComparisonRowSchema.safeParse(lb).success);
    assert.equal(lb.trialsTotal, 3);
    assert.equal(lb.cleanTrialsCount, 2);
    assert.equal(lb.passedCount, 1);
    assert.equal(lb.passRate, 0.5);
    assert.equal(lb.errorTrialsCount, 0);
    assert.equal(lb.budgetCappedTrialsCount, 1);
    assert.equal(lb.totalCostUsd, 3.5);

    const verdict = buildDeterministicEvalVerdict([lb]);
    assert.ok(verdict.caveats.some((c) => c.includes('1 attempt') && c.includes('spend cap')));
  });

  it('reports statistically tied top-two settings honestly instead of declaring a sole winner (#76)', () => {
    const cases24 = makeCases(24);
    const aSolved = Array.from({ length: 24 }, (_, i) => (i < 13 ? 1 : 0));
    const bSolved = Array.from({ length: 24 }, (_, i) => (i < 11 ? 1 : 0));

    // Same price per task, small 13 vs 11 gap (p = 0.5 -> too_close)
    const samePrice = buildSettingResults(
      [...makeTrials('helium', 'medium', cases24, aSolved, 0.37), ...makeTrials('hydrogen', 'medium', cases24, bSolved, 0.37)],
      cases24,
      meta,
    );
    const tiedSame = evalAnswer(samePrice, names, { modelId: 'hydrogen', effort: 'medium' });
    assertPlainEnglish(tiedSame.headline);
    assertPlainEnglish(tiedSame.reason);
    assertPlainEnglish(tiedSame.certainty.label);
    assert.equal(tiedSame.headline, 'Equally good so far');
    assert.equal(tiedSame.qualityTied, true);
    assert.equal(tiedSame.pickedForCost, false);
    assert.equal(tiedSame.certainty.level, 1);
    assert.ok(/chance/i.test(tiedSame.reason), tiedSame.reason);
    assert.equal(/solved the most and costs the least/i.test(tiedSame.reason), false, tiedSame.reason);
    // Does not claim a fake saving when per-task cost is identical and the quality gap is chance.
    assert.equal(/costs \d+% less/i.test(tiedSame.reason), false, tiedSame.reason);

    // Strictly cheaper per task, small 13 vs 11 gap -> notes tie + lower cost + chance
    const cheaperWins = buildSettingResults(
      [...makeTrials('helium', 'medium', cases24, aSolved, 0.12), ...makeTrials('hydrogen', 'medium', cases24, bSolved, 0.48)],
      cases24,
      meta,
    );
    const tiedCheaper = evalAnswer(cheaperWins, names, { modelId: 'hydrogen', effort: 'medium' });
    assertPlainEnglish(tiedCheaper.headline);
    assertPlainEnglish(tiedCheaper.reason);
    assert.equal(tiedCheaper.headline, 'Equally good so far');
    assert.equal(tiedCheaper.qualityTied, true);
    assert.equal(tiedCheaper.pickedForCost, true);
    assert.equal(tiedCheaper.certainty.level, 2);
    assert.ok(/Helium Medium costs less/.test(tiedCheaper.reason), tiedCheaper.reason);
    assert.ok(/chance/i.test(tiedCheaper.reason), tiedCheaper.reason);
    assert.ok(/Helium Medium costs \d+% less than Hydrogen Medium/.test(tiedCheaper.reason), tiedCheaper.reason);

    // Expensive pick (12/12) vs cheaper close rival (10/12, gap 16.7% > 15% cutoff, p = 0.5)
    const cases12 = makeCases(12);
    const closeExpensive = buildSettingResults(
      [
        ...makeTrials('hydrogen', 'medium', cases12, Array.from({ length: 12 }, () => 1), 0.5),
        ...makeTrials('helium', 'medium', cases12, Array.from({ length: 12 }, (_, i) => (i < 10 ? 1 : 0)), 0.1),
      ],
      cases12,
      meta,
    );
    const expAns = evalAnswer(closeExpensive, names);
    assertPlainEnglish(expAns.headline);
    assertPlainEnglish(expAns.reason);
    assert.equal(settingKey(expAns.best!.setting), 'hydrogen|medium');
    assert.equal(expAns.headline, 'Equally good so far');
    assert.equal(expAns.qualityTied, true);
    assert.equal(expAns.pickedForCost, false);
    assert.ok(/Helium Medium costs less/.test(expAns.reason), expAns.reason);
    assert.ok(/chance/i.test(expAns.reason), expAns.reason);

    // Clear 20 vs 10 gap (10-0 paired, p = 2/1024 < 0.05) still names the clear winner
    const clear = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases24, Array.from({ length: 24 }, (_, i) => (i < 20 ? 1 : 0)), 0.15),
        ...makeTrials('hydrogen', 'medium', cases24, Array.from({ length: 24 }, (_, i) => (i < 10 ? 1 : 0)), 0.45),
      ],
      cases24,
      meta,
    );
    const clearAns = evalAnswer(clear, names);
    assertPlainEnglish(clearAns.headline);
    assertPlainEnglish(clearAns.reason);
    assert.equal(clearAns.headline, 'Gemini Helium at Medium effort');
    assert.equal(clearAns.qualityTied, undefined);
    assert.equal(clearAns.reason, 'It solved the most and costs the least.');
  });

  it('exports shared difficulty weights, 250k file limit, and optional redacted preflight warning fields (B2, B3, I1)', () => {
    assert.deepEqual(EVAL_DIFFICULTY_WEIGHTS, {
      quick: 0.55,
      easy: 0.65,
      standard: 1.0,
      hard: 1.5,
      complex: 2.0,
    });
    assert.equal(EVAL_MIN_PRICED_ATTEMPTS, 3);
    assert.equal(EVAL_MAX_WORKSPACE_FILE_CHARS, 250_000);
    assert.equal(getEvalTaskDifficultyWeight('quick'), 0.55);
    assert.equal(getEvalTaskDifficultyWeight('easy'), 0.65);
    assert.equal(getEvalTaskDifficultyWeight('medium'), 1.0);
    assert.equal(getEvalTaskDifficultyWeight('standard'), 1.0);
    assert.equal(getEvalTaskDifficultyWeight('hard'), 1.5);
    assert.equal(getEvalTaskDifficultyWeight('complex'), 2.0);
    assert.equal(getEvalTaskDifficultyWeight('stop_and_ask'), 0.65);
    assert.equal(classifyEvalTaskDifficulty({ category: 'bug_fix', workspaceFiles: [{ content: 'x' }], promptText: 'Fix' }), 'easy');
    assert.equal(classifyEvalTaskDifficulty({ category: 'refactor', workspaceFiles: [{ content: 'x' }], promptText: 'Fix' }), 'standard');
    assert.equal(classifyEvalTaskDifficulty({ taskSet: 'quick', category: 'refactor', workspaceFiles: [{ content: 'x' }] }), 'quick');
    assert.equal(classifyEvalTaskDifficulty({ category: 'bug_fix', workspaceFiles: [{ content: 'x'.repeat(40_000) }] }), 'hard');
    assert.equal(classifyEvalTaskDifficulty({ category: 'bug_fix', workspaceFiles: [{ content: 'x'.repeat(65_000) }] }), 'complex');

    assert.equal(EvalWorkspaceFileSchema.safeParse({ path: 'a.ts', content: 'x'.repeat(250_000) }).success, true);
    assert.equal(EvalWorkspaceFileSchema.safeParse({ path: 'a.ts', content: 'x'.repeat(250_001) }).success, false);
    assert.equal(EvalTaskFileSchema.safeParse({ path: 't.ts', content: 'x'.repeat(250_001) }).success, false);

    assert.equal(
      EvalBudgetPreflightWarningSchema.safeParse({
        scope: 'org_monthly',
        scopeType: 'org',
        scopeName: 'Organization budget',
        severity: 'blocking',
        utilizationPct: 95,
        message: 'Organization budget is 95% used. Raise the budget before starting.',
      }).success,
      true,
    );
  });

  it('aligns answerReason with Holm-adjusted compareWithOne and avoids orphan "This one" on ties (I8)', () => {
    // 3 safe settings: 20/20 vs 14/20 vs 14/20 -> unadjusted p = 2/64 = 0.03125 < 0.05,
    // but Holm threshold for 2 comparisons is 0.025, so all are statistically tied.
    const cases20 = makeCases(20);
    const all20 = Array.from({ length: 20 }, () => 1);
    const first14 = Array.from({ length: 20 }, (_, i) => (i < 14 ? 1 : 0));
    const holmTied = buildSettingResults(
      [
        ...makeTrials('neon', 'medium', cases20, all20, 0.5),
        ...makeTrials('hydrogen', 'medium', cases20, first14, 0.4),
        ...makeTrials('helium', 'medium', cases20, first14, 0.1),
      ],
      cases20,
      meta,
    );
    const ans = evalAnswer(holmTied, names);
    assertPlainEnglish(ans.headline);
    assertPlainEnglish(ans.reason);
    assert.equal(ans.headline, 'Equally good so far');
    assert.equal(ans.qualityTied, true);
    assert.ok(/Tied on quality so far; Helium Medium costs less/i.test(ans.reason), ans.reason);
    assert.ok(/chance/i.test(ans.reason), ans.reason);

    // Exact solve-rate tie with equal cost -> names the faster setting instead of "This one".
    const cases12 = makeCases(12);
    const all12 = Array.from({ length: 12 }, () => 1);
    const exactFaster = buildSettingResults(
      [
        ...makeTrials('helium', 'medium', cases12, all12, 0.2, { latencyMs: 1_000 }),
        ...makeTrials('hydrogen', 'medium', cases12, all12, 0.2, { latencyMs: 4_000 }),
      ],
      cases12,
      meta,
    );
    const exactAns = evalAnswer(exactFaster, names);
    assertPlainEnglish(exactAns.headline);
    assertPlainEnglish(exactAns.reason);
    assert.equal(exactAns.headline, 'Equally good so far');
    assert.equal(/This one/i.test(exactAns.reason), false, exactAns.reason);
    assert.ok(exactAns.reason.includes('Helium Medium was faster.'), exactAns.reason);
  });
});
