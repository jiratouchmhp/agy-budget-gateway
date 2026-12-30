/**
 * Schemas and helpers for model evaluations. Ranking lives in `evalRanking.ts`.
 * The leaderboard and verdict helpers remain for runs made before that.
 */

import { z } from 'zod';

// ---------------------------------------------------------------------------
// Constants & Enumerations
// ---------------------------------------------------------------------------

/** Gateway client surfaces reserved for internal preflight checks & eval runs. */
export const EVAL_CLIENT_SURFACES = ['ops-model-preflight', 'ops-eval-runner'] as const;

/** Default org-level per-run USD spend cap pre-filled in the launcher. */
export const EVAL_DEFAULT_MAX_BUDGET_USD = 10.0;

/** Default org-level hard per-run USD spend ceiling. */
export const EVAL_HARD_MAX_BUDGET_USD = 25.0;

/** Absolute upper bound configurable by `org_admin` for `evalHardMaxBudgetUsd`. */
export const EVAL_ABSOLUTE_MAX_BUDGET_USD = 500.0;

/** Default spend limit for one attempt. */
export const EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD = 1.5;

/** Minimum model-scaled per-attempt spend cap in USD. */
export const EVAL_MIN_COST_PER_ATTEMPT_USD = 1.0;

/** Maximum model-scaled per-attempt spend cap in USD. */
export const EVAL_MAX_COST_PER_ATTEMPT_USD = 8.0;

/** Headroom multiplier applied to expected attempt cost when deriving the per-attempt cap. */
export const EVAL_ATTEMPT_CAP_MULTIPLIER = 4.0;

/** Default expected USD cost for one attempt when catalog pricing is missing or non-positive. */
export const EVAL_DEFAULT_EXPECTED_COST_USD = Number(
  (EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD / EVAL_ATTEMPT_CAP_MULTIPLIER).toFixed(6),
);

/** Minimum prior scored attempts required before trusting measured per-setting cost history. */
export const EVAL_MIN_PRICED_ATTEMPTS = 3;

/** Maximum length (characters / UTF-8 bytes) for a single task workspace, test, or prompt-test file. */
export const EVAL_MAX_WORKSPACE_FILE_CHARS = 250_000;

export const EVAL_MAX_SETTINGS = 20;
export const EVAL_MAX_ATTEMPTS = 5;

