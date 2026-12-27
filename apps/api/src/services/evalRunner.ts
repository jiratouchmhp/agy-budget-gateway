/**
 * Cloud Run-safe incremental Coding Agent Evaluation Runner.
 *
 * Designed specifically for Cloud Run (`cpu_idle = true`) and 30s ALB timeouts:
 *  - Never spawns background `setInterval`/detached fire-and-forget workers.
 *  - Every `executeEvalRunStep` call executes inside an active HTTP request with
 *    full CPU, enforces a soft deadline (`<= 18s` default), persists every turn
 *    and trial immediately to SQLite/PostgreSQL, and returns `{ run, hasMore }`.
 *  - Supports atomic trial claiming with stale-lease recovery (`45s`), hard
 *    per-run USD spend caps (`maxBudgetUsd`), short-lived ephemeral virtual keys
 *    (revoked in `finally`), exact micro-USD pricing parity with Gateway,
 *    downgrade/Model Armor/error header capture, blind anti-bias Expert Agent
 *    judging, and Executive Routing Verdict synthesis.
 */

import crypto from 'node:crypto';
import {
  computeCompositeEvalScore,
  computeCostBreakdown,
  computeModelEvalLeaderboard,
  getDefaultModelPricing,
  resolveModelAlias,
  type EvalCase,
  type EvalModelMeta,
  type EvalRun,
  type EvalRunDetail,
  type EvalTrial,
  type EvalTrialStatus,
  type EvalTrialToolCall,
  type EvalTrialToolResult,
  type ModelCatalogEntry,
  type User,
} from '@agy/shared';
import type { AppServices } from '../routes/context.js';
import {
  createLiteLlmExpertJudgeInvoker,
  evaluateCaseCandidatesBlind,
  synthesizeExecutiveVerdict,
  type BlindCandidateInput,
} from './evalExpertAgent.js';
import {
  runDeterministicVerification,
  verifySingleShotTextOutput,
  type DeterministicVerificationResult,
} from './evalVerifiers.js';
import { EVAL_CODING_TOOLS, VirtualCodingWorkspace } from './evalWorkspace.js';
import {
  LiteLlmUpstreamError,
  type AgentTurnMessage,
  type AgentTurnToolDefinition,
} from './litellmClient.js';

export const DEFAULT_STEP_SOFT_DEADLINE_MS = 45_000;
export const TRIAL_STALE_CLAIM_MS = 90_000;

const TERMINAL_TRIAL_STATUSES: ReadonlySet<EvalTrialStatus> = new Set([
  'passed',
  'failed',
  'error',
  'skipped',
]);

const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'canceled']);

/**
 * Bounded per-process tracker of `(runId:caseId)` pairs whose blind judge call
 * already failed so a subsequent `/step` call never retries a broken judge loop
 * indefinitely and cleanly advances to Step C finalization.
 */
const failedJudgeCaseKeys = new Map<string, { caveat: string; recordedAtMs: number }>();
const MAX_FAILED_JUDGE_TRACKER = 500;

function recordFailedJudgeCase(runId: string, caseId: string, caveat: string): void {
  if (failedJudgeCaseKeys.size >= MAX_FAILED_JUDGE_TRACKER) {
    const oldestKey = failedJudgeCaseKeys.keys().next().value;
    if (oldestKey) failedJudgeCaseKeys.delete(oldestKey);
  }
  failedJudgeCaseKeys.set(`${runId}:${caseId}`, { caveat, recordedAtMs: Date.now() });
}

function getFailedJudgeCaveatsForRun(runId: string): string[] {
  const prefix = `${runId}:`;
  const caveats: string[] = [];
  for (const [key, val] of failedJudgeCaseKeys.entries()) {
    if (key.startsWith(prefix)) {
      caveats.push(val.caveat);
    }
  }
  return caveats;
}

function clearFailedJudgeCasesForRun(runId: string): void {
  const prefix = `${runId}:`;
  for (const key of [...failedJudgeCaseKeys.keys()]) {
    if (key.startsWith(prefix)) {
      failedJudgeCaseKeys.delete(key);
    }
  }
}

export class EvalGatewayNotConfiguredError extends Error {
  public readonly statusCode = 503;
  public readonly code = 'GATEWAY_NOT_CONFIGURED';

  constructor(
    message = 'Live LiteLLM Gateway is required to execute model evaluations. You can still create suites and run free deterministic harness validation.',
  ) {
    super(message);
    this.name = 'EvalGatewayNotConfiguredError';
  }
}

export interface ExecuteEvalRunStepOptions {
  softDeadlineMs?: number;
  maxTrialsPerStep?: number;
  workerId?: string;
  /** Optional deterministic shuffle override for blind judging (used in tests). */
  shuffleFn?: <T>(items: readonly T[]) => T[];
}

export interface ExecuteEvalRunStepResult {
  run: EvalRunDetail;
  hasMore: boolean;
}

const AGENT_WORKSPACE_SYSTEM_PROMPT = `You are a Staff Software Engineer working inside an isolated virtual coding workspace.

Instructions:
1. Inspect the workspace with \`list_files\`, \`read_file\`, and \`search_code\` before editing.
2. Apply minimal, accurate edits with \`edit_file\` or \`write_file\`.
3. Only import standard runtime APIs, workspace files, or packages explicitly declared in \`package.json\`. NEVER invent packages, methods, SQL columns, or file paths.
4. Run \`run_tests\` to verify compilation and unit tests before completing.
5. Do not claim tests passed unless \`run_tests\` actually reported 100% passing tests with zero compiler errors.
6. When done, stop calling tools and write a concise summary of your changes and verification result.`;

const SINGLE_SHOT_SYSTEM_PROMPT = `You are a Principal Software Engineer answering a production coding request directly.

Instructions:
1. Provide accurate, grounded, production-ready code inside fenced code blocks (e.g. \`\`\`ts or \`\`\`sql).
2. Only reference standard library APIs, declared packages, and declared schema columns. NEVER fabricate packages, API methods, or unverified test results.
3. Keep the response concise and technically precise.`;

