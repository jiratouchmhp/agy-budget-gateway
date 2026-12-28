import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CreateEvalRunInputSchema,
  CreateEvalSuiteInputSchema,
  DEFAULT_OPS_SETTINGS,
  DraftEvalTaskInputSchema,
  EVAL_DEFAULT_MAX_BUDGET_USD,
  EVAL_HARD_MAX_BUDGET_USD,
  EvalCaseSchema,
  EvalExecutiveVerdictSchema,
  EvalLogCandidateSchema,
  EvalModelComparisonRowSchema,
  EvalOverviewResponseSchema,
  EvalRunDetailSchema,
  EvalRunSchema,
  EvalSuiteSchema,
  EvalTrialSchema,
  EvalTrialTurnSchema,
  ExpertRubricScoreSchema,
  HallucinationEvidenceSchema,
  ROLE_PERMISSIONS_MATRIX,
  ValidateEvalTaskInputSchema,
  ValidateEvalTaskResultSchema,
  buildDeterministicEvalVerdict,
  computeCompositeEvalScore,
  computeCostPerSolvedTask,
  computeCostTo90PctConfidence,
  computeModelEvalLeaderboard,
  computePercentile,
  computeWeightedExpertOverall,
  computeWilsonCi95,
  getRoleCapabilities,
  isEvalClientSurface,
  type EvalCase,
  type EvalModelMeta,
  type EvalTrial,
  type UserRole,
} from '../index.js';

function makeTrial(overrides: Partial<EvalTrial> = {}): EvalTrial {
  return {
    trialId: 'trial-1',
    runId: 'run-1',
    caseId: 'case-1',
    modelId: 'gemini-4-hydrogen',
    effort: 'default',
    attempt: 1,
    status: 'passed',
    claimedBy: 'worker-1',
    heartbeatAt: '2026-12-27T12:00:00.000Z',
    servedModel: 'gemini-4-hydrogen',
    wasDowngraded: false,
    modelArmorVerdict: 'PASS',
    errorCode: null,
    blockCategory: null,
    turnsCount: 2,
    stepsCount: 2,
    observedEfforts: [],
    toolCallsCount: 4,
    toolErrorsCount: 0,
    inputTokens: 2000,
    cachedTokens: 1000,
    outputTokens: 500,
    thinkingTokens: 200,
    costUsd: 0.01,
    latencyMs: 1200,
    ttftMs: 250,
    compilePassed: true,
    testsPassed: 3,
    testsTotal: 3,
    testsFailedNames: [],
    hallucinationCount: 0,
    hallucinations: [],
    deterministicScore: 95,
    judgeScore: 90,
    judgeRubric: null,
    compositeScore: 93,
    finalDiff: '--- a/src/app.ts\n+++ b/src/app.ts',
    finalOutputText: 'Fixed edge case and verified tests.',
    failureReason: null,
    explanation: null,
    ...overrides,
  };
}

