/**
 * Evaluation runs on the Control Plane side: starting the runner, the keys it
 * gets for each attempt, and the run details people see. The attempts
 * themselves run in the `eval-runner` job.
 */

import crypto from 'node:crypto';
import {
  computeCostBreakdown,
  computeModelEvalLeaderboard,
  getDefaultModelPricing,
  redactEvalCase,
  resolveModelAlias,
  type EvalCase,
  type EvalModelMeta,
  type EvalRun,
  type EvalRunDetail,
  type EvalSpending,
  type ModelCatalogEntry,
  type User,
} from '@agy/shared';
import type { AppServices } from '../routes/context.js';
import { hideSecrets } from './evalScoring.js';

export const EVAL_RUN_TOKEN_TTL_MS = 6 * 60 * 60_000;
export const EVAL_KEY_TTL_SECONDS = 45 * 60;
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

/** The person a run's keys belong to, or null when that person lost access. */
export async function resolveRunKeyUser(services: AppServices, run: EvalRun): Promise<User | null> {
  const creator = await services.repo.getUserByEmail(run.createdBy);
  if (creator) return creator.status === 'active' ? creator : null;
  // Service accounts have no user record, so their runs use an administrator's.
  const [admin] = await services.repo.listUsers({
    status: 'active',
    sortBy: 'role_asc',
    limit: 1,
  });
  return admin?.role === 'org_admin' ? admin : null;
}

/** A key for one attempt. The attempt's ID is in the alias so it can be found and revoked. */
export async function issueTrialKey(
  services: AppServices,
  user: User,
  trialId: string,
): Promise<string> {
  const alias = `ops-eval-${trialId}-${crypto.randomBytes(4).toString('hex')}`;
  const key = await services.litellmClient.generateKey({
    user,
    alias,
    authPhase: 'eval_runner',
    durationSeconds: EVAL_KEY_TTL_SECONDS,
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
    await services.litellmClient.deleteKey(key.keyHash).catch(() => {});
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
  for (const key of keys) {
    const trialId = /^ops-eval-(.+)-[0-9a-f]{8}$/.exec(key.keyAlias)?.[1];
    if (!trialId || !wanted.has(trialId) || key.createdAt > issuedBefore) continue;
    try {
      await services.litellmClient
        .deleteKey(key.litellmKeyHash)
        .catch(() => services.litellmClient.deleteKey(key.litellmKeyHash));
      await services.repo.revokeIssuedKey(key.keyId, reason);
    } catch {
      console.error(`[evals] Could not revoke the key for attempt ${trialId}. It expires at ${key.expiresAt}.`);
    }
  }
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
  const [admin] = await services.repo
    .listUsers({ status: 'active', sortBy: 'role_asc', limit: 1 })
    .catch(() => [] as User[]);
  return admin ?? callerUser;
}

/**
 * Lends a five-minute key to `fn` for a single evaluation helper call, such as
 * drafting a task, and always revokes it.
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
    authPhase: 'eval_runner',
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
 * optional turn logs, and the per-model leaderboard of older runs).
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

  const cases = (suite.cases ?? []).map(redactEvalCase);
  const casesById = new Map<string, EvalCase>(cases.map((c) => [c.caseId, c]));
  const modelsMeta = buildModelsMetaMap(catalogModels, [
    ...run.targetModels,
    ...trials.map((t) => t.modelId),
  ]);
  // Runs made with `agy` are ranked by model and effort in the browser.
  const leaderboard =
    run.harness === 'agy' ? [] : computeModelEvalLeaderboard(trials, modelsMeta, casesById);

  return {
    ...run,
    suiteName: run.suiteName ?? suite.name,
    suite: { ...suite, cases },
    cases,
    trials,
    leaderboard,
  };
}