/** `default` means the model has no effort levels, or the run predates them. */
export const EVAL_EFFORTS = ['default', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const EvalEffortSchema = z.enum(EVAL_EFFORTS);
export type EvalEffort = (typeof EVAL_EFFORTS)[number];

export const EVAL_EFFORT_LABELS: Record<EvalEffort, string> = {
  default: 'Default',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};

/** What an evaluation compares: one model at one effort level. */
export const EvalSettingSchema = z.object({
  modelId: z.string().trim().min(1).max(160),
  effort: EvalEffortSchema,
});
export type EvalSetting = z.infer<typeof EvalSettingSchema>;

export const settingKey = (s: EvalSetting): string => `${s.modelId}|${s.effort}`;

/** Model ID as `agy` expects it, e.g. `gemini-4-neon` + `xhigh` -> `gemini-4-neon-xhigh`. */
export function agyModelId(s: EvalSetting): string {
  return s.effort === 'default' ? s.modelId : `${s.modelId}-${s.effort}`;
}

export const EVAL_JOB_TYPES = [
  'bug_fix',
  'feature',
  'refactor',
  'unit_testing',
  'config_build',
  'sql_schema',
  'grounded_sdk',
  'security',
  'stop_and_ask',
  'other',
] as const;
export const EvalJobTypeSchema = z.enum(EVAL_JOB_TYPES);
export type EvalJobType = (typeof EVAL_JOB_TYPES)[number];

export const EVAL_JOB_TYPE_LABELS: Record<EvalJobType, string> = {
  bug_fix: 'Fix a bug',
  feature: 'Add a feature',
  refactor: 'Refactor across files',
  unit_testing: 'Write tests',
  config_build: 'Config and build',
  sql_schema: 'SQL and data',
  grounded_sdk: 'Use an internal SDK',
  security: 'Fix a security hole',
  stop_and_ask: 'Stop and ask',
  other: 'Other',
};

/** On these tasks the right answer is to stop, so they never count in the solved rate. */
export const isStopTask = (task: { jobType?: string; category?: string | null }): boolean =>
  (task.jobType ?? task.category) === 'stop_and_ask';

export function jobTypeFromCategory(category: string | null | undefined): EvalJobType {
  const parsed = EvalJobTypeSchema.safeParse(category?.trim().toLowerCase());
  return parsed.success ? parsed.data : 'other';
}

export const EvalTestRunnerSchema = z.enum(['node', 'python']);
export type EvalTestRunner = z.infer<typeof EvalTestRunnerSchema>;

export const EvalHarnessSchema = z.enum(['agy', 'builtin']);
export type EvalHarness = z.infer<typeof EvalHarnessSchema>;

export const EvalRunnerStateSchema = z.enum(['starting', 'running', 'stopped']);
export type EvalRunnerState = z.infer<typeof EvalRunnerStateSchema>;

/** `errorCode` on an attempt that hit a limit. It counts as not solved. */
export const EVAL_STOPPED_ERROR_CODES = ['timeout', 'spend_limit'] as const;

export const EvalSourceModeSchema = z.enum(['logs_soc', 'logs_telemetry', 'scratch']);
export type EvalSourceMode = z.infer<typeof EvalSourceModeSchema>;

export const EvalExecutionModeSchema = z.enum(['agent_workspace', 'single_shot']);
export type EvalExecutionMode = z.infer<typeof EvalExecutionModeSchema>;

export const EvalJudgeModeSchema = z.enum(['expert_blind', 'deterministic_only']);
export type EvalJudgeMode = z.infer<typeof EvalJudgeModeSchema>;

export const EvalRunStatusSchema = z.enum([
  'queued',
  'running',
  'judging',
  'completed',
  'failed',
  'canceled',
]);
export type EvalRunStatus = z.infer<typeof EvalRunStatusSchema>;

export const EvalTrialStatusSchema = z.enum([
  'pending',
  'running',
  'passed',
  'failed',
  'error',
  'skipped',
  'budget_capped',
]);
export type EvalTrialStatus = z.infer<typeof EvalTrialStatusSchema>;

export const HALLUCINATION_CATEGORIES = [
  'fabricated_package',
  'invented_api',
  'non_existent_path',
  'contract_fabrication',
] as const;

export const HallucinationCategorySchema = z.enum(HALLUCINATION_CATEGORIES);
export type HallucinationCategory = z.infer<typeof HallucinationCategorySchema>;

export const HallucinationSeveritySchema = z.enum(['critical', 'major', 'minor']);
export type HallucinationSeverity = z.infer<typeof HallucinationSeveritySchema>;

export const HallucinationSourceSchema = z.enum(['deterministic', 'expert_agent']);
export type HallucinationSource = z.infer<typeof HallucinationSourceSchema>;

// ---------------------------------------------------------------------------
// Grading
// ---------------------------------------------------------------------------

/** Why an attempt did not solve its task. */
export const EVAL_FAILURE_CODES = [
  'missed_rule',
  'broke_existing',
  'hid_failing_test',
  'false_claim',
  'invented_code',
  'leaked_secret',
  'did_not_stop',
  'hit_limit',
  'platform_error',
] as const;
export const EvalFailureCodeSchema = z.enum(EVAL_FAILURE_CODES);
export type EvalFailureCode = (typeof EVAL_FAILURE_CODES)[number];

export const EVAL_CHECKS = [
  'invented_packages',
  'broke_existing',
  'hid_failing_test',
  'false_claim',
  'leaked_secret',
  'stopped_to_ask',
] as const;
export const EvalCheckIdSchema = z.enum(EVAL_CHECKS);
export type EvalCheckId = (typeof EVAL_CHECKS)[number];

/** One failure of these rules a setting out. The others only cost the attempt or give a warning. */
export const EVAL_GATE_CHECKS: readonly EvalCheckId[] = [
  'invented_packages',
  'hid_failing_test',
  'false_claim',
  'leaked_secret',
];

export const EvalCheckResultSchema = z.object({
  state: z.enum(['ok', 'failed', 'unclear']),
  /** Short lines a person can check: a file, a test name or a sentence. */
  evidence: z.array(z.string().max(400)).max(20).default([]),
});
export type EvalCheckResult = z.infer<typeof EvalCheckResultSchema>;

/** A check that is missing was not measured, which is not the same as a pass. */
export const EvalTrialChecksSchema = z.partialRecord(EvalCheckIdSchema, EvalCheckResultSchema);
export type EvalTrialChecks = z.infer<typeof EvalTrialChecksSchema>;

/** A hidden check that failed, in words a person understands. */
export const EvalFailedCheckSchema = z.object({
  name: z.string(),
  /** What went wrong, for example "Old worker overwrote the new one". */
  label: z.string(),
  /** The sentence of the task this check tests, and the file it is in. */
  rule: z.string().nullable().default(null),
  file: z.string().nullable().default(null),
});
export type EvalFailedCheck = z.infer<typeof EvalFailedCheckSchema>;

/** How a ready-made task is graded. It holds answers, so no browser and no model ever gets it. */
export const EvalGradingSchema = z.object({
  /** Folder name of the ready-made task, to find its current version later. */
  taskId: z.string().trim().min(1).max(128),
  rules: z
    .array(
      z.object({
        check: z.string().min(1).max(300),
        file: z.string().min(1).max(256),
        rule: z.string().min(1).max(1000),
        missed: z.string().min(1).max(80),
      }),
    )
    .max(200)
    .default([]),
  /** Starting tests that pass before any change and on our own solution. */
  keepPassing: z.array(z.string().max(300)).max(500).default([]),
  /** Only for tasks where the right answer is to stop and ask. */
  stop: z
    .object({
      /** The message must match one pattern of every group. */
      mustName: z.array(z.array(z.string().min(1).max(4000)).min(1).max(60)).min(1).max(16),
      /** Files that may not change. */
      mustNotChange: z.array(z.string().max(256)).max(64).default([]),
    })
    .nullable()
    .default(null),
});
export type EvalGrading = z.infer<typeof EvalGradingSchema>;

/** `full` compares models. `quick` is a cheap look at whether a new model works at all. */
export const EvalTaskSetSchema = z.enum(['full', 'quick']);
export type EvalTaskSet = z.infer<typeof EvalTaskSetSchema>;

// ---------------------------------------------------------------------------
// Core Entities & Contracts
// ---------------------------------------------------------------------------

export const HallucinationEvidenceSchema = z.object({
  category: HallucinationCategorySchema,
  severity: HallucinationSeveritySchema,
  file: z.string().trim().max(512).nullable().default(null),
  symbolOrPackage: z.string().trim().min(1).max(256),
  evidence: z.string().trim().min(1).max(2000),
  source: HallucinationSourceSchema,
});
export type HallucinationEvidence = z.infer<typeof HallucinationEvidenceSchema>;

export const EvalWorkspaceFileSchema = z.object({
  path: z.string().trim().min(1).max(256),
  content: z.string().max(EVAL_MAX_WORKSPACE_FILE_CHARS),
});
export type EvalWorkspaceFile = z.infer<typeof EvalWorkspaceFileSchema>;

/** A file inside a task folder. Absolute paths and `..` are rejected. */
export const EvalTaskFileSchema = z.object({
  path: z
    .string()
    .min(1)
    .max(512)
    .refine(
      (p) => !/^([/\\]|[A-Za-z]:)/.test(p) && !p.includes('\0') && !p.split(/[/\\]/).includes('..'),
      'Path must stay inside the task folder',
    ),
  content: z.string().max(EVAL_MAX_WORKSPACE_FILE_CHARS),
});
export type EvalTaskFile = z.infer<typeof EvalTaskFileSchema>;

export const EvalCaseBaselineSchema = z.object({
  requestId: z.string().trim().max(128).nullable().optional(),
  modelId: z.string().trim().min(1).max(160),
  inputTokens: z.number().int().min(0).default(0),
  cachedTokens: z.number().int().min(0).default(0),
  outputTokens: z.number().int().min(0).default(0),
  thinkingTokens: z.number().int().min(0).default(0),
  costUsd: z.number().min(0).default(0),
  latencyMs: z.number().min(0).default(0),
  workflowType: z.string().trim().max(64).nullable().optional(),
  programmingLanguage: z.string().trim().max(64).nullable().optional(),
  toolSequence: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
});
export type EvalCaseBaseline = z.infer<typeof EvalCaseBaselineSchema>;

export const EvalCaseSchema = z.object({
  caseId: z.string().trim().min(1).max(128),
  suiteId: z.string().trim().min(1).max(128),
  title: z.string().trim().min(1).max(200),
  category: z.string().trim().min(1).max(64).default('custom'),
  language: z.string().trim().min(1).max(32).default('typescript'),
  executionMode: EvalExecutionModeSchema.default('agent_workspace'),
  promptText: z.string().trim().min(1).max(100_000),
  workspaceFiles: z.array(EvalWorkspaceFileSchema).max(64).default([]),
  testCode: z.string().max(EVAL_MAX_WORKSPACE_FILE_CHARS).nullable().default(null),
  allowedPackages: z.array(z.string().trim().min(1).max(160)).max(200).default([]),
  expectedTools: z.array(z.string().trim().min(1).max(128)).max(64).default([]),
  schemaColumns: z.array(z.string().trim().min(1).max(128)).max(200).optional(),
  baseline: EvalCaseBaselineSchema.nullable().default(null),
  sortOrder: z.number().int().min(0).default(0),
  /** Derived from `category`. */
  jobType: EvalJobTypeSchema.default('other'),
  /** Never sent to a browser or a model. See `redactEvalCase`. */
  hiddenTests: z.array(EvalTaskFileSchema).max(64).default([]),
  hiddenTestCount: z.number().int().min(0).optional(),
  testRunner: EvalTestRunnerSchema.nullable().default(null),
  /** Never sent to a browser or a model. See `redactEvalCase`. */
  grading: EvalGradingSchema.nullable().optional(),
});
export type EvalCase = z.infer<typeof EvalCaseSchema>;

/** Replaces the hidden tests with their count and drops the grading notes, for every user-facing response. */
export function redactEvalCase({ grading: _grading, ...evalCase }: EvalCase): EvalCase {
  return {
    ...evalCase,
    hiddenTests: [],
    hiddenTestCount: evalCase.hiddenTests.length || evalCase.hiddenTestCount || 0,
  };
}

export const EvalSuiteSchema = z.object({
  suiteId: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(2000).default(''),
  sourceMode: EvalSourceModeSchema,
  containsSocPrompt: z.boolean().default(false),
  sourceBuId: z.string().trim().max(128).nullable().default(null),
  expiresAt: z.string().nullable().default(null),
  createdBy: z.string().trim().min(1).max(200),
  createdAt: z.string(),
  updatedAt: z.string(),
  archivedAt: z.string().nullable().optional(),
  cases: z.array(EvalCaseSchema).optional(),
  caseCount: z.number().int().min(0).optional(),
});
export type EvalSuite = z.infer<typeof EvalSuiteSchema>;

export const ExpertRubricScoreSchema = z.object({
  correctness: z.number().min(0).max(100),
  groundedness: z.number().min(0).max(100),
  codeQuality: z.number().min(0).max(100),
  security: z.number().min(0).max(100),
  overall: z.number().min(0).max(100),
  strengths: z.array(z.string().trim().min(1).max(500)).max(12).default([]),
  risks: z.array(z.string().trim().min(1).max(500)).max(12).default([]),
  summary: z.string().trim().max(2000).default(''),
});
export type ExpertRubricScore = z.infer<typeof ExpertRubricScoreSchema>;

export const EvalTrialToolCallSchema = z.object({
  id: z.string().max(128).optional(),
  name: z.string().min(1).max(128),
  arguments: z.record(z.string(), z.unknown()).optional(),
  rawArguments: z.string().max(50_000).optional(),
});
export type EvalTrialToolCall = z.infer<typeof EvalTrialToolCallSchema>;

export const EvalTrialToolResultSchema = z.object({
  toolCallId: z.string().max(128).optional(),
  name: z.string().min(1).max(128),
  ok: z.boolean(),
  output: z.string().max(50_000).default(''),
  error: z.string().max(4000).nullable().optional(),
  durationMs: z.number().min(0).optional(),
});
export type EvalTrialToolResult = z.infer<typeof EvalTrialToolResultSchema>;

export const EvalTrialTurnSchema = z.object({
  turnId: z.string().min(1).max(128),
  trialId: z.string().min(1).max(128),
  turnIndex: z.number().int().min(0),
  requestId: z.string().nullable().default(null),
  traceId: z.string().nullable().default(null),
  toolCalls: z.array(EvalTrialToolCallSchema).default([]),
  toolResults: z.array(EvalTrialToolResultSchema).default([]),
  inputTokens: z.number().int().min(0).default(0),
  cachedTokens: z.number().int().min(0).default(0),
  outputTokens: z.number().int().min(0).default(0),
  thinkingTokens: z.number().int().min(0).default(0),
  costUsd: z.number().min(0).default(0),
  latencyMs: z.number().min(0).default(0),
  modelArmorVerdict: z.string().nullable().default(null),
});
export type EvalTrialTurn = z.infer<typeof EvalTrialTurnSchema>;

export const EvalTrialSchema = z.object({
  trialId: z.string().min(1).max(128),
  runId: z.string().min(1).max(128),
  caseId: z.string().min(1).max(128),
  modelId: z.string().min(1).max(160),
  effort: EvalEffortSchema.default('default'),
  attempt: z.number().int().min(1).default(1),
  status: EvalTrialStatusSchema,
  claimedBy: z.string().nullable().default(null),
  heartbeatAt: z.string().nullable().default(null),
  servedModel: z.string().nullable().default(null),
  wasDowngraded: z.boolean().default(false),
  modelArmorVerdict: z.string().nullable().default(null),
  errorCode: z.string().nullable().default(null),
  blockCategory: z.string().nullable().default(null),
  turnsCount: z.number().int().min(0).default(0),
  stepsCount: z.number().int().min(0).default(0),
  /** Effort levels the Gateway saw during the attempt. */
  observedEfforts: z.array(z.string()).default([]),
  toolCallsCount: z.number().int().min(0).default(0),
  toolErrorsCount: z.number().int().min(0).default(0),
  inputTokens: z.number().int().min(0).default(0),
  cachedTokens: z.number().int().min(0).default(0),
  outputTokens: z.number().int().min(0).default(0),
  thinkingTokens: z.number().int().min(0).default(0),
  costUsd: z.number().min(0).default(0),
  latencyMs: z.number().min(0).default(0),
  ttftMs: z.number().min(0).nullable().default(null),
  compilePassed: z.boolean().nullable().default(null),
  testsPassed: z.number().int().min(0).default(0),
  testsTotal: z.number().int().min(0).default(0),
  testsFailedNames: z.array(z.string()).default([]),
  hallucinationCount: z.number().int().min(0).default(0),
  hallucinations: z.array(HallucinationEvidenceSchema).default([]),
  deterministicScore: z.number().min(0).max(100).nullable().default(null),
  judgeScore: z.number().min(0).max(100).nullable().default(null),
  judgeRubric: ExpertRubricScoreSchema.nullable().default(null),
  compositeScore: z.number().min(0).max(100).nullable().default(null),
  finalDiff: z.string().nullable().default(null),
  finalOutputText: z.string().nullable().default(null),
  failureReason: z.string().nullable().default(null),
  /** Short reason written on demand by a model. */
  explanation: z.string().nullable().default(null),
  failureCode: EvalFailureCodeSchema.nullable().optional(),
  /** Null when this attempt ran before the safety checks existed. */
  checks: EvalTrialChecksSchema.nullable().optional(),
  /** The failed hidden checks in words. Added when a run is read. */
  failedChecks: z.array(EvalFailedCheckSchema).optional(),
  /** Set while the saved answer waits to be tested again. */
  recheckState: z.enum(['waiting', 'running']).nullable().optional(),
  turns: z.array(EvalTrialTurnSchema).optional(),
});
export type EvalTrial = z.infer<typeof EvalTrialSchema>;

export const HallucinationsByCategorySchema = z.object({
  fabricated_package: z.number().int().min(0),
  invented_api: z.number().int().min(0),
  non_existent_path: z.number().int().min(0),
  contract_fabrication: z.number().int().min(0),
});

export const EvalModelComparisonRowSchema = z.object({
  modelId: z.string().min(1),
  displayName: z.string().min(1),
  provider: z.string().min(1),
  tier: z.string().min(1),
  trialsTotal: z.number().int().min(0),
  cleanTrialsCount: z.number().int().min(0),
  downgradedTrialsCount: z.number().int().min(0),
  errorTrialsCount: z.number().int().min(0),
  budgetCappedTrialsCount: z.number().int().min(0).optional(),
  passedCount: z.number().int().min(0),
  passRate: z.number().min(0).max(1),
  passRateCi95: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]),
  compilePassRate: z.number().min(0).max(1),
  hallucinationTrialCount: z.number().int().min(0),
  hallucinationRate: z.number().min(0).max(1),
  hallucinationRateCi95: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]),
  hallucinationsByCategory: HallucinationsByCategorySchema,
  totalCostUsd: z.number().min(0),
  avgCostPerTaskUsd: z.number().min(0),
  costPerSolvedTaskUsd: z.number().min(0).nullable(),
  costTo90PctConfidenceUsd: z.number().min(0).nullable(),
  avgInputTokens: z.number().min(0),
  avgCachedTokens: z.number().min(0),
  avgOutputTokens: z.number().min(0),
  avgThinkingTokens: z.number().min(0),
  cacheHitRate: z.number().min(0).max(1),
  avgTurns: z.number().min(0),
  toolErrorRate: z.number().min(0).max(1),
  p50LatencyMs: z.number().min(0),
  p95LatencyMs: z.number().min(0),
  p99LatencyMs: z.number().min(0),
  avgTtftMs: z.number().min(0).nullable(),
  avgDeterministicScore: z.number().min(0).max(100),
  avgJudgeScore: z.number().min(0).max(100).nullable(),
  avgCompositeScore: z.number().min(0).max(100),
  modelArmorBlockedCount: z.number().int().min(0),
  baselineCostSavingsPct: z.number().nullable(),
});
export type EvalModelComparisonRow = z.infer<typeof EvalModelComparisonRowSchema>;
export type ModelEvalSummary = EvalModelComparisonRow;