describe('Coding Agent Evaluation schemas & FinOps math helpers', () => {
  it('detects internal preflight and eval runner client surfaces', () => {
    assert.equal(isEvalClientSurface('ops-eval-runner'), true);
    assert.equal(isEvalClientSurface('ops-model-preflight'), true);
    assert.equal(isEvalClientSurface('  OPS-EVAL-RUNNER '), true);
    assert.equal(isEvalClientSurface('antigravity'), false);
    assert.equal(isEvalClientSurface('ide'), false);
    assert.equal(isEvalClientSurface(''), false);
    assert.equal(isEvalClientSurface(null), false);
    assert.equal(isEvalClientSurface(undefined), false);
  });

  it('computes cost per solved task cleanly across edge cases', () => {
    assert.equal(computeCostPerSolvedTask(0.25, 5), 0.05);
    assert.equal(computeCostPerSolvedTask(0, 3), 0);
    assert.equal(computeCostPerSolvedTask(0.25, 0), null);
    assert.equal(computeCostPerSolvedTask(0.25, -1), null);
    assert.equal(computeCostPerSolvedTask(-0.1, 2), null);
    assert.equal(computeCostPerSolvedTask(Number.NaN, 2), null);
  });

  it('computes cost to 90% confidence with geometric retry ceiling', () => {
    // 0% pass rate -> unsolvable (null)
    assert.equal(computeCostTo90PctConfidence(0.02, 0), null);
    assert.equal(computeCostTo90PctConfidence(0.02, -0.5), null);
    // >= 90% pass rate -> 1 attempt
    assert.equal(computeCostTo90PctConfidence(0.02, 0.9), 0.02);
    assert.equal(computeCostTo90PctConfidence(0.02, 1.0), 0.02);
    // 50% pass rate -> ceil(ln(0.1)/ln(0.5)) = ceil(3.3219) = 4 attempts
    assert.equal(computeCostTo90PctConfidence(0.015, 0.5), 0.06);
    // 10% pass rate -> ceil(ln(0.1)/ln(0.9)) = ceil(21.854) = 22 attempts
    assert.equal(computeCostTo90PctConfidence(0.01, 0.1), 0.22);
    // Exposes cheap-model trap: $0.005 model at 25% (ceil(ln(0.1)/ln(0.75)) = 9 attempts -> $0.045)
    // vs $0.02 model at 95% (1 attempt -> $0.020)
    const cheapTrap = computeCostTo90PctConfidence(0.005, 0.25);
    const strongModel = computeCostTo90PctConfidence(0.02, 0.95);
    assert.equal(cheapTrap, 0.045);
    assert.equal(strongModel, 0.02);
    assert.ok(cheapTrap! > strongModel!);
  });

  it('computes 95% Wilson score confidence intervals across extreme and mid rates', () => {
    assert.deepEqual(computeWilsonCi95(0, 0), [0, 0]);

    const [loZero, hiZero] = computeWilsonCi95(0, 10);
    assert.equal(loZero, 0);
    assert.ok(hiZero > 0.2 && hiZero < 0.35);

    const [loFull, hiFull] = computeWilsonCi95(10, 10);
    assert.equal(hiFull, 1);
    assert.ok(loFull > 0.65 && loFull < 0.8);

    const [loHalf, hiHalf] = computeWilsonCi95(5, 10);
    assert.ok(loHalf > 0.2 && loHalf < 0.3);
    assert.ok(hiHalf > 0.7 && hiHalf < 0.8);
    assert.ok(Math.abs(loHalf + hiHalf - 1) < 0.001);

    // Clamps out-of-range successes safely
    assert.deepEqual(computeWilsonCi95(15, 10), computeWilsonCi95(10, 10));
    assert.deepEqual(computeWilsonCi95(-3, 10), computeWilsonCi95(0, 10));
  });

  it('computes interpolated percentiles accurately', () => {
    assert.equal(computePercentile([], 50), 0);
    assert.equal(computePercentile([420], 95), 420);
    assert.equal(computePercentile([300, 100, 200], 50), 200);
    assert.equal(computePercentile([10, 20, 30, 40], 50), 25);
    assert.equal(computePercentile([100, 200, 300, 400, 500], 0), 100);
    assert.equal(computePercentile([100, 200, 300, 400, 500], 100), 500);
    assert.equal(computePercentile([100, Number.NaN, 300], 50), 200);
    const vals = [120, 240, 360, 480, 600, 900, 1500];
    assert.ok(computePercentile(vals, 50) <= computePercentile(vals, 95));
    assert.ok(computePercentile(vals, 95) <= computePercentile(vals, 99));
  });

  it('computes composite and weighted expert rubric scores', () => {
    assert.equal(computeCompositeEvalScore(80, 90, 'expert_blind'), 84);
    assert.equal(computeCompositeEvalScore(80, 90, 'deterministic_only'), 80);
    assert.equal(computeCompositeEvalScore(80, null, 'expert_blind'), 80);
    assert.equal(computeCompositeEvalScore(120, -10, 'expert_blind'), 60);

    const overall = computeWeightedExpertOverall({
      correctness: 100,
      groundedness: 80,
      codeQuality: 70,
      security: 60,
    });
    // 35 + 24 + 14 + 9 = 82
    assert.equal(overall, 82);
  });

  it('validates all core Zod schemas and defaults', () => {
    const suiteInput = CreateEvalSuiteInputSchema.parse({
      name: 'Enterprise Starter Kit',
      sourceMode: 'scratch',
      cases: [
        {
          title: 'Fix pagination edge case',
          promptText: 'Fix off-by-one pagination cursor in src/service.ts.',
          workspaceFiles: [{ path: 'src/service.ts', content: 'export const x = 1;' }],
          allowedPackages: ['zod'],
          expectedTools: ['read_file', 'edit_file', 'run_tests'],
          schemaColumns: ['users.user_id', 'users.email'],
        },
      ],
    });
    assert.equal(suiteInput.containsSocPrompt, false);
    assert.equal(suiteInput.cases[0].executionMode, 'agent_workspace');
    assert.deepEqual(suiteInput.cases[0].schemaColumns, ['users.user_id', 'users.email']);

    const runInput = CreateEvalRunInputSchema.parse({
      suiteId: 'suite-1',
      settings: [
        { modelId: 'gemini-4-hydrogen', effort: 'medium' },
        { modelId: 'gemini-4-neon', effort: 'high' },
      ],
    });
    assert.equal(runInput.attempts, 1);

    const draftInput = DraftEvalTaskInputSchema.parse({
      goal: 'Check if models hallucinate deprecated Express 5 middleware APIs.',
    });
    assert.equal(draftInput.mode, 'scratch');

    const validateInput = ValidateEvalTaskInputSchema.parse({
      workspaceFiles: [{ path: 'src/index.ts', content: 'export const ok = true;' }],
      testCode: 'export function run() { return true; }',
    });
    assert.equal(validateInput.language, 'typescript');

    const validateResult = ValidateEvalTaskResultSchema.parse({
      valid: true,
      compilePassed: true,
      baselineTestsPassed: 0,
      baselineTestsTotal: 2,
      baselineFailsAsExpected: true,
    });
    assert.equal(validateResult.baselineFailsAsExpected, true);

    const evidence = HallucinationEvidenceSchema.parse({
      category: 'fabricated_package',
      severity: 'critical',
      symbolOrPackage: 'express-rate-shield-pro',
      evidence: 'Imported nonexistent npm package in src/middleware.ts:1',
      source: 'deterministic',
    });
    assert.equal(evidence.file, null);

    const rubric = ExpertRubricScoreSchema.parse({
      correctness: 92,
      groundedness: 100,
      codeQuality: 88,
      security: 95,
      overall: 94,
      strengths: ['Minimal patch'],
      risks: [],
      summary: 'Clean, grounded implementation.',
    });
    assert.equal(rubric.overall, 94);

    const turn = EvalTrialTurnSchema.parse({
      turnId: 'turn-1',
      trialId: 'trial-1',
      turnIndex: 0,
      toolCalls: [{ name: 'read_file', arguments: { path: 'src/service.ts' } }],
      toolResults: [{ name: 'read_file', ok: true, output: 'export const x = 1;' }],
    });
    assert.equal(turn.toolCalls.length, 1);

    const evalCase = EvalCaseSchema.parse({
      caseId: 'case-1',
      suiteId: 'suite-1',
      title: 'Fix pagination',
      promptText: 'Fix bug',
      workspaceFiles: [],
      testCode: null,
      allowedPackages: [],
      expectedTools: [],
      baseline: null,
      sortOrder: 0,
    });
    const suite = EvalSuiteSchema.parse({
      suiteId: 'suite-1',
      name: 'Starter',
      sourceMode: 'scratch',
      createdBy: 'admin@acme.example',
      createdAt: '2026-12-27T12:00:00.000Z',
      updatedAt: '2026-12-27T12:00:00.000Z',
      cases: [evalCase],
      caseCount: 1,
    });
    const trial = EvalTrialSchema.parse(makeTrial());
    const run = EvalRunSchema.parse({
      runId: 'run-1',
      suiteId: 'suite-1',
      status: 'completed',
      targetModels: ['gemini-4-hydrogen'],
      maxBudgetUsd: 2.0,
      totalTrials: 1,
      completedTrials: 1,
      totalCostUsd: 0.01,
      createdBy: 'admin@acme.example',
      createdAt: '2026-12-27T12:00:00.000Z',
    });

    const candidate = EvalLogCandidateSchema.parse({
      candidateId: 'cand-1',
      source: 'logs_telemetry',
      eventTs: '2026-12-27T11:00:00.000Z',
      servedModel: 'gemini-4-neon',
      suggestedTitle: 'TypeScript refactor session',
    });
    assert.equal(candidate.containsSocPrompt, false);

    const leaderboard = computeModelEvalLeaderboard(
      [trial],
      new Map([['gemini-4-hydrogen', { displayName: 'Gemini 4 Hydrogen', provider: 'google', tier: 'flash' }]]),
      new Map([[evalCase.caseId, evalCase]]),
    );
    const verdict = buildDeterministicEvalVerdict(leaderboard);
    EvalModelComparisonRowSchema.parse(leaderboard[0]);
    EvalExecutiveVerdictSchema.parse(verdict);

    const detail = EvalRunDetailSchema.parse({
      ...run,
      suite,
      cases: [evalCase],
      trials: [trial],
      leaderboard,
      verdict,
    });
    const overview = EvalOverviewResponseSchema.parse({
      gatewayLive: true,
      socEnabled: true,
      canRunEvaluations: true,
      canUseSocLogs: true,
      evalDefaultMaxBudgetUsd: EVAL_DEFAULT_MAX_BUDGET_USD,
      evalHardMaxBudgetUsd: EVAL_HARD_MAX_BUDGET_USD,
      starterKitCaseCount: 6,
      suites: [suite],
      recentRuns: [run],
      latestRunDetail: detail,
    });
    assert.equal(overview.evalDefaultMaxBudgetUsd, 10.0);
    assert.equal(overview.evalHardMaxBudgetUsd, 25.0);
  });
});

