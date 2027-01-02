/**
 * Evaluation runs on the Control Plane side: starting the runner, the keys it
 * gets for each attempt, and the run details people see. The attempts
 * themselves run in the `eval-runner` job.
 */

import crypto from 'node:crypto';
import {
  EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
  EVAL_MIN_PRICED_ATTEMPTS,
  classifyEvalTaskDifficulty,
  computeCostBreakdown,
  computeExpectedAttemptCostUsd,
  computeModelEvalLeaderboard,
  computePerAttemptBudgetUsd,
  computeUtilizationPct,
  estimateTaskCostUsd,
  getDefaultModelPricing,
  getEvalTaskDifficultyWeight,
  hasPositiveModelPricing,
  redactEvalCase,
  resolveModelAlias,
  type BudgetStatus,
  type EvalCase,
  type EvalCaseBaseline,
  type EvalCostHistoryRow,
  type EvalGrading,
  type EvalModelMeta,
  type EvalModelPricing,
  type EvalRun,
  type EvalRunDetail,
  type EvalSetting,
  type EvalSpending,
  type EvalSuite,
  type EvalTaskCostBasis,
  type EvalTaskDifficultyInput,
  type EvalTrial,
  type ModelCatalogEntry,
  type ScopeType,
  type User,
} from '@agy/shared';
import {
  evalTrialDiffHasFiles,
  type EvalRecheckCaseUpdate,
  type EvalTrialRecheckSummary,
} from '../db/repository.js';
import type { AppServices } from '../routes/context.js';
import { failedCheckReader } from './evalChecks.js';
import { hasUsableSavedDiff } from './evalDiff.js';
import { hideSecrets } from './evalScoring.js';
import { hideAllKeys, taskSecretValues } from './evalSecrets.js';
import { STARTER_TASKS, type StarterTask } from './evalStarterKit.js';

export const EVAL_RUN_TOKEN_TTL_MS = 6 * 60 * 60_000;
export const EVAL_KEY_TTL_SECONDS = 45 * 60;
export const EVAL_PREFLIGHT_BLOCK_PCT = 90;
export const EVAL_PREFLIGHT_WARN_PCT = 80;
const MAX_RUNNER_TASKS = 6;

export const hashRunToken = (token: string): string =>
  crypto.createHash('sha256').update(token, 'utf8').digest('hex');

/**
 * Gives a run a new token and starts the runner. When it does not start, the
 * run is marked failed with the reason and can be resumed.
 */
export async function startEvalRunner(
  services: AppServices,
  run: Pick<EvalRun, 'runId' | 'totalTrials' | 'completedTrials'>,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { repo } = services;
  const token = crypto.randomBytes(32).toString('base64url');
  try {
    await repo.setEvalRunnerToken(
      run.runId,
      hashRunToken(token),
      new Date(Date.now() + EVAL_RUN_TOKEN_TTL_MS).toISOString(),
    );
    await repo.updateEvalRun(run.runId, { runnerState: 'starting' });
    const execution = await services.evalRunnerJob.start({
      runId: run.runId,
      token,
      taskCount: Math.min(MAX_RUNNER_TASKS, Math.max(1, run.totalTrials - run.completedTrials)),
    });
    await repo.updateEvalRun(run.runId, { runnerExecution: execution });
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const reason = `The test runner did not start. ${hideSecrets(message, [token])}`.slice(0, 500);
    await repo.updateEvalRun(run.runId, {
      status: 'failed',
      statusReason: reason,
      finishedAt: new Date().toISOString(),
    });
    return { ok: false, reason };
  }
}

/**
 * Starts the runner for a re-check whose token was stored atomically by `startEvalRecheck`.
 * Guards every step on that token hash so a canceled or slow launch cannot touch a newer re-check.
 */
export async function startEvalRecheckRunner(
  services: AppServices,
  runId: string,
  queued: number,
  token: string,
  tokenHash: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { repo } = services;
  try {
    if (!(await repo.verifyEvalRunnerToken(runId, tokenHash))) {
      return { ok: false, reason: 'The re-check was canceled before the runner started.' };
    }
    const execution = await services.evalRunnerJob.start({
      runId,
      token,
      taskCount: Math.min(MAX_RUNNER_TASKS, Math.max(1, queued)),
    });
    await repo.setEvalRecheckExecution(runId, tokenHash, execution);
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const reason = `The test runner did not start. ${hideSecrets(message, [token])}`.slice(0, 500);
    await repo.cancelEvalRecheck(runId, { expectedTokenHash: tokenHash });
    return { ok: false, reason };
  }
}