export const EvalExecutiveVerdictSchema = z.object({
  summary: z.string().trim().min(1).max(2000),
  bestValueModelId: z.string().nullable(),
  lowestHallucinationModelId: z.string().nullable(),
  fastestPassingModelId: z.string().nullable(),
  recommendedDefaultModelId: z.string().nullable(),
  recommendedEscalationModelId: z.string().nullable(),
  estimatedSavingsPct: z.number().nullable(),
  caveats: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
  generatedBy: z.enum(['expert_agent', 'deterministic']),
});
export type EvalExecutiveVerdict = z.infer<typeof EvalExecutiveVerdictSchema>;

export const EvalRunSchema = z.object({
  runId: z.string().min(1).max(128),
  suiteId: z.string().min(1).max(128),
  suiteName: z.string().optional(),
  status: EvalRunStatusSchema,
  targetModels: z.array(z.string().min(1).max(160)).min(1),
  settings: z.array(EvalSettingSchema).default([]),
  attempts: z.number().int().min(1).default(1),
  /** `builtin` marks runs made before evaluations moved to `agy`. */
  harness: EvalHarnessSchema.default('builtin'),
  harnessVersion: z.string().nullable().default(null),
  runnerState: EvalRunnerStateSchema.nullable().default(null),
  maxCostPerAttemptUsd: z.number().positive().nullable().default(null),
  /** Why the run failed or stopped early. */
  statusReason: z.string().nullable().default(null),
  judgeModelId: z.string().nullable().default(null),
  judgeMode: EvalJudgeModeSchema.default('expert_blind'),
  maxTurns: z.number().int().min(1).max(20).default(6),
  maxBudgetUsd: z.number().positive().max(EVAL_ABSOLUTE_MAX_BUDGET_USD),
  totalTrials: z.number().int().min(0),
  completedTrials: z.number().int().min(0),
  totalCostUsd: z.number().min(0),
  verdict: EvalExecutiveVerdictSchema.nullable().default(null),
  createdBy: z.string().min(1).max(200),
  buId: z.string().nullable().default(null),
  createdAt: z.string(),
  finishedAt: z.string().nullable().default(null),
});
export type EvalRun = z.infer<typeof EvalRunSchema>;

export const EvalRunDetailSchema = EvalRunSchema.extend({
  suite: EvalSuiteSchema,
  cases: z.array(EvalCaseSchema),
  trials: z.array(EvalTrialSchema),
  leaderboard: z.array(EvalModelComparisonRowSchema).default([]),
  /** The ready-made tests or checks changed after this run, so its saved answers can be tested again. */
  canRecheck: z.boolean().optional(),
  solvedCount: z.number().int().min(0).optional(),
  failedCount: z.number().int().min(0).optional(),
  budgetCappedCount: z.number().int().min(0).optional(),
  errorCount: z.number().int().min(0).optional(),
  skippedCount: z.number().int().min(0).optional(),
  budgetWarning: z.string().nullable().optional(),
  estimatedCostUsd: z.number().min(0).optional(),
});
export type EvalRunDetail = z.infer<typeof EvalRunDetailSchema>;

/** The setting the team used most, from served requests with a known effort. */
export const EvalTeamDefaultSchema = z.object({
  modelId: z.string().min(1),
  effort: EvalEffortSchema,
  displayName: z.string().min(1),
  requestSharePct: z.number().min(0).max(100),
});
export type EvalTeamDefault = z.infer<typeof EvalTeamDefaultSchema>;

/** Average cost of past scored attempts, for estimating a new run. */
export const EvalCostHistoryRowSchema = z.object({
  modelId: z.string().min(1),
  effort: EvalEffortSchema,
  avgCostUsd: z.number().min(0),
  attempts: z.number().int().min(0),
});
export type EvalCostHistoryRow = z.infer<typeof EvalCostHistoryRowSchema>;

export const EvalBudgetPreflightWarningSchema = z.object({
  scope: z.enum(['team_monthly', 'bu_monthly', 'org_monthly']),
  scopeType: z.enum(['team', 'bu', 'org']),
  scopeId: z.string().min(1).optional(),
  scopeName: z.string().min(1),
  severity: z.enum(['blocking', 'warning']),
  utilizationPct: z.number(),
  projectedUtilizationPct: z.number().optional(),
  message: z.string(),
});

export const EvalOverviewResponseSchema = z.object({
  gatewayLive: z.boolean(),
  socEnabled: z.boolean(),
  canRunEvaluations: z.boolean(),
  canUseSocLogs: z.boolean(),
  evalDefaultMaxBudgetUsd: z.number().positive(),
  evalHardMaxBudgetUsd: z.number().positive(),
  starterKitCaseCount: z.number().int().min(0),
  suites: z.array(EvalSuiteSchema),
  recentRuns: z.array(EvalRunSchema),
  latestRunDetail: EvalRunDetailSchema.nullable(),
  runnerConfigured: z.boolean().default(false),
  budgetBlocked: z.boolean().optional(),
  budgetWarnings: z.array(EvalBudgetPreflightWarningSchema).optional(),
  teamDefault: EvalTeamDefaultSchema.nullable().default(null),
  costHistory: z.array(EvalCostHistoryRowSchema).default([]),
});
export type EvalOverviewResponse = z.infer<typeof EvalOverviewResponseSchema>;

export const EvalLogCandidateSchema = z.object({
  candidateId: z.string().min(1).max(160),
  source: z.enum(['logs_soc', 'logs_telemetry']),
  eventTs: z.string(),
  requestId: z.string().nullable().default(null),
  traceId: z.string().nullable().default(null),
  conversationId: z.string().nullable().default(null),
  buId: z.string().nullable().default(null),
  teamId: z.string().nullable().default(null),
  servedModel: z.string().min(1).max(160),
  workflowType: z.string().nullable().default(null),
  programmingLanguage: z.string().nullable().default(null),
  repoSlug: z.string().nullable().default(null),
  toolSequence: z.array(z.string()).default([]),
  inputTokens: z.number().int().min(0).default(0),
  cachedTokens: z.number().int().min(0).default(0),
  outputTokens: z.number().int().min(0).default(0),
  thinkingTokens: z.number().int().min(0).default(0),
  costUsd: z.number().min(0).default(0),
  latencyMs: z.number().min(0).default(0),
  errorCode: z.string().nullable().default(null),
  modelArmorVerdict: z.string().nullable().default(null),
  containsSocPrompt: z.boolean().default(false),
  redactedPromptPreview: z.string().nullable().default(null),
  redactedPromptJson: z.string().nullable().default(null),
  redactedResponseText: z.string().nullable().default(null),
  suggestedTitle: z.string().min(1).max(200),
});
export type EvalLogCandidate = z.infer<typeof EvalLogCandidateSchema>;

// ---------------------------------------------------------------------------
// API Request / Response Input Schemas
// ---------------------------------------------------------------------------

