/**
 * Routes for the evaluation runner job: claim an attempt, report that it is
 * alive, send the result. They are reached only through the Gateway relay and
 * need the relay secret plus a token that belongs to one run.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  EVAL_STOPPED_ERROR_CODES,
  EvalRunnerClaimInputSchema,
  EvalRunnerHeartbeatInputSchema,
  EvalRunnerResultInputSchema,
  agyModelId,
  isModelConnectionComplete,
  type EvalCase,
  type EvalRunnerClaimResponse,
  type EvalRunnerHeartbeatResponse,
  type EvalRunnerResultInput,
  type EvalTrial,
} from '@agy/shared';
import type { AppConfig } from '../config.js';
import {
  buildCatalogLookup,
  computeAttemptCostUsd,
  computeRunExpectedAttemptCostUsd,
  computeTrialAttemptBudget,
  hashRunToken,
  issueTrialKey,
  resolveRunKeyUser,
  revokeTrialKeys,
} from '../services/evalRunner.js';
import { DIFF_STORAGE_LIMIT, hasUsableSavedDiff, lostChanges, markCutOff } from '../services/evalDiff.js';
import {
  isPythonEvalLanguage,
  normalizePlainTestCode,
  scoreAttempt,
} from '../services/evalScoring.js';
import { hideAllKeys, hideSecrets, redactDiffForStorage } from '../services/evalSecrets.js';
import { isUnsafeInProcessEvalVmAllowed } from '../services/evalVerifiers.js';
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
    const recheck = await repo.finishEvalRecheckIfDone(runId);
    if (recheck) {
      await repo
        .recordAdminAuditEvent({
          actorEmail: recheck.actorEmail,
          actorRole: recheck.actorRole,
          action: 'eval.run.rechecked',
          targetType: 'eval_run',
          targetId: runId,
          buId: recheck.run.buId,
          summary: `Tested saved answers again: ${recheck.changed} of ${recheck.total} results changed`,
          beforeJson: JSON.stringify(recheck.before),
          afterJson: JSON.stringify(recheck.after),
          authSource: 'eval_runner',
        })
        .catch((err: unknown) => {
          app.log.warn(
            `Audit log for re-check ${runId} failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      app.log.info(`Evaluation re-check ${runId} ended: ${recheck.changed}/${recheck.total} changed`);
    }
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
      failureCode: 'platform_error',
    });
    await finishIfDone(trial.runId);
    return { wait: true };
  };

  app.post('/api/v1/evals/runner/claim', async (req, reply) => {
    if (!(await authorize(req, reply))) return reply;
    const input = parseOrReply(EvalRunnerClaimInputSchema, req.body, reply);
    if (!input) return reply;

    const claimStartedAt = new Date().toISOString();
    const runBeforeClaim = await repo.getEvalRun(input.runId);
    const [models, costHistory] = runBeforeClaim
      ? await Promise.all([repo.listModels(), repo.listEvalCostHistory()])
      : [[], []];
    const catalog = buildCatalogLookup(models);
    const expectedCostPerAttemptUsd = runBeforeClaim
      ? computeRunExpectedAttemptCostUsd(runBeforeClaim.settings, catalog, costHistory)
      : undefined;
    const claim = await repo.claimNextPendingEvalTrial(input.runId, input.workerId, {
      harnessVersion: input.harnessVersion,
      expectedCostPerAttemptUsd,
    });
    await revokeTrialKeys(services, claim.recoveredTrialIds, 'eval_worker_lost', claimStartedAt);
    if (claim.state === 'done') {
      await finishIfDone(input.runId);
      return { done: true } satisfies EvalRunnerClaimResponse;
    }
    if (claim.state === 'wait') return { wait: true } satisfies EvalRunnerClaimResponse;

    const { trial } = claim;
    const isRecheck = trial.recheckState === 'running';
    const run = await repo.getEvalRun(trial.runId);
    if (!run) return { done: true } satisfies EvalRunnerClaimResponse;
    const [cases, user] = await Promise.all([
      repo.listEvalCases(run.suiteId, { includeHiddenTests: true }),
      isRecheck ? Promise.resolve(null) : resolveRunKeyUser(services, run),
    ]);
    if (!isRecheck && !user) {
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
    const model = catalog.get(trial.modelId);
    if (!isRecheck && (!model || !isModelConnectionComplete(model))) {
      return giveBack(trial, input.workerId, 'model_unavailable', 'This model is turned off.');
    }

    const setting = { modelId: trial.modelId, effort: trial.effort };
    const perAttemptCap = computeTrialAttemptBudget(setting, catalog).perAttemptBudgetUsd;
    const remainingBudgetUsd = claim.remainingBudgetUsd ?? run.maxBudgetUsd;
    const clampedBudgetUsd = Math.min(run.maxBudgetUsd, perAttemptCap, remainingBudgetUsd);
    const maxAttemptBudgetUsd = Math.max(
      0.01,
      Math.floor((clampedBudgetUsd + 1e-9) * 100) / 100,
    );

    let apiKey: string | null = null;
    let savedDiff: string | null = null;
    if (isRecheck) {
      if (!hasUsableSavedDiff(trial.finalDiff)) {
        return giveBack(trial, input.workerId, 'diff_unusable', 'The saved changes cannot be re-checked.');
      }
      savedDiff = trial.finalDiff;
    } else {
      try {
        apiKey = await issueTrialKey(services, user!, trial.trialId, {
          maxBudgetUsd: maxAttemptBudgetUsd,
          models: [trial.modelId],
        });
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
    }

    // Permanent API-01 routing: when in-process VM execution is disabled (always in production),
    // materialize legacy inline JS/TS `testCode` as a hidden test file for the isolated runner
    // with `testRunner: 'node'` instead of expecting the API server to execute `node:vm`.
    let claimedHiddenTests = evalCase.hiddenTests;
    let claimedTestRunner = evalCase.testRunner;
    if (
      !isUnsafeInProcessEvalVmAllowed() &&
      claimedHiddenTests.length === 0 &&
      Boolean(evalCase.testCode?.trim()) &&
      !isPythonEvalLanguage(evalCase.language) &&
      evalCase.executionMode !== 'single_shot'
    ) {
      const filePath = '__eval_legacy_tests__.test.ts';
      const normalized = normalizePlainTestCode(evalCase.testCode, {
        language: evalCase.language,
        filePath,
        target: 'node_test',
        workspaceFiles: evalCase.workspaceFiles,
      });
      if (normalized) {
        claimedHiddenTests = [{ path: filePath, content: normalized }];
        claimedTestRunner = 'node';
      }
    }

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
          hiddenTests: claimedHiddenTests,
          testRunner: claimedTestRunner,
        },
        apiKey,
        savedDiff,
        maxAttemptBudgetUsd,
        limits: {
          timeoutSec:
            trial.effort === 'xhigh' || trial.effort === 'max' ? LONG_TIMEOUT_SEC : TIMEOUT_SEC,
          maxCostUsd: maxAttemptBudgetUsd,
          maxOutputBytes: MAX_OUTPUT_BYTES,
        },
        rates: {
          inputUsdPer1m: model?.inputUsdPer1m ?? 0,
          cachedInputUsdPer1m: model?.cachedInputUsdPer1m ?? 0,
          outputUsdPer1m: model?.outputUsdPer1m ?? 0,
          thinkingOutputUsdPer1m: model ? model.thinkingOutputUsdPer1m || model.outputUsdPer1m : 0,
          longContextThreshold: model?.longContextThreshold ?? 0,
          longContextMultiplier: model?.longContextMultiplier ?? 1,
        },
      },
    };
  });

  app.post('/api/v1/evals/runner/heartbeat', async (req, reply) => {
    if (!(await authorize(req, reply))) return reply;
    const input = parseOrReply(EvalRunnerHeartbeatInputSchema, req.body, reply);
    if (!input) return reply;
    const trial = input.spending ? await repo.getEvalTrial(input.trialId) : null;
    if (trial && trial.runId !== input.runId) {
      return { cancel: true } satisfies EvalRunnerHeartbeatResponse;
    }
    const spentUsd =
      input.spending && trial && trial.recheckState !== 'running'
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

    if (input.tests) {
      const { passed, total, failedNames } = input.tests;
      const failedCount = Array.isArray(failedNames) ? failedNames.length : 0;
      if (passed < 0 || total < 0 || passed > total || failedCount > total || passed + failedCount > total) {
        return reply.code(400).send({
          error: 'Runner reported inconsistent test counts.',
          code: 'INVALID_TEST_RESULT',
        });
      }
    }

    const trial = await repo.getEvalTrial(input.trialId);
    if (!trial || trial.runId !== input.runId) return notHeld();
    const isRecheck = trial.recheckState === 'running';
    if (!isRecheck) {
      await revokeTrialKeys(services, [input.trialId], 'eval_attempt_finished');
    }
    const evalCase = await repo.getEvalCase(trial.caseId, { includeHiddenTests: true });
    const setting = { modelId: trial.modelId, effort: trial.effort };

    const nonComparableOutcome =
      input.outcome === 'infra_error' ||
      input.outcome === 'blocked' ||
      input.outcome === 'downgraded';

    if (isRecheck) {
      const priorLimit = (EVAL_STOPPED_ERROR_CODES as readonly string[]).includes(
        trial.errorCode ?? '',
      )
        ? (trial.errorCode as 'timeout' | 'spend_limit')
        : null;
      const score =
        !nonComparableOutcome && evalCase
          ? await scoreAttempt(
              setting,
              evalCase,
              {
                ...input,
                outcome: priorLimit ?? input.outcome,
                // Always score the server-stored diff so a worker cannot spoof or re-clip it.
                diff: trial.finalDiff ?? '',
                finalText: trial.finalOutputText ?? '',
                observedEfforts: [],
                servedModels: [],
                downgraded: false,
                blocked: false,
              } satisfies EvalRunnerResultInput,
              { isRecheck: true, priorChecks: trial.checks ?? null },
            ).catch((err: unknown) => {
              app.log.error(
                `Re-check scoring ${input.trialId} failed: ${err instanceof Error ? err.name : 'error'}`,
              );
              return null;
            })
          : null;
      const saved = await repo.saveEvalTrialResult({
        runId: input.runId,
        trialId: input.trialId,
        workerId: input.workerId,
        ...(score && score.status !== 'error'
          ? {
              status: score.status,
              errorCode: score.errorCode,
              failureReason: score.failureReason,
              compilePassed: score.compilePassed,
              testsPassed: score.testsPassed,
              testsTotal: score.testsTotal,
              testsFailedNames: score.testsFailedNames,
              hallucinationCount: score.hallucinations.length,
              hallucinations: score.hallucinations,
              checks: score.checks,
              failureCode: score.failureCode,
            }
          : {
              status: 'error' as const,
              errorCode:
                input.outcome === 'infra_error'
                  ? /saved changes could not be applied/i.test(input.errorDetail ?? '')
                    ? 'diff_not_applied'
                    : 'infra_error'
                  : input.outcome === 'blocked' || input.outcome === 'downgraded'
                    ? input.outcome
                    : (score?.errorCode ?? (evalCase ? 'scoring_failed' : 'task_missing')),
              ...(input.outcome === 'downgraded' ? { wasDowngraded: true } : {}),
            }),
      });
      if (!saved.saved) return notHeld();
      await finishIfDone(input.runId);
      return { ok: true, retrying: saved.retrying };
    }

    const model = buildCatalogLookup(await repo.listModels()).get(trial.modelId);
    const usage = input.usage;
    // Score against the raw diff before `hideSecrets` masks keys.
    const score = evalCase
      ? await scoreAttempt(setting, evalCase, input).catch((err: unknown) => {
          app.log.error(`Scoring ${input.trialId} failed: ${err instanceof Error ? err.name : 'error'}`);
          return null;
        })
      : null;
    const finalDiff =
      lostChanges(input) || nonComparableOutcome
        ? null
        : redactDiffForStorage(markCutOff(input.diff, DIFF_STORAGE_LIMIT), evalCase);
    const reportedCostUsd = computeAttemptCostUsd(trial.modelId, input, model);
    const priorCostUsd = Number.isFinite(trial.costUsd) && trial.costUsd > 0 ? trial.costUsd : 0;
    let serverObservedCostUsd = 0;
    if (services.litellmClient.isRemote) {
      try {
        const finops = await repo.listFinOpsEvents({ conversationId: trial.trialId, limit: 200 });
        for (const ev of finops.events) {
          const evUsd =
            typeof ev.costMicroUsd === 'number' && Number.isFinite(ev.costMicroUsd) && ev.costMicroUsd > 0
              ? ev.costMicroUsd / 1_000_000
              : typeof ev.estimatedUsd === 'number' && Number.isFinite(ev.estimatedUsd) && ev.estimatedUsd > 0
                ? ev.estimatedUsd
                : 0;
          if (evUsd > 0) {
            serverObservedCostUsd += evUsd;
          }
        }
      } catch {
        // Best-effort floor; reported catalog cost and prior trial cost still apply.
      }
    }
    const safeCostUsd = Math.max(0, reportedCostUsd, priorCostUsd, serverObservedCostUsd);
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
            checks: null,
            failureCode: 'platform_error' as const,
          }),
      servedModel: input.servedModels.at(-1) ?? input.servedModel ?? null,
      observedEfforts: input.observedEfforts,
      stepsCount: Math.max(0, input.steps),
      toolCallsCount: Math.max(0, input.toolCalls),
      inputTokens: Math.max(0, usage.inputTokens, trial.inputTokens ?? 0),
      cachedTokens: Math.max(0, usage.cachedTokens, trial.cachedTokens ?? 0),
      outputTokens: Math.max(0, usage.outputTokens, trial.outputTokens ?? 0),
      thinkingTokens: Math.max(0, usage.thinkingTokens, trial.thinkingTokens ?? 0),
      costUsd: safeCostUsd,
      latencyMs: Math.max(0, input.durationMs),
      finalDiff,
      finalOutputText: hideAllKeys(input.finalText, evalCase) || null,
    });
    if (!saved.saved) return notHeld();
    await finishIfDone(input.runId);
    if (score?.errorCode === 'EVAL_RUNNER_REQUIRED') {
      return reply.code(503).send({
        error:
          score.failureReason ??
          'In-process JavaScript evaluation is disabled; tests must run in the isolated eval-runner.',
        code: 'EVAL_RUNNER_REQUIRED',
        verificationMode: 'eval_runner',
      });
    }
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
