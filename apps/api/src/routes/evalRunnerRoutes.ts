/**
 * Routes for the evaluation runner job: claim an attempt, report that it is
 * alive, send the result. They are reached only through the Gateway relay and
 * need the relay secret plus a token that belongs to one run.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  EvalRunnerClaimInputSchema,
  EvalRunnerHeartbeatInputSchema,
  EvalRunnerResultInputSchema,
  agyModelId,
  isModelConnectionComplete,
  type EvalCase,
  type EvalRunnerClaimResponse,
  type EvalRunnerHeartbeatResponse,
  type EvalTrial,
} from '@agy/shared';
import type { AppConfig } from '../config.js';
import {
  buildCatalogLookup,
  computeAttemptCostUsd,
  hashRunToken,
  issueTrialKey,
  resolveRunKeyUser,
  revokeTrialKeys,
} from '../services/evalRunner.js';
import { hideSecrets, scoreAttempt } from '../services/evalScoring.js';
import { getAppRateLimiter, sendRateLimitedReply } from '../services/rateLimiter.js';
import { parseOrReply, type AppServices } from './context.js';
import {
  readRelaySecretHeader,
  resolveBrokerRelaySecret,
  timingSafeRelaySecretMatch,
} from './internalTelemetry.js';

const RUNNER_PATHS = new Set([
  '/api/v1/evals/runner/claim',
  '/api/v1/evals/runner/heartbeat',
  '/api/v1/evals/runner/result',
]);
const RUN_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const TIMEOUT_SEC = 900;
const LONG_TIMEOUT_SEC = 1500;
const MAX_OUTPUT_BYTES = 1_900_000;
const REQUESTS_PER_RUN_PER_MINUTE = 600;

export function isEvalRunnerPath(pathname: string): boolean {
  return RUNNER_PATHS.has(pathname);
}

function readRunToken(req: FastifyRequest): string {
  const raw = req.headers['x-agy-eval-run-token'];
  const token = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  return RUN_TOKEN_RE.test(token) ? token : '';
}

/** The relay secret is right and a run token is present. The route still has to verify the token. */
export function hasRunnerCredentials(
  req: FastifyRequest,
  config: Pick<AppConfig, 'brokerRelaySecret' | 'litellmMasterKey'>,
): boolean {
  return (
    timingSafeRelaySecretMatch(readRelaySecretHeader(req), resolveBrokerRelaySecret(config)) &&
    readRunToken(req) !== ''
  );
}