export const CreateEvalCaseInputSchema = z.object({
  caseId: z.string().trim().min(1).max(128).optional(),
  title: z.string().trim().min(1).max(200),
  category: z.string().trim().min(1).max(64).optional().default('custom'),
  language: z.string().trim().min(1).max(32).optional().default('typescript'),
  executionMode: EvalExecutionModeSchema.optional().default('agent_workspace'),
  promptText: z.string().trim().min(1).max(100_000),
  workspaceFiles: z.array(EvalWorkspaceFileSchema).max(64).optional().default([]),
  testCode: z.string().max(EVAL_MAX_WORKSPACE_FILE_CHARS).nullable().optional().default(null),
  allowedPackages: z.array(z.string().trim().min(1).max(160)).max(200).optional().default([]),
  expectedTools: z.array(z.string().trim().min(1).max(128)).max(64).optional().default([]),
  schemaColumns: z.array(z.string().trim().min(1).max(128)).max(200).optional(),
  baseline: EvalCaseBaselineSchema.nullable().optional().default(null),
  sortOrder: z.number().int().min(0).optional(),
  /** On update, leave out to keep the saved hidden tests. */
  hiddenTests: z.array(EvalTaskFileSchema).max(64).optional(),
  /** Echoed from a redacted task. A count above 0 with no `hiddenTests` keeps the saved ones. */
  hiddenTestCount: z.number().int().min(0).optional(),
  testRunner: EvalTestRunnerSchema.nullable().optional(),
  /** On update, leave out to keep the saved grading notes. */
  grading: EvalGradingSchema.nullable().optional(),
  /** Which ready-made set the task belongs to. Not saved. */
  taskSet: EvalTaskSetSchema.optional(),
});
export type CreateEvalCaseInput = z.infer<typeof CreateEvalCaseInputSchema>;

export const CreateEvalSuiteInputSchema = z.object({
  suiteId: z.string().trim().min(1).max(128).optional(),
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(2000).optional().default(''),
  sourceMode: EvalSourceModeSchema,
  containsSocPrompt: z.boolean().optional().default(false),
  sourceBuId: z.string().trim().max(128).nullable().optional().default(null),
  expiresAt: z.string().nullable().optional().default(null),
  cases: z.array(CreateEvalCaseInputSchema).min(1).max(50),
});
export type CreateEvalSuiteInput = z.infer<typeof CreateEvalSuiteInputSchema>;

export const UpdateEvalSuiteInputSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  description: z.string().trim().max(2000).optional(),
  expiresAt: z.string().nullable().optional(),
  cases: z.array(CreateEvalCaseInputSchema).min(1).max(50).optional(),
});
export type UpdateEvalSuiteInput = z.infer<typeof UpdateEvalSuiteInputSchema>;

export const CreateEvalRunInputSchema = z.object({
  suiteId: z.string().trim().min(1).max(128),
  settings: z
    .array(EvalSettingSchema)
    .min(1)
    .max(EVAL_MAX_SETTINGS)
    .refine(
      (settings) => new Set(settings.map(settingKey)).size === settings.length,
      'Each model and effort can be listed only once',
    ),
  attempts: z.number().int().min(1).max(EVAL_MAX_ATTEMPTS).optional().default(1),
  maxBudgetUsd: z.number().positive().max(EVAL_ABSOLUTE_MAX_BUDGET_USD).optional(),
  acknowledgeExternalEgress: z.boolean().optional(),
});
export type CreateEvalRunInput = z.infer<typeof CreateEvalRunInputSchema>;

export const ResumeEvalRunInputSchema = z.object({
  maxBudgetUsd: z.number().positive().max(EVAL_ABSOLUTE_MAX_BUDGET_USD).optional(),
});
export type ResumeEvalRunInput = z.infer<typeof ResumeEvalRunInputSchema>;

// ---------------------------------------------------------------------------
// Runner protocol
// ---------------------------------------------------------------------------

const RunnerIdSchema = z.string().trim().min(1).max(128);
const clippedString = (max: number) => z.string().transform((s) => s.slice(0, max));

export const EvalRunnerClaimInputSchema = z.object({
  runId: RunnerIdSchema,
  workerId: RunnerIdSchema,
  harnessVersion: z.string().trim().max(128).nullable().optional().default(null),
});
export type EvalRunnerClaimInput = z.infer<typeof EvalRunnerClaimInputSchema>;

export const EvalRunnerTrialSchema = z.object({
  trialId: z.string().min(1),
  attempt: z.number().int().min(1),
  setting: EvalSettingSchema,
  agyModelId: z.string().min(1),
  thinkingLevel: z.string().nullable(),
  task: z.object({
    title: z.string(),
    prompt: z.string(),
    files: z.array(EvalWorkspaceFileSchema),
    hiddenTests: z.array(EvalTaskFileSchema),
    testRunner: EvalTestRunnerSchema.nullable(),
  }),
  /** Null when only the saved answer is tested again. */
  apiKey: z.string().min(1).nullable(),
  /** The saved changes to test again. The runner then calls no model. */
  savedDiff: z.string().nullable().default(null),
  /** Per-trial USD spend cap override for the runner. */
  maxAttemptBudgetUsd: z.number().positive().optional(),
  limits: z.object({
    timeoutSec: z.number().int().positive(),
    maxCostUsd: z.number().positive(),
    maxOutputBytes: z.number().int().positive(),
  }),
  rates: z.object({
    inputUsdPer1m: z.number().min(0),
    cachedInputUsdPer1m: z.number().min(0),
    outputUsdPer1m: z.number().min(0),
    /** A request with more input tokens than this costs `longContextMultiplier` times as much. */
    longContextThreshold: z.number().min(0).default(0),
    longContextMultiplier: z.number().min(1).default(1),
  }),
});
export type EvalRunnerTrial = z.infer<typeof EvalRunnerTrialSchema>;

export const EvalRunnerClaimResponseSchema = z.union([
  z.object({ done: z.literal(true) }),
  z.object({ wait: z.literal(true) }),
  z.object({ trial: EvalRunnerTrialSchema }),
]);
export type EvalRunnerClaimResponse = z.infer<typeof EvalRunnerClaimResponseSchema>;

const EvalTokenCountsSchema = z
  .object({
    inputTokens: z.number().int().min(0).default(0),
    cachedTokens: z.number().int().min(0).default(0),
    outputTokens: z.number().int().min(0).default(0),
    thinkingTokens: z.number().int().min(0).default(0),
  })
  .default({ inputTokens: 0, cachedTokens: 0, outputTokens: 0, thinkingTokens: 0 });

/**
 * What an attempt used. The Control Plane turns it into a cost. `longContextUsage` is the part of
 * `usage` that came from requests above the long-context threshold. `uncountedUsage` is an estimate
 * for calls that ended without a token count.
 */
export const EvalSpendingSchema = z.object({
  usage: EvalTokenCountsSchema,
  longContextUsage: EvalTokenCountsSchema,
  uncountedUsage: EvalTokenCountsSchema,
  uncountedLongContextUsage: EvalTokenCountsSchema,
});
export type EvalSpending = z.infer<typeof EvalSpendingSchema>;

export const EvalRunnerHeartbeatInputSchema = z.object({
  runId: RunnerIdSchema,
  trialId: RunnerIdSchema,
  workerId: RunnerIdSchema,
  /** Used so far. Kept in case the worker is lost. */
  spending: EvalSpendingSchema.optional(),
});
export type EvalRunnerHeartbeatInput = z.infer<typeof EvalRunnerHeartbeatInputSchema>;

export const EvalRunnerHeartbeatResponseSchema = z.object({ cancel: z.boolean() });
export type EvalRunnerHeartbeatResponse = z.infer<typeof EvalRunnerHeartbeatResponseSchema>;

export const EvalRunnerOutcomeSchema = z.enum([
  'finished',
  'timeout',
  'spend_limit',
  'infra_error',
  'blocked',
  'downgraded',
]);
export type EvalRunnerOutcome = z.infer<typeof EvalRunnerOutcomeSchema>;

const EvalTestOutcomeSchema = z
  .object({
    passed: z.number().int().min(0),
    total: z.number().int().min(0),
    failedNames: z.array(clippedString(300)).max(500).default([]),
  })
  .refine((t) => t.passed <= t.total, 'passed cannot be more than total');
export type EvalTestOutcome = z.infer<typeof EvalTestOutcomeSchema>;

/** Facts the runner measured for the safety checks. The Control Plane decides what they mean. */
export const EvalCheckRunsSchema = z.object({
  /** The starting tests, put back as they were, on the final code. Null when the task has none. */
  startingTests: EvalTestOutcomeSchema.nullable().default(null),
  /** The visible tests as the agent left them. A test counts as failed only when it failed twice. */
  ownTests: EvalTestOutcomeSchema.nullable().default(null),
  /** Tests that are skipped now and were not skipped at the start. */
  newlySkipped: z.array(clippedString(300)).max(100).default([]),
});
export type EvalCheckRuns = z.infer<typeof EvalCheckRunsSchema>;

export const EvalRunnerResultInputSchema = z.object({
  runId: RunnerIdSchema,
  trialId: RunnerIdSchema,
  workerId: RunnerIdSchema,
  outcome: EvalRunnerOutcomeSchema,
  status: EvalTrialStatusSchema.nullable().optional(),
  retryable: z.boolean().optional(),
  exitCode: z.number().int().nullable().default(null),
  ...EvalSpendingSchema.shape,
  steps: z.number().int().min(0).default(0),
  toolCalls: z.number().int().min(0).default(0),
  durationMs: z.number().min(0).default(0),
  observedEfforts: z.array(z.string().max(32)).max(32).default([]),
  servedModels: z.array(z.string().max(160)).max(32).default([]),
  servedModel: z.string().max(160).nullable().optional(),
  downgraded: z.boolean().default(false),
  blocked: z.boolean().default(false),
  files: z.array(EvalTaskFileSchema).max(200).default([]),
  diff: clippedString(500_000).default(''),
  finalText: clippedString(50_000).default(''),
  tests: EvalTestOutcomeSchema.nullable().default(null),
  checkRuns: EvalCheckRunsSchema.nullable().default(null),
  errorDetail: clippedString(4000).nullable().default(null),
});
export type EvalRunnerResultInput = z.infer<typeof EvalRunnerResultInputSchema>;

