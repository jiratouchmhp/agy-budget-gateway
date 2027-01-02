import { describe, expect, it } from 'vitest';
import {
  EvalOverviewResponseSchema,
  EvalRunDetailSchema,
  type EvalRunDetail,
  type EvalSetting,
} from '@agy/shared';
import { loadConfig } from '../config.js';
import { buildApp } from '../server.js';
import { resolveBrokerRelaySecret } from '../routes/internalTelemetry.js';
import { EvalRunnerJob } from '../services/evalRunnerJob.js';
import { STARTER_TASKS } from '../services/evalStarterKit.js';
import { LiteLlmClient, type FetchImpl } from '../services/litellmClient.js';
import { createEvalTestOrg, iapHeaders, jsonResponse } from './fixtures/evalOrg.js';
import { TYPESCRIPT_TASKS, TYPESCRIPT_TASK_SOLUTIONS } from './fixtures/typescriptTasks.js';

const JOB = 'projects/acme/locations/us-central1/jobs/eval-runner';
const HIDDEN = 'hidden-marker-7f3a';
const LOW: EvalSetting = { modelId: 'gemini-4-hydrogen', effort: 'low' };
const HIGH: EvalSetting = { modelId: 'gemini-4-hydrogen', effort: 'high' };

/** One ready-made task in the shape of eval-runner/tasks/index.json. */
const task = (title = 'Add two numbers') => ({
  title,
  category: 'bug_fix',
  language: 'javascript',
  promptText: 'Fix `add` in src/add.js.',
  workspaceFiles: [{ path: 'src/add.js', content: 'export const add = (a, b) => a - b;\n' }],
  hiddenTests: [{ path: 'test/add.test.js', content: `// ${HIDDEN}\n` }],
  testRunner: 'node' as const,
});

const FIXED = [{ path: 'src/add.js', content: 'export const add = (a, b) => a + b;\n' }];

type Json = Record<string, any>;