describe('computeModelEvalLeaderboard & buildDeterministicEvalVerdict accuracy', () => {
  const modelsMeta = new Map<string, EvalModelMeta>([
    ['gemini-4-hydrogen', { displayName: 'Gemini 4 Hydrogen', provider: 'google', tier: 'flash' }],
    ['gemini-4-neon', { displayName: 'Gemini 4 Neon', provider: 'google', tier: 'pro' }],
    ['broken-model', { displayName: 'Broken Model', provider: 'openai', tier: 'frontier' }],
  ]);

  it('excludes downgraded and infra-error trials from primary passRate/cost/hallucination/latency while counting them explicitly', () => {
    const casesById = new Map<string, EvalCase>([
      [
        'case-1',
        {
          caseId: 'case-1',
          suiteId: 'suite-1',
          title: 'Case 1',
          category: 'bug_fix',
          language: 'typescript',
          executionMode: 'agent_workspace',
          promptText: 'Fix 1',
          workspaceFiles: [],
          testCode: null,
          allowedPackages: [],
          expectedTools: [],
          baseline: {
            modelId: 'gemini-4-neon',
            inputTokens: 4000,
            cachedTokens: 0,
            outputTokens: 1000,
            thinkingTokens: 0,
            costUsd: 0.05,
            latencyMs: 3000,
          },
          sortOrder: 0,
          jobType: 'bug_fix',
          hiddenTests: [],
          testRunner: null,
        },
      ],
      [
        'case-2',
        {
          caseId: 'case-2',
          suiteId: 'suite-1',
          title: 'Case 2',
          category: 'security_patch',
          language: 'typescript',
          executionMode: 'agent_workspace',
          promptText: 'Fix 2',
          workspaceFiles: [],
          testCode: null,
          allowedPackages: [],
          expectedTools: [],
          baseline: {
            modelId: 'gemini-4-neon',
            inputTokens: 4000,
            cachedTokens: 0,
            outputTokens: 1000,
            thinkingTokens: 0,
            costUsd: 0.05,
            latencyMs: 3000,
          },
          sortOrder: 1,
          jobType: 'other',
          hiddenTests: [],
          testRunner: null,
        },
      ],
    ]);

    const trials: EvalTrial[] = [
      // Clean passed trial for gemini-4-neon
      makeTrial({
        trialId: 't-neon-1',
        caseId: 'case-1',
        modelId: 'gemini-4-neon',
        servedModel: 'gemini-4-neon',
        status: 'passed',
        costUsd: 0.04,
        latencyMs: 2000,
        ttftMs: 400,
        deterministicScore: 100,
        judgeScore: 95,
        compositeScore: 98,
      }),
      // Clean failed trial for gemini-4-neon with 1 hallucination
      makeTrial({
        trialId: 't-neon-2',
        caseId: 'case-2',
        modelId: 'gemini-4-neon',
        servedModel: 'gemini-4-neon',
        status: 'failed',
        compilePassed: false,
        costUsd: 0.06,
        latencyMs: 4000,
        ttftMs: 600,
        hallucinationCount: 1,
        hallucinations: [
          {
            category: 'invented_api',
            severity: 'major',
            file: 'src/auth.ts',
            symbolOrPackage: 'verifyStrictToken',
            evidence: 'TS2339: Property verifyStrictToken does not exist',
            source: 'deterministic',
          },
        ],
        deterministicScore: 40,
        judgeScore: 50,
        compositeScore: 44,
      }),
      // Budget-downgraded trial for gemini-4-neon (MUST NOT inflate passRate or lower latency/cost!)
      makeTrial({
        trialId: 't-neon-downgraded',
        caseId: 'case-3',
        modelId: 'gemini-4-neon',
        servedModel: 'gemini-4-hydrogen',
        wasDowngraded: true,
        status: 'passed',
        costUsd: 0.002,
        latencyMs: 200,
        deterministicScore: 100,
        judgeScore: 100,
        compositeScore: 100,
      }),
      // Transient 5xx infra error for gemini-4-neon (MUST NOT depress passRate!)
      makeTrial({
        trialId: 't-neon-error',
        caseId: 'case-4',
        modelId: 'gemini-4-neon',
        servedModel: null,
        status: 'error',
        errorCode: 'UPSTREAM_503',
        modelArmorVerdict: 'BLOCKED',
        costUsd: 0.001,
        latencyMs: 99999,
        deterministicScore: 0,
        judgeScore: null,
        compositeScore: 0,
      }),
      // All-error model to verify zero-clean-trials handling
      makeTrial({
        trialId: 't-broken-1',
        caseId: 'case-1',
        modelId: 'broken-model',
        status: 'error',
        errorCode: 'UPSTREAM_500',
        costUsd: 0,
        latencyMs: 5000,
        deterministicScore: null,
        judgeScore: null,
        compositeScore: null,
      }),
    ];

    const rows = computeModelEvalLeaderboard(trials, modelsMeta, casesById);
    assert.equal(rows.length, 2);

    const neon = rows.find((r) => r.modelId === 'gemini-4-neon')!;
    assert.equal(neon.trialsTotal, 4);
    assert.equal(neon.cleanTrialsCount, 2);
    assert.equal(neon.downgradedTrialsCount, 1);
    assert.equal(neon.errorTrialsCount, 1);
    assert.equal(neon.modelArmorBlockedCount, 1);
    // Clean trials only: 1 passed out of 2 -> 0.50 (NOT 2/3 or 2/4!)
    assert.equal(neon.passedCount, 1);
    assert.equal(neon.passRate, 0.5);
    assert.equal(neon.compilePassRate, 0.5);
    // Clean cost = 0.04 + 0.06 = 0.10 over 1 solved -> $0.10/solved task; totalCostUsd = 0.103
    assert.equal(neon.totalCostUsd, 0.103);
    assert.equal(neon.avgCostPerTaskUsd, 0.05);
    assert.equal(neon.costPerSolvedTaskUsd, 0.1);
    assert.equal(neon.costTo90PctConfidenceUsd, 0.2); // 0.05 * 4
    // Latency over clean trials [2000, 4000] only (ignores 200ms downgraded & 99999ms error)
    assert.equal(neon.p50LatencyMs, 3000);
    assert.equal(neon.p95LatencyMs, 3900);
    assert.equal(neon.avgTtftMs, 500);
    // Hallucinations over clean trials only
    assert.equal(neon.hallucinationTrialCount, 1);
    assert.equal(neon.hallucinationRate, 0.5);
    assert.equal(neon.hallucinationsByCategory.invented_api, 1);
    assert.equal(neon.hallucinationsByCategory.fabricated_package, 0);
    // Baseline savings: baseline = 0.10, trial = 0.10 -> 0%
    assert.equal(neon.baselineCostSavingsPct, 0);

    const broken = rows.find((r) => r.modelId === 'broken-model')!;
    assert.equal(broken.cleanTrialsCount, 0);
    assert.equal(broken.errorTrialsCount, 1);
    assert.equal(broken.passRate, 0);
    assert.equal(broken.costPerSolvedTaskUsd, null);
    assert.equal(broken.costTo90PctConfidenceUsd, null);
    assert.equal(broken.avgTtftMs, null);
    assert.equal(broken.avgJudgeScore, null);
  });

  it('builds a 2-tier routing executive verdict with savings and caveats', () => {
    const trials: EvalTrial[] = [
      // Gemini 4 Hydrogen: 5/6 passed (83.3%), $0.01/task -> $0.012/solved, 0% hallucination, fast
      ...Array.from({ length: 5 }, (_, i) =>
        makeTrial({
          trialId: `h-pass-${i}`,
          caseId: `case-${i}`,
          modelId: 'gemini-4-hydrogen',
          status: 'passed',
          costUsd: 0.01,
          latencyMs: 900 + i * 50,
          deterministicScore: 90,
          judgeScore: 86,
          compositeScore: 88.4,
        }),
      ),
      makeTrial({
        trialId: 'h-fail-5',
        caseId: 'case-5',
        modelId: 'gemini-4-hydrogen',
        status: 'failed',
        costUsd: 0.01,
        latencyMs: 1200,
        deterministicScore: 55,
        judgeScore: 60,
        compositeScore: 57,
      }),
      // Gemini 4 Neon: 6/6 passed (100%), $0.06/task -> $0.06/solved, 0% hallucination, higher composite
      ...Array.from({ length: 6 }, (_, i) =>
        makeTrial({
          trialId: `n-pass-${i}`,
          caseId: `case-${i}`,
          modelId: 'gemini-4-neon',
          servedModel: 'gemini-4-neon',
          status: 'passed',
          costUsd: 0.06,
          latencyMs: 2400 + i * 100,
          deterministicScore: 98,
          judgeScore: 96,
          compositeScore: 97.2,
        }),
      ),
    ];

    const leaderboard = computeModelEvalLeaderboard(trials, modelsMeta);
    const verdict = buildDeterministicEvalVerdict(leaderboard);

    assert.equal(verdict.generatedBy, 'deterministic');
    assert.equal(verdict.bestValueModelId, 'gemini-4-hydrogen');
    assert.equal(verdict.fastestPassingModelId, 'gemini-4-hydrogen');
    assert.equal(verdict.recommendedEscalationModelId, 'gemini-4-neon');
    // 0.8333 >= 1.0 * 0.85 is false (0.8333 >= 0.7 is true!) -> Hydrogen qualifies as recommended default!
    assert.equal(verdict.recommendedDefaultModelId, 'gemini-4-hydrogen');
    // Escalation $0.06/solved vs Default $0.012/solved => 80% savings
    assert.equal(verdict.estimatedSavingsPct, 80);
    assert.ok(/Gemini 4 Hydrogen/.test(verdict.summary));
    assert.ok(/Gemini 4 Neon/.test(verdict.summary));
    assert.ok(/80% cheaper/.test(verdict.summary));
    // Concise 1-sentence human summary (<= 22 words) and short caveats (<= 14 words each)
    assert.ok(verdict.summary.trim().split(/\s+/).length <= 22, `summary too long: ${verdict.summary}`);
    for (const c of verdict.caveats) {
      assert.ok(c.trim().split(/\s+/).length <= 14, `caveat too long: ${c}`);
    }
  });

  it('writes a single crisp sentence and short caveats for single-tier winners and small samples', () => {
    const trials: EvalTrial[] = [
      makeTrial({
        trialId: 'h-1',
        caseId: 'case-1',
        modelId: 'gemini-4-hydrogen',
        status: 'passed',
        costUsd: 0.05,
        deterministicScore: 100,
        judgeScore: null,
        compositeScore: 100,
      }),
      makeTrial({
        trialId: 'h-2',
        caseId: 'case-2',
        modelId: 'gemini-4-hydrogen',
        status: 'passed',
        costUsd: 0.056,
        deterministicScore: 100,
        judgeScore: null,
        compositeScore: 100,
      }),
    ];

    const leaderboard = computeModelEvalLeaderboard(trials, modelsMeta);
    const verdict = buildDeterministicEvalVerdict(leaderboard);

    assert.equal(verdict.recommendedDefaultModelId, 'gemini-4-hydrogen');
    assert.equal(verdict.recommendedEscalationModelId, 'gemini-4-hydrogen');
    assert.equal(verdict.bestValueModelId, 'gemini-4-hydrogen');
    assert.ok(/Gemini 4 Hydrogen leads value at \$0\.053 per solved task \(100% pass, 0% hallucinations\)\./.test(verdict.summary));
    assert.ok(verdict.summary.trim().split(/\s+/).length <= 22, `summary too long: ${verdict.summary}`);
    assert.ok(verdict.caveats.some((c) => c.includes('Based on 2 tasks per model')));
    for (const c of verdict.caveats) {
      assert.ok(c.trim().split(/\s+/).length <= 14, `caveat too long: ${c}`);
    }
  });

  it('handles zero clean trials gracefully in deterministic verdict', () => {
    const emptyVerdict = buildDeterministicEvalVerdict([]);
    assert.equal(emptyVerdict.recommendedDefaultModelId, null);
    assert.equal(emptyVerdict.recommendedEscalationModelId, null);
    assert.equal(emptyVerdict.estimatedSavingsPct, null);
    assert.equal(emptyVerdict.generatedBy, 'deterministic');
    assert.ok(emptyVerdict.summary.trim().split(/\s+/).length <= 22);
  });
});