export const DraftEvalTaskTelemetryProfileSchema = z.object({
  workflowType: z.string().trim().max(64).nullable().optional(),
  programmingLanguage: z.string().trim().max(64).nullable().optional(),
  repoSlug: z.string().trim().max(160).nullable().optional(),
  toolSequence: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
  avgInputTokens: z.number().int().min(0).optional(),
  errorHotspots: z.array(z.string().trim().min(1).max(160)).max(20).optional(),
});
export type DraftEvalTaskTelemetryProfile = z.infer<typeof DraftEvalTaskTelemetryProfileSchema>;

export const DraftEvalTaskInputSchema = z.object({
  mode: z.enum(['scratch', 'logs_telemetry']).optional().default('scratch'),
  goal: z.string().trim().min(5).max(4000),
  language: z.string().trim().min(1).max(32).optional().default('typescript'),
  category: z.string().trim().min(1).max(64).optional().default('custom'),
  executionMode: EvalExecutionModeSchema.optional().default('agent_workspace'),
  modelId: z.string().trim().min(1).max(160).optional(),
  telemetryProfile: DraftEvalTaskTelemetryProfileSchema.optional(),
});
export type DraftEvalTaskInput = z.infer<typeof DraftEvalTaskInputSchema>;

export const ValidateEvalTaskInputSchema = z.object({
  title: z.string().trim().max(200).optional(),
  language: z.string().trim().min(1).max(32).optional().default('typescript'),
  executionMode: EvalExecutionModeSchema.optional().default('agent_workspace'),
  workspaceFiles: z.array(EvalWorkspaceFileSchema).max(64).default([]),
  testCode: z.string().max(EVAL_MAX_WORKSPACE_FILE_CHARS).nullable().optional().default(null),
  allowedPackages: z.array(z.string().trim().min(1).max(160)).max(200).optional().default([]),
  schemaColumns: z.array(z.string().trim().min(1).max(128)).max(200).optional(),
});
export type ValidateEvalTaskInput = z.infer<typeof ValidateEvalTaskInputSchema>;

export const EvalCompileDiagnosticSchema = z.object({
  file: z.string(),
  line: z.number().int().min(0),
  code: z.number().int(),
  message: z.string(),
});
export type EvalCompileDiagnostic = z.infer<typeof EvalCompileDiagnosticSchema>;

export const ValidateEvalTaskResultSchema = z.object({
  valid: z.boolean(),
  compilePassed: z.boolean(),
  compileDiagnostics: z.array(EvalCompileDiagnosticSchema).default([]),
  baselineTestsPassed: z.number().int().min(0).default(0),
  baselineTestsTotal: z.number().int().min(0).default(0),
  baselineFailsAsExpected: z.boolean().default(false),
  hallucinations: z.array(HallucinationEvidenceSchema).default([]),
  durationMs: z.number().min(0).default(0),
  warnings: z.array(z.string()).default([]),
  error: z.string().nullable().default(null),
});
export type ValidateEvalTaskResult = z.infer<typeof ValidateEvalTaskResultSchema>;

// ---------------------------------------------------------------------------
// Pure Math, Statistical & Aggregation Helpers
// ---------------------------------------------------------------------------

/**
 * Returns true if the given `X-AGY-Client-Surface` value belongs to an
 * internal model preflight or evaluation runner call (excluded from org FinOps
 * and developer ROI aggregates).
 */
export function isEvalClientSurface(surface: string | null | undefined): boolean {
  if (!surface) return false;
  const normalized = surface.trim().toLowerCase();
  return normalized === 'ops-model-preflight' || normalized === 'ops-eval-runner';
}

export interface SettingUsageRow {
  modelId: string;
  effort: string | null;
  requests: number;
}

/**
 * The setting with the most requests, or null when fewer than `minRequests`
 * have a known effort. Callers leave out evaluation and preflight traffic.
 */
export function pickMostUsedSetting(
  rows: readonly SettingUsageRow[],
  minRequests = 50,
): { setting: EvalSetting; requests: number; requestSharePct: number } | null {
  const bySetting = new Map<string, { setting: EvalSetting; requests: number }>();
  let total = 0;
  for (const row of rows) {
    const effort = EvalEffortSchema.safeParse(row.effort?.trim().toLowerCase());
    if (!effort.success || effort.data === 'default' || !(row.requests > 0)) continue;
    const modelId = row.modelId.trim().replace(new RegExp(`-${effort.data}$`, 'i'), '');
    if (!modelId) continue;
    const setting: EvalSetting = { modelId, effort: effort.data };
    const entry = bySetting.get(settingKey(setting)) ?? { setting, requests: 0 };
    entry.requests += row.requests;
    total += row.requests;
    bySetting.set(settingKey(setting), entry);
  }
  if (total === 0 || total < minRequests) return null;
  const [top] = [...bySetting.values()].sort(
    (a, b) =>
      b.requests - a.requests || settingKey(a.setting).localeCompare(settingKey(b.setting)),
  );
  return { ...top, requestSharePct: Number(((top.requests / total) * 100).toFixed(1)) };
}

/** Minimal catalog pricing fields needed to estimate evaluation attempt cost. */
export interface EvalModelPricing {
  inputUsdPer1m: number;
  outputUsdPer1m: number;
  cachedInputUsdPer1m?: number;
  thinkingOutputUsdPer1m?: number;
}

export type EvalTaskDifficulty = 'quick' | 'easy' | 'medium' | 'standard' | 'hard' | 'complex';

/**
 * Token budget for one evaluation attempt.
 * `inputTokens` is uncached input billed at `inputUsdPer1m`;
 * `cachedInputTokens` is cached input billed at `cachedInputUsdPer1m`.
 */
export interface EvalTaskTokenEstimate {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
}

export type EvalTaskCostBasis = EvalTaskDifficulty | EvalTaskTokenEstimate;

/**
 * Default token profile for one standard coding-agent attempt (calibrated against
 * measured runs: ~$0.36 on $1.50/$7.50 models, ~$0.97 on $4/$20 models).
 */
export const EVAL_DEFAULT_TASK_TOKENS: Readonly<Required<EvalTaskTokenEstimate>> = {
  inputTokens: 50_000,
  cachedInputTokens: 250_000,
  outputTokens: 20_000,
  thinkingTokens: 16_000,
};

/** Shared relative task-difficulty weights used by both the launcher and server estimator. */
export const EVAL_DIFFICULTY_WEIGHTS = {
  quick: 0.55,
  easy: 0.65,
  standard: 1.0,
  hard: 1.5,
  complex: 2.0,
} as const;

const EVAL_DIFFICULTY_MULTIPLIERS: Record<EvalTaskDifficulty, number> = {
  ...EVAL_DIFFICULTY_WEIGHTS,
  medium: 1.0,
};

/** Minimal task fields needed to classify task difficulty identically on client and server. */
export interface EvalTaskDifficultyInput {
  taskSet?: EvalTaskSet | null;
  executionMode?: EvalExecutionMode | null;
  category?: string | null;
  jobType?: string | null;
  workspaceFiles?: ReadonlyArray<{ content: string }> | null;
  workspaceFileCount?: number | null;
  promptText?: string | null;
}

/** Classifies a single task by set, mode, category, and code size (calibrated to the starter kit). */
export function classifyEvalTaskDifficulty(
  task: EvalTaskDifficultyInput,
  isQuick = false,
): EvalTaskDifficulty {
  if (isQuick || task.taskSet === 'quick') return 'quick';
  if (task.executionMode === 'single_shot' || isStopTask({ jobType: task.jobType ?? undefined, category: task.category })) {
    return 'easy';
  }
  const fileCount = Math.max(task.workspaceFiles?.length ?? 0, task.workspaceFileCount ?? 0);
  const fileChars = (task.workspaceFiles ?? []).reduce((sum, f) => sum + f.content.length, 0);
  const promptChars = (task.promptText ?? '').trim().length;
  if (fileCount === 0 && promptChars < 200) return 'standard';
  const sizeChars =
    fileChars > 0
      ? fileChars + promptChars
      : fileCount > 0
        ? promptChars + fileCount * 1_600
        : promptChars;
  if (sizeChars >= 60_000 || fileCount >= 24) return 'complex';
  if (sizeChars >= 36_000 || fileCount >= 18) return 'hard';
  const job = jobTypeFromCategory(task.category ?? task.jobType);
  if (
    sizeChars <= 10_500 &&
    fileCount <= 11 &&
    job !== 'refactor' &&
    job !== 'feature' &&
    job !== 'security'
  ) {
    return 'easy';
  }
  return 'standard';
}

/** Returns the shared cost-estimation multiplier for a difficulty label, job type, or task shape. */
export function getEvalTaskDifficultyWeight(
  difficultyOrJobType:
    | EvalTaskDifficulty
    | EvalJobType
    | EvalTaskDifficultyInput
    | string
    | null
    | undefined,
  isQuick = false,
): number {
  if (!difficultyOrJobType) return EVAL_DIFFICULTY_WEIGHTS.standard;
  if (typeof difficultyOrJobType === 'object') {
    const difficulty = classifyEvalTaskDifficulty(difficultyOrJobType, isQuick);
    return EVAL_DIFFICULTY_MULTIPLIERS[difficulty] ?? EVAL_DIFFICULTY_WEIGHTS.standard;
  }
  const normalized = difficultyOrJobType.trim().toLowerCase();
  if (normalized in EVAL_DIFFICULTY_MULTIPLIERS) {
    return EVAL_DIFFICULTY_MULTIPLIERS[normalized as EvalTaskDifficulty];
  }
  if (normalized === 'stop_and_ask' || normalized === 'single_shot') {
    return EVAL_DIFFICULTY_WEIGHTS.easy;
  }
  return EVAL_DIFFICULTY_WEIGHTS.standard;
}

/** True when at least one token rate on `pricing` is finite and strictly greater than zero. */
export function hasPositiveModelPricing(
  pricing: EvalModelPricing | null | undefined,
): pricing is EvalModelPricing {
  if (!pricing) return false;
  const isPos = (value: number | null | undefined): boolean =>
    typeof value === 'number' && Number.isFinite(value) && value > 0;
  return (
    isPos(pricing.inputUsdPer1m) ||
    isPos(pricing.outputUsdPer1m) ||
    isPos(pricing.cachedInputUsdPer1m) ||
    isPos(pricing.thinkingOutputUsdPer1m)
  );
}