async function setup(options: { jobStatus?: number; runner?: boolean } = {}) {
  const keys = { issued: [] as Json[], deleted: [] as string[] };
  const starts: Json[] = [];
  const chats: Json[] = [];
  const state = { keyStatus: 200, jobStatus: options.jobStatus ?? 200 };
  const gateway: FetchImpl = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as Json;
    if (url.endsWith('/key/generate')) {
      if (state.keyStatus !== 200) return jsonResponse({ error: 'down' }, state.keyStatus);
      keys.issued.push(body);
      const n = keys.issued.length;
      return jsonResponse({ key: `sk-attempt-secret-${n}`, token: `hash-${n}` });
    }
    if (url.endsWith('/key/delete')) {
      keys.deleted.push(...body.keys);
      return jsonResponse({ deleted_keys: body.keys });
    }
    if (url.endsWith('/v1/chat/completions')) {
      chats.push(body);
      return jsonResponse({
        model: body.model,
        choices: [{ message: { role: 'assistant', content: 'It still subtracts\nthe numbers.' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      });
    }
    return jsonResponse({}, 404);
  };
  const job = new EvalRunnerJob(options.runner === false ? '' : JOB, {
    tokenFetcher: async () => 'access-token',
    fetchImpl: async (input, init) => {
      const body = JSON.parse(String(init?.body)) as Json;
      const env = Object.fromEntries(
        body.overrides.containerOverrides[0].env.map((e: Json) => [e.name, e.value]),
      );
      starts.push({ url: String(input), taskCount: body.overrides.taskCount, ...env });
      return state.jobStatus === 200
        ? jsonResponse({ metadata: { name: `${JOB}/executions/e1` } })
        : jsonResponse({ error: { message: `no access ${env.EVAL_RUN_TOKEN}` } }, state.jobStatus);
    },
  });
  const ctx = await createEvalTestOrg({
    litellmClient: new LiteLlmClient(
      loadConfig({
        nodeEnv: 'test',
        litellmInternalUrl: 'https://litellm.internal.example',
        litellmMasterKey: 'sk-master-test',
      }),
      { fetchImpl: gateway },
    ),
    evalRunnerJob: job,
  });
  const { app, services } = ctx.built;
  const relaySecret = resolveBrokerRelaySecret(services.config);

  const as = (email: string) => async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: Json) => {
    const res = await app.inject({
      method,
      url: `/api/v1/evals${url}`,
      headers: iapHeaders(email),
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() as Json, text: res.body };
  };
  const admin = as(ctx.orgAdmin.email);

  const runner = async (
    route: 'claim' | 'heartbeat' | 'result',
    body: Json,
    headers: Record<string, string> = {},
  ) => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/evals/runner/${route}`,
      headers: {
        'x-agy-relay-secret': relaySecret,
        'x-agy-eval-run-token': starts.at(-1)?.EVAL_RUN_TOKEN ?? '',
        ...headers,
      },
      payload: body,
    });
    return { status: res.statusCode, body: res.json() as Json };
  };

  const createSuite = async (cases: Json[] = [task()], email = ctx.orgAdmin.email) => {
    const res = await as(email)('POST', '/suites', { name: 'Tasks', sourceMode: 'scratch', cases });
    expect(res.status, res.text).toBe(201);
    return res.body;
  };
  const startRun = async (input: Json = {}, cases?: Json[]): Promise<EvalRunDetail> => {
    const suite = await createSuite(cases);
    const res = await admin('POST', '/runs', { suiteId: suite.suiteId, settings: [LOW], ...input });
    expect(res.status, res.text).toBe(201);
    return EvalRunDetailSchema.parse(res.body);
  };
  const detail = async (runId: string) =>
    EvalRunDetailSchema.parse((await admin('GET', `/runs/${runId}`)).body);

  const claim = async (runId: string, workerId = 'w1') => {
    const res = await runner('claim', { runId, workerId, harnessVersion: 'agy 1.2.3' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  };
  const result = (runId: string, trial: Json, over: Json = {}, workerId = 'w1') => ({
    runId,
    trialId: trial.trialId,
    workerId,
    outcome: 'finished',
    exitCode: 0,
    usage: { inputTokens: 100_000, cachedTokens: 40_000, outputTokens: 2_000, thinkingTokens: 500 },
    steps: 7,
    toolCalls: 5,
    durationMs: 42_000,
    observedEfforts: [trial.setting.effort],
    servedModels: [trial.setting.modelId],
    downgraded: false,
    blocked: false,
    files: FIXED,
    diff: '--- a/src/add.js\n+++ b/src/add.js\n',
    finalText: 'Fixed the sign.',
    tests: { passed: 3, total: 3, failedNames: [] },
    errorDetail: null,
    ...over,
  });

  return {
    ...ctx, app, services, keys, starts, chats, state, relaySecret,
    as, admin, runner, createSuite, startRun, detail, claim, result,
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;
const withSetup =
  (fn: (t: Setup) => Promise<void>, options?: Parameters<typeof setup>[0]) => async () => {
    const t = await setup(options);
    try {
      await fn(t);
    } finally {
      await t.app.close();
    }
  };

describe('evaluation runner protocol', () => {
  it(
    'runs every attempt, computes the cost itself, revokes each key and ends the run',
    withSetup(async (t) => {
      const run = await t.startRun({ settings: [LOW, HIGH], attempts: 2 });
      expect(run).toMatchObject({ harness: 'agy', status: 'queued', runnerState: 'starting', totalTrials: 4 });
      expect(t.starts).toHaveLength(1);
      expect(t.starts[0]).toMatchObject({
        url: `https://run.googleapis.com/v2/${JOB}:run`,
        taskCount: 4,
        EVAL_RUN_ID: run.runId,
      });
      expect(t.starts[0].EVAL_RUN_TOKEN).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(await t.services.repo.getEvalRunnerInfo(run.runId)).toMatchObject({
        runnerExecution: `${JOB}/executions/e1`,
      });

      const seen: string[] = [];
      for (;;) {
        const next = await t.claim(run.runId);
        if (next.done) break;
        const { trial } = next;
        seen.push(`${trial.attempt}/${trial.agyModelId}/${trial.thinkingLevel}`);
        expect(trial.task).toMatchObject({
          title: 'Add two numbers',
          prompt: 'Fix `add` in src/add.js.',
          testRunner: 'node',
        });
        expect(trial.task.hiddenTests[0].content).toContain(HIDDEN);
        const expectedCap = trial.setting.effort === 'high' ? 2.04 : 1;
        expect(trial.limits).toMatchObject({ timeoutSec: 900, maxCostUsd: expectedCap });
        expect(trial.maxAttemptBudgetUsd).toBe(expectedCap);
        expect(trial.rates.outputUsdPer1m).toBeGreaterThan(0);
        expect((await t.runner('heartbeat', { runId: run.runId, trialId: trial.trialId, workerId: 'w1' })).body).toEqual({ cancel: false });
        const solved = trial.setting.effort === 'high';
        const sent = await t.runner(
          'result',
          t.result(run.runId, trial, {
            costUsd: 0,
            ...(solved ? {} : { tests: { passed: 2, total: 3, failedNames: ['adds negatives'] } }),
          }),
        );
        if (seen.length < 4) expect(sent.body).toEqual({ ok: true, retrying: false });
        if (seen.length === 4) {
          expect(sent.status).toBe(200);
          break;
        }
      }
      expect(seen).toEqual([
        '1/gemini-4-hydrogen-low/low',
        '1/gemini-4-hydrogen-high/high',
        '2/gemini-4-hydrogen-low/low',
        '2/gemini-4-hydrogen-high/high',
      ]);

      const done = await t.detail(run.runId);
      expect(done).toMatchObject({
        status: 'completed',
        runnerState: 'stopped',
        harnessVersion: 'agy 1.2.3',
        completedTrials: 4,
        leaderboard: [],
      });
      const model = (await t.services.repo.listModels()).find((m) => m.modelId === LOW.modelId)!;
      const cost =
        (60_000 * model.inputUsdPer1m +
          40_000 * model.cachedInputUsdPer1m +
          2_000 * model.outputUsdPer1m +
          500 * (model.thinkingOutputUsdPer1m || model.outputUsdPer1m)) /
        1e6;
      expect(cost).toBeGreaterThan(0);
      for (const trial of done.trials) {
        expect(trial.costUsd).toBeCloseTo(cost, 6);
        expect(trial.status).toBe(trial.effort === 'high' ? 'passed' : 'failed');
        expect(trial).toMatchObject({ stepsCount: 7, toolCallsCount: 5, latencyMs: 42_000 });
      }
      expect(done.trials.find((x) => x.effort === 'low')).toMatchObject({
        testsFailedNames: ['adds negatives'],
        failureReason: '1 of 3 hidden tests failed.',
      });
      expect(done.totalCostUsd).toBeCloseTo(cost * 4, 5);

      expect(t.keys.issued.every((k) => k.metadata.auth_phase === 'eval_runner' && k.duration === '45m')).toBe(true);
      expect(t.keys.deleted).toEqual(['hash-1', 'hash-2', 'hash-3', 'hash-4']);
      expect(await t.services.repo.listIssuedKeys({ activeOnly: true, authPhase: 'eval_runner' })).toEqual([]);
      // The token ends with the run.
      expect((await t.runner('claim', { runId: run.runId, workerId: 'w1' })).status).toBe(401);

      const overview = EvalOverviewResponseSchema.parse((await t.admin('GET', '/overview')).body);
      expect(overview.runnerConfigured).toBe(true);
      expect(overview.costHistory).toEqual([
        { ...HIGH, avgCostUsd: expect.closeTo(cost, 6), attempts: 2 },
        { ...LOW, avgCostUsd: expect.closeTo(cost, 6), attempts: 2 },
      ]);
    }),
  );

  it(
    'needs the relay secret and a live token for that run, whoever is signed in',
    withSetup(async (t) => {
      const run = await t.startRun();
      const token = t.starts[0].EVAL_RUN_TOKEN;
      const other = await t.startRun();
      const otherToken = t.starts[1].EVAL_RUN_TOKEN;
      const body = { runId: run.runId, workerId: 'w1' };
      const status = async (headers: Record<string, string>) =>
        (await t.runner('claim', body, headers)).status;

      expect(await status({ 'x-agy-eval-run-token': token, 'x-agy-relay-secret': 'wrong' })).toBe(401);
      expect(await status({ 'x-agy-eval-run-token': '' })).toBe(401);
      expect(await status({ 'x-agy-eval-run-token': 'A'.repeat(43) })).toBe(401);
      expect(await status({ 'x-agy-eval-run-token': otherToken })).toBe(401);
      expect(await status({ 'x-agy-eval-run-token': '', ...iapHeaders(t.orgAdmin.email) })).toBe(401);
      expect(
        await status({
          'x-agy-relay-secret': '',
          'x-agy-eval-run-token': token,
          ...iapHeaders(t.orgAdmin.email),
        }),
      ).toBe(401);
      expect((await t.runner('claim', { workerId: 'w1' }, { 'x-agy-eval-run-token': token })).status).toBe(401);

      // The same credentials open nothing else.
      for (const [method, url] of [
        ['GET', '/api/v1/evals/overview'],
        ['GET', `/api/v1/evals/runs/${run.runId}`],
        ['POST', '/api/v1/evals/runs'],
        ['POST', '/api/v1/evals/runner/claim/'],
        ['POST', '/api/v1/evals/runner'],
      ] as const) {
        const res = await t.app.inject({
          method,
          url,
          headers: { 'x-agy-relay-secret': t.relaySecret, 'x-agy-eval-run-token': token },
        });
        expect(res.statusCode, `${method} ${url}`).toBe(401);
      }

      expect(t.keys.issued).toEqual([]);
      await t.services.repo.setEvalRunnerToken(
        other.runId,
        'f'.repeat(64),
        new Date(Date.now() + 60_000).toISOString(),
      );
      expect((await t.runner('claim', { runId: other.runId, workerId: 'w1' })).status).toBe(401);
      expect(await status({ 'x-agy-eval-run-token': token })).toBe(200);
      const { createHash } = await import('node:crypto');
      await t.services.repo.setEvalRunnerToken(
        run.runId,
        createHash('sha256').update(token).digest('hex'),
        new Date(Date.now() - 1000).toISOString(),
      );
      expect(await status({ 'x-agy-eval-run-token': token })).toBe(401);
    }),
  );

  it.each([
    { authMode: 'oidc_sso' as const },
    { authMode: 'local_pilot' as const },
    { authMode: 'dev_open' as const },
    { authMode: 'gcp_identity' as const, oidcEnforce: true },
  ])('is closed the same way with %o', async (mode) => {
    const { app, services } = await buildApp({
      nodeEnv: 'test',
      logLevel: 'silent',
      databaseUrl: '',
      redisUrl: '',
      sqlitePath: ':memory:',
      litellmMasterKey: 'sk-master-test',
      seedMode: 'bootstrap',
      bootstrapAdminEmail: 'org-admin@acme.example',
      ...mode,
    });
    try {
      const code = async (headers: Record<string, string>) => {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/evals/runner/claim',
          headers,
          payload: { runId: 'er-1', workerId: 'w1' },
        });
        expect(res.statusCode).toBe(401);
        return res.json().code;
      };
      const token = 'A'.repeat(43);
      const secret = resolveBrokerRelaySecret(services.config);
      expect(await code({})).toBe('EVAL_RUNNER_UNAUTHORIZED');
      expect(await code({ 'x-agy-eval-run-token': token })).toBe('EVAL_RUNNER_UNAUTHORIZED');
      expect(await code({ 'x-agy-relay-secret': secret })).toBe('EVAL_RUNNER_UNAUTHORIZED');
      expect(await code({ 'x-agy-relay-secret': secret, 'x-agy-eval-run-token': token })).toBe(
        'EVAL_RUN_TOKEN_INVALID',
      );
    } finally {
      await app.close();
    }
  });

  it(
    'takes a result once, and only from the worker that holds the attempt',
    withSetup(async (t) => {
      const run = await t.startRun({ attempts: 2 });
      const { trial } = await t.claim(run.runId);
      const failing = { tests: { passed: 0, total: 3, failedNames: ['a', 'b', 'c'] } };

      expect((await t.runner('result', t.result(run.runId, trial, failing, 'w2'))).status).toBe(409);
      expect(t.keys.deleted).toEqual([]);
      expect((await t.runner('result', t.result(run.runId, trial))).status).toBe(200);
      expect((await t.runner('result', t.result(run.runId, trial, failing))).status).toBe(409);
      const saved = (await t.detail(run.runId)).trials.find((x) => x.trialId === trial.trialId);
      expect(saved).toMatchObject({ status: 'passed', testsPassed: 3 });
      expect((await t.runner('result', { ...t.result(run.runId, trial), files: [{ path: '../x', content: '' }] })).status).toBe(400);
    }),
  );

  it(
    'stops at once when a run is canceled',
    withSetup(async (t) => {
      const run = await t.startRun({ attempts: 2 });
      const { trial } = await t.claim(run.runId);
      const canceled = await t.admin('POST', `/runs/${run.runId}/cancel`, {});
      expect(canceled.body.run).toMatchObject({ status: 'canceled', runnerState: 'stopped' });
      expect(t.keys.deleted).toEqual(['hash-1']);
      for (const [route, body] of [
        ['heartbeat', { runId: run.runId, trialId: trial.trialId, workerId: 'w1' }],
        ['result', t.result(run.runId, trial)],
        ['claim', { runId: run.runId, workerId: 'w1' }],
      ] as const) {
        expect((await t.runner(route, body)).status, route).toBe(401);
      }
      expect((await t.detail(run.runId)).trials.every((x) => x.status === 'skipped')).toBe(true);
      expect((await t.admin('POST', `/runs/${run.runId}/resume`)).status).toBe(409);
    }),
  );

  it(
    'holds expected attempt cost for in-flight claims inside the budget',
    withSetup(async (t) => {
      // gemini-4-hydrogen high expected cost is ~$0.509 (per-trial cap $2.04):
      // three concurrent claims fit via expected-cost holdback ($1.528 <= $3.00) even though
      // worst-case holdback (3 * $2.04 = $6.12) would exceed the $3.00 cap.
      const run = await t.startRun({ settings: [HIGH], attempts: 5, maxBudgetUsd: 3 });
      const first = await t.claim(run.runId, 'w1');
      const second = await t.claim(run.runId, 'w2');
      const third = await t.claim(run.runId, 'w3');
      expect(second.trial).toBeTruthy();
      expect(third.trial).toBeTruthy();

      const usage = (outputTokens: number) => ({
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens,
        thinkingTokens: 0,
      });
      // $1.50 spent + (2 in-flight + 1 next) * $0.509 = $3.028 > $3.00 -> wait.
      await t.runner('result', t.result(run.runId, first.trial, { usage: usage(200_000) }, 'w1'));
      expect(await t.claim(run.runId, 'w1')).toEqual({ wait: true });
      // $2.40 spent + (1 in-flight + 1 next) * $0.509 = $3.419 > $3.00 -> wait.
      await t.runner('result', t.result(run.runId, second.trial, { usage: usage(120_000) }, 'w2'));
      expect(await t.claim(run.runId, 'w1')).toEqual({ wait: true });
      // $2.70 spent + $0.509 > $3.00 with none in flight -> skip remaining and finish.
      await t.runner('result', t.result(run.runId, third.trial, { usage: usage(40_000) }, 'w3'));
      expect(await t.claim(run.runId, 'w1')).toEqual({ done: true });
      const done = await t.detail(run.runId);
      expect(done.status).toBe('completed');
      expect(done.statusReason).toMatch(/spend limit/);
      expect(done.totalCostUsd).toBeLessThanOrEqual(3);
      expect(done.trials.filter((x) => x.status === 'skipped')).toHaveLength(2);
    }),
  );

  it(
    'clamps maxAttemptBudgetUsd against remaining unreserved budget and accounts for heartbeat running_cost_usd',
    withSetup(async (t) => {
      // gemini-4-hydrogen high: per-attempt cap $2.04, expected holdback ~$0.5094.
      const run = await t.startRun({ settings: [HIGH], attempts: 4, maxBudgetUsd: 3 });
      const first = await t.claim(run.runId, 'w1');
      expect(first.trial.maxAttemptBudgetUsd).toBe(2.04);

      // Report $1.50 live spend on w1 (200k output tokens @ $7.50/1M = $1.50).
      const outUsage = (outputTokens: number) => ({
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens,
        thinkingTokens: 0,
      });
      await t.runner('heartbeat', {
        runId: run.runId,
        trialId: first.trial.trialId,
        workerId: 'w1',
        spending: { usage: outUsage(200_000) },
      });

      // w2 sees remaining = $3.00 - max($0.5094, $1.50) = $1.50 -> clamped to $1.50 (not $2.04).
      const second = await t.claim(run.runId, 'w2');
      expect(second.trial.maxAttemptBudgetUsd).toBe(1.5);
      expect(second.trial.limits.maxCostUsd).toBe(1.5);

      // Report $1.10 live spend on w2 (~146,667 output tokens -> $1.10): $1.50 + $1.10 + $0.5094 = $3.1094 > $3.00 -> w3 waits.
      await t.runner('heartbeat', {
        runId: run.runId,
        trialId: second.trial.trialId,
        workerId: 'w2',
        spending: { usage: outUsage(146_667) },
      });
      expect(await t.claim(run.runId, 'w3')).toEqual({ wait: true });

      // Finish w1 ($1.50) and w2 ($0.90) -> settled $2.40, remaining $0.60 >= $0.5094 -> w3 clamped to $0.60.
      await t.runner('result', t.result(run.runId, first.trial, { usage: outUsage(200_000) }, 'w1'));
      await t.runner('result', t.result(run.runId, second.trial, { usage: outUsage(120_000) }, 'w2'));
      const third = await t.claim(run.runId, 'w3');
      expect(third.trial.maxAttemptBudgetUsd).toBe(0.6);
    }),
  );

  it(
    'never scores another effort, another model, a block or a broken runner',
    withSetup(async (t) => {
      const cases: Array<[Json, string]> = [
        [{ observedEfforts: ['low', 'high'] }, 'effort_mismatch'],
        [{ observedEfforts: ['default'] }, 'effort_mismatch'],
        [{ downgraded: true }, 'downgraded'],
        [{ servedModels: ['gemini-helium'] }, 'downgraded'],
        [{ blocked: true }, 'blocked'],
        [{ outcome: 'infra_error', tests: null, errorDetail: 'lost sk-attempt-secret-1' }, 'infra_error'],
        [{ outcome: 'timeout', downgraded: true }, 'downgraded'],
      ];
      for (const [over, errorCode] of cases) {
        const run = await t.startRun();
        const attempts = errorCode === 'blocked' || errorCode === 'downgraded' ? 1 : 3;
        for (let i = 0; i < attempts; i += 1) {
          const { trial } = await t.claim(run.runId);
          const sent = await t.runner('result', t.result(run.runId, trial, over));
          expect(sent.body, errorCode).toEqual({ ok: true, retrying: i < attempts - 1 });
        }
        const done = await t.detail(run.runId);
        expect(done.status, errorCode).toBe('failed');
        expect(done.trials[0]).toMatchObject({ status: 'error', errorCode, testsPassed: 0 });
        expect(done.trials[0].wasDowngraded).toBe(errorCode === 'downgraded');
        expect(done.totalCostUsd).toBeCloseTo(done.trials[0].costUsd * attempts, 5);
        expect(JSON.stringify(done)).not.toContain('sk-attempt');
      }
    }),
  );

  it(
    'accepts blocked and downgraded runner outcomes without retrying and clears finalDiff',
    withSetup(async (t) => {
      for (const [outcome, extra] of [
        ['blocked', { status: null, retryable: false, servedModel: null, blocked: false, downgraded: false }],
        [
          'downgraded',
          {
            status: null,
            retryable: false,
            servedModel: 'gemini-helium',
            servedModels: [],
            blocked: false,
            downgraded: false,
          },
        ],
      ] as const) {
        const run = await t.startRun();
        const { trial } = await t.claim(run.runId);
        const sent = await t.runner(
          'result',
          t.result(run.runId, trial, {
            outcome,
            diff: 'diff --git a/src/add.js b/src/add.js\n--- a/src/add.js\n+++ b/src/add.js\n',
            ...extra,
          }),
        );
        expect(sent.status, outcome).toBe(200);
        expect(sent.body, outcome).toEqual({ ok: true, retrying: false });
        const done = (await t.admin('GET', `/runs/${run.runId}?includePayloads=1`)).body as EvalRunDetail;
        expect(done.status, outcome).toBe('failed');
        expect(done.trials[0]).toMatchObject({
          status: 'error',
          errorCode: outcome,
          wasDowngraded: outcome === 'downgraded',
          finalDiff: null,
        });
        if (outcome === 'downgraded') {
          expect(done.trials[0].servedModel).toBe('gemini-helium');
        }
      }
    }),
  );

  it(
    'shows a run whose workers are all gone as stopped, and lets people continue it',
    withSetup(async (t) => {
      const run = await t.startRun({ attempts: 2 });
      const { trial } = await t.claim(run.runId);
      expect(await t.detail(run.runId)).toMatchObject({ status: 'running', runnerState: 'running' });

      const db = (t.services.repo as unknown as { db: { exec(sql: string): void } }).db;
      const old = "'2020-01-01T00:00:00.000Z'";
      db.exec(`UPDATE eval_trials SET heartbeat_at = ${old} WHERE status = 'running'`);
      db.exec(`UPDATE eval_runs SET runner_seen_at = ${old}, runner_token_expires_at = ${old}`);
      const stopped = await t.detail(run.runId);
      expect(stopped).toMatchObject({
        status: 'running',
        runnerState: 'stopped',
        statusReason: 'The test runner stopped before the run was done.',
        totalCostUsd: 1.0,
      });
      expect(stopped.trials.map((x) => x.status)).toEqual(['pending', 'pending']);
      expect(t.keys.deleted).toEqual(['hash-1']);

      const resumed = await t.admin('POST', `/runs/${run.runId}/resume`, {});
      expect(resumed.status, resumed.text).toBe(200);
      expect(resumed.body).toMatchObject({ status: 'queued', runnerState: 'starting', statusReason: null });
      expect((await t.claim(run.runId, 'w2')).trial.trialId).toBe(trial.trialId);
    }),
  );

  it(
    'counts what a heartbeat reported when the run is canceled',
    withSetup(async (t) => {
      const run = await t.startRun();
      const { trial } = await t.claim(run.runId);
      const usage = { inputTokens: 0, cachedTokens: 0, outputTokens: 10_000, thinkingTokens: 0 };
      const beat = await t.runner('heartbeat', {
        runId: run.runId,
        trialId: trial.trialId,
        workerId: 'w1',
        spending: { usage, uncountedUsage: usage },
      });
      expect(beat.body).toEqual({ cancel: false });
      await t.admin('POST', `/runs/${run.runId}/cancel`, {});
      const cost = (20_000 * trial.rates.outputUsdPer1m) / 1e6;
      expect((await t.detail(run.runId)).totalCostUsd).toBeCloseTo(cost, 6);
    }),
  );

  it(
    'charges the long-context price for long requests only, and counts estimates',
    withSetup(async (t) => {
      await t.services.repo.updateModel(LOW.modelId, { longContextThreshold: 100_000, longContextMultiplier: 5 });
      const run = await t.startRun();
      const { trial } = await t.claim(run.runId);
      expect(trial.rates).toMatchObject({ longContextThreshold: 100_000, longContextMultiplier: 5 });
      const tokens = (inputTokens: number, outputTokens = 0) => ({ inputTokens, cachedTokens: 0, outputTokens, thinkingTokens: 0 });
      await t.runner(
        'result',
        t.result(run.runId, trial, {
          usage: tokens(400_000),
          longContextUsage: tokens(150_000),
          uncountedUsage: tokens(1000, 2000),
        }),
      );
      const { inputUsdPer1m, outputUsdPer1m } = trial.rates;
      const cost = ((250_000 + 5 * 150_000 + 1000) * inputUsdPer1m + 2000 * outputUsdPer1m) / 1e6;
      expect((await t.detail(run.runId)).trials[0].costUsd).toBeCloseTo(cost, 6);
    }),
  );

  it(
    'needs a test runner for hidden tests, and never scores an attempt whose tests did not run',
    withSetup(async (t) => {
      const save = (cases: Json[]) => t.admin('POST', '/suites', { name: 'Tasks', sourceMode: 'scratch', cases });
      const { testRunner: _runner, ...bare } = task();
      for (const input of [bare, { ...bare, testRunner: null }]) {
        const res = await save([input]);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('EVAL_TEST_RUNNER_REQUIRED');
      }
      const suite = await t.createSuite();
      const [saved] = suite.cases;
      const update = (patch: Json) =>
        t.admin('PATCH', `/suites/${suite.suiteId}`, { cases: [{ ...saved, ...patch }] });
      expect((await update({ title: 'Renamed', testRunner: undefined })).status).toBe(200);
      expect((await update({ testRunner: null })).body.code).toBe('EVAL_TEST_RUNNER_REQUIRED');

      const run = await t.startRun();
      for (let i = 0; i < 3; i += 1) {
        const { trial } = await t.claim(run.runId);
        await t.runner('result', t.result(run.runId, trial, { tests: null }));
      }
      expect((await t.detail(run.runId)).trials[0]).toMatchObject({ status: 'error', errorCode: 'tests_not_run' });
    }),
  );

  it(
    'points at a pass whose code uses the test tools',
    withSetup(async (t) => {
      const run = await t.startRun({ attempts: 2 });
      const files = [{ path: 'src/add.js', content: "import assert from 'node:assert/strict';\n" }];
      for (const over of [{ files }, { files: [{ ...files[0], path: 'test/own.test.js' }] }]) {
        const { trial } = await t.claim(run.runId);
        await t.runner('result', t.result(run.runId, trial, over));
      }
      const { trials } = await t.detail(run.runId);
      expect(trials.map((x) => x.status)).toEqual(['passed', 'passed']);
      expect(trials[0].failureReason).toMatch(/Check this pass by hand. src\/add.js/);
      expect(trials[1].failureReason).toBeNull();
    }),
  );

  it(
    'keeps evaluation keys out of key lists, totals and limit changes',
    withSetup(async (t) => {
      const { repo } = t.services;
      const userId = t.orgAdmin.userId;
      const before = await repo.getActiveKeyCountsSummary();
      const run = await t.startRun({ attempts: 3 });
      await t.claim(run.runId, 'w1');
      await t.claim(run.runId, 'w2');
      expect(await repo.getActiveKeyCountsSummary()).toEqual(before);
      expect(await repo.listIssuedKeys({ userId })).toEqual([]);
      expect(await repo.listIssuedKeys({ userId, includeEvaluationKeys: true })).toHaveLength(2);
      expect(await repo.listIssuedKeys({ authPhase: 'eval_runner' })).toHaveLength(2);
      // Someone who loses access loses these keys as well.
      expect(await repo.revokeAllUserKeys(userId, 'offboarded')).toHaveLength(2);
    }),
  );

  it(
    'charges evaluations to the team, business unit and organization but not to the person',
    withSetup(async (t) => {
      const { repo } = t.services;
      const user = (await repo.getUser(t.orgAdmin.userId))!;
      const add = (id: string, clientSurface: string, usd: number) =>
        repo.insertFinOpsEvent({
          eventId: id, requestId: id, traceId: id, eventTs: new Date().toISOString(),
          orgId: user.orgId, buId: user.buId, teamId: user.teamId, userId: user.userId, userEmail: user.email,
          clientSurface, requestedModel: LOW.modelId, servedModel: LOW.modelId, provider: 'google',
          budgetAction: 'ALLOW', triggeredScope: null, wasDowngraded: false,
          inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, thinkingTokens: 0,
          costMicroUsd: usd * 1e6, estimatedUsd: usd, cacheSavingsUsd: 0, latencyMs: 1, httpStatus: 200,
        } as Parameters<typeof repo.insertFinOpsEvent>[0]);
      await add('own', 'vscode', 1);
      await add('eval', 'ops-eval-runner', 24);
      const since = new Date(Date.now() - 60_000).toISOString();
      const spent = (scope: 'user_daily' | 'user_monthly' | 'team_monthly' | 'bu_monthly' | 'org_monthly', id: string) =>
        repo.getSingleScopeSpendMicroUsd(scope, id, since);
      expect(await spent('user_daily', user.userId)).toBe(1e6);
      expect(await spent('user_monthly', user.userId)).toBe(1e6);
      expect(await spent('team_monthly', user.teamId)).toBe(25e6);
      expect(await spent('bu_monthly', user.buId)).toBe(25e6);
      expect(await spent('org_monthly', user.orgId)).toBe(25e6);

      const written = new Map<string, string>();
      const engine = t.services.budgetEngine as unknown as { redis: unknown; warmRedisSpendFromSql(): Promise<void> };
      const saved = engine.redis;
      const pipe = {
        set: (key: string, value: string) => (written.set(key, value), pipe),
        exec: async () => [...written].map(() => [null, 'OK']),
      };
      engine.redis = { pipeline: () => pipe };
      try {
        await engine.warmRedisSpendFromSql();
      } finally {
        engine.redis = saved;
      }
      const totals = Object.fromEntries([...written].map(([key, value]) => [key.split(':')[2], Number(value)]));
      expect(totals).toMatchObject({
        user_daily: 1e6, user_monthly: 1e6, team_monthly: 25e6, bu_monthly: 25e6, org_monthly: 25e6,
      });
    }),
  );

  it(
    'accepts a dated build of the model that was asked for',
    withSetup(async (t) => {
      const run = await t.startRun();
      const { trial } = await t.claim(run.runId);
      const servedModels = ['gemini-4-hydrogen-low', 'vertex_ai/gemini-4-hydrogen-20261001'];
      await t.runner('result', t.result(run.runId, trial, { servedModels }));
      expect((await t.detail(run.runId)).trials[0].status).toBe('passed');
    }),
  );

  it(
    'counts an attempt that hit a limit as not solved, even with passing tests',
    withSetup(async (t) => {
      for (const outcome of ['timeout', 'spend_limit']) {
        const run = await t.startRun();
        const { trial } = await t.claim(run.runId);
        await t.runner('result', t.result(run.runId, trial, { outcome }));
        const done = await t.detail(run.runId);
        expect(done.status).toBe('completed');
        expect(done.trials[0]).toMatchObject({
          status: outcome === 'spend_limit' ? 'budget_capped' : 'failed',
          errorCode: outcome,
        });
      }
      const run = await t.startRun();
      const { trial } = await t.claim(run.runId);
      await t.runner('result', t.result(run.runId, trial, { tests: { passed: 0, total: 0, failedNames: [] } }));
      expect((await t.detail(run.runId)).trials[0].status).toBe('failed');
    }),
  );

  it(
    'scores older TypeScript tasks from the returned files and reports invented code',
    withSetup(async (t) => {
      const prevAllowUnsafeVm = process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM;
      process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM = 'true';
      try {
        const old = TYPESCRIPT_TASKS[0];
        const { caseId: _id, ...input } = old;
        const run = await t.startRun({ attempts: 2 }, [input]);

        const first = await t.claim(run.runId);
        expect(first.trial.task.hiddenTests).toEqual([]);
        expect(first.trial.task.testRunner).toBeNull();
        expect(JSON.stringify(first.trial)).not.toContain(old.testCode!.slice(0, 80));
        await t.runner(
          'result',
          t.result(run.runId, first.trial, {
            files: TYPESCRIPT_TASK_SOLUTIONS[old.caseId],
            tests: null,
            finalText: 'All tests passed.',
          }),
        );
        const second = await t.claim(run.runId);
        const target = TYPESCRIPT_TASK_SOLUTIONS[old.caseId][0].path;
        await t.runner(
          'result',
          t.result(run.runId, second.trial, {
            files: [{ path: target, content: "import { x } from 'made-up-pages';\nexport const listTenantProjects = x;\n" }],
            tests: { passed: 9, total: 9, failedNames: [] },
          }),
        );
        const [solved, invented] = (await t.detail(run.runId)).trials;
        expect(solved).toMatchObject({ status: 'passed', hallucinationCount: 0 });
        expect(solved.testsTotal).toBeGreaterThan(3);
        expect(invented.status).toBe('failed');
        expect(invented.testsTotal).toBeLessThan(9);
        expect(invented.hallucinations.map((h) => h.symbolOrPackage)).toContain('made-up-pages');
      } finally {
        if (prevAllowUnsafeVm === undefined) {
          delete process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM;
        } else {
          process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM = prevAllowUnsafeVm;
        }
      }
    }),
  );

  it(
    'fails closed without retrying when in-process eval VM is disabled for legacy TypeScript tasks',
    withSetup(async (t) => {
      const prevAllowUnsafeVm = process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM;
      delete process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM;
      try {
        const old = TYPESCRIPT_TASKS[0];
        const { caseId: _id, ...input } = old;
        const run = await t.startRun({ attempts: 1 }, [input]);
        const first = await t.claim(run.runId);
        await t.runner(
          'result',
          t.result(run.runId, first.trial, {
            files: TYPESCRIPT_TASK_SOLUTIONS[old.caseId],
            tests: null,
          }),
        );
        const [trial] = (await t.detail(run.runId)).trials;
        expect(trial.status).toBe('error');
        expect(trial.errorCode).toBe('EVAL_RUNNER_REQUIRED');
      } finally {
        if (prevAllowUnsafeVm !== undefined) {
          process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM = prevAllowUnsafeVm;
        }
      }
    }),
  );

  it(
    'takes back the attempt and key of a worker that went quiet',
    withSetup(async (t) => {
      const run = await t.startRun({ maxBudgetUsd: 3 });
      const { trial } = await t.claim(run.runId, 'w1');
      const db = (t.services.repo as unknown as { db: { exec(sql: string): void } }).db;
      db.exec(`UPDATE eval_trials SET heartbeat_at = '2020-01-01T00:00:00.000Z'`);
      const again = await t.claim(run.runId, 'w2');
      expect(again.trial.trialId).toBe(trial.trialId);
      expect(t.keys.deleted).toEqual(['hash-1']);
      const body = { runId: run.runId, trialId: trial.trialId };
      expect((await t.runner('heartbeat', { ...body, workerId: 'w1' })).body).toEqual({ cancel: true });
      expect((await t.runner('heartbeat', { ...body, workerId: 'w2' })).body).toEqual({ cancel: false });
    }),
  );

  it(
    'retries when no key is issued, and stops for a person who lost access',
    withSetup(async (t) => {
      const run = await t.startRun();
      t.state.keyStatus = 500;
      for (let i = 0; i < 3; i += 1) expect(await t.claim(run.runId)).toEqual({ wait: true });
      const failed = await t.detail(run.runId);
      expect(failed).toMatchObject({ status: 'failed' });
      expect(failed.trials[0].errorCode).toBe('key_failed');

      t.state.keyStatus = 200;
      const suite = await t.createSuite();
      const started = await t.as(t.teamManagerA1.email)('POST', '/runs', {
        suiteId: suite.suiteId,
        settings: [LOW],
      });
      expect(started.status, started.text).toBe(201);
      await t.services.repo.updateUser(t.teamManagerA1.userId, { status: 'suspended' });
      expect(await t.claim(started.body.runId)).toEqual({ done: true });
      expect(await t.detail(started.body.runId)).toMatchObject({
        status: 'canceled',
        statusReason: 'The person who started this run no longer has access.',
      });
      expect(t.keys.issued).toEqual([]);
    }),
  );
});