export function isTerminalTrialStatus(status: EvalTrialStatus): boolean {
  return TERMINAL_TRIAL_STATUSES.has(status);
}

/**
 * Builds an indexed lookup map of catalog models keyed by both raw `modelId`
 * and canonical `resolveModelAlias(modelId)`.
 */
export function buildCatalogLookup(
  catalogModels: readonly ModelCatalogEntry[],
): Map<string, ModelCatalogEntry> {
  const map = new Map<string, ModelCatalogEntry>();
  for (const model of catalogModels) {
    map.set(model.modelId, model);
    const resolved = resolveModelAlias(model.modelId);
    if (!map.has(resolved)) {
      map.set(resolved, model);
    }
  }
  return map;
}

/**
 * Builds model metadata map (`displayName`, `provider`, `tier`) for leaderboard
 * aggregation with automatic fallback to `DEFAULT_MODEL_PRICING_MAP`.
 */
export function buildModelsMetaMap(
  catalogModels: readonly ModelCatalogEntry[],
  extraModelIds: readonly string[] = [],
): Map<string, EvalModelMeta> {
  const meta = new Map<string, EvalModelMeta>();
  for (const m of catalogModels) {
    const entry: EvalModelMeta = {
      displayName: m.displayName || m.modelId,
      provider: m.provider || 'unknown',
      tier: m.tier || 'pro',
    };
    meta.set(m.modelId, entry);
    const resolved = resolveModelAlias(m.modelId);
    if (!meta.has(resolved)) {
      meta.set(resolved, entry);
    }
  }
  for (const rawId of extraModelIds) {
    if (meta.has(rawId)) continue;
    const def = getDefaultModelPricing(rawId);
    if (def) {
      meta.set(rawId, {
        displayName: def.displayName,
        provider: def.provider,
        tier: def.tier,
      });
    } else {
      meta.set(rawId, {
        displayName: rawId,
        provider: 'unknown',
        tier: 'pro',
      });
    }
  }
  return meta;
}

/**
 * Computes exact USD cost for a single LLM turn using `@agy/shared`
 * `computeCostBreakdown` backed by catalog model rates (or default pricing).
 */
export function computeEvalTurnCostUsd(
  modelId: string,
  usage: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    thinkingTokens: number;
  },
  catalogById: ReadonlyMap<string, ModelCatalogEntry>,
): number {
  const resolved = resolveModelAlias(modelId);
  const pricingEntry = catalogById.get(modelId) ?? catalogById.get(resolved);
  return computeCostBreakdown({
    modelId,
    inputTokens: usage.inputTokens,
    cachedTokens: usage.cachedInputTokens,
    outputTokens: usage.outputTokens,
    thinkingTokens: usage.thinkingTokens,
    pricingEntry,
  }).costUsd;
}

/**
 * Resolves an enrolled active user for ephemeral Gateway virtual-key issuance.
 * Human IAP/SSO callers resolve to their own enrolled record; synthetic service
 * accounts / Control Plane API tokens (`sa:...`) fall back to an active enrolled
 * `org_admin` so automation callers pass Gateway Redis identity checks cleanly.
 */
async function resolveEnrolledEvalKeyUser(
  services: AppServices,
  callerUser: User,
): Promise<User> {
  const existing = await services.repo.getUser(callerUser.userId).catch(() => null);
  if (existing && existing.status === 'active') {
    return existing;
  }
  const activeUsers = await services.repo
    .listUsers({ status: 'active', limit: 50 })
    .catch(() => [] as User[]);
  const orgAdmin = activeUsers.find((u) => u.role === 'org_admin');
  if (orgAdmin) {
    return orgAdmin;
  }
  if (activeUsers.length > 0) {
    return activeUsers[0];
  }
  return callerUser;
}

/**
 * Mints a short-lived `phase2_broker` virtual key (300s TTL) for an evaluation
 * trial or judge call and guarantees revocation in `finally`.
 */