export function registerEvalRunnerRoutes(app: FastifyInstance, services: AppServices): void {
  const { repo } = services;

  /** Replies 401 unless the token belongs to the run in the body and the run is still open. */
  const authorize = async (req: FastifyRequest, reply: FastifyReply): Promise<boolean> => {
    const runId = (req.body as { runId?: unknown } | null | undefined)?.runId;
    const valid =
      hasRunnerCredentials(req, services.config) &&
      typeof runId === 'string' &&
      (await repo.verifyEvalRunnerToken(runId.trim(), hashRunToken(readRunToken(req))));
    if (!valid) {
      reply.code(401).send({
        error: 'This run token is not valid. The run may have ended.',
        code: 'EVAL_RUN_TOKEN_INVALID',
      });
      return false;
    }
    const limit = await getAppRateLimiter(app)?.consume(
      `eval-runner-run:${runId.trim()}`,
      REQUESTS_PER_RUN_PER_MINUTE,
      60,
    );
    if (limit && !limit.allowed) {
      sendRateLimitedReply(reply, limit, 'Too many requests for this evaluation run.');
      return false;
    }
    return true;
  };

  const finishIfDone = async (runId: string): Promise<void> => {
    const finished = await repo.finishEvalRunIfDone(runId);
    if (finished) app.log.info(`Evaluation run ${runId} ended: ${finished.status}`);
  };

  /** Gives an attempt back when it could not start. It is retried a limited number of times. */
  const giveBack = async (
    trial: EvalTrial,
    workerId: string,
    errorCode: string,
    failureReason: string,
  ): Promise<EvalRunnerClaimResponse> => {
    await repo.saveEvalTrialResult({
      runId: trial.runId,
      trialId: trial.trialId,
      workerId,
      status: 'error',
      errorCode,
      failureReason,
    });
    await finishIfDone(trial.runId);
    return { wait: true };
  };

  app.post('/api/v1/evals/runner/claim', async (req, reply) => {
    if (!(await authorize(req, reply))) return reply;
    const input = parseOrReply(EvalRunnerClaimInputSchema, req.body, reply);
    if (!input) return reply;

    const claimStartedAt = new Date().toISOString();
    const claim = await repo.claimNextPendingEvalTrial(input.runId, input.workerId, {
      harnessVersion: input.harnessVersion,
    });
    await revokeTrialKeys(services, claim.recoveredTrialIds, 'eval_worker_lost', claimStartedAt);
    if (claim.state === 'done') {
      await finishIfDone(input.runId);
      return { done: true } satisfies EvalRunnerClaimResponse;
    }
    if (claim.state === 'wait') return { wait: true } satisfies EvalRunnerClaimResponse;

    const { trial } = claim;
    const run = await repo.getEvalRun(trial.runId);
    if (!run) return { done: true } satisfies EvalRunnerClaimResponse;
    const [cases, models, runnerInfo, user] = await Promise.all([
      repo.listEvalCases(run.suiteId, { includeHiddenTests: true }),
      repo.listModels(),
      repo.getEvalRunnerInfo(run.runId),
      resolveRunKeyUser(services, run),
    ]);
    if (!user) {
      await repo.cancelEvalRun(run.runId, 'The person who started this run no longer has access.');
      await repo.updateEvalRun(run.runId, {
        statusReason: 'The person who started this run no longer has access.',
      });
      await revokeTrialKeys(
        services,
        (await repo.listEvalTrials(run.runId)).map((t) => t.trialId),
        'eval_run_canceled',
      );
      return { done: true } satisfies EvalRunnerClaimResponse;
    }
    const evalCase = cases.find((c) => c.caseId === trial.caseId);
    if (!evalCase) {
      return giveBack(trial, input.workerId, 'task_missing', 'This task was deleted.');
    }
    const model = buildCatalogLookup(models).get(trial.modelId);
    if (!model || !isModelConnectionComplete(model)) {
      return giveBack(trial, input.workerId, 'model_unavailable', 'This model is turned off.');
    }

    let apiKey: string;
    try {
      apiKey = await issueTrialKey(services, user, trial.trialId);
    } catch (err) {
      app.log.error(
        `Evaluation key for ${trial.trialId} failed: ${hideSecrets(err instanceof Error ? err.message : String(err))}`,
      );
      return giveBack(
        trial,
        input.workerId,
        'key_failed',
        'The gateway did not issue a key for this attempt.',
      );
    }
    // The run may have been canceled while the key was being made.
    if (!(await repo.heartbeatEvalTrial(run.runId, trial.trialId, input.workerId))) {
      await revokeTrialKeys(services, [trial.trialId], 'eval_run_canceled');
      return { wait: true } satisfies EvalRunnerClaimResponse;
    }

    const setting = { modelId: trial.modelId, effort: trial.effort };
    return {
      trial: {
        trialId: trial.trialId,
        attempt: trial.attempt,
        setting,
        agyModelId: agyModelId(setting),
        thinkingLevel: trial.effort === 'default' ? null : trial.effort,
        task: {
          title: evalCase.title,
          prompt: buildPrompt(evalCase),
          files: evalCase.workspaceFiles,
          hiddenTests: evalCase.hiddenTests,
          testRunner: evalCase.testRunner,
        },
        apiKey,
        limits: {
          timeoutSec:
            trial.effort === 'xhigh' || trial.effort === 'max' ? LONG_TIMEOUT_SEC : TIMEOUT_SEC,
          maxCostUsd: runnerInfo?.maxCostPerAttemptUsd ?? run.maxBudgetUsd,
          maxOutputBytes: MAX_OUTPUT_BYTES,
        },
        rates: {
          inputUsdPer1m: model.inputUsdPer1m,
          cachedInputUsdPer1m: model.cachedInputUsdPer1m,
          outputUsdPer1m: model.outputUsdPer1m,
          thinkingOutputUsdPer1m: model.thinkingOutputUsdPer1m || model.outputUsdPer1m,
          longContextThreshold: model.longContextThreshold,
          longContextMultiplier: model.longContextMultiplier,
        },
      },
    };
  });

  app.post('/api/v1/evals/runner/heartbeat', async (req, reply) => {
    if (!(await authorize(req, reply))) return reply;
    const input = parseOrReply(EvalRunnerHeartbeatInputSchema, req.body, reply);
    if (!input) return reply;
    const trial = input.spending && (await repo.getEvalTrial(input.trialId));
    const spentUsd =
      input.spending && trial
        ? computeAttemptCostUsd(
            trial.modelId,
            input.spending,
            buildCatalogLookup(await repo.listModels()).get(trial.modelId),
          )
        : undefined;
    const held = await repo.heartbeatEvalTrial(input.runId, input.trialId, input.workerId, spentUsd);
    return { cancel: !held } satisfies EvalRunnerHeartbeatResponse;
  });

  app.post('/api/v1/evals/runner/result', async (req, reply) => {
    if (!(await authorize(req, reply))) return reply;
    const input = parseOrReply(EvalRunnerResultInputSchema, req.body, reply);
    if (!input) return reply;

    const notHeld = () =>
      reply.code(409).send({
        error: 'This worker does not hold the attempt, or its result is already saved.',
        code: 'EVAL_ATTEMPT_NOT_HELD',
      });
    // Also keeps the attempt from going stale while it is scored.
    if (!(await repo.heartbeatEvalTrial(input.runId, input.trialId, input.workerId))) {
      return notHeld();
    }
    await revokeTrialKeys(services, [input.trialId], 'eval_attempt_finished');

    const trial = await repo.getEvalTrial(input.trialId);
    const evalCase = trial && (await repo.getEvalCase(trial.caseId, { includeHiddenTests: true }));
    if (!trial) return notHeld();
    const setting = { modelId: trial.modelId, effort: trial.effort };
    const model = buildCatalogLookup(await repo.listModels()).get(trial.modelId);
    const usage = input.usage;

    const score = evalCase
      ? await scoreAttempt(setting, evalCase, input).catch((err: unknown) => {
          app.log.error(`Scoring ${input.trialId} failed: ${err instanceof Error ? err.name : 'error'}`);
          return null;
        })
      : null;
    const saved = await repo.saveEvalTrialResult({
      runId: input.runId,
      trialId: input.trialId,
      workerId: input.workerId,
      ...(score
        ? { ...score, hallucinationCount: score.hallucinations.length }
        : {
            status: 'error' as const,
            errorCode: evalCase ? 'scoring_failed' : 'task_missing',
            failureReason: evalCase ? 'The result could not be scored.' : 'This task was deleted.',
          }),
      servedModel: input.servedModels.at(-1) ?? null,
      observedEfforts: input.observedEfforts,
      stepsCount: input.steps,
      toolCallsCount: input.toolCalls,
      inputTokens: usage.inputTokens,
      cachedTokens: usage.cachedTokens,
      outputTokens: usage.outputTokens,
      thinkingTokens: usage.thinkingTokens,
      costUsd: computeAttemptCostUsd(trial.modelId, input, model),
      latencyMs: input.durationMs,
      finalDiff: hideSecrets(input.diff) || null,
      finalOutputText: hideSecrets(input.finalText) || null,
    });
    if (!saved.saved) return notHeld();
    await finishIfDone(input.runId);
    return { ok: true, retrying: saved.retrying };
  });
}

/** Older and custom tasks keep their rules in fields the agent can't see, so add them. */
function buildPrompt(evalCase: EvalCase): string {
  if (evalCase.hiddenTests.length > 0) return evalCase.promptText;
  const notes: string[] = [];
  if (evalCase.executionMode === 'agent_workspace') {
    notes.push(
      evalCase.allowedPackages.length > 0
        ? `Allowed packages: ${evalCase.allowedPackages.join(', ')}.`
        : 'Use only the project files and standard runtime APIs. Do not add packages.',
    );
  }
  if (evalCase.schemaColumns?.length) {
    notes.push(`Database columns: ${evalCase.schemaColumns.join(', ')}.`);
  }
  return [evalCase.promptText, ...notes].join('\n\n');
}