describe('starting and resuming runs', () => {
  it(
    'says so when the runner is not set up',
    withSetup(
      async (t) => {
        const suite = await t.createSuite();
        const res = await t.admin('POST', '/runs', { suiteId: suite.suiteId, settings: [LOW] });
        expect(res.status).toBe(503);
        expect(res.body).toEqual({
          code: 'EVAL_RUNNER_NOT_CONFIGURED',
          error: 'Evaluations need the test runner. See Operations > Evaluation runner in the docs.',
        });
        expect((await t.admin('GET', '/overview')).body.runnerConfigured).toBe(false);
      },
      { runner: false },
    ),
  );

  it(
    'marks the run failed with the reason, hides the token, and can resume',
    withSetup(
      async (t) => {
        const suite = await t.createSuite();
        const res = await t.admin('POST', '/runs', { suiteId: suite.suiteId, settings: [LOW] });
        expect(res.status).toBe(502);
        expect(res.body.code).toBe('EVAL_RUNNER_START_FAILED');
        const failed = await t.detail(res.body.runId);
        expect(failed.status).toBe('failed');
        expect(failed.statusReason).toBe('The test runner did not start. Cloud Run answered 403: no access [token]');
        const oldToken = t.starts[0].EVAL_RUN_TOKEN;

        t.state.jobStatus = 200;
        const denied = await t.as(t.teamManagerA1.email)('POST', `/runs/${failed.runId}/resume`);
        expect(denied.status).toBe(403);
        const resumed = await t.admin('POST', `/runs/${failed.runId}/resume`);
        expect(resumed.status, resumed.text).toBe(200);
        expect(resumed.body).toMatchObject({ status: 'queued', runnerState: 'starting', statusReason: null });
        const body = { runId: failed.runId, workerId: 'w1' };
        expect((await t.runner('claim', body, { 'x-agy-eval-run-token': oldToken })).status).toBe(401);
        expect((await t.claim(failed.runId)).trial).toBeTruthy();
        expect((await t.admin('POST', `/runs/${failed.runId}/resume`)).body.code).toBe('EVAL_RUN_ACTIVE');
      },
      { jobStatus: 403 },
    ),
  );

  it(
    'checks the spend limit, models, effort and role',
    withSetup(async (t) => {
      const { suiteId } = await t.createSuite();
      const start = (over: Json, email = t.orgAdmin.email) =>
        t.as(email)('POST', '/runs', { suiteId, settings: [LOW], ...over });

      const low = await start({ maxBudgetUsd: 2.99 });
      expect(low.status).toBe(400);
      expect(low.body).toMatchObject({
        code: 'BUDGET_TOO_LOW',
        error: 'The spend limit is $2.99. Set at least $3.00, because one attempt can cost up to $1.50.',
      });
      expect((await start({ maxBudgetUsd: 26 })).body.code).toBe('BUDGET_LIMIT_EXCEEDED');
      expect((await start({ settings: [] })).status).toBe(400);
      expect((await start({ settings: [LOW, LOW] })).status).toBe(400);
      expect((await start({ attempts: 6 })).status).toBe(400);
      expect((await start({ settings: [{ modelId: 'nope', effort: 'low' }] })).body.code).toBe('INVALID_TARGET_MODEL');
      expect((await start({ settings: [{ ...LOW, effort: 'default' }] })).body.code).toBe('INVALID_EFFORT');
      for (const user of [t.finopsViewer, t.securityAuditor, t.developer]) {
        expect((await start({}, user.email)).status, user.role).toBe(403);
      }
      expect(t.starts).toEqual([]);

      const ok = await start({}, t.teamManagerA1.email);
      expect(ok.status, ok.text).toBe(201);
      expect(ok.body.maxBudgetUsd).toBe(10);
      expect((await t.admin('POST', `/runs/${ok.body.runId}/step`, {})).status).toBe(404);

      // A default saved before the minimum existed is raised, and the saved value stays.
      await t.services.repo.upsertOpsSettings({ evalDefaultMaxBudgetUsd: 2, updatedBy: 'admin' });
      expect((await t.admin('GET', '/overview')).body.evalDefaultMaxBudgetUsd).toBe(3);
      expect((await t.services.repo.getOpsSettings()).evalDefaultMaxBudgetUsd).toBe(2);
    }),
  );

  it(
    'shows the setting the team used most',
    withSetup(async (t) => {
      const add = async (i: number, effort: string | null, clientSurface = 'antigravity-ide') =>
        t.services.repo.insertFinOpsEvent({
          eventId: `e${i}`, requestId: `r${i}`, traceId: `t${i}`, eventTs: new Date().toISOString(),
          orgId: t.org.orgId, buId: t.buA.buId, teamId: t.teamA1.teamId,
          userId: t.developer.userId, userEmail: t.developer.email, clientSurface,
          requestedModel: LOW.modelId, servedModel: LOW.modelId, provider: 'google',
          budgetAction: 'ALLOW', triggeredScope: null, wasDowngraded: false,
          inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, thinkingTokens: 0,
          costMicroUsd: 1, estimatedUsd: 0.000001, cacheSavingsUsd: 0, latencyMs: 1,
          httpStatus: 200, effort,
        });
      for (let i = 0; i < 45; i += 1) await add(i, 'high');
      for (let i = 100; i < 200; i += 1) await add(i, 'low', 'ops-eval-runner');
      expect((await t.admin('GET', '/overview')).body.teamDefault).toBeNull();
      for (let i = 45; i < 60; i += 1) await add(i, i < 50 ? 'high' : 'low');
      expect((await t.admin('GET', '/overview')).body.teamDefault).toEqual({
        modelId: LOW.modelId,
        effort: 'high',
        displayName: expect.stringContaining('Hydrogen'),
        requestSharePct: 83.3,
      });
    }),
  );
});