export async function withEphemeralEvalKey<T>(
  services: AppServices,
  callerUser: User,
  aliasPrefix: string,
  fn: (apiKey: string) => Promise<T>,
): Promise<T> {
  const keyUser = await resolveEnrolledEvalKeyUser(services, callerUser);
  const tempKey = await services.litellmClient.generateKey({
    user: keyUser,
    alias: `${aliasPrefix}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
    authPhase: 'phase2_broker',
    durationSeconds: 300,
  });

  try {
    return await fn(tempKey.apiKey);
  } finally {
    await services.litellmClient.deleteKey(tempKey.keyHash).catch(() => {});
  }
}

/**
 * Builds a complete `EvalRunDetail` payload (run, suite, cases, trials with
 * optional turn logs, and computed per-model leaderboard).
 */
export async function buildEvalRunDetail(
  services: AppServices,
  runId: string,
  opts: { includeTurns?: boolean } = {},
): Promise<EvalRunDetail | null> {
  const run = await services.repo.getEvalRun(runId);
  if (!run) return null;

  const [suite, trials, catalogModels] = await Promise.all([
    services.repo.getEvalSuite(run.suiteId),
    services.repo.listEvalTrials(runId, { includeTurns: opts.includeTurns ?? true }),
    services.repo.listModels(),
  ]);
  if (!suite) return null;

  const cases = suite.cases ?? (await services.repo.listEvalCases(run.suiteId));
  const casesById = new Map<string, EvalCase>(cases.map((c) => [c.caseId, c]));
  const modelsMeta = buildModelsMetaMap(catalogModels, [
    ...run.targetModels,
    ...trials.map((t) => t.modelId),
  ]);
  const leaderboard = computeModelEvalLeaderboard(trials, modelsMeta, casesById);

  return {
    ...run,
    suiteName: run.suiteName ?? suite.name,
    suite,
    cases,
    trials,
    leaderboard,
  };
}

function detectGatewayDowngrade(
  requestedModelId: string,
  servedModel: string | null,
  agyHeaders: Readonly<Record<string, string>>,
): boolean {
  const budgetAction = (agyHeaders['X-AGY-Budget-Action'] ?? '').trim().toUpperCase();
  if (budgetAction === 'DOWNGRADE' || budgetAction === 'DOWNGRADED') {
    return true;
  }

  const requestedCanonical = resolveModelAlias(requestedModelId).toLowerCase();
  const headerServed = agyHeaders['X-AGY-Served-Model']?.trim();
  if (headerServed) {
    const headerCanonical = resolveModelAlias(headerServed).toLowerCase();
    return Boolean(headerCanonical && headerCanonical !== requestedCanonical);
  }

  if (!servedModel) return false;
  const servedCanonical = resolveModelAlias(servedModel).toLowerCase();
  if (!servedCanonical || servedCanonical === requestedCanonical) {
    return false;
  }
  // Allow dated snapshot suffixes of the exact same requested model (e.g. `gpt-4o-2024-08-06`)
  if (
    servedCanonical.startsWith(`${requestedCanonical}-`) ||
    servedCanonical.startsWith(`${requestedCanonical}@`)
  ) {
    return false;
  }
  return true;
}

function buildAgentWorkspaceUserPrompt(evalCase: EvalCase): string {
  const fileList = evalCase.workspaceFiles.map((f) => `- ${f.path}`).join('\n');
  const lines: string[] = [
    `Task: ${evalCase.title}`,
    `Language: ${evalCase.language}`,
    '',
    evalCase.promptText,
    '',
    `Workspace files (${evalCase.workspaceFiles.length}):`,
    fileList || '(empty workspace)',
  ];
  if (evalCase.allowedPackages.length > 0) {
    lines.push('', `Allowed external packages: ${evalCase.allowedPackages.join(', ')}`);
  } else {
    lines.push('', 'Allowed external packages: none (use workspace modules & standard runtime APIs only).');
  }
  if (evalCase.schemaColumns && evalCase.schemaColumns.length > 0) {
    lines.push('', `Declared SQL schema columns: ${evalCase.schemaColumns.join(', ')}`);
  }
  return lines.join('\n');
}

function formatVerifierOutputForTool(verif: DeterministicVerificationResult): string {
  const lines: string[] = [];
  lines.push(
    `Compile: ${verif.compilePassed ? 'PASS' : `FAIL (${verif.compileDiagnostics.length} error(s))`}`,
  );
  if (!verif.compilePassed) {
    for (const err of verif.compileErrors.slice(0, 12)) {
      lines.push(`  [compile] ${err}`);
    }
  }
  lines.push(`Tests: ${verif.testsPassed}/${verif.testsTotal} passed`);
  if (verif.testRunnerError) {
    lines.push(`  [runner error] ${verif.testRunnerError}`);
  }
  for (const t of verif.testResults) {
    lines.push(`  [${t.passed ? 'PASS' : 'FAIL'}] ${t.name}${t.error ? ` — ${t.error}` : ''}`);
  }
  if (verif.hallucinations.length > 0) {
    lines.push(`Static verification issues (${verif.hallucinations.length}):`);
    for (const h of verif.hallucinations.slice(0, 10)) {
      lines.push(`  [${h.category}] ${h.symbolOrPackage}: ${h.evidence}`);
    }
  }
  return lines.join('\n');
}

function safeParseToolArguments(rawArgs: string): {
  ok: boolean;
  parsed: Record<string, unknown>;
  error?: string;
} {
  const trimmed = (rawArgs ?? '').trim();
  if (!trimmed) {
    return { ok: true, parsed: {} };
  }
  try {
    const val = JSON.parse(trimmed);
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      return { ok: true, parsed: val as Record<string, unknown> };
    }
    return { ok: false, parsed: {}, error: 'Tool arguments must be a JSON object.' };
  } catch (err) {
    return {
      ok: false,
      parsed: {},
      error: `Invalid JSON tool arguments: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function syncRunTotalsPreservingJudgeSpend(
  services: AppServices,
  runId: string,
  addedCostUsd: number,
  nextStatus?: EvalRun['status'],
): Promise<EvalRun | null> {
  const [currentRun, trials] = await Promise.all([
    services.repo.getEvalRun(runId),
    services.repo.listEvalTrials(runId),
  ]);
  if (!currentRun) return null;

  const completedTrials = trials.filter((t) => isTerminalTrialStatus(t.status)).length;
  const trialCostSum = trials.reduce(
    (sum, t) => sum + (Number.isFinite(t.costUsd) && t.costUsd > 0 ? t.costUsd : 0),
    0,
  );
  const delta = Number.isFinite(addedCostUsd) && addedCostUsd > 0 ? addedCostUsd : 0;
  const totalCostUsd = Number(Math.max(trialCostSum, currentRun.totalCostUsd + delta).toFixed(6));

  return services.repo.updateEvalRun(runId, {
    ...(nextStatus ? { status: nextStatus } : {}),
    completedTrials,
    totalCostUsd,
  });
}

async function executeSingleTrial(params: {
  services: AppServices;
  run: EvalRun;
  evalCase: EvalCase;
  trial: EvalTrial;
  callerUser: User;
  workerId: string;
  catalogById: ReadonlyMap<string, ModelCatalogEntry>;
  deadlineMs: number;
}): Promise<{ costDeltaUsd: number }> {
  const { services, run, evalCase, trial, callerUser, workerId, catalogById, deadlineMs } = params;
  const prevTrialCostUsd = Number.isFinite(trial.costUsd) && trial.costUsd > 0 ? trial.costUsd : 0;

  const conversationId = `eval-${run.runId}-${evalCase.caseId}-${trial.modelId}`;
  const projectTag = `eval:${run.runId}`;
  const maxTurns = evalCase.executionMode === 'single_shot' ? 1 : Math.max(1, run.maxTurns);

  const workspace =
    evalCase.executionMode === 'agent_workspace'
      ? new VirtualCodingWorkspace(evalCase.workspaceFiles)
      : null;

  const messages: AgentTurnMessage[] =
    evalCase.executionMode === 'agent_workspace'
      ? [
          { role: 'system', content: AGENT_WORKSPACE_SYSTEM_PROMPT },
          { role: 'user', content: buildAgentWorkspaceUserPrompt(evalCase) },
        ]
      : [
          { role: 'system', content: SINGLE_SHOT_SYSTEM_PROMPT },
          { role: 'user', content: evalCase.promptText },
        ];

  let turnsCount = 0;
  let extraToolCallsCount = 0;
  let extraToolErrorsCount = 0;
  let totalInputTokens = 0;
  let totalCachedTokens = 0;
  let totalOutputTokens = 0;
  let totalThinkingTokens = 0;
  let totalCostUsd = 0;
  let totalLatencyMs = 0;
  let firstTtftMs: number | null = null;
  let lastServedModel: string | null = null;
  let wasDowngraded = false;
  let lastModelArmorVerdict: string | null = null;
  let lastErrorCode: string | null = null;
  let lastBlockCategory: string | null = null;
  let gatewayErrored = false;
  let failureReason: string | null = null;
  let finalOutputText = '';

  try {
    await withEphemeralEvalKey(services, callerUser, `ops-eval-${run.runId.slice(0, 10)}`, async (apiKey) => {
      for (let turnIndex = 0; turnIndex < maxTurns; turnIndex += 1) {
        if (turnIndex > 0 && Date.now() >= deadlineMs) {
          break;
        }
        await services.repo.heartbeatEvalTrial(trial.trialId, workerId).catch(() => {});

        const remainingMs = Math.max(2_000, deadlineMs - Date.now());
        const turnRes = await services.litellmClient.invokeAgentTurn({
          modelId: trial.modelId,
          apiKey,
          messages,
          tools:
            evalCase.executionMode === 'agent_workspace'
              ? (EVAL_CODING_TOOLS as unknown as AgentTurnToolDefinition[])
              : undefined,
          toolChoice: evalCase.executionMode === 'agent_workspace' ? 'auto' : undefined,
          temperature: 0,
          maxOutputTokens: 8_192,
          clientSurface: 'ops-eval-runner',
          workflow: 'api',
          project: projectTag,
          conversationId,
          timeoutMs: Math.min(60_000, remainingMs + 5_000),
        });

        turnsCount += 1;
        const turnInput = turnRes.usageMetadata.inputTokens;
        const turnCached = turnRes.usageMetadata.cachedInputTokens;
        const turnOutput = turnRes.usageMetadata.outputTokens;
        const turnThinking = turnRes.usageMetadata.thinkingTokens;

        const billedModel = turnRes.servedModel || trial.modelId;
        const turnCostUsd = computeEvalTurnCostUsd(billedModel, turnRes.usageMetadata, catalogById);

        totalInputTokens += turnInput;
        totalCachedTokens += turnCached;
        totalOutputTokens += turnOutput;
        totalThinkingTokens += turnThinking;
        totalCostUsd = Number((totalCostUsd + turnCostUsd).toFixed(6));
        totalLatencyMs += Math.max(0, Math.round(turnRes.latencyMs));
        if (firstTtftMs === null && turnRes.ttftMs !== null) {
          firstTtftMs = turnRes.ttftMs;
        }
        if (turnRes.servedModel) {
          lastServedModel = turnRes.servedModel;
        }
        if (detectGatewayDowngrade(trial.modelId, turnRes.servedModel, turnRes.agyHeaders)) {
          wasDowngraded = true;
        }
        if (turnRes.modelArmorVerdict) {
          lastModelArmorVerdict = turnRes.modelArmorVerdict;
        }
        if (turnRes.errorCode) {
          lastErrorCode = turnRes.errorCode;
        }
        if (turnRes.blockCategory) {
          lastBlockCategory = turnRes.blockCategory;
        }

        if (!turnRes.ok || turnRes.httpStatus >= 400) {
          gatewayErrored = true;
          if (!lastErrorCode) {
            lastErrorCode = `HTTP_${turnRes.httpStatus}`;
          }
          failureReason =
            turnRes.errorMessage ||
            `Gateway returned HTTP ${turnRes.httpStatus}${lastErrorCode ? ` (${lastErrorCode})` : ''}`;

          await services.repo.insertEvalTrialTurn({
            trialId: trial.trialId,
            turnIndex,
            requestId: turnRes.requestId,
            traceId: turnRes.traceId,
            toolCalls: [],
            toolResults: [],
            inputTokens: turnInput,
            cachedTokens: turnCached,
            outputTokens: turnOutput,
            thinkingTokens: turnThinking,
            costUsd: turnCostUsd,
            latencyMs: turnRes.latencyMs,
            modelArmorVerdict: turnRes.modelArmorVerdict,
          });
          break;
        }

        if (turnRes.content) {
          finalOutputText = turnRes.content;
        }

        const recordedToolCalls: EvalTrialToolCall[] = [];
        const recordedToolResults: EvalTrialToolResult[] = [];

        if (workspace && turnRes.toolCalls.length > 0) {
          messages.push({
            role: 'assistant',
            content: turnRes.content || null,
            tool_calls: turnRes.toolCalls,
          });

          for (const tc of turnRes.toolCalls) {
            const toolStartMs = Date.now();
            const parsedArgs = safeParseToolArguments(tc.function.arguments);
            recordedToolCalls.push({
              id: tc.id,
              name: tc.function.name,
              ...(parsedArgs.ok
                ? { arguments: parsedArgs.parsed }
                : { rawArguments: tc.function.arguments.slice(0, 50_000) }),
            });

            if (!parsedArgs.ok) {
              extraToolCallsCount += 1;
              extraToolErrorsCount += 1;
              const errMsg = parsedArgs.error || 'Malformed tool call arguments.';
              recordedToolResults.push({
                toolCallId: tc.id,
                name: tc.function.name,
                ok: false,
                output: errMsg,
                error: errMsg,
                durationMs: Math.max(0, Date.now() - toolStartMs),
              });
              messages.push({
                role: 'tool',
                tool_call_id: tc.id,
                name: tc.function.name,
                content: errMsg,
              });
              continue;
            }

            const execRes = await workspace.executeToolCall(
              tc.function.name,
              parsedArgs.parsed,
              async () => {
                const verif = await runDeterministicVerification({
                  workspaceFiles: workspace.snapshotFiles(),
                  initialFiles: workspace.getInitialFiles(),
                  testCode: evalCase.testCode,
                  allowedPackages: evalCase.allowedPackages,
                  schemaColumns: evalCase.schemaColumns,
                  toolHallucinatedPaths: workspace.getHallucinatedPaths(),
                });
                return {
                  ok: !verif.testRunnerError,
                  output: formatVerifierOutputForTool(verif),
                };
              },
            );

            recordedToolResults.push({
              toolCallId: tc.id,
              name: tc.function.name,
              ok: execRes.ok,
              output: execRes.output.slice(0, 50_000),
              error: execRes.ok ? null : execRes.output.slice(0, 4_000),
              durationMs: Math.max(0, Date.now() - toolStartMs),
            });

            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              name: tc.function.name,
              content: execRes.output,
            });
          }
        }

        await services.repo.insertEvalTrialTurn({
          trialId: trial.trialId,
          turnIndex,
          requestId: turnRes.requestId,
          traceId: turnRes.traceId,
          toolCalls: recordedToolCalls,
          toolResults: recordedToolResults,
          inputTokens: turnInput,
          cachedTokens: turnCached,
          outputTokens: turnOutput,
          thinkingTokens: turnThinking,
          costUsd: turnCostUsd,
          latencyMs: turnRes.latencyMs,
          modelArmorVerdict: turnRes.modelArmorVerdict,
        });

        // Done when no further tool calls were requested
        if (!workspace || turnRes.toolCalls.length === 0) {
          break;
        }

        // Stop taking more turns if we already reached the per-run hard budget ceiling
        if (run.totalCostUsd + Math.max(0, totalCostUsd - prevTrialCostUsd) >= run.maxBudgetUsd) {
          break;
        }
      }
    });
  } catch (err) {
    gatewayErrored = true;
    if (err instanceof LiteLlmUpstreamError) {
      lastErrorCode = lastErrorCode ?? err.code;
      failureReason = err.message;
    } else {
      lastErrorCode = lastErrorCode ?? 'TRIAL_EXECUTION_ERROR';
      failureReason = err instanceof Error ? err.message : String(err);
    }
  }

  const wsToolStats = workspace?.getToolStats() ?? {
    toolCallsCount: 0,
    toolErrorsCount: 0,
    hallucinatedPathCount: 0,
  };
  const totalToolCalls = wsToolStats.toolCallsCount + extraToolCallsCount;
  const totalToolErrors = wsToolStats.toolErrorsCount + extraToolErrorsCount;
  const finalDiff = workspace ? workspace.computeUnifiedDiff() || null : null;

  if (gatewayErrored) {
    await services.repo.updateEvalTrial(trial.trialId, {
      status: 'error',
      claimedBy: null,
      servedModel: lastServedModel,
      wasDowngraded,
      modelArmorVerdict: lastModelArmorVerdict,
      errorCode: lastErrorCode,
      blockCategory: lastBlockCategory,
      turnsCount,
      toolCallsCount: totalToolCalls,
      toolErrorsCount: totalToolErrors,
      inputTokens: totalInputTokens,
      cachedTokens: totalCachedTokens,
      outputTokens: totalOutputTokens,
      thinkingTokens: totalThinkingTokens,
      costUsd: totalCostUsd,
      latencyMs: totalLatencyMs,
      ttftMs: firstTtftMs,
      compilePassed: null,
      testsPassed: 0,
      testsTotal: 0,
      hallucinations: [],
      hallucinationCount: 0,
      deterministicScore: null,
      compositeScore: null,
      finalDiff,
      finalOutputText: finalOutputText || null,
      failureReason: failureReason ?? 'Gateway execution error',
    });
    return { costDeltaUsd: Math.max(0, totalCostUsd - prevTrialCostUsd) };
  }

  // Run authoritative Stage 1 deterministic verification
  const verification: DeterministicVerificationResult = workspace
    ? await runDeterministicVerification({
        workspaceFiles: workspace.snapshotFiles(),
        initialFiles: workspace.getInitialFiles(),
        testCode: evalCase.testCode,
        allowedPackages: evalCase.allowedPackages,
        schemaColumns: evalCase.schemaColumns,
        toolHallucinatedPaths: workspace.getHallucinatedPaths(),
        finalAssistantText: finalOutputText,
      })
    : await verifySingleShotTextOutput({
        assistantText: finalOutputText,
        allowedPackages: evalCase.allowedPackages,
        schemaColumns: evalCase.schemaColumns,
        language: evalCase.language,
      });

  const isSingleShotOrNoTests =
    evalCase.executionMode === 'single_shot' || verification.testsTotal === 0;
  const trialPassed = isSingleShotOrNoTests
    ? verification.compilePassed && verification.hallucinationCount === 0 && !wasDowngraded
    : verification.compilePassed &&
      verification.testsTotal > 0 &&
      verification.testsPassed === verification.testsTotal &&
      !wasDowngraded;

  const status: EvalTrialStatus = trialPassed ? 'passed' : 'failed';

  let resolvedFailureReason = failureReason;
  if (!trialPassed && !resolvedFailureReason) {
    if (wasDowngraded) {
      resolvedFailureReason = `Downgraded by gateway budget policy (${trial.modelId} -> ${lastServedModel ?? 'fallback'})`;
    } else if (!verification.compilePassed) {
      resolvedFailureReason = `TypeScript compilation failed (${verification.compileDiagnostics.length} error${verification.compileDiagnostics.length === 1 ? '' : 's'})`;
    } else if (verification.testRunnerError) {
      resolvedFailureReason = verification.testRunnerError;
    } else if (verification.testsTotal > 0 && verification.testsPassed < verification.testsTotal) {
      resolvedFailureReason = `${verification.testsTotal - verification.testsPassed} of ${verification.testsTotal} unit tests failed`;
    } else if (verification.hallucinationCount > 0) {
      resolvedFailureReason = `${verification.hallucinationCount} verified hallucination(s) detected`;
    } else {
      resolvedFailureReason = 'Verification criteria not satisfied';
    }
  }

  const initialComposite = computeCompositeEvalScore(
    verification.deterministicScore,
    null,
    run.judgeMode,
  );

  await services.repo.updateEvalTrial(trial.trialId, {
    status,
    claimedBy: null,
    servedModel: lastServedModel ?? trial.modelId,
    wasDowngraded,
    modelArmorVerdict: lastModelArmorVerdict,
    errorCode: lastErrorCode,
    blockCategory: lastBlockCategory,
    turnsCount,
    toolCallsCount: totalToolCalls,
    toolErrorsCount: totalToolErrors,
    inputTokens: totalInputTokens,
    cachedTokens: totalCachedTokens,
    outputTokens: totalOutputTokens,
    thinkingTokens: totalThinkingTokens,
    costUsd: totalCostUsd,
    latencyMs: totalLatencyMs,
    ttftMs: firstTtftMs,
    compilePassed: verification.compilePassed,
    testsPassed: verification.testsPassed,
    testsTotal: verification.testsTotal,
    hallucinations: verification.hallucinations,
    hallucinationCount: verification.hallucinationCount,
    deterministicScore: verification.deterministicScore,
    compositeScore: initialComposite,
    finalDiff,
    finalOutputText: finalOutputText || null,
    failureReason: trialPassed ? null : resolvedFailureReason,
  });

  return { costDeltaUsd: Math.max(0, totalCostUsd - prevTrialCostUsd) };
}

async function finalizeEvalRun(params: {
  services: AppServices;
  run: EvalRun;
  suiteName: string;
  cases: readonly EvalCase[];
  callerUser: User;
  catalogModels: readonly ModelCatalogEntry[];
  catalogById: ReadonlyMap<string, ModelCatalogEntry>;
  budgetExhausted: boolean;
  extraCaveats: readonly string[];
}): Promise<EvalRunDetail> {
  const {
    services,
    run,
    suiteName,
    cases,
    callerUser,
    catalogModels,
    catalogById,
    budgetExhausted,
    extraCaveats,
  } = params;

  const trials = await services.repo.listEvalTrials(run.runId, { includeTurns: true });
  const casesById = new Map<string, EvalCase>(cases.map((c) => [c.caseId, c]));
  const modelsMeta = buildModelsMetaMap(catalogModels, [
    ...run.targetModels,
    ...trials.map((t) => t.modelId),
  ]);
  const leaderboard = computeModelEvalLeaderboard(trials, modelsMeta, casesById);

  const effectiveJudgeModelId = run.judgeModelId || run.targetModels[0] || null;
  const shouldUseExpertVerdict =
    run.judgeMode === 'expert_blind' &&
    !budgetExhausted &&
    Boolean(effectiveJudgeModelId) &&
    run.totalCostUsd < run.maxBudgetUsd;

  let verdictResult;
  if (shouldUseExpertVerdict && effectiveJudgeModelId) {
    verdictResult = await withEphemeralEvalKey(
      services,
      callerUser,
      `ops-eval-verdict-${run.runId.slice(0, 10)}`,
      async (apiKey) => {
        const invokeJudge = createLiteLlmExpertJudgeInvoker({
          litellmClient: services.litellmClient,
          apiKey,
          project: `eval:${run.runId}`,
          conversationIdPrefix: `eval-${run.runId}-verdict`,
          computeCostUsd: (modelId, usage) => computeEvalTurnCostUsd(modelId, usage, catalogById),
          timeoutMs: 45_000,
        });
        return synthesizeExecutiveVerdict({
          leaderboard,
          judgeMode: 'expert_blind',
          judgeModelId: effectiveJudgeModelId,
          invokeJudge,
          suiteName,
          casesCount: cases.length,
          runId: run.runId,
        });
      },
    );
  } else {
    verdictResult = await synthesizeExecutiveVerdict({
      leaderboard,
      judgeMode: 'deterministic_only',
      suiteName,
      casesCount: cases.length,
      runId: run.runId,
    });
  }

  const mergedCaveats = [...verdictResult.verdict.caveats];
  const seenCaveats = new Set(mergedCaveats.map((c) => c.trim().toLowerCase()));
  const appendCaveat = (msg: string) => {
    const trimmed = msg.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seenCaveats.has(key) || mergedCaveats.length >= 20) return;
    seenCaveats.add(key);
    mergedCaveats.push(trimmed);
  };

  if (budgetExhausted) {
    appendCaveat(
      `Run spend cap ($${run.maxBudgetUsd.toFixed(2)}) reached; remaining pending trials were skipped cleanly.`,
    );
  }
  for (const c of extraCaveats) {
    appendCaveat(c);
  }

  const finalVerdict = {
    ...verdictResult.verdict,
    caveats: mergedCaveats,
  };

  const latestRun = (await services.repo.getEvalRun(run.runId)) ?? run;
  const completedTrials = trials.filter((t) => isTerminalTrialStatus(t.status)).length;
  const trialCostSum = trials.reduce(
    (sum, t) => sum + (Number.isFinite(t.costUsd) && t.costUsd > 0 ? t.costUsd : 0),
    0,
  );
  const verdictCost = Number.isFinite(verdictResult.judgeUsage.costUsd)
    ? Math.max(0, verdictResult.judgeUsage.costUsd)
    : 0;
  const finalTotalCostUsd = Number(
    Math.max(trialCostSum, latestRun.totalCostUsd + verdictCost).toFixed(6),
  );

  await services.repo.updateEvalRun(run.runId, {
    status: 'completed',
    completedTrials,
    totalCostUsd: finalTotalCostUsd,
    verdict: finalVerdict,
    finishedAt: new Date().toISOString(),
  });

  clearFailedJudgeCasesForRun(run.runId);
  return (await buildEvalRunDetail(services, run.runId, { includeTurns: true }))!;
}