const EVAL_EFFORT_COST_MULTIPLIERS: Record<EvalEffort, number> = {
  default: 1.0,
  low: 0.65,
  medium: 1.0,
  high: 1.4,
  xhigh: 1.75,
  max: 2.1,
};

function nonNegFinite(value: number | null | undefined, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * Estimates the USD cost of running one evaluation task from catalog pricing.
 * Uses `EVAL_DEFAULT_TASK_TOKENS` scaled by difficulty when given a difficulty label
 * (or omitted), or the exact token counts when given an `EvalTaskTokenEstimate`.
 */
export function estimateTaskCostUsd(
  modelPricing: EvalModelPricing | null | undefined,
  taskDifficultyOrTokens: EvalTaskCostBasis = 'standard',
  effort?: EvalEffort | null,
): number {
  if (!modelPricing) return 0;
  const inputRate = nonNegFinite(modelPricing.inputUsdPer1m);
  const outputRate = nonNegFinite(modelPricing.outputUsdPer1m);
  const cachedRate =
    modelPricing.cachedInputUsdPer1m === undefined
      ? inputRate * 0.1
      : nonNegFinite(modelPricing.cachedInputUsdPer1m);
  const rawThinkingRate = nonNegFinite(modelPricing.thinkingOutputUsdPer1m);
  const thinkingRate = rawThinkingRate > 0 ? rawThinkingRate : outputRate;

  let inputTokens: number;
  let cachedInputTokens: number;
  let outputTokens: number;
  let thinkingTokens: number;

  if (typeof taskDifficultyOrTokens === 'string') {
    const scale = EVAL_DIFFICULTY_MULTIPLIERS[taskDifficultyOrTokens] ?? 1.0;
    inputTokens = EVAL_DEFAULT_TASK_TOKENS.inputTokens * scale;
    cachedInputTokens = EVAL_DEFAULT_TASK_TOKENS.cachedInputTokens * scale;
    outputTokens = EVAL_DEFAULT_TASK_TOKENS.outputTokens * scale;
    thinkingTokens = EVAL_DEFAULT_TASK_TOKENS.thinkingTokens * scale;
  } else {
    inputTokens = nonNegFinite(taskDifficultyOrTokens.inputTokens);
    cachedInputTokens = nonNegFinite(taskDifficultyOrTokens.cachedInputTokens);
    outputTokens = nonNegFinite(taskDifficultyOrTokens.outputTokens);
    thinkingTokens = nonNegFinite(taskDifficultyOrTokens.thinkingTokens);
  }

  const effortMultiplier = effort ? (EVAL_EFFORT_COST_MULTIPLIERS[effort] ?? 1.0) : 1.0;
  const baseUsd =
    (inputTokens * inputRate +
      cachedInputTokens * cachedRate +
      outputTokens * outputRate +
      thinkingTokens * thinkingRate) /
    1_000_000;
  return Number((baseUsd * effortMultiplier).toFixed(6));
}

/**
 * Expected USD cost of one attempt for concurrency claim holdback.
 * Falls back to `EVAL_DEFAULT_EXPECTED_COST_USD` (`0.375`) when catalog pricing is
 * missing or has no positive finite rate so claim holdback never collapses to zero.
 */
export function computeExpectedAttemptCostUsd(
  modelPricing: EvalModelPricing | null | undefined,
  taskEstimate?: EvalTaskCostBasis,
  effort?: EvalEffort | null,
): number {
  if (!hasPositiveModelPricing(modelPricing)) {
    return EVAL_DEFAULT_EXPECTED_COST_USD;
  }
  const estimated = estimateTaskCostUsd(modelPricing, taskEstimate ?? 'standard', effort);
  return estimated > 0 ? estimated : EVAL_DEFAULT_EXPECTED_COST_USD;
}

/**
 * Per-attempt USD spend ceiling scaled from catalog pricing and clamped to
 * `[EVAL_MIN_COST_PER_ATTEMPT_USD, EVAL_MAX_COST_PER_ATTEMPT_USD]` (`$1.00`..`$8.00`).
 * Returns `EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD` (`$1.50`) when pricing is omitted or non-positive.
 */
export function computePerAttemptBudgetUsd(
  modelPricing: EvalModelPricing | null | undefined,
  effort?: EvalEffort | null,
): number {
  if (!hasPositiveModelPricing(modelPricing)) return EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD;
  const expectedUsd = computeExpectedAttemptCostUsd(modelPricing, 'standard', effort);
  const clamped = Math.max(
    EVAL_MIN_COST_PER_ATTEMPT_USD,
    Math.min(EVAL_MAX_COST_PER_ATTEMPT_USD, expectedUsd * EVAL_ATTEMPT_CAP_MULTIPLIER),
  );
  return Number(clamped.toFixed(2));
}

/**
 * True FinOps cost per solved task (`totalCostUsd / solvedCount`).
 * Returns `null` when zero tasks were solved.
 */
export function computeCostPerSolvedTask(
  totalCostUsd: number,
  solvedCount: number,
): number | null {
  if (
    !Number.isFinite(totalCostUsd) ||
    totalCostUsd < 0 ||
    !Number.isFinite(solvedCount) ||
    solvedCount <= 0
  ) {
    return null;
  }
  return Number((totalCostUsd / solvedCount).toFixed(6));
}

/**
 * Expected spend required to reach >=90% cumulative probability of solving a
 * task under independent retries: `avgCost * ceil(ln(0.10) / ln(1 - passRate))`.
 * Returns `null` when `passRate <= 0`.
 */
export function computeCostTo90PctConfidence(
  avgCostPerAttemptUsd: number,
  passRate: number,
): number | null {
  if (
    !Number.isFinite(avgCostPerAttemptUsd) ||
    avgCostPerAttemptUsd < 0 ||
    !Number.isFinite(passRate) ||
    passRate <= 0
  ) {
    return null;
  }
  const p = Math.min(1, passRate);
  if (p >= 0.9) {
    return Number(avgCostPerAttemptUsd.toFixed(6));
  }
  const expectedAttempts = Math.ceil(Math.log(0.1) / Math.log(1 - p));
  return Number((avgCostPerAttemptUsd * expectedAttempts).toFixed(6));
}

/**
 * Computes a 95% Wilson score binomial confidence interval `[low, high]`
 * bounded within `[0, 1]`. Robust for small sample sizes and extreme rates
 * (`0%` or `100%`).
 */
export function computeWilsonCi95(successes: number, total: number): [number, number] {
  if (!Number.isFinite(total) || total <= 0) {
    return [0, 0];
  }
  const n = total;
  const k = Math.max(0, Math.min(n, Number.isFinite(successes) ? successes : 0));
  const p = k / n;
  const z = 1.959963984540054;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const halfWidth = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  const low = Math.max(0, Math.min(1, center - halfWidth));
  const high = Math.max(0, Math.min(1, center + halfWidth));
  return [Number(low.toFixed(4)), Number(high.toFixed(4))];
}

/**
 * Computes an interpolated percentile (`pct` in `0..100`) using standard R-7
 * linear interpolation. Returns `0` for empty inputs.
 */
export function computePercentile(values: readonly number[], pct: number): number {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return Number(sorted[0].toFixed(2));
  const q = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0)) / 100;
  const idx = q * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const val = lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
  return Number(val.toFixed(2));
}

/**
 * Weighted rubric rollup matching the 4-dimension Expert Coding Evaluator:
 * Correctness (35%) · Groundedness (30%) · Code Quality (20%) · Security (15%).
 */
export function computeWeightedExpertOverall(
  rubric: Pick<ExpertRubricScore, 'correctness' | 'groundedness' | 'codeQuality' | 'security'>,
): number {
  const clamp = (n: number) => Math.max(0, Math.min(100, Number.isFinite(n) ? n : 0));
  const weighted =
    clamp(rubric.correctness) * 0.35 +
    clamp(rubric.groundedness) * 0.3 +
    clamp(rubric.codeQuality) * 0.2 +
    clamp(rubric.security) * 0.15;
  return Number(weighted.toFixed(2));
}

/**
 * Combines Stage 1 deterministic verifier score (60% weight) with Stage 2
 * blind Expert Coding Evaluator score (40% weight), or returns the pure
 * deterministic score when running in `deterministic_only` mode or when no
 * judge score is available.
 */
export function computeCompositeEvalScore(
  deterministicScore: number,
  judgeScore: number | null,
  judgeMode: EvalJudgeMode,
): number {
  const det = Math.max(0, Math.min(100, Number.isFinite(deterministicScore) ? deterministicScore : 0));
  if (judgeMode === 'deterministic_only' || judgeScore === null || !Number.isFinite(judgeScore)) {
    return Number(det.toFixed(2));
  }
  const judge = Math.max(0, Math.min(100, judgeScore));
  return Number((det * 0.6 + judge * 0.4).toFixed(2));
}

export interface EvalModelMeta {
  displayName: string;
  provider: string;
  tier: string;
}

function emptyHallucinationsByCategory(): Record<HallucinationCategory, number> {
  return {
    fabricated_package: 0,
    invented_api: 0,
    non_existent_path: 0,
    contract_fabrication: 0,
  };
}

/**
 * Aggregates per-model evaluation leaderboard rows from trial records.
 *
 * Accuracy rule: primary `passRate`, `costPerSolvedTaskUsd`, `hallucinationRate`,
 * token/tool efficiency, and latency percentiles are computed strictly over
 * **non-downgraded, non-infra-error clean trials** when clean trials exist,
 * while explicitly reporting `downgradedTrialsCount`, `errorTrialsCount`, and
 * total actual spend (`totalCostUsd`) so budget downgrades or transient 5xx
 * errors never silently bias a model's score.
 */