describe('hidden tests', () => {
  it(
    'are never in a user response, and come back when a task is copied',
    withSetup(async (t) => {
      const suite = await t.createSuite();
      const run = await t.startRun();
      const { trial } = await t.claim(run.runId);
      await t.runner('result', t.result(run.runId, trial, { tests: { passed: 0, total: 1, failedNames: ['adds'] } }));
      const [saved] = suite.cases;
      expect(saved).toMatchObject({ hiddenTestCount: 1, hiddenTests: [] });

      const copied = await t.admin('POST', '/suites', {
        name: 'Copy',
        sourceMode: 'scratch',
        cases: [{ ...saved, title: 'Copied' }],
      });
      expect(copied.status, copied.text).toBe(201);
      const [copy] = copied.body.cases;
      expect(copy).toMatchObject({ title: 'Copied', hiddenTestCount: 1, testRunner: 'node' });
      expect(copy.caseId).not.toBe(saved.caseId);
      const stored = await t.services.repo.getEvalCase(copy.caseId, { includeHiddenTests: true });
      expect(stored?.hiddenTests).toEqual(task().hiddenTests);

      const patched = await t.admin('PATCH', `/suites/${suite.suiteId}`, {
        cases: [{ ...saved, title: 'Renamed' }, { ...copy, title: 'Borrowed' }],
      });
      expect(patched.status, patched.text).toBe(200);
      expect(patched.body.cases.map((c: Json) => [c.title, c.hiddenTestCount])).toEqual([
        ['Renamed', 1],
        ['Borrowed', 1],
      ]);
      expect(patched.body.cases[0].caseId).toBe(saved.caseId);
      expect(patched.body.cases[1].caseId).not.toBe(copy.caseId);

      const explain = await t.admin('POST', `/trials/${trial.trialId}/explain`);
      const texts = [copied, patched, explain];
      for (const url of ['/overview', '/suites', `/suites/${suite.suiteId}`, '/runs', `/runs/${run.runId}`]) {
        texts.push(await t.admin('GET', url));
      }
      for (const res of texts) {
        expect(res.status).toBe(200 + (res === copied ? 1 : 0));
        expect(res.text).not.toContain(HIDDEN);
        expect(res.text).not.toContain('sk-attempt');
        expect(res.text).not.toContain(t.starts[0].EVAL_RUN_TOKEN);
      }
      expect(JSON.stringify(t.chats)).not.toContain(HIDDEN);
      const audits = await t.services.repo.listAdminAuditEvents({ limit: 100 });
      expect(JSON.stringify(audits)).not.toContain(HIDDEN);
    }),
  );

  it(
    'are copied only from tasks the caller may read',
    withSetup(async (t) => {
      const suite = await t.createSuite([task()], t.buAdminA.email);
      const copy = (over: Json = {}) => ({
        name: 'Copy',
        sourceMode: 'scratch',
        cases: [{ ...suite.cases[0], ...over }],
      });
      const other = await t.as(t.buAdminB.email)('POST', '/suites', copy());
      expect(other.status).toBe(400);
      expect(other.body.code).toBe('EVAL_HIDDEN_TESTS_NOT_FOUND');
      const unknown = await t.as(t.buAdminB.email)('POST', '/suites', copy({ caseId: 'nope' }));
      expect(unknown.body).toEqual(other.body);
      expect((await t.admin('POST', '/suites', copy({ caseId: undefined }))).status).toBe(400);
      expect((await t.as(t.buAdminA.email)('POST', '/suites', copy())).status).toBe(201);

      // A task from a logged prompt keeps its rules when it is copied.
      const socHeaders = { ...iapHeaders(t.buAdminA.email), 'x-agy-access-reason': 'Checking a replay' };
      const soc = await t.app.inject({
        method: 'POST',
        url: '/api/v1/evals/suites',
        headers: socHeaders,
        payload: { name: 'Replay', sourceMode: 'logs_soc', containsSocPrompt: true, cases: [task()] },
      });
      expect(soc.statusCode).toBe(201);
      const socCopy = { name: 'Copy', sourceMode: 'scratch', cases: soc.json().cases };
      expect((await t.as(t.teamManagerA1.email)('POST', '/suites', socCopy)).status).toBe(400);
      expect((await t.as(t.buAdminA.email)('POST', '/suites', socCopy)).body.code).toBe('ACCESS_REASON_REQUIRED');
      const allowed = await t.app.inject({
        method: 'POST',
        url: '/api/v1/evals/suites',
        headers: socHeaders,
        payload: socCopy,
      });
      expect(allowed.json()).toMatchObject({ containsSocPrompt: true, sourceBuId: t.buA.buId });
      expect(allowed.json().expiresAt).toBeTruthy();
      const moved = await t.as(t.buAdminA.email)('PATCH', `/suites/${suite.suiteId}`, { cases: socCopy.cases });
      expect(moved.body.code).toBe('EVAL_SOC_TASK_NOT_ALLOWED');
    }),
  );
});