const canonicalFiles = (files: ReadonlyArray<{ path: string; content: string }>): string =>
  JSON.stringify(
    [...files]
      .map((f) => [f.path, f.content] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
  );

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function normalizeGrading(grading: EvalGrading | null | undefined) {
  if (!grading) return null;
  return {
    taskId: grading.taskId,
    rules: grading.rules ?? [],
    keepPassing: grading.keepPassing ?? [],
    stop: grading.stop
      ? { mustName: grading.stop.mustName, mustNotChange: grading.stop.mustNotChange ?? [] }
      : null,
  };
}

/** Matches a stored task to its current ready-made task by `grading.taskId`, or for older runs by exact title, files and prompt. */
export function findMatchingStarterTask(
  evalCase: Pick<EvalCase, 'title' | 'promptText' | 'workspaceFiles' | 'grading'>,
  tasks: readonly StarterTask[] = STARTER_TASKS,
): StarterTask | null {
  const taskId = evalCase.grading?.taskId;
  if (taskId) {
    return tasks.find((t) => (t.grading?.taskId ?? t.caseId) === taskId) ?? null;
  }
  const filesKey = canonicalFiles(evalCase.workspaceFiles);
  const title = evalCase.title.trim();
  const prompt = evalCase.promptText.trim();
  return (
    tasks.find(
      (t) =>
        t.title.trim() === title &&
        t.promptText.trim() === prompt &&
        canonicalFiles(t.workspaceFiles ?? []) === filesKey,
    ) ?? null
  );
}

export type EvalTrialRecheckCandidate =
  | Pick<EvalTrial, 'trialId' | 'caseId' | 'status' | 'finalDiff' | 'checks'>
  | EvalTrialRecheckSummary;

/** Which cases and usable finished attempts of a completed run need to be checked again. */
export function planEvalRecheck(
  cases: readonly EvalCase[],
  trials: readonly EvalTrialRecheckCandidate[],
  retryTrialIds: readonly string[] = [],
  tasks: readonly StarterTask[] = STARTER_TASKS,
  options: { force?: boolean } = {},
): { caseUpdates: EvalRecheckCaseUpdate[]; trialIds: string[] } {
  const caseUpdates: EvalRecheckCaseUpdate[] = [];
  const trialIds = new Set<string>();
  const isUsable = (t: EvalTrialRecheckCandidate) =>
    (t.status === 'passed' || t.status === 'failed') &&
    ('hasUsableDiff' in t ? t.hasUsableDiff : hasUsableSavedDiff(t.finalDiff));
  const missingChecks = (t: EvalTrialRecheckCandidate) =>
    'hasChecks' in t ? !t.hasChecks : t.checks === null || t.checks === undefined;

  for (const evalCase of cases) {
    const starter = findMatchingStarterTask(evalCase, tasks);
    if (!starter) continue;
    const starterHidden = starter.hiddenTests ?? [];
    const starterGrading = starter.grading ?? null;
    const starterRunner = starter.testRunner ?? null;
    const changed =
      canonicalFiles(evalCase.hiddenTests) !== canonicalFiles(starterHidden) ||
      stableStringify(normalizeGrading(evalCase.grading)) !==
        stableStringify(normalizeGrading(starterGrading)) ||
      (evalCase.testRunner ?? null) !== starterRunner;
    const usable = trials.filter((t) => t.caseId === evalCase.caseId && isUsable(t));
    if (changed && usable.length > 0) {
      caseUpdates.push({
        caseId: evalCase.caseId,
        hiddenTests: starterHidden,
        grading: starterGrading,
        testRunner: starterRunner,
      });
      for (const t of usable) trialIds.add(t.trialId);
    } else if (!changed) {
      for (const t of usable) {
        if (missingChecks(t)) trialIds.add(t.trialId);
      }
    }
  }

  const retrySet = new Set(retryTrialIds);
  for (const t of trials) {
    if ((options.force || retrySet.has(t.trialId)) && isUsable(t)) trialIds.add(t.trialId);
  }
  return { caseUpdates, trialIds: [...trialIds] };
}

const PAT_SYNTHETIC_EMAIL_RE = /^pat-([A-Za-z0-9._-]+)@api-token\.local$/i;

function isAllowlistedOrgAdminServiceAccount(
  services: AppServices,
  email: string,
): boolean {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  const allowlist = services.config.oidcAllowedServiceAccounts ?? [];
  return allowlist.some((entry) => entry.trim().toLowerCase() === normalized);
}

/**
 * The person a run's keys belong to, or null when that person lost access.
 * - Resolves enrolled human creators directly (must be `active`).
 * - Resolves PAT synthetic emails (`pat-<tokenId>@api-token.local`) strictly to the active PAT's
 *   `ownerUserId` (must also be `active`).
 * - Fails closed (`null`) for missing, deleted, or inactive creators — never escalates to
 *   `org_admin` except for explicitly configured `OIDC_ALLOWED_SERVICE_ACCOUNTS` principals.
 */
export async function resolveRunKeyUser(services: AppServices, run: EvalRun): Promise<User | null> {
  const rawCreator = (run.createdBy ?? '').trim();
  if (!rawCreator) return null;

  const creator = await services.repo.getUserByEmail(rawCreator);
  if (creator) return creator.status === 'active' ? creator : null;

  const patMatch = PAT_SYNTHETIC_EMAIL_RE.exec(rawCreator);
  if (patMatch) {
    const tokenId = patMatch[1]!;
    const pat = await services.repo.getAdminApiTokenById(tokenId).catch(() => null);
    if (!pat || pat.status !== 'active' || !pat.ownerUserId) {
      return null;
    }
    if (pat.expiresAt && Date.parse(pat.expiresAt) <= Date.now()) {
      return null;
    }
    const owner = await services.repo.getUser(pat.ownerUserId).catch(() => null);
    return owner && owner.status === 'active' ? owner : null;
  }

  if (isAllowlistedOrgAdminServiceAccount(services, rawCreator)) {
    const [admin] = await services.repo.listUsers({
      status: 'active',
      sortBy: 'role_asc',
      limit: 1,
    });
    return admin?.role === 'org_admin' ? admin : null;
  }

  return null;
}

export interface IssueTrialKeyOptions {
  /** Hard USD budget ceiling for this single attempt (clamped >= $0.01). */
  maxBudgetUsd: number;
  /** Restricts the LiteLLM virtual key strictly to these model IDs (e.g. `[trial.modelId]`). */
  models: readonly string[];
}

/** A key for one attempt. The attempt's ID is in the alias so it can be found and revoked. */
export async function issueTrialKey(
  services: AppServices,
  user: User,
  trialId: string,
  options?: IssueTrialKeyOptions,
): Promise<string> {
  const alias = `ops-eval-${trialId}-${crypto.randomBytes(4).toString('hex')}`;
  const rawBudget = options?.maxBudgetUsd;
  const maxBudgetUsd =
    typeof rawBudget === 'number' && Number.isFinite(rawBudget) && rawBudget > 0
      ? Math.max(0.01, Number(rawBudget.toFixed(6)))
      : EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD;
  const models =
    options?.models && options.models.length > 0
      ? Array.from(new Set(options.models.map((m) => m.trim()).filter(Boolean)))
      : undefined;
  const key = await services.litellmClient.generateKey({
    user,
    alias,
    authPhase: 'eval_runner',
    durationSeconds: EVAL_KEY_TTL_SECONDS,
    maxBudgetUsd,
    ...(models && models.length > 0 ? { models } : {}),
  });
  try {
    await services.repo.createIssuedKey({
      userId: user.userId,
      keyPrefix: key.keyPrefix,
      litellmKeyHash: key.keyHash,
      keyAlias: alias,
      authPhase: 'eval_runner',
      expiresAt: key.expiresAt,
    });
  } catch (err) {
    await services.litellmClient.deleteKey(key.keyHash).catch(async (delErr) => {
      await services.repo
        .enqueueRevocationOutbox({
          kind: 'litellm_delete_key',
          targetId: key.keyHash,
          payload: { keyHash: key.keyHash, alias, trialId, reason: 'eval_key_persist_failed' },
          lastError: delErr instanceof Error ? delErr.message : String(delErr),
        })
        .catch(() => {});
    });
    throw err;
  }
  return key.apiKey;
}

/**
 * Revokes the keys of these attempts. A key that can't be revoked now stays
 * listed as active and stops working when it expires.
 */
export async function revokeTrialKeys(
  services: AppServices,
  trialIds: readonly string[],
  reason: string,
  issuedBefore = new Date().toISOString(),
): Promise<void> {
  if (trialIds.length === 0) return;
  const keys = await services.repo.listIssuedKeys({ activeOnly: true, authPhase: 'eval_runner' });
  const wanted = new Set(trialIds);
  const revokedKeyIds: string[] = [];
  for (const key of keys) {
    const trialId = /^ops-eval-(.+)-[0-9a-f]{8}$/.exec(key.keyAlias)?.[1];
    if (!trialId || !wanted.has(trialId) || key.createdAt > issuedBefore) continue;
    try {
      await services.litellmClient
        .deleteKey(key.litellmKeyHash)
        .catch(() => services.litellmClient.deleteKey(key.litellmKeyHash));
      await services.repo.revokeIssuedKey(key.keyId, reason);
      revokedKeyIds.push(key.keyId);
    } catch {
      console.error(`[evals] Could not revoke the key for attempt ${trialId}. It expires at ${key.expiresAt}.`);
    }
  }
  if (revokedKeyIds.length > 0) {
    try {
      await services.repo.deleteIssuedKeysByIds(revokedKeyIds);
    } catch (err) {
      console.warn(
        `[evals] Could not delete ${revokedKeyIds.length} revoked evaluation key row(s); hourly cleanup will retry:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

/** Resolves catalog or fallback pricing fields for an evaluation model. */
export function resolveEvalModelPricing(
  modelId: string,
  catalogById: ReadonlyMap<string, ModelCatalogEntry>,
): EvalModelPricing | undefined {
  return (
    catalogById.get(modelId) ??
    catalogById.get(resolveModelAlias(modelId)) ??
    getDefaultModelPricing(modelId)
  );
}

/**
 * Returns the model-priced per-attempt cap and expected claim holdback for a single trial setting.
 */
export function computeTrialAttemptBudget(
  setting: Pick<EvalSetting, 'modelId' | 'effort'>,
  catalogById: ReadonlyMap<string, ModelCatalogEntry>,
  taskEstimate?: EvalTaskCostBasis,
): { perAttemptBudgetUsd: number; expectedCostUsd: number } {
  const pricing = resolveEvalModelPricing(setting.modelId, catalogById);
  return {
    perAttemptBudgetUsd: computePerAttemptBudgetUsd(pricing, setting.effort),
    expectedCostUsd: computeExpectedAttemptCostUsd(
      pricing,
      taskEstimate ?? 'standard',
      setting.effort,
    ),
  };
}

/**
 * Highest model-scaled per-attempt cap across a run's selected settings so more expensive models
 * in a multi-model run are not stopped prematurely at the flat default.
 */
export function computeRunMaxCostPerAttemptUsd(
  settings: readonly EvalSetting[],
  catalogById: ReadonlyMap<string, ModelCatalogEntry>,
): number {
  if (settings.length === 0) return EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD;
  let highest = 0;
  for (const setting of settings) {
    const { perAttemptBudgetUsd } = computeTrialAttemptBudget(setting, catalogById);
    if (perAttemptBudgetUsd > highest) highest = perAttemptBudgetUsd;
  }
  return highest > 0 ? highest : EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD;
}

const MIN_HISTORY_HOLDBACK_USD = 0.1;

/**
 * Average expected USD cost per attempt across a run's settings, used for claim holdback when
 * dispatching concurrent trials. Requires at least `EVAL_MIN_PRICED_ATTEMPTS` samples before
 * using measured history, and floors history rows at `max($0.10, catalogExpected * 0.5)`.
 */
export function computeRunExpectedAttemptCostUsd(
  settings: readonly EvalSetting[],
  catalogById: ReadonlyMap<string, ModelCatalogEntry>,
  costHistory: readonly EvalCostHistoryRow[] = [],
): number {
  if (settings.length === 0) {
    return computeExpectedAttemptCostUsd(undefined);
  }
  const historyByKey = new Map<string, EvalCostHistoryRow>(
    costHistory
      .filter(
        (row) =>
          row.attempts >= EVAL_MIN_PRICED_ATTEMPTS &&
          Number.isFinite(row.avgCostUsd) &&
          row.avgCostUsd > 0,
      )
      .map((row) => [`${row.modelId}|${row.effort}`, row]),
  );
  let sum = 0;
  for (const setting of settings) {
    const catalogExpected = computeTrialAttemptBudget(setting, catalogById).expectedCostUsd;
    const hist = historyByKey.get(`${setting.modelId}|${setting.effort}`);
    if (hist) {
      const floor = Math.max(MIN_HISTORY_HOLDBACK_USD, catalogExpected * 0.5);
      sum += Math.max(hist.avgCostUsd, floor);
    } else {
      sum += catalogExpected;
    }
  }
  return Number((sum / settings.length).toFixed(6));
}

export interface EvalRunCostEstimate {
  estimatedTotalUsd: number;
  perTaskAcrossSettingsUsd: number;
  totalTrials: number;
  estimatedTasksPerSetting: number;
  estimatedAttemptsCovered: number;
  source: 'history' | 'catalog' | 'mixed';
  bySetting: Array<{
    modelId: string;
    effort: EvalSetting['effort'];
    expectedAttemptUsd: number;
    perAttemptBudgetUsd: number;
    estimatedSubtotalUsd: number;
    source: 'history' | 'catalog';
  }>;
}

export type EvalEstimateCaseInput = EvalTaskDifficultyInput & {
  title?: string;
  baseline?: EvalCaseBaseline | null;
  grading?: EvalGrading | null;
};

/** Estimates total run cost from prior measured attempts when present, else catalog pricing. */
export function estimateEvalRunCost(params: {
  settings: readonly EvalSetting[];
  caseCount: number;
  cases?: readonly EvalEstimateCaseInput[];
  isQuick?: boolean;
  attempts: number;
  catalogById: ReadonlyMap<string, ModelCatalogEntry>;
  costHistory?: readonly EvalCostHistoryRow[];
  maxBudgetUsd: number;
}): EvalRunCostEstimate {
  const { settings, attempts, catalogById, maxBudgetUsd } = params;
  const cases = params.cases;
  const count = cases ? cases.length : Math.max(0, params.caseCount);
  const historyByKey = new Map<string, EvalCostHistoryRow>(
    (params.costHistory ?? [])
      .filter(
        (row) =>
          row.attempts >= EVAL_MIN_PRICED_ATTEMPTS &&
          Number.isFinite(row.avgCostUsd) &&
          row.avgCostUsd > 0,
      )
      .map((row) => [`${row.modelId}|${row.effort}`, row]),
  );

  const normalizedTasks = cases?.map((task) => {
    const starterTaskSet =
      task.taskSet === undefined && task.title && task.promptText && task.workspaceFiles
        ? findMatchingStarterTask({
            title: task.title,
            promptText: task.promptText,
            workspaceFiles: task.workspaceFiles.map((f) => ({ path: (f as { path?: string }).path ?? '', content: f.content })),
            grading: task.grading ?? null,
          })?.taskSet
        : undefined;
    const difficulty = classifyEvalTaskDifficulty(
      starterTaskSet ? { ...task, taskSet: starterTaskSet } : task,
      params.isQuick === true,
    );
    return { task, difficulty, weight: getEvalTaskDifficultyWeight(difficulty) };
  });

  const bySetting: EvalRunCostEstimate['bySetting'] = [];
  let totalPerTryUsd = 0;
  let usedHistory = false;
  let usedCatalog = false;

  for (const setting of settings) {
    const hist = historyByKey.get(`${setting.modelId}|${setting.effort}`);
    const pricing = resolveEvalModelPricing(setting.modelId, catalogById);
    const budget = computeTrialAttemptBudget(setting, catalogById);
    const standardAttemptUsd = hist ? hist.avgCostUsd : budget.expectedCostUsd;
    const source = hist ? ('history' as const) : ('catalog' as const);
    if (hist) usedHistory = true;
    else usedCatalog = true;

    let settingPerTryUsd = 0;
    if (normalizedTasks) {
      for (const { task, difficulty, weight } of normalizedTasks) {
        if (hist) {
          settingPerTryUsd += hist.avgCostUsd * weight;
        } else if (
          task.executionMode === 'single_shot' &&
          task.baseline &&
          task.baseline.inputTokens + task.baseline.outputTokens + task.baseline.thinkingTokens > 0 &&
          hasPositiveModelPricing(pricing)
        ) {
          settingPerTryUsd += estimateTaskCostUsd(
            pricing,
            {
              inputTokens: task.baseline.inputTokens,
              cachedInputTokens: task.baseline.cachedTokens,
              outputTokens: task.baseline.outputTokens,
              thinkingTokens: task.baseline.thinkingTokens,
            },
            setting.effort,
          );
        } else {
          settingPerTryUsd += computeExpectedAttemptCostUsd(pricing, difficulty, setting.effort);
        }
      }
    } else {
      settingPerTryUsd = standardAttemptUsd * count;
    }

    const expectedAttemptUsd =
      count > 0 ? Number((settingPerTryUsd / count).toFixed(6)) : Number(standardAttemptUsd.toFixed(6));
    const estimatedSubtotalUsd = Number((settingPerTryUsd * attempts).toFixed(6));
    totalPerTryUsd += settingPerTryUsd;
    bySetting.push({
      modelId: setting.modelId,
      effort: setting.effort,
      expectedAttemptUsd,
      perAttemptBudgetUsd: budget.perAttemptBudgetUsd,
      estimatedSubtotalUsd,
      source,
    });
  }

  const totalTrials = settings.length * count * attempts;
  const perTaskAcrossSettingsUsd = count > 0 ? totalPerTryUsd / count : 0;
  const estimatedTotalUsd = Number((totalPerTryUsd * attempts).toFixed(2));
  const avgPerAttempt = settings.length > 0 ? perTaskAcrossSettingsUsd / settings.length : 0;
  const estimatedTasksPerSetting =
    perTaskAcrossSettingsUsd * attempts > 0
      ? Math.min(count, Math.floor((maxBudgetUsd + 1e-9) / (perTaskAcrossSettingsUsd * attempts)))
      : count;
  const estimatedAttemptsCovered =
    avgPerAttempt > 0
      ? Math.min(totalTrials, Math.floor((maxBudgetUsd + 1e-9) / avgPerAttempt))
      : totalTrials;
  const source: EvalRunCostEstimate['source'] =
    usedHistory && usedCatalog ? 'mixed' : usedHistory ? 'history' : 'catalog';

  return {
    estimatedTotalUsd,
    perTaskAcrossSettingsUsd: Number(perTaskAcrossSettingsUsd.toFixed(6)),
    totalTrials,
    estimatedTasksPerSetting,
    estimatedAttemptsCovered,
    source,
    bySetting,
  };
}

export interface EvalBudgetPreflightScope {
  scope: 'team_monthly' | 'bu_monthly' | 'org_monthly';
  scopeType: Extract<ScopeType, 'team' | 'bu' | 'org'>;
  scopeId: string;
  scopeName: string;
  spentUsd: number;
  effectiveLimitUsd: number;
  uncapped: boolean;
  utilizationPct: number;
  projectedSpendUsd: number;
  projectedUtilizationPct: number;
  downgradePct: number;
  hardStopPct: number;
  enforcementMode: 'enforce' | 'shadow';
  status: BudgetStatus;
  blocking: boolean;
  reason: string | null;
}

export interface EvalBudgetPreflightWarning {
  scope: EvalBudgetPreflightScope['scope'];
  scopeType: EvalBudgetPreflightScope['scopeType'];
  scopeId: string;
  scopeName: string;
  severity: 'blocking' | 'warning';
  utilizationPct: number;
  projectedUtilizationPct: number;
  message: string;
}

export interface EvalBudgetPreflightResult {
  ok: boolean;
  blocked: boolean;
  autoDowngradeEnabled: boolean;
  scopes: EvalBudgetPreflightScope[];
  blockingScopes: EvalBudgetPreflightScope[];
  warnings: EvalBudgetPreflightWarning[];
  message: string | null;
}

const ENCLOSING_EVAL_SCOPES: ReadonlyArray<{
  scope: EvalBudgetPreflightScope['scope'];
  scopeType: EvalBudgetPreflightScope['scopeType'];
}> = [
  { scope: 'team_monthly', scopeType: 'team' },
  { scope: 'bu_monthly', scopeType: 'bu' },
  { scope: 'org_monthly', scopeType: 'org' },
];

function formatPctWhole(pct: number): string {
  return `${Math.round(pct)}%`;
}

/**
 * Inspects the enclosing team, business unit, and organization monthly budgets (merging live Redis
 * counters with SQL ledger spend via `BudgetEngine`) before launching or resuming an evaluation.
 */
export async function checkEvalBudgetPreflight(
  services: AppServices,
  user: User,
  options: {
    additionalSpendUsd?: number;
    /** Remaining `maxBudgetUsd - totalCostUsd` of currently queued/running eval runs per scope. */
    reservedSpendByScope?: Partial<Record<EvalBudgetPreflightScope['scope'], number>>;
    now?: Date;
    scopes?: ReadonlyArray<EvalBudgetPreflightScope['scope']>;
  } = {},
): Promise<EvalBudgetPreflightResult> {
  const now = options.now ?? new Date();
  const additionalSpendUsd = Math.max(0, Number(options.additionalSpendUsd ?? 0) || 0);
  const selectedScopes = options.scopes
    ? ENCLOSING_EVAL_SCOPES.filter((entry) => options.scopes!.includes(entry.scope))
    : ENCLOSING_EVAL_SCOPES;
  const [snapshots, opsSettings, teamPolicy, buPolicy, orgPolicy] = await Promise.all([
    services.budgetEngine.getUserScopeSnapshots(user, undefined, now),
    services.repo.getOpsSettings(),
    services.repo.getBudgetPolicy('team', user.teamId),
    services.repo.getBudgetPolicy('bu', user.buId),
    services.repo.getBudgetPolicy('org', user.orgId),
  ]);
  const policyByType = { team: teamPolicy, bu: buPolicy, org: orgPolicy } as const;
  const snapByScope = new Map(snapshots.map((s) => [s.scope, s]));
  const autoDowngrade = opsSettings.autoDowngradeEnabled !== false;

  const scopes: EvalBudgetPreflightScope[] = [];
  const blockingScopes: EvalBudgetPreflightScope[] = [];
  const warnings: EvalBudgetPreflightWarning[] = [];

  for (const { scope, scopeType } of selectedScopes) {
    const snap = snapByScope.get(scope);
    const policy = policyByType[scopeType];
    const scopeId = snap?.scopeId ?? (scopeType === 'team' ? user.teamId : scopeType === 'bu' ? user.buId : user.orgId);
    const scopeName = snap?.scopeName || scopeId;
    const uncapped = !policy || Boolean(policy.monthlyUncapped);
    const enforcementMode: 'enforce' | 'shadow' =
      policy?.enforcementMode === 'shadow' ? 'shadow' : 'enforce';
    const spentUsd = Number((snap?.spendAfterUsd ?? 0).toFixed(6));
    const reservedUsd = Math.max(
      0,
      Number(options.reservedSpendByScope?.[scope] ?? 0) || 0,
    );
    const effectiveLimitUsd = uncapped ? 0 : Number((snap?.effectiveLimitUsd ?? 0).toFixed(6));
    const downgradePct = policy?.downgradePct ?? 90;
    const hardStopPct = policy?.hardStopPct ?? 100;
    const utilizationPct = uncapped ? 0 : Number((snap?.pctAfter ?? 0).toFixed(1));
    const totalPendingUsd = reservedUsd + additionalSpendUsd;
    const projectedSpendUsd = Number((spentUsd + totalPendingUsd).toFixed(6));
    const projectedUtilizationPct = uncapped
      ? 0
      : computeUtilizationPct(projectedSpendUsd, effectiveLimitUsd, false);
    const status: BudgetStatus = uncapped ? 'healthy' : (snap?.status ?? 'healthy');

    let blocking = false;
    let reason: string | null = null;

    if (!uncapped) {
      const exhausted = utilizationPct >= hardStopPct;
      const alreadyAtDowngrade = autoDowngrade && utilizationPct >= downgradePct;
      const alreadyTight = autoDowngrade && utilizationPct >= EVAL_PREFLIGHT_BLOCK_PCT;
      const projectsBlock = totalPendingUsd > 0 && projectedUtilizationPct >= hardStopPct;
      const projectsDowngrade =
        totalPendingUsd > 0 && autoDowngrade && projectedUtilizationPct >= downgradePct;

      if (exhausted) {
        reason = `${scopeName} monthly budget is ${formatPctWhole(utilizationPct)} used and exhausted. Raise the budget before starting.`;
      } else if (alreadyTight || alreadyAtDowngrade) {
        reason = `${scopeName} monthly budget is ${formatPctWhole(utilizationPct)} used. Raise the budget before starting.`;
      } else if (projectsBlock) {
        const reserveNote = reservedUsd > 0 ? ` (plus $${reservedUsd.toFixed(2)} reserved by active runs)` : '';
        reason = `${scopeName} monthly budget is ${formatPctWhole(utilizationPct)} used. Adding this $${additionalSpendUsd.toFixed(2)} run limit${reserveNote} would reach ${formatPctWhole(projectedUtilizationPct)} and block requests. Raise the budget or lower the run limit before starting.`;
      } else if (projectsDowngrade) {
        const reserveNote = reservedUsd > 0 ? ` (plus $${reservedUsd.toFixed(2)} reserved by active runs)` : '';
        reason = `${scopeName} monthly budget is ${formatPctWhole(utilizationPct)} used. Adding this $${additionalSpendUsd.toFixed(2)} run limit${reserveNote} would reach ${formatPctWhole(projectedUtilizationPct)} and trigger automatic model downgrade. Raise the budget or lower the run limit before starting.`;
      }

      if (reason) {
        if (enforcementMode === 'enforce') {
          blocking = true;
          warnings.push({
            scope,
            scopeType,
            scopeId,
            scopeName,
            severity: 'blocking',
            utilizationPct,
            projectedUtilizationPct,
            message: reason,
          });
        } else {
          warnings.push({
            scope,
            scopeType,
            scopeId,
            scopeName,
            severity: 'warning',
            utilizationPct,
            projectedUtilizationPct,
            message: `${scopeName} monthly budget is ${formatPctWhole(utilizationPct)} used (observe-only mode).`,
          });
        }
      } else if (
        utilizationPct >= EVAL_PREFLIGHT_WARN_PCT ||
        (additionalSpendUsd > 0 && projectedUtilizationPct >= EVAL_PREFLIGHT_WARN_PCT)
      ) {
        const displayPct = Math.max(utilizationPct, projectedUtilizationPct);
        warnings.push({
          scope,
          scopeType,
          scopeId,
          scopeName,
          severity: 'warning',
          utilizationPct,
          projectedUtilizationPct,
          message: `${scopeName} monthly budget is nearing its limit (${formatPctWhole(displayPct)} used${additionalSpendUsd > 0 && projectedUtilizationPct > utilizationPct ? ' including this run' : ''}).`,
        });
      }
    }

    const entry: EvalBudgetPreflightScope = {
      scope,
      scopeType,
      scopeId,
      scopeName,
      spentUsd,
      effectiveLimitUsd,
      uncapped,
      utilizationPct,
      projectedSpendUsd,
      projectedUtilizationPct,
      downgradePct,
      hardStopPct,
      enforcementMode,
      status,
      blocking,
      reason,
    };
    scopes.push(entry);
    if (blocking) blockingScopes.push(entry);
  }

  return {
    ok: blockingScopes.length === 0,
    blocked: blockingScopes.length > 0,
    autoDowngradeEnabled: autoDowngrade,
    scopes,
    blockingScopes,
    warnings,
    message: blockingScopes[0]?.reason ?? null,
  };
}

/**
 * Cost of a whole attempt from catalog rates. The surcharge for very long requests is decided per
 * request, so the runner counts the tokens of those requests separately.
 */
export function computeAttemptCostUsd(
  modelId: string,
  spending: EvalSpending,
  model: ModelCatalogEntry | undefined,
): number {
  const pricing = model ?? getDefaultModelPricing(modelId);
  const price = (usage: EvalSpending['usage']) =>
    computeCostBreakdown({
      modelId,
      ...usage,
      pricingEntry: pricing ? { ...pricing, longContextThreshold: 0 } : undefined,
    }).costUsd;
  const surcharge = Math.max(0, (pricing?.longContextMultiplier ?? 1) - 1);
  return (
    price(spending.usage) +
    price(spending.uncountedUsage) +
    surcharge * (price(spending.longContextUsage) + price(spending.uncountedLongContextUsage))
  );
}

/**
 * Closes the gap when every worker of a run is gone: attempts go back in the queue, the run shows as
 * stopped so it can be continued, and a run with nothing left to do ends.
 */
export async function settleQuietRuns(services: AppServices): Promise<void> {
  const before = new Date().toISOString();
  for (const { runId, recoveredTrialIds } of await services.repo.stopQuietEvalRuns()) {
    await revokeTrialKeys(services, recoveredTrialIds, 'eval_worker_lost', before);
    await services.repo.finishEvalRunIfDone(runId);
  }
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
 * - Human callers resolve to their own active record (never escalated to `org_admin`).
 * - PAT callers (`pat:<tokenId>`) resolve strictly to the active PAT's `ownerUserId`.
 * - Synthetic `sa:` principals may fall back to an active `org_admin` only when they carry
 *   `org_admin` role and are allowlisted in `OIDC_ALLOWED_SERVICE_ACCOUNTS` (in tests without
 *   an explicit allowlist, direct `sa:` `org_admin` callers remain permitted).
 */
async function resolveEnrolledEvalKeyUser(
  services: AppServices,
  callerUser: User,
  ownerUserId?: string | null,
): Promise<User> {
  if (ownerUserId) {
    const owner = await services.repo.getUser(ownerUserId).catch(() => null);
    if (owner && owner.status === 'active') return owner;
    throw new Error('The owner of this API token is missing or inactive.');
  }

  if (callerUser.userId.startsWith('pat:')) {
    const tokenId = callerUser.userId.slice(4);
    const pat = await services.repo.getAdminApiTokenById(tokenId).catch(() => null);
    if (!pat || pat.status !== 'active' || !pat.ownerUserId) {
      throw new Error('This API token is inactive or has no active owner.');
    }
    const owner = await services.repo.getUser(pat.ownerUserId).catch(() => null);
    if (owner && owner.status === 'active') return owner;
    throw new Error('The owner of this API token is missing or inactive.');
  }

  const existing = await services.repo.getUser(callerUser.userId).catch(() => null);
  if (existing) {
    if (existing.status === 'active') return existing;
    throw new Error('The caller account is inactive and cannot issue evaluation keys.');
  }

  if (callerUser.userId.startsWith('sa:') && callerUser.role === 'org_admin') {
    const allowlist = services.config.oidcAllowedServiceAccounts ?? [];
    const explicitlyAllowed =
      isAllowlistedOrgAdminServiceAccount(services, callerUser.email) ||
      (allowlist.length === 0 && services.config.nodeEnv === 'test');
    if (explicitlyAllowed) {
      const [admin] = await services.repo
        .listUsers({ status: 'active', sortBy: 'role_asc', limit: 1 })
        .catch(() => [] as User[]);
      if (admin?.role === 'org_admin') return admin;
    }
  }

  throw new Error('The caller account is not enrolled or is inactive.');
}

export interface EphemeralEvalKeyOptions {
  maxBudgetUsd?: number;
  models?: readonly string[];
  ownerUserId?: string | null;
}

/**
 * Lends a five-minute key to `fn` for a single evaluation helper call, such as
 * drafting a task, and always revokes it (recording persistence + outbox fallback).
 */
export async function withEphemeralEvalKey<T>(
  services: AppServices,
  callerUser: User,
  aliasPrefix: string,
  fn: (apiKey: string) => Promise<T>,
  options?: EphemeralEvalKeyOptions,
): Promise<T> {
  const keyUser = await resolveEnrolledEvalKeyUser(services, callerUser, options?.ownerUserId);
  const alias = `${aliasPrefix}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
  const maxBudgetUsd =
    typeof options?.maxBudgetUsd === 'number' &&
    Number.isFinite(options.maxBudgetUsd) &&
    options.maxBudgetUsd > 0
      ? Math.max(0.01, Number(options.maxBudgetUsd.toFixed(6)))
      : 1.0;
  const models =
    options?.models && options.models.length > 0
      ? Array.from(new Set(options.models.map((m) => m.trim()).filter(Boolean)))
      : undefined;
  const tempKey = await services.litellmClient.generateKey({
    user: keyUser,
    alias,
    authPhase: 'eval_runner',
    durationSeconds: 300,
    maxBudgetUsd,
    ...(models && models.length > 0 ? { models } : {}),
  });

  let issuedKeyId: string | null = null;
  try {
    const created = await services.repo.createIssuedKey({
      userId: keyUser.userId,
      keyPrefix: tempKey.keyPrefix,
      litellmKeyHash: tempKey.keyHash,
      keyAlias: alias,
      authPhase: 'eval_runner',
      expiresAt: tempKey.expiresAt,
    });
    issuedKeyId = created.keyId;
  } catch (err) {
    console.warn(
      `[evals] Failed to persist ephemeral key '${alias}':`,
      err instanceof Error ? err.message : String(err),
    );
  }

  try {
    return await fn(tempKey.apiKey);
  } finally {
    if (issuedKeyId) {
      await services.repo.revokeIssuedKey(issuedKeyId, 'eval_ephemeral_finished').catch(() => {});
    }
    try {
      await services.litellmClient.deleteKey(tempKey.keyHash);
    } catch (delErr) {
      console.error(
        `[evals] Failed to revoke ephemeral eval key '${alias}':`,
        delErr instanceof Error ? delErr.message : String(delErr),
      );
      await services.repo
        .enqueueRevocationOutbox({
          kind: 'litellm_delete_key',
          targetId: tempKey.keyHash,
          payload: { keyHash: tempKey.keyHash, keyId: issuedKeyId, alias, reason: 'eval_ephemeral_finished' },
          lastError: delErr instanceof Error ? delErr.message : String(delErr),
        })
        .catch(() => {});
    }
  }
}

function redactUnknownForEval(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === 'string') return hideAllKeys(value, secrets);
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknownForEval(item, secrets, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactUnknownForEval(v, secrets, depth + 1);
    }
    return out;
  }
  return value;
}

/** Masks recognized keys, private-key blocks, and task secrets before a trial leaves the server. */
export function redactTrialSecrets(
  trial: EvalTrial,
  secrets: readonly string[] = [],
): EvalTrial {
  const checks = trial.checks
    ? (Object.fromEntries(
        Object.entries(trial.checks).map(([k, v]) => [
          k,
          v ? { ...v, evidence: v.evidence.map((e) => hideAllKeys(e, secrets)) } : v,
        ]),
      ) as EvalTrial['checks'])
    : trial.checks;
  const turns = Array.isArray(trial.turns)
    ? trial.turns.map((turn) => ({
        ...turn,
        toolCalls: turn.toolCalls.map((call) => ({
          ...call,
          ...(call.arguments !== undefined
            ? {
                arguments: redactUnknownForEval(call.arguments, secrets) as Record<string, unknown>,
              }
            : {}),
          ...(call.rawArguments !== undefined
            ? { rawArguments: hideAllKeys(call.rawArguments, secrets) }
            : {}),
        })),
        toolResults: turn.toolResults.map((res) => ({
          ...res,
          output: hideAllKeys(res.output, secrets),
          ...(res.error !== undefined
            ? { error: res.error === null ? null : hideAllKeys(res.error, secrets) }
            : {}),
        })),
      }))
    : trial.turns;
  return {
    ...trial,
    finalDiff: trial.finalDiff === null ? null : hideAllKeys(trial.finalDiff, secrets),
    finalOutputText:
      trial.finalOutputText === null ? null : hideAllKeys(trial.finalOutputText, secrets),
    failureReason:
      trial.failureReason === null ? null : hideAllKeys(trial.failureReason, secrets),
    explanation:
      trial.explanation === null || trial.explanation === undefined
        ? trial.explanation
        : hideAllKeys(trial.explanation, secrets),
    testsFailedNames: trial.testsFailedNames.map((n) => hideAllKeys(n, secrets)),
    hallucinations: trial.hallucinations.map((h) => ({
      ...h,
      symbolOrPackage: hideAllKeys(h.symbolOrPackage, secrets),
      file: h.file === null ? null : hideAllKeys(h.file, secrets),
      evidence: hideAllKeys(h.evidence, secrets),
    })),
    checks,
    ...(turns !== undefined ? { turns } : {}),
  };
}

export type LightweightEvalCase = EvalCase & {
  workspaceFileCount: number;
  hasTestCode: boolean;
  filesOmitted: boolean;
};

/** Drops bulky starter files and test code while keeping case metadata for run summaries. */
export function toLightweightEvalCase(evalCase: EvalCase): LightweightEvalCase {
  const workspaceFileCount = evalCase.workspaceFiles?.length ?? 0;
  const hasTestCode = Boolean(evalCase.testCode?.trim());
  return {
    ...evalCase,
    workspaceFiles: [],
    testCode: null,
    workspaceFileCount,
    hasTestCode,
    filesOmitted: workspaceFileCount > 0 || hasTestCode,
  };
}

/** Redacts secrets, attaches human-readable failed checks, and stamps payload-loading flags. */
export function enrichEvalTrial(
  trial: EvalTrial,
  rawCase: EvalCase | null | undefined,
  options: {
    includePayload?: boolean;
    includeTurns?: boolean;
    secrets?: readonly string[];
    reader?: ReturnType<typeof failedCheckReader>;
  } = {},
): EvalTrial {
  const includePayload = options.includePayload !== false;
  const includeTurns = options.includeTurns ?? includePayload;
  const secrets = options.secrets ?? (rawCase ? taskSecretValues(rawCase) : []);
  const reader = options.reader ?? failedCheckReader(rawCase ?? { grading: null });
  const redacted = redactTrialSecrets(trial, secrets);
  const failedChecks = reader(trial.testsFailedNames).map((item) => ({
    ...item,
    name: hideAllKeys(item.name, secrets),
    label: hideAllKeys(item.label, secrets),
    rule: item.rule === null ? null : hideAllKeys(item.rule, secrets),
    file: item.file === null ? null : hideAllKeys(item.file, secrets),
  }));
  const rawDiff = redacted.finalDiff ?? '';
  const hasDiff = includePayload
    ? rawDiff.length > 0
    : Boolean(trial.hasDiff ?? rawDiff.length > 0);
  const hasFiles = includePayload
    ? evalTrialDiffHasFiles(rawDiff)
    : Boolean(trial.hasFiles ?? evalTrialDiffHasFiles(rawDiff));
  const { turns, ...withoutTurns } = redacted;
  const base = includeTurns && turns !== undefined ? { ...withoutTurns, turns } : withoutTurns;

  if (!includePayload) {
    return {
      ...base,
      finalDiff: null,
      finalOutputText: null,
      hasDiff,
      hasFiles,
      diffOmitted: Boolean(trial.diffOmitted ?? hasDiff),
      payloadLoaded: false,
      failedChecks,
    };
  }
  return {
    ...base,
    hasDiff,
    hasFiles,
    diffOmitted: false,
    payloadLoaded: true,
    failedChecks,
  };
}

export type EvalRunDetailWithCounts = EvalRunDetail & {
  solvedCount: number;
  failedCount: number;
  budgetCappedCount: number;
  errorCount: number;
  skippedCount: number;
};

/**
 * Builds an `EvalRunDetail` payload (run, suite, cases, trials, and legacy
 * leaderboard). Defaults to lightweight mode (`includePayloads: false`) so
 * heavy diffs, raw outputs, turns, and task files are fetched only on demand.
 */
export async function buildEvalRunDetail(
  services: AppServices,
  runId: string,
  opts: {
    includePayloads?: boolean;
    includeTurns?: boolean;
    includeCaseFiles?: boolean;
    suite?: EvalSuite | null;
  } = {},
): Promise<EvalRunDetailWithCounts | null> {
  const run = await services.repo.getEvalRun(runId);
  if (!run) return null;

  const includePayloads = opts.includePayloads === true;
  const includeTurns = opts.includeTurns ?? includePayloads;
  const includeCaseFiles = opts.includeCaseFiles ?? includePayloads;

  const [suite, trials, catalogModels, recheckMeta] = await Promise.all([
    opts.suite !== undefined
      ? Promise.resolve(opts.suite)
      : services.repo.getEvalSuite(run.suiteId, { includeHiddenTests: true }),
    services.repo.listEvalTrials(runId, {
      includePayload: includePayloads,
      includeTurns,
    }),
    services.repo.listModels(),
    services.repo.getEvalRecheckMeta(runId),
  ]);
  if (!suite) return null;

  const rawCases = suite.cases ?? [];
  const rawCasesById = new Map(rawCases.map((c) => [c.caseId, c]));
  const readers = new Map(rawCases.map((c) => [c.caseId, failedCheckReader(c)]));
  const secretsByCase = new Map(rawCases.map((c) => [c.caseId, taskSecretValues(c)]));
  const defaultReader = failedCheckReader({ grading: null });
  const enrichedTrials = trials.map((t) =>
    enrichEvalTrial(t, rawCasesById.get(t.caseId), {
      includePayload: includePayloads,
      includeTurns,
      secrets: secretsByCase.get(t.caseId) ?? [],
      reader: readers.get(t.caseId) ?? defaultReader,
    }),
  );
  const isRechecking =
    Boolean(recheckMeta?.active) ||
    trials.some((t) => t.recheckState === 'waiting' || t.recheckState === 'running');
  let canRecheck = false;
  if (run.status === 'completed' && run.harness === 'agy' && !isRechecking) {
    const candidates = includePayloads
      ? trials
      : await services.repo.listEvalTrialRecheckSummaries(runId);
    canRecheck =
      planEvalRecheck(rawCases, candidates, recheckMeta?.retryTrialIds ?? []).trialIds.length > 0;
  }

  const redactedCases = rawCases.map(redactEvalCase);
  const casesById = new Map<string, EvalCase>(redactedCases.map((c) => [c.caseId, c]));
  const modelsMeta = buildModelsMetaMap(catalogModels, [
    ...run.targetModels,
    ...trials.map((t) => t.modelId),
  ]);
  // Runs made with `agy` are ranked by model and effort in the browser.
  const leaderboard =
    run.harness === 'agy' ? [] : computeModelEvalLeaderboard(trials, modelsMeta, casesById);

  const responseCases = includeCaseFiles
    ? redactedCases
    : redactedCases.map(toLightweightEvalCase);
  const { cases: _suiteCases, ...suiteMeta } = suite;
  const responseSuite: EvalSuite = includeCaseFiles
    ? { ...suiteMeta, cases: redactedCases, caseCount: redactedCases.length }
    : { ...suiteMeta, caseCount: redactedCases.length };

  let solvedCount = 0;
  let failedCount = 0;
  let budgetCappedCount = 0;
  let errorCount = 0;
  let skippedCount = 0;
  for (const t of trials) {
    if (t.status === 'passed') solvedCount += 1;
    else if (t.status === 'failed') failedCount += 1;
    else if (t.status === 'budget_capped') budgetCappedCount += 1;
    else if (t.status === 'error') errorCount += 1;
    else if (t.status === 'skipped') skippedCount += 1;
  }

  return {
    ...run,
    suiteName: run.suiteName ?? suite.name,
    suite: responseSuite,
    cases: responseCases,
    trials: enrichedTrials,
    leaderboard,
    canRecheck,
    isLightweight: !includePayloads || !includeCaseFiles,
    solvedCount,
    failedCount,
    budgetCappedCount,
    errorCount,
    skippedCount,
  };
}