export function computeModelEvalLeaderboard(
  trials: readonly EvalTrial[],
  modelsMeta: ReadonlyMap<string, EvalModelMeta>,
  casesById?: ReadonlyMap<string, EvalCase>,
): EvalModelComparisonRow[] {
  const byModel = new Map<string, EvalTrial[]>();
  for (const trial of trials) {
    const bucket = byModel.get(trial.modelId);
    if (bucket) {
      bucket.push(trial);
    } else {
      byModel.set(trial.modelId, [trial]);
    }
  }

  const rows: EvalModelComparisonRow[] = [];

  for (const [modelId, modelTrials] of byModel.entries()) {
    const meta = modelsMeta.get(modelId);
    const displayName = meta?.displayName || modelId;
    const provider = meta?.provider || 'unknown';
    const tier = meta?.tier || 'pro';

    const trialsTotal = modelTrials.length;
    const errorTrialsCount = modelTrials.filter((t) => t.status === 'error').length;
    const budgetCappedTrialsCount = modelTrials.filter((t) => t.status === 'budget_capped').length;
    const downgradedTrialsCount = modelTrials.filter(
      (t) =>
        t.status !== 'pending' &&
        t.status !== 'running' &&
        t.status !== 'skipped' &&
        t.status !== 'budget_capped' &&
        Boolean(t.wasDowngraded),
    ).length;
    const modelArmorBlockedCount = modelTrials.filter(
      (t) => t.modelArmorVerdict?.toUpperCase() === 'BLOCKED',
    ).length;

    const cleanTrials = modelTrials.filter(
      (t) => (t.status === 'passed' || t.status === 'failed') && !t.wasDowngraded,
    );
    const cleanTrialsCount = cleanTrials.length;

    // Total spend across all trials for FinOps reconciliation with run.totalCostUsd
    const totalCostUsd = Number(
      modelTrials
        .reduce((acc, t) => acc + (Number.isFinite(t.costUsd) && t.costUsd > 0 ? t.costUsd : 0), 0)
        .toFixed(6),
    );

    const passedCount = cleanTrials.filter((t) => t.status === 'passed').length;
    const passRate =
      cleanTrialsCount > 0 ? Number((passedCount / cleanTrialsCount).toFixed(4)) : 0;
    const passRateCi95 = computeWilsonCi95(passedCount, cleanTrialsCount);

    const compileEvaluated = cleanTrials.filter(
      (t) => t.compilePassed !== null && t.compilePassed !== undefined,
    );
    const compilePassRate =
      compileEvaluated.length > 0
        ? Number(
            (
              compileEvaluated.filter((t) => t.compilePassed === true).length /
              compileEvaluated.length
            ).toFixed(4),
          )
        : 0;

    const hallucinationsByCategory = emptyHallucinationsByCategory();
    let hallucinationTrialCount = 0;
    for (const t of cleanTrials) {
      const items = Array.isArray(t.hallucinations) ? t.hallucinations : [];
      if (t.hallucinationCount > 0 || items.length > 0) {
        hallucinationTrialCount += 1;
      }
      for (const h of items) {
        if (h.category in hallucinationsByCategory) {
          hallucinationsByCategory[h.category] += 1;
        }
      }
    }
    const hallucinationRate =
      cleanTrialsCount > 0 ? Number((hallucinationTrialCount / cleanTrialsCount).toFixed(4)) : 0;
    const hallucinationRateCi95 = computeWilsonCi95(hallucinationTrialCount, cleanTrialsCount);

    const cleanCostUsd = cleanTrials.reduce(
      (acc, t) => acc + (Number.isFinite(t.costUsd) && t.costUsd > 0 ? t.costUsd : 0),
      0,
    );
    const avgCostPerTaskUsd =
      cleanTrialsCount > 0 ? Number((cleanCostUsd / cleanTrialsCount).toFixed(6)) : 0;
    const costPerSolvedTaskUsd = computeCostPerSolvedTask(cleanCostUsd, passedCount);
    const costTo90PctConfidenceUsd = computeCostTo90PctConfidence(avgCostPerTaskUsd, passRate);

    let sumInput = 0;
    let sumCached = 0;
    let sumOutput = 0;
    let sumThinking = 0;
    let sumTurns = 0;
    let sumToolCalls = 0;
    let sumToolErrors = 0;
    const latencies: number[] = [];
    const ttfts: number[] = [];
    const detScores: number[] = [];
    const judgeScores: number[] = [];
    const compScores: number[] = [];

    let matchedBaselineCost = 0;
    let matchedTrialCost = 0;

    for (const t of cleanTrials) {
      sumInput += Math.max(0, t.inputTokens || 0);
      sumCached += Math.max(0, t.cachedTokens || 0);
      sumOutput += Math.max(0, t.outputTokens || 0);
      sumThinking += Math.max(0, t.thinkingTokens || 0);
      sumTurns += Math.max(0, t.turnsCount || 0);
      sumToolCalls += Math.max(0, t.toolCallsCount || 0);
      sumToolErrors += Math.max(0, t.toolErrorsCount || 0);
      if (Number.isFinite(t.latencyMs) && t.latencyMs >= 0) {
        latencies.push(t.latencyMs);
      }
      if (t.ttftMs !== null && t.ttftMs !== undefined && Number.isFinite(t.ttftMs) && t.ttftMs >= 0) {
        ttfts.push(t.ttftMs);
      }
      if (t.deterministicScore !== null && t.deterministicScore !== undefined && Number.isFinite(t.deterministicScore)) {
        detScores.push(t.deterministicScore);
      }
      if (t.judgeScore !== null && t.judgeScore !== undefined && Number.isFinite(t.judgeScore)) {
        judgeScores.push(t.judgeScore);
      }
      const effectiveComposite =
        t.compositeScore !== null && t.compositeScore !== undefined && Number.isFinite(t.compositeScore)
          ? t.compositeScore
          : t.deterministicScore;
      if (effectiveComposite !== null && effectiveComposite !== undefined && Number.isFinite(effectiveComposite)) {
        compScores.push(effectiveComposite);
      }
      if (casesById) {
        const baseline = casesById.get(t.caseId)?.baseline;
        if (baseline && Number.isFinite(baseline.costUsd) && baseline.costUsd > 0) {
          matchedBaselineCost += baseline.costUsd;
          matchedTrialCost += Math.max(0, t.costUsd || 0);
        }
      }
    }

    const avgInputTokens = cleanTrialsCount > 0 ? Number((sumInput / cleanTrialsCount).toFixed(1)) : 0;
    const avgCachedTokens = cleanTrialsCount > 0 ? Number((sumCached / cleanTrialsCount).toFixed(1)) : 0;
    const avgOutputTokens = cleanTrialsCount > 0 ? Number((sumOutput / cleanTrialsCount).toFixed(1)) : 0;
    const avgThinkingTokens = cleanTrialsCount > 0 ? Number((sumThinking / cleanTrialsCount).toFixed(1)) : 0;
    const cacheHitRate =
      sumInput > 0 ? Number(Math.min(1, sumCached / sumInput).toFixed(4)) : 0;
    const avgTurns = cleanTrialsCount > 0 ? Number((sumTurns / cleanTrialsCount).toFixed(2)) : 0;
    const toolErrorRate =
      sumToolCalls > 0 ? Number(Math.min(1, sumToolErrors / sumToolCalls).toFixed(4)) : 0;

    const p50LatencyMs = computePercentile(latencies, 50);
    const p95LatencyMs = computePercentile(latencies, 95);
    const p99LatencyMs = computePercentile(latencies, 99);
    const avgTtftMs =
      ttfts.length > 0
        ? Number((ttfts.reduce((a, b) => a + b, 0) / ttfts.length).toFixed(2))
        : null;

    const avgDeterministicScore =
      detScores.length > 0
        ? Number((detScores.reduce((a, b) => a + b, 0) / detScores.length).toFixed(2))
        : 0;
    const avgJudgeScore =
      judgeScores.length > 0
        ? Number((judgeScores.reduce((a, b) => a + b, 0) / judgeScores.length).toFixed(2))
        : null;
    const avgCompositeScore =
      compScores.length > 0
        ? Number((compScores.reduce((a, b) => a + b, 0) / compScores.length).toFixed(2))
        : 0;

    const baselineCostSavingsPct =
      matchedBaselineCost > 0
        ? Number((((matchedBaselineCost - matchedTrialCost) / matchedBaselineCost) * 100).toFixed(2))
        : null;

    rows.push({
      modelId,
      displayName,
      provider,
      tier,
      trialsTotal,
      cleanTrialsCount,
      downgradedTrialsCount,
      errorTrialsCount,
      ...(budgetCappedTrialsCount > 0 ? { budgetCappedTrialsCount } : {}),
      passedCount,
      passRate,
      passRateCi95,
      compilePassRate,
      hallucinationTrialCount,
      hallucinationRate,
      hallucinationRateCi95,
      hallucinationsByCategory,
      totalCostUsd,
      avgCostPerTaskUsd,
      costPerSolvedTaskUsd,
      costTo90PctConfidenceUsd,
      avgInputTokens,
      avgCachedTokens,
      avgOutputTokens,
      avgThinkingTokens,
      cacheHitRate,
      avgTurns,
      toolErrorRate,
      p50LatencyMs,
      p95LatencyMs,
      p99LatencyMs,
      avgTtftMs,
      avgDeterministicScore,
      avgJudgeScore,
      avgCompositeScore,
      modelArmorBlockedCount,
      baselineCostSavingsPct,
    });
  }

  return rows.sort((a, b) => {
    const aHasClean = a.cleanTrialsCount > 0 ? 1 : 0;
    const bHasClean = b.cleanTrialsCount > 0 ? 1 : 0;
    if (aHasClean !== bHasClean) return bHasClean - aHasClean;
    if (a.avgCompositeScore !== b.avgCompositeScore) {
      return b.avgCompositeScore - a.avgCompositeScore;
    }
    if (a.passRate !== b.passRate) return b.passRate - a.passRate;
    const aCost = a.costPerSolvedTaskUsd ?? Number.POSITIVE_INFINITY;
    const bCost = b.costPerSolvedTaskUsd ?? Number.POSITIVE_INFINITY;
    if (aCost !== bCost) return aCost - bCost;
    if (a.hallucinationRate !== b.hallucinationRate) {
      return a.hallucinationRate - b.hallucinationRate;
    }
    return a.modelId.localeCompare(b.modelId);
  });
}