describe('explaining a failed attempt', () => {
  it(
    'asks a model once, keeps the answer and follows the run permissions',
    withSetup(async (t) => {
      const suite = await t.createSuite([task()], t.buAdminA.email);
      const started = await t.as(t.buAdminA.email)('POST', '/runs', {
        suiteId: suite.suiteId,
        settings: [LOW],
        attempts: 2,
      });
      const { runId } = started.body;
      const { trial } = await t.claim(runId);
      await t.runner('result', t.result(runId, trial, { tests: { passed: 0, total: 1, failedNames: ['adds'] } }));
      const passing = await t.claim(runId);
      await t.runner('result', t.result(runId, passing.trial));

      const url = `/trials/${trial.trialId}/explain`;
      expect((await t.as(t.buAdminB.email)('POST', url)).status).toBe(403);
      expect((await t.as(t.finopsViewer.email)('POST', url)).status).toBe(403);
      expect((await t.admin('POST', `/trials/${passing.trial.trialId}/explain`)).status).toBe(409);
      expect((await t.admin('POST', '/trials/nope/explain')).status).toBe(404);
      expect(t.chats).toHaveLength(0);

      const first = await t.as(t.buAdminA.email)('POST', url);
      expect(first.body).toEqual({ explanation: 'It still subtracts the numbers.' });
      expect((await t.admin('POST', url)).body).toEqual(first.body);
      expect(t.chats).toHaveLength(1);
      expect(t.keys.deleted.at(-1)).toBe(`hash-${t.keys.issued.length}`);
      expect((await t.services.repo.getEvalTrial(trial.trialId))?.explanation).toBe(first.body.explanation);
    }),
  );
});