/**
 * Advances an evaluation run by one Cloud Run-safe incremental step within
 * `softDeadlineMs` (default `18_000ms`), executing pending/stale trials,
 * running blind Expert Agent judging per completed case, and finalizing the
 * executive verdict once all work completes or the budget cap is hit.
 */
export async function executeEvalRunStep(
  services: AppServices,
  runId: string,
  callerUser: User,
  opts: ExecuteEvalRunStepOptions = {},
): Promise<ExecuteEvalRunStepResult | null> {
  const initialRun = await services.repo.getEvalRun(runId);
  if (!initialRun) {
    return null;
  }

  // Already terminal -> return immediately without calling Gateway
  if (TERMINAL_RUN_STATUSES.has(initialRun.status)) {
    const detail = await buildEvalRunDetail(services, runId, { includeTurns: true });
    return detail ? { run: detail, hasMore: false } : null;
  }

  if (!services.litellmClient.isRemote) {
    throw new EvalGatewayNotConfiguredError();
  }

  const startedAtMs = Date.now();
  const softDeadlineMs = Math.max(
    1_000,
    Math.min(90_000, Math.round(opts.softDeadlineMs ?? DEFAULT_STEP_SOFT_DEADLINE_MS)),
  );
  const deadlineMs = startedAtMs + softDeadlineMs;
  const maxTrialsPerStep = Math.max(1, Math.min(4, Math.round(opts.maxTrialsPerStep ?? 1)));
  const workerId =
    opts.workerId?.trim() || `eval-worker-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;

  const [suite, catalogModels] = await Promise.all([
    services.repo.getEvalSuite(initialRun.suiteId),
    services.repo.listModels(),
  ]);
  if (!suite) {
    return null;
  }
  const cases = suite.cases ?? (await services.repo.listEvalCases(initialRun.suiteId));
  const casesById = new Map<string, EvalCase>(cases.map((c) => [c.caseId, c]));
  const catalogById = buildCatalogLookup(catalogModels);

  const handleBudgetExhausted = async (runNow: EvalRun): Promise<ExecuteEvalRunStepResult> => {
    const reason = `Run spend cap reached ($${runNow.maxBudgetUsd.toFixed(2)})`;
    await services.repo.skipRemainingPendingEvalTrials(runNow.runId, reason);
    const updatedRun =
      (await syncRunTotalsPreservingJudgeSpend(services, runNow.runId, 0)) ?? runNow;
    const finalized = await finalizeEvalRun({
      services,
      run: updatedRun,
      suiteName: suite.name,
      cases,
      callerUser,
      catalogModels,
      catalogById,
      budgetExhausted: true,
      extraCaveats: getFailedJudgeCaveatsForRun(runNow.runId),
    });
    return { run: finalized, hasMore: false };
  };

  let currentRun = initialRun;

  // Hard budget ceiling check before claiming new trials
  if (currentRun.totalCostUsd >= currentRun.maxBudgetUsd) {
    return handleBudgetExhausted(currentRun);
  }

  // -------------------------------------------------------------------------
  // Step A — Atomically claim & execute pending / stale trials
  // -------------------------------------------------------------------------
  let trialsExecutedThisStep = 0;
  while (trialsExecutedThisStep < maxTrialsPerStep && Date.now() < deadlineMs) {
    const claimed = await services.repo.claimNextPendingEvalTrial(
      runId,
      workerId,
      TRIAL_STALE_CLAIM_MS,
    );
    if (!claimed) {
      break;
    }

    const evalCase = casesById.get(claimed.caseId);
    if (!evalCase) {
      await services.repo.updateEvalTrial(claimed.trialId, {
        status: 'error',
        claimedBy: null,
        failureReason: `Evaluation case '${claimed.caseId}' no longer exists in suite.`,
      });
      await syncRunTotalsPreservingJudgeSpend(services, runId, 0);
      trialsExecutedThisStep += 1;
      continue;
    }

    const { costDeltaUsd } = await executeSingleTrial({
      services,
      run: currentRun,
      evalCase,
      trial: claimed,
      callerUser,
      workerId,
      catalogById,
      deadlineMs,
    });

    trialsExecutedThisStep += 1;
    const refreshed = await syncRunTotalsPreservingJudgeSpend(services, runId, costDeltaUsd);
    if (refreshed) {
      currentRun = refreshed;
    }

    // Re-check cancellation or terminal state after trial completes
    if (TERMINAL_RUN_STATUSES.has(currentRun.status)) {
      const detail = (await buildEvalRunDetail(services, runId, { includeTurns: true }))!;
      return { run: detail, hasMore: false };
    }

    // Enforce hard budget ceiling immediately after trial settles
    if (currentRun.totalCostUsd >= currentRun.maxBudgetUsd) {
      return handleBudgetExhausted(currentRun);
    }
  }

  // Check current trial state across the entire run
  const allTrials = await services.repo.listEvalTrials(runId, { includeTurns: true });
  const hasNonTerminalTrials = allTrials.some((t) => !isTerminalTrialStatus(t.status));
  if (hasNonTerminalTrials) {
    const detail = (await buildEvalRunDetail(services, runId, { includeTurns: true }))!;
    return { run: detail, hasMore: true };
  }

  // If we already ran trial work this step and are near/past the soft deadline,
  // return cleanly so Step B/C runs in the next HTTP request with fresh budget.
  if (trialsExecutedThisStep > 0 && Date.now() >= deadlineMs) {
    const detail = (await buildEvalRunDetail(services, runId, { includeTurns: true }))!;
    return { run: detail, hasMore: true };
  }

  // -------------------------------------------------------------------------
  // Step B — Blind Expert Agent Judging (1 completed unjudged case per step)
  // -------------------------------------------------------------------------
  if (currentRun.judgeMode === 'expert_blind') {
    const effectiveJudgeModelId = currentRun.judgeModelId || currentRun.targetModels[0] || null;

    if (effectiveJudgeModelId && currentRun.totalCostUsd < currentRun.maxBudgetUsd) {
      const trialsByCase = new Map<string, EvalTrial[]>();
      for (const trial of allTrials) {
        const list = trialsByCase.get(trial.caseId);
        if (list) list.push(trial);
        else trialsByCase.set(trial.caseId, [trial]);
      }

      const nextCaseToJudge = cases.find((evalCase) => {
        if (failedJudgeCaseKeys.has(`${runId}:${evalCase.caseId}`)) {
          return false;
        }
        const caseTrials = trialsByCase.get(evalCase.caseId) ?? [];
        if (caseTrials.length === 0) return false;
        if (!caseTrials.every((t) => isTerminalTrialStatus(t.status))) return false;
        const judgeable = caseTrials.filter((t) => t.status === 'passed' || t.status === 'failed');
        return judgeable.some((t) => t.judgeScore === null);
      });

      if (nextCaseToJudge) {
        await services.repo.updateEvalRun(runId, { status: 'judging' });
        const caseTrials = (trialsByCase.get(nextCaseToJudge.caseId) ?? []).filter(
          (t) => t.status === 'passed' || t.status === 'failed',
        );

        const blindCandidates: BlindCandidateInput[] = caseTrials.map((t) => {
          const meta = catalogById.get(t.modelId) ?? catalogById.get(resolveModelAlias(t.modelId));
          const toolSummary = (t.turns ?? []).flatMap((turn) =>
            turn.toolResults.map((tr) => ({
              name: tr.name,
              ok: tr.ok,
              error: tr.error ?? null,
              summary: tr.output ? tr.output.slice(0, 180) : undefined,
            })),
          );
          return {
            trialId: t.trialId,
            modelId: t.modelId,
            provider: meta?.provider ?? null,
            servedModel: t.servedModel,
            deterministicReport: {
              compilePassed: t.compilePassed,
              testsPassed: t.testsPassed,
              testsTotal: t.testsTotal,
              hallucinations: t.hallucinations,
              deterministicScore: t.deterministicScore,
              modelArmorVerdict: t.modelArmorVerdict,
              errorCode: t.errorCode,
              blockCategory: t.blockCategory,
              wasDowngraded: t.wasDowngraded,
              failureReason: t.failureReason,
            },
            finalDiff: t.finalDiff,
            finalOutputText: t.finalOutputText,
            toolCallsSummary: toolSummary,
          };
        });

        const judgeResult = await withEphemeralEvalKey(
          services,
          callerUser,
          `ops-eval-judge-${runId.slice(0, 10)}`,
          async (apiKey) => {
            const invokeJudge = createLiteLlmExpertJudgeInvoker({
              litellmClient: services.litellmClient,
              apiKey,
              project: `eval:${runId}`,
              conversationIdPrefix: `eval-${runId}-${nextCaseToJudge.caseId}-judge`,
              computeCostUsd: (modelId, usage) =>
                computeEvalTurnCostUsd(modelId, usage, catalogById),
              timeoutMs: Math.max(15_000, Math.min(60_000, deadlineMs - Date.now() + 15_000)),
            });

            return evaluateCaseCandidatesBlind({
              evalCase: nextCaseToJudge,
              candidates: blindCandidates,
              judgeModelId: effectiveJudgeModelId,
              invokeJudge,
              shuffleFn: opts.shuffleFn,
              runId,
            });
          },
        );

        if (judgeResult.ok) {
          let judgedCount = 0;
          for (const trial of caseTrials) {
            const evaluated = judgeResult.evaluations[trial.trialId];
            if (!evaluated) continue;
            judgedCount += 1;
            const compositeScore = computeCompositeEvalScore(
              trial.deterministicScore ?? 0,
              evaluated.judgeScore,
              currentRun.judgeMode,
            );
            await services.repo.updateEvalTrial(trial.trialId, {
              judgeScore: evaluated.judgeScore,
              judgeRubric: evaluated.rubric,
              hallucinations: evaluated.mergedHallucinations,
              hallucinationCount: evaluated.mergedHallucinations.length,
              compositeScore,
            });
          }
          if (judgedCount < caseTrials.length) {
            recordFailedJudgeCase(
              runId,
              nextCaseToJudge.caseId,
              judgeResult.caveats[0] ||
                `Blind expert judge partially omitted candidates on "${nextCaseToJudge.title}"; retained Stage 1 deterministic scores for omitted trials.`,
            );
          } else if (judgeResult.caveats.length > 0) {
            for (const c of judgeResult.caveats) {
              recordFailedJudgeCase(runId, `${nextCaseToJudge.caseId}:note`, c);
            }
          }
        } else {
          const fallbackCaveat =
            judgeResult.caveats[0] ||
            `Blind expert judge unavailable for "${nextCaseToJudge.title}"; retained Stage 1 deterministic scores.`;
          recordFailedJudgeCase(runId, nextCaseToJudge.caseId, fallbackCaveat);
        }

        const refreshedAfterJudge = await syncRunTotalsPreservingJudgeSpend(
          services,
          runId,
          judgeResult.judgeUsage.costUsd,
          'judging',
        );
        if (refreshedAfterJudge) {
          currentRun = refreshedAfterJudge;
        }

        // Check if more cases remain unjudged (or if budget is now exhausted -> finalize)
        if (currentRun.totalCostUsd >= currentRun.maxBudgetUsd) {
          return handleBudgetExhausted(currentRun);
        }

        const updatedTrials = await services.repo.listEvalTrials(runId);
        const remainingUnjudged = cases.some((c) => {
          if (failedJudgeCaseKeys.has(`${runId}:${c.caseId}`)) return false;
          const cts = updatedTrials.filter(
            (t) => t.caseId === c.caseId && (t.status === 'passed' || t.status === 'failed'),
          );
          return cts.some((t) => t.judgeScore === null);
        });

        if (remainingUnjudged || Date.now() >= deadlineMs) {
          const detail = (await buildEvalRunDetail(services, runId, { includeTurns: true }))!;
          return { run: detail, hasMore: true };
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Step C — Finalize Run & Synthesize Executive Verdict
  // -------------------------------------------------------------------------
  const finalized = await finalizeEvalRun({
    services,
    run: currentRun,
    suiteName: suite.name,
    cases,
    callerUser,
    catalogModels,
    catalogById,
    budgetExhausted: currentRun.totalCostUsd >= currentRun.maxBudgetUsd,
    extraCaveats: getFailedJudgeCaveatsForRun(runId),
  });

  return { run: finalized, hasMore: false };
}