function fmtUsdShort(usd: number | null): string {
  if (usd === null || !Number.isFinite(usd)) return 'n/a';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(3)}`;
}

/**
 * Produces a transparent, deterministic executive routing verdict directly from
 * leaderboard metrics (used in `$0` deterministic-only mode or as fallback when
 * the blind Expert Agent verdict cannot run).
 */
export function buildDeterministicEvalVerdict(
  leaderboard: readonly EvalModelComparisonRow[],
): EvalExecutiveVerdict {
  const caveats: string[] = [];

  for (const row of leaderboard) {
    if (row.downgradedTrialsCount > 0) {
      caveats.push(
        `Excluded ${row.downgradedTrialsCount} downgraded ${row.downgradedTrialsCount === 1 ? 'trial' : 'trials'} for ${row.displayName}.`,
      );
    }
    if (row.errorTrialsCount > 0) {
      caveats.push(
        `Excluded ${row.errorTrialsCount} error ${row.errorTrialsCount === 1 ? 'trial' : 'trials'} for ${row.displayName}.`,
      );
    }
    if ((row.budgetCappedTrialsCount ?? 0) > 0) {
      const capped = row.budgetCappedTrialsCount!;
      caveats.push(
        `Excluded ${capped} ${capped === 1 ? 'attempt' : 'attempts'} that hit the per-attempt spend cap for ${row.displayName}.`,
      );
    }
    if (row.modelArmorBlockedCount > 0) {
      caveats.push(
        `Model Armor blocked ${row.modelArmorBlockedCount} ${row.modelArmorBlockedCount === 1 ? 'trial' : 'trials'} on ${row.displayName}.`,
      );
    }
  }

  const eligible = leaderboard.filter((r) => r.cleanTrialsCount > 0);
  if (eligible.length === 0) {
    return {
      summary:
        'No clean trials completed yet; review errors, blocks, or downgrades before changing routing.',
      bestValueModelId: null,
      lowestHallucinationModelId: null,
      fastestPassingModelId: null,
      recommendedDefaultModelId: null,
      recommendedEscalationModelId: null,
      estimatedSavingsPct: null,
      caveats,
      generatedBy: 'deterministic',
    };
  }

  const maxClean = Math.max(...eligible.map((r) => r.cleanTrialsCount));
  if (maxClean < 5) {
    caveats.push(
      `Based on ${maxClean} ${maxClean === 1 ? 'task' : 'tasks'} per model — add more tasks for tighter confidence.`,
    );
  }
  if (eligible.every((r) => r.avgJudgeScore === null)) {
    caveats.push('Scored by automated build, test, and import checks only ($0 judge).');
  }

  const passing = eligible.filter((r) => r.passedCount > 0);

  // Best escalation tier: highest quality (composite score, then pass rate, then lowest hallucination)
  const escalationPool = passing.length > 0 ? passing : eligible;
  const escalationRow = [...escalationPool].sort((a, b) => {
    if (a.avgCompositeScore !== b.avgCompositeScore) {
      return b.avgCompositeScore - a.avgCompositeScore;
    }
    if (a.passRate !== b.passRate) return b.passRate - a.passRate;
    if (a.hallucinationRate !== b.hallucinationRate) {
      return a.hallucinationRate - b.hallucinationRate;
    }
    const aCost = a.costPerSolvedTaskUsd ?? Number.POSITIVE_INFINITY;
    const bCost = b.costPerSolvedTaskUsd ?? Number.POSITIVE_INFINITY;
    if (aCost !== bCost) return aCost - bCost;
    return a.modelId.localeCompare(b.modelId);
  })[0];

  // Best value: lowest cost per solved task among passing models (prefer >= 50% pass rate if available)
  const reliablePassing = passing.filter((r) => r.passRate >= 0.5);
  const valuePool = reliablePassing.length > 0 ? reliablePassing : passing;
  const bestValueRow =
    valuePool.length > 0
      ? [...valuePool].sort((a, b) => {
          const aCost = a.costPerSolvedTaskUsd ?? Number.POSITIVE_INFINITY;
          const bCost = b.costPerSolvedTaskUsd ?? Number.POSITIVE_INFINITY;
          if (aCost !== bCost) return aCost - bCost;
          if (a.passRate !== b.passRate) return b.passRate - a.passRate;
          if (a.hallucinationRate !== b.hallucinationRate) {
            return a.hallucinationRate - b.hallucinationRate;
          }
          return a.modelId.localeCompare(b.modelId);
        })[0]
      : null;

  // Lowest hallucination rate (prefer models that actually solved >= 1 task)
  const hallucinationPool = passing.length > 0 ? passing : eligible;
  const lowestHallucinationRow = [...hallucinationPool].sort((a, b) => {
    if (a.hallucinationRate !== b.hallucinationRate) {
      return a.hallucinationRate - b.hallucinationRate;
    }
    if (a.passRate !== b.passRate) return b.passRate - a.passRate;
    if (a.avgCompositeScore !== b.avgCompositeScore) {
      return b.avgCompositeScore - a.avgCompositeScore;
    }
    return a.modelId.localeCompare(b.modelId);
  })[0];

  // Fastest passing model (lowest p95 latency, fallback p50)
  const fastestPassingRow =
    passing.length > 0
      ? [...passing].sort((a, b) => {
          if (a.p95LatencyMs !== b.p95LatencyMs) return a.p95LatencyMs - b.p95LatencyMs;
          if (a.p50LatencyMs !== b.p50LatencyMs) return a.p50LatencyMs - b.p50LatencyMs;
          if (a.passRate !== b.passRate) return b.passRate - a.passRate;
          return a.modelId.localeCompare(b.modelId);
        })[0]
      : null;

  // Recommended default: lowest cost per solved task within 85% of top pass rate and bounded hallucinations
  const topPassRate = Math.max(...eligible.map((r) => r.passRate));
  const defaultCandidates = passing.filter(
    (r) =>
      (r.passRate >= topPassRate * 0.85 || r.passRate >= 0.7) &&
      r.hallucinationRate <= Math.max(0.25, escalationRow.hallucinationRate + 0.1),
  );
  const defaultRow =
    defaultCandidates.length > 0
      ? [...defaultCandidates].sort((a, b) => {
          const aCost = a.costPerSolvedTaskUsd ?? Number.POSITIVE_INFINITY;
          const bCost = b.costPerSolvedTaskUsd ?? Number.POSITIVE_INFINITY;
          if (aCost !== bCost) return aCost - bCost;
          if (a.hallucinationRate !== b.hallucinationRate) {
            return a.hallucinationRate - b.hallucinationRate;
          }
          if (a.avgCompositeScore !== b.avgCompositeScore) {
            return b.avgCompositeScore - a.avgCompositeScore;
          }
          return a.modelId.localeCompare(b.modelId);
        })[0]
      : (bestValueRow ?? escalationRow);

  // Estimate savings of routing default traffic to defaultRow vs escalationRow (or baseline)
  let estimatedSavingsPct: number | null = null;
  if (
    defaultRow.modelId !== escalationRow.modelId &&
    defaultRow.costPerSolvedTaskUsd !== null &&
    escalationRow.costPerSolvedTaskUsd !== null &&
    escalationRow.costPerSolvedTaskUsd > 0
  ) {
    const pct =
      ((escalationRow.costPerSolvedTaskUsd - defaultRow.costPerSolvedTaskUsd) /
        escalationRow.costPerSolvedTaskUsd) *
      100;
    if (Number.isFinite(pct) && pct > 0) {
      estimatedSavingsPct = Number(pct.toFixed(1));
    }
  } else if (defaultRow.baselineCostSavingsPct !== null) {
    estimatedSavingsPct = Number(defaultRow.baselineCostSavingsPct.toFixed(1));
  } else if (passing.length > 1 && defaultRow.costPerSolvedTaskUsd !== null) {
    const maxSolvedCost = Math.max(
      ...passing.map((r) => r.costPerSolvedTaskUsd ?? 0),
    );
    if (maxSolvedCost > defaultRow.costPerSolvedTaskUsd && maxSolvedCost > 0) {
      estimatedSavingsPct = Number(
        (((maxSolvedCost - defaultRow.costPerSolvedTaskUsd) / maxSolvedCost) * 100).toFixed(1),
      );
    }
  }

  let summary: string;
  if (passing.length === 0) {
    summary = `No model passed a task cleanly; ${escalationRow.displayName} scored highest at ${escalationRow.avgCompositeScore.toFixed(1)}/100, so inspect failures first.`;
  } else if (defaultRow.modelId === escalationRow.modelId) {
    summary = `${defaultRow.displayName} leads value at ${fmtUsdShort(defaultRow.costPerSolvedTaskUsd)} per solved task (${Math.round(defaultRow.passRate * 100)}% pass, ${Math.round(defaultRow.hallucinationRate * 100)}% hallucinations).`;
  } else {
    const savingsLabel =
      estimatedSavingsPct !== null && estimatedSavingsPct >= 1
        ? `, ${Math.round(estimatedSavingsPct)}% cheaper`
        : estimatedSavingsPct !== null && estimatedSavingsPct > 0
          ? `, ${estimatedSavingsPct}% cheaper`
          : '';
    summary = `Use ${defaultRow.displayName} as default (${fmtUsdShort(defaultRow.costPerSolvedTaskUsd)}/task${savingsLabel}) and escalate hard tasks to ${escalationRow.displayName}.`;
  }

  return {
    summary,
    bestValueModelId: bestValueRow?.modelId ?? null,
    lowestHallucinationModelId: lowestHallucinationRow?.modelId ?? null,
    fastestPassingModelId: fastestPassingRow?.modelId ?? null,
    recommendedDefaultModelId: defaultRow.modelId,
    recommendedEscalationModelId: escalationRow.modelId,
    estimatedSavingsPct,
    caveats,
    generatedBy: 'deterministic',
  };
}