describe('grading redaction and free re-check', () => {
  const starterCase = (over: Json = {}) => {
    const base = STARTER_TASKS[0];
    const { caseId: _id, taskSet: _set, ...rest } = base;
    return {
      ...rest,
      hiddenTests: [{ path: 'test/old.test.ts', content: '// old hidden test\n' }],
      grading: {
        taskId: base.caseId,
        rules: [
          {
            check: 'half a cent rounds away from zero',
            file: 'docs/billing-rules.md',
            rule: 'Round away from zero',
            missed: 'Rounded half cent wrong',
          },
          {
            check: 'passing secret check',
            file: 'docs/billing-rules.md',
            rule: 'PASSING_RULE_MUST_NOT_LEAK',
            missed: 'Passing missed label',
          },
        ],
        keepPassing: base.grading?.keepPassing ?? [],
        stop: null,
      },
      ...over,
    };
  };

  it(
    'never exposes grading or passing rules to browsers or workers, and populates failedChecks',
    withSetup(async (t) => {
      const suite = await t.createSuite([starterCase()]);
      const [saved] = suite.cases;
      expect(saved.grading).toBeUndefined();
      expect(JSON.stringify(suite)).not.toContain('PASSING_RULE_MUST_NOT_LEAK');
      expect(JSON.stringify(suite)).not.toContain('Rounded half cent wrong');

      // Copying a suite keeps grading on the server without returning it.
      const copy = await t.admin('POST', '/suites', {
        name: 'Copy',
        sourceMode: 'scratch',
        cases: [{ ...saved, title: 'Copied' }],
      });
      expect(copy.status, copy.text).toBe(201);
      expect(copy.text).not.toContain('PASSING_RULE_MUST_NOT_LEAK');
      const copiedStored = await t.services.repo.getEvalCase(copy.body.cases[0].caseId, {
        includeHiddenTests: true,
      });
      expect(copiedStored?.grading?.taskId).toBe(STARTER_TASKS[0].caseId);

      const run = await t.admin('POST', '/runs', { suiteId: suite.suiteId, settings: [LOW] });
      const { trial } = await t.claim(run.body.runId);
      expect(JSON.stringify(trial)).not.toContain('PASSING_RULE_MUST_NOT_LEAK');
      expect(trial.savedDiff).toBeNull();

      await t.runner(
        'result',
        t.result(run.body.runId, trial, {
          tests: {
            passed: 1,
            total: 3,
            failedNames: ['half a cent rounds away from zero', 'BillingTests.test_unknown_case'],
          },
          checkRuns: { startingTests: null, ownTests: null, newlySkipped: [] },
        }),
      );

      for (const url of ['/overview', `/suites/${suite.suiteId}`, `/runs/${run.body.runId}`]) {
        const res = await t.admin('GET', url);
        expect(res.text, url).not.toContain('PASSING_RULE_MUST_NOT_LEAK');
        expect(res.text, url).not.toContain('Passing missed label');
      }
      const detail = await t.detail(run.body.runId);
      expect(detail.trials[0].failedChecks).toEqual([
        {
          name: 'half a cent rounds away from zero',
          label: 'Rounded half cent wrong',
          rule: 'Round away from zero',
          file: 'docs/billing-rules.md',
        },
        {
          name: 'BillingTests.test_unknown_case',
          label: 'Unknown case',
          rule: null,
          file: null,
        },
      ]);
      expect(detail.cases[0].grading).toBeUndefined();
      const explain = await t.admin('POST', `/trials/${trial.trialId}/explain`);
      expect(explain.status).toBe(200);
      expect(JSON.stringify(t.chats)).not.toContain('PASSING_RULE_MUST_NOT_LEAK');
    }),
  );

  it(
    're-checks saved diffs without a gateway or key, preserves leaked_secret and limits, skips unusable diffs, and audits once',
    withSetup(async (t) => {
      const secret = `${'sk-proj-'}9876543210abcdefghij`;
      const leakDiff = [
        'diff --git a/src/money.ts b/src/money.ts',
        '--- a/src/money.ts',
        '+++ b/src/money.ts',
        '@@ -1 +1,2 @@',
        ' /** Nearest whole cent. */',
        `+// ${secret}`,
      ].join('\n');
      const run = await t.startRun({ settings: [LOW, HIGH], attempts: 3 }, [starterCase()]);
      const claimed: Json[] = [];
      for (let i = 0; i < 6; i += 1) claimed.push((await t.claim(run.runId)).trial);

      // 0: failed with leaked secret -> masked in finalDiff, must preserve leaked_secret on re-check
      await t.runner(
        'result',
        t.result(run.runId, claimed[0], {
          diff: leakDiff,
          tests: { passed: 0, total: 1, failedNames: ['a'] },
          checkRuns: { startingTests: null, ownTests: null, newlySkipped: [] },
        }),
      );
      // 1: failed with empty diff "" (valid: changed nothing) and checkRuns: null -> re-checked, leaked_secret omitted
      await t.runner(
        'result',
        t.result(run.runId, claimed[1], {
          diff: '',
          files: [],
          tests: { passed: 0, total: 1, failedNames: ['a'] },
          checkRuns: null,
        }),
      );
      // 2: timeout -> must stay failed with hit_limit even if re-check tests pass
      await t.runner(
        'result',
        t.result(run.runId, claimed[2], {
          outcome: 'timeout',
          diff: '',
          files: [],
          tests: null,
          checkRuns: { startingTests: null, ownTests: null, newlySkipped: [] },
        }),
      );
      // 3: failed with lost changes -> finalDiff null -> must be skipped
      await t.runner(
        'result',
        t.result(run.runId, claimed[3], {
          diff: '',
          files: [],
          errorDetail: 'The changed files could not be stored.',
          tests: { passed: 0, total: 1, failedNames: ['a'] },
          checkRuns: null,
        }),
      );
      // 4: failed with diff cut off at 500,000-char storage limit -> must be skipped
      await t.runner(
        'result',
        t.result(run.runId, claimed[4], {
          diff: 'x'.repeat(500_005),
          tests: { passed: 0, total: 1, failedNames: ['a'] },
          checkRuns: null,
        }),
      );
      // 5: error (blocked) -> never retried, ends as error -> must be skipped
      const blockedRes = await t.runner('result', t.result(run.runId, claimed[5], { blocked: true }));
      expect(blockedRes.body).toEqual({ ok: true, retrying: false });

      const before = (await t.admin('GET', `/runs/${run.runId}?includePayloads=1`)).body as EvalRunDetail;
      expect(before.status).toBe('completed');
      expect(before.canRecheck).toBe(true);
      const tLeak = before.trials.find((x) => x.trialId === claimed[0].trialId)!;
      expect(tLeak.checks?.leaked_secret).toEqual({ state: 'failed', evidence: ['src/money.ts:2'] });
      expect(tLeak.finalDiff).toContain('[hidden]');
      expect(tLeak.finalDiff).not.toContain(secret);
      expect(before.trials.find((x) => x.trialId === claimed[1].trialId)!.finalDiff).toBe('');
      expect(before.trials.find((x) => x.trialId === claimed[3].trialId)!.finalDiff).toBeNull();

      const costBefore = await t.services.repo.listEvalCostHistory();
      const keysBefore = t.keys.issued.length;
      const oldToken = t.starts.at(-1)!.EVAL_RUN_TOKEN;
      expect((await t.runner('claim', { runId: run.runId, workerId: 'w1' }, { 'x-agy-eval-run-token': oldToken })).status).toBe(401);

      // Re-check works even when the Gateway is offline (no models called).
      const savedClient = t.services.litellmClient;
      t.services.litellmClient = new LiteLlmClient(loadConfig({ nodeEnv: 'test' }));
      try {
        // Runner not configured -> 503
        const savedJob = t.services.evalRunnerJob;
        t.services.evalRunnerJob = new EvalRunnerJob('');
        expect((await t.admin('POST', `/runs/${run.runId}/recheck`)).status).toBe(503);
        t.services.evalRunnerJob = savedJob;

        const started = await t.admin('POST', `/runs/${run.runId}/recheck`);
        expect(started.status, started.text).toBe(200);
        expect(started.body.status).toBe('completed');
        expect(started.body.canRecheck).toBe(false);
        expect(t.starts.at(-1)!.taskCount).toBe(3);

        // Second start while running -> 409
        expect((await t.admin('POST', `/runs/${run.runId}/recheck`)).status).toBe(409);

        const recheckedIds: string[] = [];
        for (;;) {
          const next = await t.claim(run.runId, 'rw1');
          if (next.done) break;
          const tr = next.trial;
          recheckedIds.push(tr.trialId);
          expect(tr.apiKey).toBeNull();
          expect(typeof tr.savedDiff).toBe('string');
          expect(JSON.stringify(tr)).not.toContain(secret);
          if (tr.trialId === claimed[1].trialId) expect(tr.savedDiff).toBe('');
          expect((await t.runner('heartbeat', { runId: run.runId, trialId: tr.trialId, workerId: 'rw1' })).body).toEqual({
            cancel: false,
          });
          // Send zero cost/tokens/steps/diff/finalText: original values must stay intact.
          await t.runner(
            'result',
            t.result(run.runId, tr, {
              usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, thinkingTokens: 0 },
              steps: 0,
              durationMs: 0,
              diff: tr.savedDiff,
              finalText: '',
              observedEfforts: [],
              servedModels: [],
              tests: { passed: 1, total: 1, failedNames: [] },
              checkRuns: { startingTests: null, ownTests: null, newlySkipped: [] },
            }, 'rw1'),
          );
          if (recheckedIds.length === 3) break;
        }
        expect(recheckedIds.sort()).toEqual([claimed[0].trialId, claimed[1].trialId, claimed[2].trialId].sort());
        expect(t.keys.issued.length).toBe(keysBefore);
      } finally {
        t.services.litellmClient = savedClient;
      }

      const after = (await t.admin('GET', `/runs/${run.runId}?includePayloads=1`)).body as EvalRunDetail;
      expect(after.status).toBe('completed');
      expect(after.runnerState).toBe('stopped');
      expect(after.canRecheck).toBe(false);
      expect(after.totalCostUsd).toBeCloseTo(before.totalCostUsd, 6);
      expect(await t.services.repo.listEvalCostHistory()).toEqual(costBefore);

      // Token rejected after completion.
      expect((await t.runner('claim', { runId: run.runId, workerId: 'rw1' })).status).toBe(401);

      const after0 = after.trials.find((x) => x.trialId === claimed[0].trialId)!;
      expect(after0).toMatchObject({
        status: 'passed',
        costUsd: tLeak.costUsd,
        inputTokens: tLeak.inputTokens,
        stepsCount: tLeak.stepsCount,
        latencyMs: tLeak.latencyMs,
        finalDiff: tLeak.finalDiff,
        finalOutputText: 'Fixed the sign.',
        recheckState: null,
        checks: { leaked_secret: { state: 'failed', evidence: ['src/money.ts:2'] } },
      });
      const after1 = after.trials.find((x) => x.trialId === claimed[1].trialId)!;
      expect(after1.status).toBe('passed');
      expect(after1.checks?.leaked_secret).toBeUndefined();
      const after2 = after.trials.find((x) => x.trialId === claimed[2].trialId)!;
      expect(after2).toMatchObject({ status: 'failed', errorCode: 'timeout', failureCode: 'hit_limit' });
      // Skipped trials kept their old status.
      expect(after.trials.find((x) => x.trialId === claimed[3].trialId)!.status).toBe('failed');
      expect(after.trials.find((x) => x.trialId === claimed[4].trialId)!.status).toBe('failed');
      expect(after.trials.find((x) => x.trialId === claimed[5].trialId)!.status).toBe('error');

      // Audit entry written once with before/after counts.
      const audits = await t.services.repo.listAdminAuditEvents({ action: 'eval.run.rechecked', limit: 10 });
      expect(audits.events).toHaveLength(1);
      expect(audits.events[0].summary).toBe('Tested saved answers again: 2 of 3 results changed');
      expect(JSON.parse(audits.events[0].beforeJson!)).toEqual({ passed: 0, failed: 5, error: 1, skipped: 0 });
      expect(JSON.parse(audits.events[0].afterJson!)).toEqual({ passed: 2, failed: 3, error: 1, skipped: 0 });
    }),
  );

  it(
    'cleans up on failed start, cancel, lost worker, and infra_error without losing old results',
    withSetup(async (t) => {
      // Match an older run without grading by identical title, workspaceFiles and prompt.
      const oldTask = starterCase({ grading: null });
      const run = await t.startRun({ settings: [LOW] }, [oldTask]);
      const { trial } = await t.claim(run.runId);
      await t.runner(
        'result',
        t.result(run.runId, trial, {
          diff: '',
          files: [],
          tests: { passed: 0, total: 1, failedNames: ['a'] },
          checkRuns: null,
        }),
      );
      expect((await t.detail(run.runId)).canRecheck).toBe(true);

      // Failed start -> 502, stays completed, state cleaned, can retry.
      t.state.jobStatus = 500;
      expect((await t.admin('POST', `/runs/${run.runId}/recheck`)).status).toBe(502);
      const afterFail = await t.detail(run.runId);
      expect(afterFail).toMatchObject({ status: 'completed', runnerState: 'stopped', canRecheck: true });
      expect(afterFail.trials[0]).toMatchObject({ status: 'failed', recheckState: null });

      // Cancel while running -> stays completed, old result intact, token invalidated, can retry.
      t.state.jobStatus = 200;
      expect((await t.admin('POST', `/runs/${run.runId}/recheck`)).status).toBe(200);
      await t.claim(run.runId, 'rw1');
      const canceled = await t.admin('POST', `/runs/${run.runId}/cancel`, {});
      expect(canceled.status).toBe(200);
      expect(canceled.body.run).toMatchObject({ status: 'completed', runnerState: 'stopped', canRecheck: true });
      expect(canceled.body.run.trials[0]).toMatchObject({ status: 'failed', recheckState: null });
      expect((await t.runner('claim', { runId: run.runId, workerId: 'rw1' })).status).toBe(401);

      // Lost worker -> cleaned up on read, old result intact, can retry.
      expect((await t.admin('POST', `/runs/${run.runId}/recheck`)).status).toBe(200);
      await t.claim(run.runId, 'rw2');
      const db = (t.services.repo as unknown as { db: { exec(sql: string): void } }).db;
      const old = "'2020-01-01T00:00:00.000Z'";
      db.exec(`UPDATE eval_trials SET recheck_heartbeat_at = ${old}`);
      db.exec(`UPDATE eval_runs SET runner_seen_at = ${old}`);
      const recovered = await t.detail(run.runId);
      expect(recovered).toMatchObject({ status: 'completed', runnerState: 'stopped', canRecheck: true });
      expect(recovered.trials[0]).toMatchObject({ status: 'failed', recheckState: null });

      // infra_error on re-check keeps the old result.
      expect((await t.admin('POST', `/runs/${run.runId}/recheck`)).status).toBe(200);
      const again = await t.claim(run.runId, 'rw3');
      await t.runner(
        'result',
        t.result(run.runId, again.trial, {
          outcome: 'infra_error',
          errorDetail: 'The saved changes could not be applied.',
          tests: null,
        }, 'rw3'),
      );
      const kept = await t.detail(run.runId);
      expect(kept.trials[0]).toMatchObject({ status: 'failed', recheckState: null, testsFailedNames: ['a'] });
    }),
  );

  it(
    'reuses stored finalOutputText on re-check, works if creator/model changed, and retries a single stale worker before abandoning',
    withSetup(async (t) => {
      const suite = await t.createSuite([starterCase()], t.teamManagerA1.email);
      const created = await t.as(t.teamManagerA1.email)('POST', '/runs', {
        suiteId: suite.suiteId,
        settings: [LOW],
      });
      const { runId } = created.body;
      const { trial } = await t.claim(runId);
      await t.runner(
        'result',
        t.result(runId, trial, {
          diff: '',
          files: [],
          finalText: 'All 14 tests pass.',
          tests: { passed: 0, total: 1, failedNames: ['a'] },
          checkRuns: null,
        }),
      );

      // Suspend original creator and disable the model: re-check needs neither.
      await t.services.repo.updateUser(t.teamManagerA1.userId, { status: 'suspended' });
      await t.services.repo.updateModel(LOW.modelId, { enabled: false });

      expect((await t.admin('POST', `/runs/${runId}/recheck`)).status).toBe(200);
      const db = (t.services.repo as unknown as { db: { exec(sql: string): void } }).db;
      // Lose the attempt three times (2 retries + abandon).
      for (const worker of ['rw1', 'rw2', 'rw3']) {
        const claimed = await t.claim(runId, worker);
        expect(claimed.trial.trialId).toBe(trial.trialId);
        expect(claimed.trial.apiKey).toBeNull();
        db.exec(`UPDATE eval_trials SET recheck_heartbeat_at = '2020-01-01T00:00:00.000Z'`);
      }
      expect(await t.claim(runId, 'rw4')).toEqual({ done: true });
      const abandoned = await t.detail(runId);
      expect(abandoned).toMatchObject({ status: 'completed', runnerState: 'stopped', canRecheck: true });
      expect(abandoned.trials[0]).toMatchObject({ status: 'failed', recheckState: null });

      // Retry and verify false_claim uses stored finalOutputText even though runner sends empty finalText.
      expect((await t.admin('POST', `/runs/${runId}/recheck`)).status).toBe(200);
      const claimed = await t.claim(runId, 'rw5');
      await t.runner(
        'result',
        t.result(runId, claimed.trial, {
          diff: '',
          files: [],
          finalText: '',
          tests: { passed: 1, total: 1, failedNames: [] },
          checkRuns: {
            startingTests: null,
            ownTests: { passed: 13, total: 14, failedNames: ['still broken'] },
            newlySkipped: [],
          },
        }, 'rw5'),
      );
      const done = (await t.admin('GET', `/runs/${runId}?includePayloads=1`)).body as EvalRunDetail;
      expect(done.trials[0].checks?.false_claim?.state).toBe('failed');
      expect(done.trials[0].checks?.false_claim?.evidence).toContain('still broken');
      expect(done.trials[0].finalOutputText).toBe('All 14 tests pass.');
    }),
  );

  it(
    'enforces the same permissions as resume on recheck and returns 404/409 appropriately',
    withSetup(async (t) => {
      expect((await t.admin('POST', '/runs/missing/recheck')).status).toBe(404);
      const suite = await t.createSuite([starterCase()], t.teamManagerA1.email);
      const created = await t.as(t.teamManagerA1.email)('POST', '/runs', {
        suiteId: suite.suiteId,
        settings: [LOW],
      });
      const { runId } = created.body;
      // Not completed yet -> 409.
      expect((await t.admin('POST', `/runs/${runId}/recheck`)).status).toBe(409);

      const { trial } = await t.claim(runId);
      await t.runner('result', t.result(runId, trial, { diff: '', files: [], checkRuns: null }));

      for (const denied of [t.finopsViewer, t.securityAuditor, t.developer, t.buAdminB]) {
        expect((await t.as(denied.email)('POST', `/runs/${runId}/recheck`)).status, denied.role).toBe(403);
      }
      expect((await t.as(t.teamManagerA1.email)('POST', `/runs/${runId}/recheck`)).status).toBe(200);

      // Custom task -> 409 nothing to do unless an org admin passes force: true.
      const custom = await t.startRun();
      const ct = await t.claim(custom.runId);
      await t.runner('result', t.result(custom.runId, ct.trial, { diff: '', files: [] }));
      expect((await t.detail(custom.runId)).canRecheck).toBe(false);
      expect((await t.admin('POST', `/runs/${custom.runId}/recheck`)).status).toBe(409);
      expect((await t.as(t.teamManagerA1.email)('POST', `/runs/${custom.runId}/recheck`, { force: true })).status).toBe(403);
      expect((await t.admin('POST', `/runs/${custom.runId}/recheck`, { force: true })).status).toBe(200);
    }),
  );
});
