/**
 * Shared Zod schemas, domain contracts, FinOps cost math, statistical
 * confidence intervals, and leaderboard / verdict aggregation for the
 * Coding Agent Evaluation & Model Comparison feature.
 */

import { z } from 'zod';

// ---------------------------------------------------------------------------
// Constants & Enumerations
// ---------------------------------------------------------------------------

/** Gateway client surfaces reserved for internal preflight checks & eval runs. */
export const EVAL_CLIENT_SURFACES = ['ops-model-preflight', 'ops-eval-runner'] as const;

/** Default org-level per-run USD spend cap pre-filled in the launcher. */
export const EVAL_DEFAULT_MAX_BUDGET_USD = 2.0;

/** Default org-level hard per-run USD spend ceiling. */
export const EVAL_HARD_MAX_BUDGET_USD = 25.0;

/** Absolute upper bound configurable by `org_admin` for `evalHardMaxBudgetUsd`. */
export const EVAL_ABSOLUTE_MAX_BUDGET_USD = 500.0;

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
  content: z.string().max(250_000),
});
export type EvalWorkspaceFile = z.infer<typeof EvalWorkspaceFileSchema>;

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
  testCode: z.string().max(250_000).nullable().default(null),
  allowedPackages: z.array(z.string().trim().min(1).max(160)).max(200).default([]),
  expectedTools: z.array(z.string().trim().min(1).max(128)).max(64).default([]),
  schemaColumns: z.array(z.string().trim().min(1).max(128)).max(200).optional(),
  baseline: EvalCaseBaselineSchema.nullable().default(null),
  sortOrder: z.number().int().min(0).default(0),
});
export type EvalCase = z.infer<typeof EvalCaseSchema>;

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
  status: EvalTrialStatusSchema,
  claimedBy: z.string().nullable().default(null),
  heartbeatAt: z.string().nullable().default(null),
  servedModel: z.string().nullable().default(null),
  wasDowngraded: z.boolean().default(false),
  modelArmorVerdict: z.string().nullable().default(null),
  errorCode: z.string().nullable().default(null),
  blockCategory: z.string().nullable().default(null),
  turnsCount: z.number().int().min(0).default(0),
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
  hallucinationCount: z.number().int().min(0).default(0),
  hallucinations: z.array(HallucinationEvidenceSchema).default([]),
  deterministicScore: z.number().min(0).max(100).nullable().default(null),
  judgeScore: z.number().min(0).max(100).nullable().default(null),
  judgeRubric: ExpertRubricScoreSchema.nullable().default(null),
  compositeScore: z.number().min(0).max(100).nullable().default(null),
  finalDiff: z.string().nullable().default(null),
  finalOutputText: z.string().nullable().default(null),
  failureReason: z.string().nullable().default(null),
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
  leaderboard: z.array(EvalModelComparisonRowSchema),
});
export type EvalRunDetail = z.infer<typeof EvalRunDetailSchema>;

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
  testCode: z.string().max(250_000).nullable().optional().default(null),
  allowedPackages: z.array(z.string().trim().min(1).max(160)).max(200).optional().default([]),
  expectedTools: z.array(z.string().trim().min(1).max(128)).max(64).optional().default([]),
  schemaColumns: z.array(z.string().trim().min(1).max(128)).max(200).optional(),
  baseline: EvalCaseBaselineSchema.nullable().optional().default(null),
  sortOrder: z.number().int().min(0).optional(),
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
  targetModels: z.array(z.string().trim().min(1).max(160)).min(1).max(8),
  judgeMode: EvalJudgeModeSchema.optional().default('expert_blind'),
  judgeModelId: z.string().trim().min(1).max(160).nullable().optional().default(null),
  maxTurns: z.number().int().min(1).max(20).optional().default(6),
  maxBudgetUsd: z.number().positive().max(EVAL_ABSOLUTE_MAX_BUDGET_USD).optional(),
  acknowledgeExternalEgress: z.boolean().optional(),
});
export type CreateEvalRunInput = z.infer<typeof CreateEvalRunInputSchema>;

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
  testCode: z.string().max(250_000).nullable().optional().default(null),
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
    const downgradedTrialsCount = modelTrials.filter(
      (t) =>
        t.status !== 'pending' &&
        t.status !== 'running' &&
        t.status !== 'skipped' &&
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
        `${row.displayName} had ${row.downgradedTrialsCount} budget-downgraded trial${row.downgradedTrialsCount === 1 ? '' : 's'} excluded from primary metrics.`,
      );
    }
    if (row.errorTrialsCount > 0) {
      caveats.push(
        `${row.displayName} had ${row.errorTrialsCount} gateway or runtime error trial${row.errorTrialsCount === 1 ? '' : 's'} excluded from primary metrics.`,
      );
    }
    if (row.modelArmorBlockedCount > 0) {
      caveats.push(
        `${row.displayName} had ${row.modelArmorBlockedCount} trial${row.modelArmorBlockedCount === 1 ? '' : 's'} blocked by Model Armor.`,
      );
    }
  }

  const eligible = leaderboard.filter((r) => r.cleanTrialsCount > 0);
  if (eligible.length === 0) {
    return {
      summary:
        'No clean evaluation trials completed yet. Inspect gateway errors, Model Armor blocks, or budget downgrades before changing routing rules.',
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
      `Small sample size (${maxClean} clean ${maxClean === 1 ? 'task' : 'tasks'} per model); treat confidence intervals as directional until expanded.`,
    );
  }
  if (eligible.every((r) => r.avgJudgeScore === null)) {
    caveats.push('Scored with deterministic compiler, test, and import/path verifiers ($0 judge mode).');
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
    summary = `No model solved a task cleanly across ${eligible.length} evaluated ${eligible.length === 1 ? 'model' : 'models'}. ${escalationRow.displayName} scored highest overall (${escalationRow.avgCompositeScore.toFixed(1)}/100); review trial diffs and harness tests before changing routing.`;
  } else if (defaultRow.modelId === escalationRow.modelId) {
    summary = `${defaultRow.displayName} leads both quality and value at ${Math.round(defaultRow.passRate * 100)}% Pass@1, ${Math.round(defaultRow.hallucinationRate * 100)}% hallucination rate, and ${fmtUsdShort(defaultRow.costPerSolvedTaskUsd)} per solved task.`;
  } else {
    const savingsText =
      estimatedSavingsPct !== null && estimatedSavingsPct > 0
        ? ` (~${estimatedSavingsPct}% lower cost per solved task)`
        : '';
    summary = `Use ${defaultRow.displayName} as default (${Math.round(defaultRow.passRate * 100)}% Pass@1, ${Math.round(defaultRow.hallucinationRate * 100)}% hallucination, ${fmtUsdShort(defaultRow.costPerSolvedTaskUsd)}/solved task${savingsText}) and escalate harder tasks to ${escalationRow.displayName} (${Math.round(escalationRow.passRate * 100)}% Pass@1, ${escalationRow.avgCompositeScore.toFixed(1)}/100 score).`;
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