describe('6-role RBAC & OpsSettings evaluation defaults', () => {
  it('enforces exact canViewModelEvaluations and canRunModelEvaluations matrix across all 6 roles', () => {
    const expected: Record<UserRole, { view: boolean; run: boolean }> = {
      org_admin: { view: true, run: true },
      bu_admin: { view: true, run: true },
      team_manager: { view: true, run: true },
      finops_viewer: { view: true, run: false },
      security_auditor: { view: false, run: false },
      developer: { view: false, run: false },
    };

    assert.equal(ROLE_PERMISSIONS_MATRIX.length, 6);
    for (const [role, exp] of Object.entries(expected) as Array<
      [UserRole, { view: boolean; run: boolean }]
    >) {
      const caps = getRoleCapabilities(role);
      assert.equal(caps.canViewModelEvaluations, exp.view, `${role} canViewModelEvaluations`);
      assert.equal(caps.canRunModelEvaluations, exp.run, `${role} canRunModelEvaluations`);
    }

    // Fallback (undefined / null) resolves to developer (both false)
    assert.equal(getRoleCapabilities(undefined).canViewModelEvaluations, false);
    assert.equal(getRoleCapabilities(null).canRunModelEvaluations, false);
  });

  it('exposes evaluation budget defaults on DEFAULT_OPS_SETTINGS', () => {
    assert.equal(DEFAULT_OPS_SETTINGS.evalDefaultMaxBudgetUsd, 10.0);
    assert.equal(DEFAULT_OPS_SETTINGS.evalHardMaxBudgetUsd, 25.0);
  });
});
