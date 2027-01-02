import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MODEL_PRICING_MAP,
  EVAL_HARD_MAX_BUDGET_USD,
  EVAL_MAX_WORKSPACE_FILE_CHARS,
  EvalOverviewResponseSchema,
  EvalRunDetailSchema,
  computeExpectedAttemptCostUsd,
  computePerAttemptBudgetUsd,
  type EvalCase,
  type EvalRunnerResultInput,
  type EvalSetting,
} from '@agy/shared';
import { loadConfig } from '../config.js';
import { EVAL_SPEND_LIMIT_REASON } from '../db/repository.js';
import { resolveBrokerRelaySecret } from '../routes/internalTelemetry.js';
import {
  buildCatalogLookup,
  buildEvalRunDetail,
  checkEvalBudgetPreflight,
  computeRunExpectedAttemptCostUsd,
  computeTrialAttemptBudget,
  estimateEvalRunCost,
} from '../services/evalRunner.js';
import { EvalRunnerJob } from '../services/evalRunnerJob.js';
import { normalizePlainTestCode, scoreAttempt } from '../services/evalScoring.js';
import { LiteLlmClient, type FetchImpl } from '../services/litellmClient.js';
import { createEvalTestOrg, iapHeaders, jsonResponse } from './fixtures/evalOrg.js';

const savedAllowUnsafeEvalVm = { value: undefined as string | undefined };

beforeEach(() => {
  savedAllowUnsafeEvalVm.value = process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM;
  process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM = 'true';
});

afterEach(() => {
  if (savedAllowUnsafeEvalVm.value === undefined) {
    delete process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM;
  } else {
    process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM = savedAllowUnsafeEvalVm.value;
  }
});

const JOB = 'projects/acme/locations/us-central1/jobs/eval-runner';
const LOW: EvalSetting = { modelId: 'gemini-4-hydrogen', effort: 'low' };
const HIGH: EvalSetting = { modelId: 'gemini-4-hydrogen', effort: 'high' };

type Json = Record<string, any>;

const sampleTask = (title = 'Add two numbers') => ({
  title,
  category: 'bug_fix',
  language: 'javascript',
  promptText: 'Fix add in src/add.js.',
  workspaceFiles: [{ path: 'src/add.js', content: 'export const add = (a, b) => a - b;\n' }],
  hiddenTests: [{ path: 'test/add.test.js', content: '// hidden marker\n' }],
  testRunner: 'node' as const,
});

async function setup() {
  const starts: Json[] = [];
  const state = { jobStatus: 200 };
  const gateway: FetchImpl = async (input) => {
    const url = String(input);
    if (url.endsWith('/key/generate')) {
      return jsonResponse({
        key: `sk-eval-${crypto.randomBytes(6).toString('hex')}`,
        token: `hash-${crypto.randomBytes(6).toString('hex')}`,
      });
    }
    if (url.endsWith('/key/delete')) {
      return jsonResponse({ deleted_keys: [] });
    }
    return jsonResponse({}, 404);
  };
  const job = new EvalRunnerJob(JOB, {
    tokenFetcher: async () => 'access-token',
    fetchImpl: async (input, init) => {
      const body = JSON.parse(String(init?.body)) as Json;
      const env = Object.fromEntries(
        body.overrides.containerOverrides[0].env.map((e: Json) => [e.name, e.value]),
      );
      starts.push({ url: String(input), taskCount: body.overrides.taskCount, ...env });
      return state.jobStatus === 200
        ? jsonResponse({ metadata: { name: `${JOB}/executions/e-${starts.length}` } })
        : jsonResponse({ error: { message: 'runner unavailable' } }, state.jobStatus);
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

  // Seed an expensive frontier model so per-attempt scaling and low-budget guards can be tested.
  const astraPricing = DEFAULT_MODEL_PRICING_MAP['gpt-6.3-astra'];
  if (!(await services.repo.getModel('gpt-6.3-astra'))) {
    await services.repo.createModel({
      modelId: 'gpt-6.3-astra',
      displayName: 'GPT-6.3 Astra',
      provider: 'openai',
      tier: 'frontier',
      enabled: true,
      lifecycleStatus: 'active',
      egressBoundary: 'in_perimeter_gcp',
      inputUsdPer1m: astraPricing?.inputUsdPer1m ?? 8,
      outputUsdPer1m: astraPricing?.outputUsdPer1m ?? 40,
      cachedInputUsdPer1m: astraPricing?.cachedInputUsdPer1m ?? 0.8,
      thinkingOutputUsdPer1m: astraPricing?.thinkingOutputUsdPer1m ?? 40,
    });
  } else {
    await services.repo.updateModel('gpt-6.3-astra', {
      enabled: true,
      lifecycleStatus: 'active',
      egressBoundary: 'in_perimeter_gcp',
    });
  }

  const req = async (
    email: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    payload?: Json,
  ) => {
    const res = await app.inject({
      method,
      url: `/api/v1/evals${url}`,
      headers: iapHeaders(email),
      ...(payload !== undefined ? { payload } : {}),
    });
    const contentType = String(res.headers['content-type'] ?? '');
    const body = contentType.includes('application/json') ? (res.json() as Json) : null;
    return { status: res.statusCode, headers: res.headers, body, text: res.body };
  };

  const runner = async (route: 'claim' | 'heartbeat' | 'result', body: Json, token?: string) => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/evals/runner/${route}`,
      headers: {
        'x-agy-relay-secret': relaySecret,
        'x-agy-eval-run-token': token ?? starts.at(-1)?.EVAL_RUN_TOKEN ?? '',
      },
      payload: body,
    });
    return { status: res.statusCode, body: res.json() as Json };
  };

  return { ...ctx, app, services, starts, state, req, runner };
}

function makeInlineCase(overrides: Partial<EvalCase> = {}): EvalCase {
  return {
    caseId: 'case-plain-1',
    suiteId: 'suite-plain-1',
    title: 'Uppercase solve',
    category: 'bug_fix',
    language: 'typescript',
    executionMode: 'agent_workspace',
    promptText: 'Fix solve in src/index.ts to return uppercase.',
    workspaceFiles: [
      { path: 'package.json', content: '{"name":"my-task","version":"1.0.0"}\n' },
      {
        path: 'src/index.ts',
        content: 'export function solve(input: string): string {\n  return input;\n}\n',
      },
    ],
    testCode:
      'const mod = require("./src/index");\nif (mod.solve("hello") !== "HELLO") throw new Error("Expected uppercase output");\n',
    allowedPackages: [],
    expectedTools: [],
    baseline: null,
    sortOrder: 0,
    jobType: 'bug_fix',
    hiddenTests: [],
    testRunner: null,
    grading: null,
    ...overrides,
  };
}

function makeRunnerResult(overrides: Partial<EvalRunnerResultInput> = {}): EvalRunnerResultInput {
  return {
    runId: 'er-1',
    trialId: 'et-1',
    workerId: 'w1',
    outcome: 'finished',
    exitCode: 0,
    usage: { inputTokens: 1000, cachedTokens: 0, outputTokens: 200, thinkingTokens: 0 },
    longContextUsage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, thinkingTokens: 0 },
    uncountedUsage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, thinkingTokens: 0 },
    uncountedLongContextUsage: {
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
    },
    steps: 2,
    toolCalls: 1,
    durationMs: 1200,
    observedEfforts: ['low'],
    servedModels: ['gemini-4-hydrogen'],
    downgraded: false,
    blocked: false,
    files: [
      {
        path: 'src/index.ts',
        content: 'export function solve(input: string): string {\n  return input.toUpperCase();\n}\n',
      },
    ],
    diff: '--- a/src/index.ts\n+++ b/src/index.ts\n',
    finalText: 'Updated solve.',
    tests: null,
    checkRuns: null,
    errorDetail: null,
    ...overrides,
  };
}

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells;
}

describe('Release 4 API & eval scoring fixes', () => {
  it('#73: resumes a spend-limit-stopped run with a raised cap, enforces RBAC/bounds, and validates low launch budgets', async () => {
    const t = await setup();
    try {
      expect(EVAL_HARD_MAX_BUDGET_USD).toBe(25);
      const ops = await t.services.repo.getOpsSettings();
      expect(ops.evalHardMaxBudgetUsd ?? EVAL_HARD_MAX_BUDGET_USD).toBe(25);

      const suiteRes = await t.req(t.teamManagerA1.email, 'POST', '/suites', {
        name: 'Resume suite',
        sourceMode: 'scratch',
        cases: [sampleTask('T1'), sampleTask('T2'), sampleTask('T3'), sampleTask('T4'), sampleTask('T5')],
      });
      expect(suiteRes.status, suiteRes.text).toBe(201);
      const suiteId = suiteRes.body!.suiteId as string;

      const created = await t.services.repo.createEvalRun({
        suiteId,
        settings: [LOW],
        attempts: 1,
        maxBudgetUsd: 5,
        maxCostPerAttemptUsd: 1,
        createdBy: t.teamManagerA1.email,
        buId: t.buA.buId,
      });
      const trials = await t.services.repo.listEvalTrials(created.runId);
      await t.services.repo.updateEvalTrial(trials[0].trialId, { status: 'passed', costUsd: 1.2 });
      await t.services.repo.updateEvalTrial(trials[1].trialId, { status: 'failed', costUsd: 1.1 });
      await t.services.repo.updateEvalTrial(trials[2].trialId, {
        status: 'skipped',
        failureReason: EVAL_SPEND_LIMIT_REASON,
      });
      await t.services.repo.updateEvalTrial(trials[3].trialId, {
        status: 'skipped',
        wasDowngraded: true,
        failureReason: 'Downgraded',
      });
      await t.services.repo.updateEvalTrial(trials[4].trialId, {
        status: 'skipped',
        modelArmorVerdict: 'BLOCKED',
        blockCategory: 'prompt_injection',
      });
      await t.services.repo.recomputeEvalRunProgress(created.runId);
      await t.services.repo.updateEvalRun(created.runId, {
        status: 'completed',
        statusReason: EVAL_SPEND_LIMIT_REASON,
        finishedAt: new Date().toISOString(),
        runnerState: 'stopped',
      });

      // Missing higher cap on spend-limit-stopped run -> 409 BUDGET_INCREASE_REQUIRED
      const noCap = await t.req(t.teamManagerA1.email, 'POST', `/runs/${created.runId}/resume`, {});
      expect(noCap.status).toBe(409);
      expect(noCap.body?.code).toBe('BUDGET_INCREASE_REQUIRED');

      // Equal or lower cap -> 400 BUDGET_NOT_INCREASED
      const sameCap = await t.req(t.teamManagerA1.email, 'POST', `/runs/${created.runId}/resume`, {
        maxBudgetUsd: 5,
      });
      expect(sameCap.status).toBe(400);
      expect(sameCap.body?.code).toBe('BUDGET_NOT_INCREASED');

      // Above default hard cap (25) -> 400 BUDGET_LIMIT_EXCEEDED
      const overCap = await t.req(t.teamManagerA1.email, 'POST', `/runs/${created.runId}/resume`, {
        maxBudgetUsd: 26,
      });
      expect(overCap.status).toBe(400);
      expect(overCap.body?.code).toBe('BUDGET_LIMIT_EXCEEDED');

      // RBAC & BU isolation
      expect(
        (
          await t.req(t.finopsViewer.email, 'POST', `/runs/${created.runId}/resume`, {
            maxBudgetUsd: 12,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await t.req(t.buAdminB.email, 'POST', `/runs/${created.runId}/resume`, {
            maxBudgetUsd: 12,
          })
        ).status,
      ).toBe(403);

      // Valid resume raises cap, requeues only spend-limit-skipped trial, dispatches job, audits
      const resumed = await t.req(t.teamManagerA1.email, 'POST', `/runs/${created.runId}/resume`, {
        maxBudgetUsd: 12,
      });
      expect(resumed.status, resumed.text).toBe(200);
      expect(resumed.body).toMatchObject({
        status: 'queued',
        runnerState: 'starting',
        maxBudgetUsd: 12,
        statusReason: null,
        finishedAt: null,
      });
      expect(t.starts).toHaveLength(1);
      expect(t.starts[0].EVAL_RUN_ID).toBe(created.runId);
      expect(t.starts[0].taskCount).toBe(1);

      const afterTrials = new Map(
        (await t.services.repo.listEvalTrials(created.runId)).map((tr) => [tr.trialId, tr.status]),
      );
      expect(afterTrials.get(trials[0].trialId)).toBe('passed');
      expect(afterTrials.get(trials[1].trialId)).toBe('failed');
      expect(afterTrials.get(trials[2].trialId)).toBe('pending');
      expect(afterTrials.get(trials[3].trialId)).toBe('skipped');
      expect(afterTrials.get(trials[4].trialId)).toBe('skipped');

      const { events: audits } = await t.services.repo.listAdminAuditEvents({
        action: 'eval.run.resumed',
        limit: 10,
      });
      expect(audits.some((a) => a.targetId === created.runId && a.summary.includes('$12.00'))).toBe(
        true,
      );

      // POST /runs rejects spend limit clearly below estimated cost unless allowPartial: true
      const bigSuite = await t.req(t.orgAdmin.email, 'POST', '/suites', {
        name: 'Expensive 12-task suite',
        sourceMode: 'scratch',
        cases: Array.from({ length: 12 }, (_, i) => sampleTask(`Task ${i + 1}`)),
      });
      expect(bigSuite.status).toBe(201);
      const astraSetting: EvalSetting = { modelId: 'gpt-6.3-astra', effort: 'medium' };
      const tooLow = await t.req(t.orgAdmin.email, 'POST', '/runs', {
        suiteId: bigSuite.body!.suiteId,
        settings: [astraSetting],
        maxBudgetUsd: 5,
      });
      expect(tooLow.status).toBe(400);
      expect(tooLow.body?.code).toBe('BUDGET_BELOW_ESTIMATE');
      // 12 tiny bug_fix tasks classify as easy (0.65 weight): ~$15.13 on gpt-6.3-astra medium.
      expect(tooLow.body?.estimatedCostUsd).toBeGreaterThan(14);
      expect(tooLow.body?.error).not.toContain('allowPartial');
      expect(tooLow.body?.error).toContain('Run what fits');

      const partialOk = await t.req(t.orgAdmin.email, 'POST', '/runs', {
        suiteId: bigSuite.body!.suiteId,
        settings: [astraSetting],
        maxBudgetUsd: 5,
        allowPartial: true,
      });
      expect(partialOk.status, partialOk.text).toBe(201);
      expect(partialOk.body?.budgetWarning).toMatch(/below the estimated/i);
      // Repository clamps maxCostPerAttemptUsd to the run's maxBudgetUsd when lower than the scaled cap.
      expect(partialOk.body?.maxCostPerAttemptUsd).toBe(5);

      const fullCapOk = await t.req(t.orgAdmin.email, 'POST', '/runs', {
        suiteId: bigSuite.body!.suiteId,
        settings: [astraSetting],
        maxBudgetUsd: 10,
        allowPartial: true,
      });
      expect(fullCapOk.status, fullCapOk.text).toBe(201);
      expect(fullCapOk.body?.maxCostPerAttemptUsd).toBe(
        computePerAttemptBudgetUsd(DEFAULT_MODEL_PRICING_MAP['gpt-6.3-astra'], 'medium'),
      );
    } finally {
      await t.app.close();
    }
  });

  it('#74: soft-archives suites without deleting runs/trials, supports includeArchived and restore, and writes audit logs', async () => {
    const t = await setup();
    try {
      const suiteRes = await t.req(t.teamManagerA1.email, 'POST', '/suites', {
        name: 'Keep My Runs',
        sourceMode: 'scratch',
        cases: [sampleTask('T1'), sampleTask('T2')],
      });
      expect(suiteRes.status).toBe(201);
      const suiteId = suiteRes.body!.suiteId as string;

      const runRes = await t.req(t.teamManagerA1.email, 'POST', '/runs', {
        suiteId,
        settings: [LOW],
      });
      expect(runRes.status, runRes.text).toBe(201);
      const runId = runRes.body!.runId as string;
      const runToken = t.starts.at(-1)!.EVAL_RUN_TOKEN as string;

      const claimed = await t.runner('claim', { runId, workerId: 'w1' }, runToken);
      expect(claimed.status).toBe(200);
      const trialId = claimed.body.trial.trialId as string;

      // DELETE soft-archives instead of hard-deleting
      const del = await t.req(t.teamManagerA1.email, 'DELETE', `/suites/${suiteId}`);
      expect(del.status).toBe(200);
      expect(del.body).toMatchObject({ archived: true, deleted: false, suiteId });
      expect(del.body?.archivedAt).toBeTruthy();

      // Idempotent second DELETE
      const delAgain = await t.req(t.teamManagerA1.email, 'DELETE', `/suites/${suiteId}`);
      expect(delAgain.status).toBe(200);
      expect(delAgain.body).toMatchObject({ archived: false, deleted: false, suiteId });

      // Hidden from default list and overview, visible with ?includeArchived=1
      const defaultList = await t.req(t.orgAdmin.email, 'GET', '/suites');
      expect((defaultList.body!.suites as Json[]).map((s) => s.suiteId)).not.toContain(suiteId);

      const overview = await t.req(t.orgAdmin.email, 'GET', '/overview');
      const parsedOverview = EvalOverviewResponseSchema.parse(overview.body);
      expect(parsedOverview.suites.map((s) => s.suiteId)).not.toContain(suiteId);

      const withArchived = await t.req(t.orgAdmin.email, 'GET', '/suites?includeArchived=1');
      expect(
        (withArchived.body!.suites as Json[]).find((s) => s.suiteId === suiteId)?.archivedAt,
      ).toBeTruthy();

      // Existing run, trials, and in-flight heartbeat remain intact
      expect((await t.req(t.orgAdmin.email, 'GET', `/runs/${runId}`)).status).toBe(200);
      expect(
        (
          await t.runner(
            'heartbeat',
            { runId, trialId, workerId: 'w1' },
            runToken,
          )
        ).body,
      ).toEqual({ cancel: false });

      // Restore RBAC: bu_admin cannot restore team_manager's suite; finops_viewer gets 403
      expect((await t.req(t.buAdminA.email, 'POST', `/suites/${suiteId}/restore`)).status).toBe(
        403,
      );
      expect((await t.req(t.finopsViewer.email, 'POST', `/suites/${suiteId}/restore`)).status).toBe(
        403,
      );

      // Owner restores suite
      const restored = await t.req(t.teamManagerA1.email, 'POST', `/suites/${suiteId}/restore`);
      expect(restored.status, restored.text).toBe(200);
      expect(restored.body).toMatchObject({
        restored: true,
        suiteId,
        suite: { archivedAt: null },
      });

      const activeAfter = await t.req(t.orgAdmin.email, 'GET', '/suites');
      expect((activeAfter.body!.suites as Json[]).map((s) => s.suiteId)).toContain(suiteId);

      const { events: archivedAudits } = await t.services.repo.listAdminAuditEvents({
        action: 'eval.suite.archived',
        limit: 10,
      });
      const { events: restoredAudits } = await t.services.repo.listAdminAuditEvents({
        action: 'eval.suite.restored',
        limit: 10,
      });
      expect(archivedAudits.filter((a) => a.targetId === suiteId)).toHaveLength(1);
      expect(restoredAudits.filter((a) => a.targetId === suiteId)).toHaveLength(1);
    } finally {
      await t.app.close();
    }
  });

  it('#75: scores plain JS/TS/Python assertion scripts and validates bounded starterFiles/testFiles uploads', async () => {
    // 1. Plain CJS script (exact TasksCard.tsx example) passes on right answer, fails on wrong answer
    const evalCase = makeInlineCase();
    const passed = await scoreAttempt(LOW, evalCase, makeRunnerResult());
    expect(passed).toMatchObject({ status: 'passed', testsPassed: 1, testsTotal: 1 });

    const failed = await scoreAttempt(
      LOW,
      evalCase,
      makeRunnerResult({
        files: [
          {
            path: 'src/index.ts',
            content: 'export function solve(input: string): string {\n  return input;\n}\n',
          },
        ],
      }),
    );
    expect(failed).toMatchObject({ status: 'failed', testsPassed: 0, testsTotal: 1 });

    // 2. Plain ESM import + assert script
    const esmCase = makeInlineCase({
      testCode:
        'import assert from "node:assert/strict";\nimport { solve } from "./src/index";\nassert.strictEqual(solve("abc"), "ABC");\n',
    });
    expect(await scoreAttempt(LOW, esmCase, makeRunnerResult())).toMatchObject({
      status: 'passed',
      testsPassed: 1,
      testsTotal: 1,
    });

      // 2b. Plain async (top-level await) assertion script
      const asyncCase = makeInlineCase({
        testCode:
          'const { solve } = require("./src/index");\nconst out = await Promise.resolve(solve("hi"));\nif (out !== "HI") throw new Error("Expected HI");\n',
      });
      expect(await scoreAttempt(LOW, asyncCase, makeRunnerResult())).toMatchObject({
        status: 'passed',
        testsPassed: 1,
        testsTotal: 1,
      });

      // 3. Comment-only testCode never passes
    const commentCase = makeInlineCase({ testCode: '// TODO: add assertions\n' });
    expect((await scoreAttempt(LOW, commentCase, makeRunnerResult())).status).toBe('failed');

    // 4. Existing test(...) blocks stay unwrapped and report exact count
    const wrappedCase = makeInlineCase({
      testCode:
        'const { solve } = require("./src/index");\ntest("a", () => assert.equal(solve("a"), "A"));\ntest("b", () => assert.equal(solve("b"), "B"));\n',
    });
    expect(await scoreAttempt(LOW, wrappedCase, makeRunnerResult())).toMatchObject({
      status: 'passed',
      testsPassed: 2,
      testsTotal: 2,
    });

    // 5. normalizePlainTestCode for node_test & python
    const nodeCjs = normalizePlainTestCode('const assert = require("node:assert");\nassert.equal(1, 1);', {
      filePath: 'tests/math.test.js',
      target: 'node_test',
    });
    expect(nodeCjs).toContain("require('node:test')");
    expect(nodeCjs).toContain("test('Plain assertion check'");

    const nodeEsm = normalizePlainTestCode(
      'import assert from "node:assert/strict";\nimport { add } from "../src/add.js";\nassert.equal(add(1, 2), 3);',
      { filePath: 'tests/math.test.mjs', target: 'node_test' },
    );
    expect(nodeEsm).toMatch(/^import \{ test \} from 'node:test';/);
    expect(nodeEsm).toContain('import { add } from "../src/add.js";');
    expect(nodeEsm).toContain("test('Plain assertion check'");

    const pyPlain = normalizePlainTestCode(
      'from __future__ import annotations\nfrom app import add\nassert add(1, 2) == 3\n',
      { filePath: 'tests/test_app.py', target: 'python' },
    );
    expect(pyPlain).toContain('import unittest');
    expect(pyPlain).toContain('class PlainAssertionTest(unittest.TestCase):');
    expect(pyPlain).toContain('exec(compile(_AGY_TEST_SRC, _AGY_TEST_FILE');

    const pyStructured = 'import unittest\nclass T(unittest.TestCase):\n    def test_ok(self): pass\n';
    expect(normalizePlainTestCode(pyStructured, { target: 'python' })).toBe(pyStructured.trim());

    // 6. Route-level validate-task + POST/PATCH suites with starterFiles & testFiles + bounds
    const t = await setup();
    try {
      const validatePlain = await t.req(t.orgAdmin.email, 'POST', '/validate-task', {
        title: 'Plain JS check',
        language: 'typescript',
        starterFiles: evalCase.workspaceFiles,
        testCode: evalCase.testCode,
      });
      expect(validatePlain.status, validatePlain.text).toBe(200);
      expect(validatePlain.body).toMatchObject({
        valid: true,
        baselineTestsPassed: 0,
        baselineTestsTotal: 1,
        baselineFailsAsExpected: true,
        errors: [],
      });

      const validatePy = await t.req(t.orgAdmin.email, 'POST', '/validate-task', {
        title: 'Plain Python check',
        language: 'python',
        starterFiles: [{ path: 'app.py', content: 'def add(a, b):\n    return a - b\n' }],
        testFiles: [{ path: 'test_app.py', content: 'from app import add\nassert add(1, 2) == 3\n' }],
      });
      expect(validatePy.status, validatePy.text).toBe(200);
      expect(validatePy.body?.valid).toBe(true);

      const created = await t.req(t.orgAdmin.email, 'POST', '/suites', {
        name: 'Custom Uploaded Suite',
        sourceMode: 'scratch',
        cases: [
          {
            title: 'Python upload',
            language: 'python',
            promptText: 'Fix add.',
            starterFiles: [{ path: './src/calc.py', content: 'def add(a, b): return a - b\n' }],
            testFiles: [{ path: 'tests/test_calc.py', content: 'assert 1 + 1 == 2\n' }],
          },
        ],
      });
      expect(created.status, created.text).toBe(201);
      const suiteId = created.body!.suiteId as string;
      const storedSuite = await t.services.repo.getEvalSuite(suiteId, { includeHiddenTests: true });
      const storedCase = storedSuite!.cases![0]!;
      expect(storedCase.workspaceFiles[0]!.path).toBe('src/calc.py');
      expect(storedCase.testRunner).toBe('python');
      expect(storedCase.hiddenTests[0]!.content).toContain('PlainAssertionTest');

      // PATCH accepts starterFiles & testFiles too
      const patched = await t.req(t.orgAdmin.email, 'PATCH', `/suites/${suiteId}`, {
        cases: [
          {
            caseId: storedCase.caseId,
            title: 'Node upload',
            language: 'javascript',
            promptText: 'Fix add.',
            starterFiles: [{ path: 'src/add.js', content: 'module.exports = (a, b) => a - b;\n' }],
            testFiles: [
              {
                path: 'tests/add.test.js',
                content: 'const assert = require("node:assert");\nassert.equal(1, 1);\n',
              },
            ],
          },
        ],
      });
      expect(patched.status, patched.text).toBe(200);
      const patchedCase = (
        await t.services.repo.getEvalSuite(suiteId, { includeHiddenTests: true })
      )!.cases![0]!;
      expect(patchedCase.testRunner).toBe('node');
      expect(patchedCase.hiddenTests[0]!.content).toContain("require('node:test')");

      // Reject path traversal, absolute paths, >50 files, >256KB file, >2MB total, duplicate paths
      const badCases: Array<[string, Json]> = [
        ['traversal', { starterFiles: [{ path: '../secret.js', content: 'x' }] }],
        ['nested traversal', { testFiles: [{ path: 'src/../../etc/passwd', content: 'x' }] }],
        ['absolute posix', { starterFiles: [{ path: '/etc/passwd', content: 'x' }] }],
        ['absolute windows', { starterFiles: [{ path: 'C:\\win.ini', content: 'x' }] }],
        [
          'duplicate paths',
          {
            starterFiles: [
              { path: './a.js', content: '1' },
              { path: 'a.js', content: '2' },
            ],
          },
        ],
        [
          'too many files',
          {
            starterFiles: Array.from({ length: 51 }, (_, i) => ({
              path: `f${i}.js`,
              content: 'x',
            })),
          },
        ],
        [
          'oversized single file',
          { starterFiles: [{ path: 'big.js', content: 'a'.repeat(256 * 1024 + 1) }] },
        ],
        [
          'oversized total',
          {
            starterFiles: Array.from({ length: 9 }, (_, i) => ({
              path: `chunk${i}.txt`,
              content: 'b'.repeat(240 * 1024),
            })),
          },
        ],
      ];
      for (const [label, override] of badCases) {
        const res = await t.req(t.orgAdmin.email, 'POST', '/suites', {
          name: `Bad ${label}`,
          sourceMode: 'scratch',
          cases: [{ title: label, promptText: 'Fix.', ...override }],
        });
        expect(res.status, label).toBe(400);
        expect(res.body?.code, label).toBe('VALIDATION_ERROR');
      }
    } finally {
      await t.app.close();
    }
  });

  it('#77: blocks start and resume with 409 when enclosing team/BU/org budget is >=90% or would downgrade, and exposes /preflight + overview warnings', async () => {
    const t = await setup();
    try {
      const suiteRes = await t.req(t.teamManagerA1.email, 'POST', '/suites', {
        name: 'Preflight suite',
        sourceMode: 'scratch',
        cases: [sampleTask('T1'), sampleTask('T2')],
      });
      const suiteId = suiteRes.body!.suiteId as string;

      // Seed a spend-limit-stopped run for resume check
      const stoppedRun = await t.services.repo.createEvalRun({
        suiteId,
        settings: [LOW],
        attempts: 1,
        maxBudgetUsd: 4,
        createdBy: t.teamManagerA1.email,
        buId: t.buA.buId,
      });
      const stoppedTrials = await t.services.repo.listEvalTrials(stoppedRun.runId);
      await t.services.repo.updateEvalTrial(stoppedTrials[0].trialId, {
        status: 'passed',
        costUsd: 2,
      });
      await t.services.repo.updateEvalTrial(stoppedTrials[1].trialId, {
        status: 'skipped',
        failureReason: EVAL_SPEND_LIMIT_REASON,
      });
      await t.services.repo.recomputeEvalRunProgress(stoppedRun.runId);
      await t.services.repo.updateEvalRun(stoppedRun.runId, {
        status: 'completed',
        statusReason: EVAL_SPEND_LIMIT_REASON,
        finishedAt: new Date().toISOString(),
      });

      // Set teamA1 monthly limit to $100 and record $94 spend (94%)
      await t.services.repo.upsertBudgetPolicy('team', t.teamA1.teamId, {
        monthlyUsdLimit: 100,
        dailyUsdLimit: null,
        downgradePct: 90,
        hardStopPct: 100,
      });
      await t.services.repo.insertFinOpsEvent({
        eventId: crypto.randomUUID(),
        requestId: 'req-preflight-94',
        traceId: 'trace-preflight-94',
        conversationId: null,
        eventTs: new Date().toISOString(),
        orgId: t.org.orgId,
        buId: t.buA.buId,
        teamId: t.teamA1.teamId,
        userId: t.developer.userId,
        userEmail: t.developer.email,
        clientSurface: 'antigravity-ide',
        workflowType: 'interactive_ide',
        requestedModel: 'gemini-4-hydrogen',
        servedModel: 'gemini-4-hydrogen',
        provider: 'google',
        inputTokens: 1000,
        cachedInputTokens: 0,
        outputTokens: 500,
        thinkingTokens: 0,
        costMicroUsd: 94_000_000,
        estimatedUsd: 94,
        cacheSavingsUsd: 0,
        budgetAction: 'ALLOW',
        triggeredScope: null,
        wasDowngraded: false,
        httpStatus: 200,
        latencyMs: 100,
      });

      const preflight = await t.req(t.teamManagerA1.email, 'GET', '/preflight');
      expect(preflight.status).toBe(200);
      expect(preflight.body?.ok).toBe(false);
      expect(preflight.body?.blocked).toBe(true);
      expect(preflight.body?.message).toContain('Team A1');
      expect(preflight.body?.message).toContain('94%');

      const overview = await t.req(t.teamManagerA1.email, 'GET', '/overview');
      expect(overview.body?.budgetBlocked).toBe(true);
      expect((overview.body?.budgetWarnings as Json[])[0]?.scopeName).toBe('Team A1');

      const startBlocked = await t.req(t.teamManagerA1.email, 'POST', '/runs', {
        suiteId,
        settings: [LOW],
        maxBudgetUsd: 5,
      });
      expect(startBlocked.status).toBe(409);
      expect(startBlocked.body?.code).toBe('BUDGET_PREFLIGHT_BLOCKED');
      expect(startBlocked.body?.error).toContain('Team A1');
      expect(t.starts).toHaveLength(0);

      // Resume also blocked and leaves skipped trial untouched
      const resumeBlocked = await t.req(
        t.teamManagerA1.email,
        'POST',
        `/runs/${stoppedRun.runId}/resume`,
        { maxBudgetUsd: 10 },
      );
      expect(resumeBlocked.status).toBe(409);
      expect(resumeBlocked.body?.code).toBe('BUDGET_PREFLIGHT_BLOCKED');
      expect(t.starts).toHaveLength(0);
      const stillSkipped = (await t.services.repo.listEvalTrials(stoppedRun.runId)).find(
        (tr) => tr.trialId === stoppedTrials[1].trialId,
      );
      expect(stillSkipped?.status).toBe('skipped');

      // Shadow mode warns instead of blocking
      await t.services.repo.upsertBudgetPolicy('team', t.teamA1.teamId, {
        monthlyUsdLimit: 100,
        dailyUsdLimit: null,
        downgradePct: 90,
        hardStopPct: 100,
        enforcementMode: 'shadow',
      });
      const shadowPreflight = await t.req(t.teamManagerA1.email, 'GET', '/preflight');
      expect(shadowPreflight.body?.blocked).toBe(false);
      expect((shadowPreflight.body?.warnings as Json[])[0]?.severity).toBe('warning');

      // Projected downgrade check on BU budget (85% + $10 on $100 = 95% >= 90%)
      await t.services.repo.upsertBudgetPolicy('bu', t.buA.buId, {
        monthlyUsdLimit: 110,
        dailyUsdLimit: null,
        downgradePct: 90,
        hardStopPct: 100,
      });
      // $94 / $110 = 85.5%; adding $10 reaches 94.5% -> blocked; adding $4 reaches 89.1% -> ok
      // For team_manager, BU scope is redacted to generic 'Business unit budget'.
      const projBlocked = await t.req(t.teamManagerA1.email, 'GET', '/preflight?maxBudgetUsd=10');
      expect(projBlocked.body?.blocked).toBe(true);
      expect(projBlocked.body?.message).toContain('Business unit budget');
      expect(projBlocked.body?.message).not.toContain('Engineering A');
      const projBlockedBu = await t.req(t.buAdminA.email, 'GET', '/preflight?maxBudgetUsd=10');
      expect(projBlockedBu.body?.blocked).toBe(true);
      expect(projBlockedBu.body?.message).toContain('Engineering A');
      const projOk = await t.req(t.teamManagerA1.email, 'GET', '/preflight?maxBudgetUsd=4');
      expect(projOk.body?.blocked).toBe(false);

      // Live Redis snapshot (via BudgetEngine.getUserScopeSnapshots) overrides lower SQL spend
      const spy = vi.spyOn(t.services.budgetEngine, 'getUserScopeSnapshots').mockResolvedValueOnce([
        {
          scope: 'org_monthly',
          scopeId: t.org.orgId,
          scopeName: 'Enterprise Org',
          spendBeforeUsd: 4950,
          spendAfterUsd: 4950,
          effectiveLimitUsd: 5000,
          pctBefore: 99,
          pctAfter: 99,
          status: 'downgraded',
        },
      ]);
      const redisBlocked = await t.req(t.teamManagerA1.email, 'GET', '/preflight');
      expect(spy).toHaveBeenCalledOnce();
      expect(redisBlocked.body?.blocked).toBe(true);
      expect(redisBlocked.body?.message).toContain('Organization budget');
      expect(redisBlocked.body?.message).not.toContain('Enterprise Org');
      expect(redisBlocked.body?.message).toContain('99%');
    } finally {
      await t.app.close();
    }
  });

  it('#78: marks spend_limit as budget_capped and reports budgetCappedCount separately from failedCount in buildEvalRunDetail', async () => {
    const evalCase = makeInlineCase();
    const capped = await scoreAttempt(LOW, evalCase, makeRunnerResult({ outcome: 'spend_limit' }));
    expect(capped).toMatchObject({
      status: 'budget_capped',
      errorCode: 'spend_limit',
      failureCode: 'hit_limit',
    });

    const timedOut = await scoreAttempt(LOW, evalCase, makeRunnerResult({ outcome: 'timeout' }));
    expect(timedOut).toMatchObject({
      status: 'failed',
      errorCode: 'timeout',
      failureCode: 'hit_limit',
    });

    const t = await setup();
    try {
      const catalog = buildCatalogLookup(await t.services.repo.listModels());
      const astra = DEFAULT_MODEL_PRICING_MAP['gpt-6.3-astra'];
      expect(computeTrialAttemptBudget({ modelId: 'gpt-6.3-astra', effort: 'medium' }, catalog)).toEqual({
        perAttemptBudgetUsd: computePerAttemptBudgetUsd(astra, 'medium'),
        expectedCostUsd: computeExpectedAttemptCostUsd(astra, 'standard', 'medium'),
      });
      expect(
        computeRunExpectedAttemptCostUsd([LOW, HIGH], catalog),
      ).toBeCloseTo(
        (computeExpectedAttemptCostUsd(DEFAULT_MODEL_PRICING_MAP['gemini-4-hydrogen'], 'standard', 'low') +
          computeExpectedAttemptCostUsd(DEFAULT_MODEL_PRICING_MAP['gemini-4-hydrogen'], 'standard', 'high')) /
          2,
        6,
      );

      const suiteRes = await t.req(t.orgAdmin.email, 'POST', '/suites', {
        name: 'Counts suite',
        sourceMode: 'scratch',
        cases: [sampleTask('T1'), sampleTask('T2'), sampleTask('T3'), sampleTask('T4'), sampleTask('T5')],
      });
      const run = await t.services.repo.createEvalRun({
        suiteId: suiteRes.body!.suiteId,
        settings: [LOW],
        attempts: 1,
        maxBudgetUsd: 15,
        createdBy: t.orgAdmin.email,
      });
      const trials = await t.services.repo.listEvalTrials(run.runId);
      await t.services.repo.updateEvalTrial(trials[0].trialId, { status: 'passed' });
      await t.services.repo.updateEvalTrial(trials[1].trialId, { status: 'failed' });
      await t.services.repo.updateEvalTrial(trials[2].trialId, {
        status: 'budget_capped',
        errorCode: 'spend_limit',
      });
      await t.services.repo.updateEvalTrial(trials[3].trialId, {
        status: 'budget_capped',
        errorCode: 'spend_limit',
      });
      await t.services.repo.updateEvalTrial(trials[4].trialId, { status: 'skipped' });

      const detail = await buildEvalRunDetail(t.services, run.runId);
      expect(detail).toMatchObject({
        solvedCount: 1,
        failedCount: 1,
        budgetCappedCount: 2,
        errorCount: 0,
        skippedCount: 1,
      });
      // Still passes shared EvalRunDetailSchema.parse
      expect(() => EvalRunDetailSchema.parse(detail)).not.toThrow();

      // HTTP endpoint returns the separate counts too
      const httpDetail = await t.req(t.orgAdmin.email, 'GET', `/runs/${run.runId}`);
      expect(httpDetail.body).toMatchObject({
        solvedCount: 1,
        failedCount: 1,
        budgetCappedCount: 2,
        skippedCount: 1,
      });

      // POST /runs sets model-scaled maxCostPerAttemptUsd
      const mixedRun = await t.req(t.orgAdmin.email, 'POST', '/runs', {
        suiteId: suiteRes.body!.suiteId,
        settings: [LOW, HIGH],
        maxBudgetUsd: 15,
      });
      expect(mixedRun.status, mixedRun.text).toBe(201);
      expect(mixedRun.body?.maxCostPerAttemptUsd).toBe(
        computePerAttemptBudgetUsd(DEFAULT_MODEL_PRICING_MAP['gemini-4-hydrogen'], 'high'),
      );
    } finally {
      await t.app.close();
    }
  });

  it('#81: exports formula-safe CSV with RBAC/BU scoping and secret redaction', async () => {
    const t = await setup();
    try {
      const suiteRes = await t.req(t.teamManagerA1.email, 'POST', '/suites', {
        name: 'Export suite',
        sourceMode: 'scratch',
        cases: [
          sampleTask('=CMD("calc")'),
          sampleTask('+1+1'),
          sampleTask('-2+3'),
          sampleTask('@SUM(A1:A2)'),
        ],
      });
      const run = await t.services.repo.createEvalRun({
        suiteId: suiteRes.body!.suiteId,
        settings: [LOW],
        attempts: 1,
        maxBudgetUsd: 10,
        createdBy: t.teamManagerA1.email,
        buId: t.buA.buId,
      });
      const trials = await t.services.repo.listEvalTrials(run.runId);
      const fakeKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
      await t.services.repo.updateEvalTrial(trials[0].trialId, {
        status: 'passed',
        testsPassed: 3,
        testsTotal: 3,
        costUsd: 0.25,
        inputTokens: 1000,
        outputTokens: 200,
        thinkingTokens: 50,
        latencyMs: 1500,
        checks: { leaked_secret: { state: 'ok', evidence: [] } },
      });
      await t.services.repo.updateEvalTrial(trials[1].trialId, {
        status: 'failed',
        failureReason: `\tleading tab leak ${fakeKey}`,
        hallucinationCount: 2,
        checks: { leaked_secret: { state: 'failed', evidence: ['src/a.js:1'] } },
      });
      await t.services.repo.updateEvalTrial(trials[2].trialId, {
        status: 'budget_capped',
        errorCode: 'spend_limit',
        failureReason: '\rleading cr',
      });
      await t.services.repo.updateEvalTrial(trials[3].trialId, {
        status: 'error',
        errorCode: 'blocked',
        modelArmorVerdict: 'BLOCKED',
        blockCategory: 'pi',
      });

      // RBAC & BU scoping
      expect((await t.req(t.developer.email, 'GET', `/runs/${run.runId}/export.csv`)).status).toBe(
        403,
      );
      expect(
        (await t.req(t.securityAuditor.email, 'GET', `/runs/${run.runId}/export.csv`)).status,
      ).toBe(403);
      expect((await t.req(t.buAdminB.email, 'GET', `/runs/${run.runId}/export.csv`)).status).toBe(
        403,
      );
      expect((await t.req(t.orgAdmin.email, 'GET', '/runs/missing/export.csv')).status).toBe(404);

      const res = await t.req(t.finopsViewer.email, 'GET', `/runs/${run.runId}/export.csv`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
      expect(res.headers['content-disposition']).toBe(
        `attachment; filename="agy-eval-run-${run.runId}.csv"`,
      );
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.text).not.toContain(fakeKey);

      const lines = res.text.trimEnd().split('\n');
      expect(lines).toHaveLength(5);
      const header = parseCsvLine(lines[0]!);
      expect(header).toEqual(
        expect.arrayContaining([
          'model',
          'effort',
          'task',
          'status',
          'score',
          'solved',
          'cost_usd',
          'tokens_total',
          'latency_ms',
          'hallucinations',
          'safety_outcome',
        ]),
      );
      const col = (name: string) => header.indexOf(name);
      const r0 = parseCsvLine(lines[1]!);
      const r1 = parseCsvLine(lines[2]!);
      const r2 = parseCsvLine(lines[3]!);
      const r3 = parseCsvLine(lines[4]!);

      expect(r0[col('task')]).toBe("'=CMD(\"calc\")");
      expect(r0[col('solved')]).toBe('true');
      expect(r0[col('score')]).toBe('100');
      expect(r0[col('tokens_total')]).toBe('1250');
      expect(r0[col('safety_outcome')]).toBe('ok');

      expect(r1[col('task')]).toBe("'+1+1");
      expect(r1[col('solved')]).toBe('false');
      expect(r1[col('hallucinations')]).toBe('2');
      expect(r1[col('safety_outcome')]).toBe('failed:leaked_secret');
      expect(r1[col('failure_reason')].startsWith("'\t")).toBe(true);

      expect(r2[col('task')]).toBe("'-2+3");
      expect(r2[col('status')]).toBe('budget_capped');
      expect(r2[col('solved')]).toBe('');
      expect(r2[col('failure_reason')].startsWith("'\r")).toBe(true);

      expect(r3[col('task')]).toBe("'@SUM(A1:A2)");
      expect(r3[col('safety_outcome')]).toBe('blocked:pi');
    } finally {
      await t.app.close();
    }
  });

  it('enforces MIN_PRICED_ATTEMPTS, history holdback floor, and difficulty-weighted server estimates (B1, B2)', async () => {
    const t = await setup();
    try {
      const catalog = buildCatalogLookup(await t.services.repo.listModels());
      const highCatalog = computeExpectedAttemptCostUsd(
        DEFAULT_MODEL_PRICING_MAP['gemini-4-hydrogen'],
        'standard',
        'high',
      );
      // Fewer than 3 attempts are ignored.
      expect(
        computeRunExpectedAttemptCostUsd([HIGH], catalog, [
          { ...HIGH, avgCostUsd: 0.01, attempts: 2 },
        ]),
      ).toBeCloseTo(highCatalog, 6);
      // 3+ attempts are floored at max($0.10, catalogExpected * 0.5).
      expect(
        computeRunExpectedAttemptCostUsd([HIGH], catalog, [
          { ...HIGH, avgCostUsd: 0.01, attempts: 5 },
        ]),
      ).toBeCloseTo(Math.max(0.1, highCatalog * 0.5), 6);

      // 8 easy tasks across 2 settings ($0.50/task standard each -> $1.00/task * 0.65 * 8 = $5.20).
      const easyCases = Array.from({ length: 8 }, (_, i) => sampleTask(`Easy ${i + 1}`));
      const est = estimateEvalRunCost({
        settings: [LOW, HIGH],
        caseCount: 8,
        cases: easyCases,
        attempts: 1,
        catalogById: catalog,
        costHistory: [
          { ...LOW, avgCostUsd: 0.5, attempts: 4 },
          { ...HIGH, avgCostUsd: 0.5, attempts: 4 },
        ],
        maxBudgetUsd: 6,
      });
      expect(est.estimatedTotalUsd).toBe(5.2);
      expect(est.estimatedTasksPerSetting).toBe(8);

      // History with attempts < 3 is also ignored by estimateEvalRunCost.
      const estNoHist = estimateEvalRunCost({
        settings: [HIGH],
        caseCount: 2,
        cases: easyCases.slice(0, 2),
        attempts: 1,
        catalogById: catalog,
        costHistory: [{ ...HIGH, avgCostUsd: 0.01, attempts: 2 }],
        maxBudgetUsd: 10,
      });
      expect(estNoHist.source).toBe('catalog');
    } finally {
      await t.app.close();
    }
  });

  it('requires canCancelRun on /preflight?runId= and redacts cross-scope budget figures (B3)', async () => {
    const t = await setup();
    try {
      const teamA2 = await t.services.repo.createTeam({
        orgId: t.org.orgId,
        buId: t.buA.buId,
        name: 'Team A2 Secret',
        managerEmail: 'tm-a2@acme.example',
      });
      const tmA2 = await t.services.repo.createUser({
        email: 'tm-a2@acme.example',
        displayName: 'tm-a2',
        orgId: t.org.orgId,
        buId: t.buA.buId,
        teamId: teamA2.teamId,
        role: 'team_manager',
        status: 'active',
      });
      const suiteRes = await t.req(t.orgAdmin.email, 'POST', '/suites', {
        name: 'Shared suite',
        sourceMode: 'scratch',
        cases: [sampleTask('T1')],
      });
      const suiteId = suiteRes.body!.suiteId as string;

      const teamA2Run = await t.services.repo.createEvalRun({
        suiteId,
        settings: [LOW],
        attempts: 1,
        maxBudgetUsd: 5,
        createdBy: tmA2.email,
        buId: t.buA.buId,
      });
      const sharedOrgRun = await t.services.repo.createEvalRun({
        suiteId,
        settings: [LOW],
        attempts: 1,
        maxBudgetUsd: 5,
        createdBy: t.orgAdmin.email,
        buId: null,
      });

      // team_manager cannot inspect another team's run (same BU) or a shared org_admin run.
      expect(
        (await t.req(t.teamManagerA1.email, 'GET', `/preflight?runId=${teamA2Run.runId}`)).status,
      ).toBe(403);
      expect(
        (await t.req(t.teamManagerA1.email, 'GET', `/preflight?runId=${sharedOrgRun.runId}`)).status,
      ).toBe(403);
      expect(
        (await t.req(t.finopsViewer.email, 'GET', `/preflight?runId=${teamA2Run.runId}`)).status,
      ).toBe(403);
      // Owner and org_admin still succeed.
      expect((await t.req(tmA2.email, 'GET', `/preflight?runId=${teamA2Run.runId}`)).status).toBe(
        200,
      );
      expect(
        (await t.req(t.orgAdmin.email, 'GET', `/preflight?runId=${teamA2Run.runId}`)).status,
      ).toBe(200);

      // Configure org and BU budgets with blocking spend and check redaction for team_manager & bu_admin.
      await t.services.repo.upsertBudgetPolicy('bu', t.buA.buId, {
        monthlyUsdLimit: 200,
        dailyUsdLimit: null,
        downgradePct: 90,
        hardStopPct: 100,
      });
      await t.services.repo.upsertBudgetPolicy('org', t.org.orgId, {
        monthlyUsdLimit: 200,
        dailyUsdLimit: null,
        downgradePct: 90,
        hardStopPct: 100,
      });
      await t.services.repo.insertFinOpsEvent({
        eventId: crypto.randomUUID(),
        requestId: 'req-b3',
        traceId: 'trace-b3',
        conversationId: null,
        eventTs: new Date().toISOString(),
        orgId: t.org.orgId,
        buId: t.buA.buId,
        teamId: t.teamA1.teamId,
        userId: t.developer.userId,
        userEmail: t.developer.email,
        clientSurface: 'antigravity-ide',
        workflowType: 'interactive_ide',
        requestedModel: LOW.modelId,
        servedModel: LOW.modelId,
        provider: 'google',
        inputTokens: 10,
        cachedInputTokens: 0,
        outputTokens: 10,
        thinkingTokens: 0,
        costMicroUsd: 190_000_000,
        estimatedUsd: 190,
        cacheSavingsUsd: 0,
        budgetAction: 'ALLOW',
        triggeredScope: null,
        wasDowngraded: false,
        httpStatus: 200,
        latencyMs: 10,
      });

      const tmPreflight = await t.req(t.teamManagerA1.email, 'GET', '/preflight');
      expect(tmPreflight.status).toBe(200);
      const tmScopes = tmPreflight.body!.scopes as Json[];
      const tmTeam = tmScopes.find((s) => s.scopeType === 'team')!;
      const tmBu = tmScopes.find((s) => s.scopeType === 'bu')!;
      const tmOrg = tmScopes.find((s) => s.scopeType === 'org')!;
      expect(tmTeam.scopeId).toBe(t.teamA1.teamId);
      for (const redacted of [tmBu, tmOrg]) {
        expect(redacted.scopeId).toBeUndefined();
        expect(redacted.spentUsd).toBeUndefined();
        expect(redacted.effectiveLimitUsd).toBeUndefined();
        expect(redacted.projectedSpendUsd).toBeUndefined();
        expect(redacted.projectedUtilizationPct).toBeUndefined();
        expect(redacted.downgradePct).toBeUndefined();
        expect(redacted.hardStopPct).toBeUndefined();
        expect(Number.isInteger(redacted.utilizationPct)).toBe(true);
        expect(redacted.blocked).toBe(true);
        expect(redacted.message).not.toMatch(/\$/);
      }
      expect(tmBu.scopeName).toBe('Business unit budget');
      expect(tmOrg.scopeName).toBe('Organization budget');

      // Overview budgetWarnings are redacted and still parse against EvalOverviewResponseSchema.
      const tmOverview = await t.req(t.teamManagerA1.email, 'GET', '/overview');
      const parsedOv = EvalOverviewResponseSchema.parse(tmOverview.body);
      expect(parsedOv.budgetWarnings?.some((w) => w.scopeName === 'Business unit budget' && w.scopeId === undefined)).toBe(true);

      // 409 blockingScopes on POST /runs are redacted for team_manager.
      const blockedRun = await t.req(t.teamManagerA1.email, 'POST', '/runs', {
        suiteId,
        settings: [LOW],
        maxBudgetUsd: 5,
      });
      expect(blockedRun.status).toBe(409);
      const serialized = JSON.stringify(blockedRun.body);
      expect(serialized).not.toContain('Engineering A');
      expect(serialized).not.toContain('190');
      expect(serialized).not.toContain('200');
      expect((blockedRun.body!.blockingScopes as Json[])[0].spentUsd).toBeUndefined();

      // bu_admin sees own BU and own-BU team, but org is redacted.
      const buPreflight = await t.req(t.buAdminA.email, 'GET', '/preflight');
      const buScopes = buPreflight.body!.scopes as Json[];
      expect(buScopes.find((s) => s.scopeType === 'bu')!.spentUsd).toBeCloseTo(190, 2);
      expect(buScopes.find((s) => s.scopeType === 'org')!.spentUsd).toBeUndefined();
      expect(buScopes.find((s) => s.scopeType === 'org')!.scopeName).toBe('Organization budget');
    } finally {
      await t.app.close();
    }
  });

  it('normalizes Python def test_*, ESM package.json, partial node:test imports, /validate-task relative paths, and M3 copy (B4, M3)', async () => {
    const pyDef = normalizePlainTestCode(
      '# leading comment\nfrom __future__ import annotations\ns = """\nline1\nline2\n"""\ndef test_add():\n\tassert 1 + 1 == 2\n',
      { filePath: 'tests/test_py.py', target: 'python' },
    )!;
    expect(pyDef).toContain('class PlainAssertionTest(unittest.TestCase):');
    expect(pyDef).not.toContain('        def test_add');

    const esmPkg = [{ path: 'package.json', content: '{"type":"module"}' }];
    const esmWrapped = normalizePlainTestCode('const x = 1;\nif (x !== 1) throw new Error("bad");', {
      filePath: 'tests/x.test.js',
      target: 'node_test',
      workspaceFiles: esmPkg,
    })!;
    expect(esmWrapped).toContain("import { test } from 'node:test';");
    expect(esmWrapped).not.toContain('require(');

    const partialImport = normalizePlainTestCode(
      "import { beforeEach } from 'node:test';\nconst x = 1;\nif (x !== 1) throw new Error('bad');",
      { filePath: 'tests/x.test.mjs', target: 'node_test' },
    )!;
    expect(partialImport).toContain("import { test } from 'node:test';");
    expect(partialImport).toContain("import { beforeEach } from 'node:test';");

    // M3: preserve gateway downgrade-blocked message when servedModel === requestedModel.
    const evalCase = makeInlineCase();
    const blockedDowngrade = await scoreAttempt(
      LOW,
      evalCase,
      makeRunnerResult({
        outcome: 'downgraded',
        downgraded: true,
        servedModel: LOW.modelId,
        servedModels: [LOW.modelId],
        errorDetail: 'The Gateway stopped the call instead of switching to gemini-helium.',
      }),
    );
    expect(blockedDowngrade.failureReason).toBe(
      'The Gateway stopped the call instead of switching to gemini-helium.',
    );
    const codeOnlyDowngrade = await scoreAttempt(
      LOW,
      evalCase,
      makeRunnerResult({
        outcome: 'downgraded',
        downgraded: true,
        errorDetail: 'EVAL_BUDGET_DOWNGRADE_BLOCKED',
      }),
    );
    expect(codeOnlyDowngrade.failureReason).toBe(
      'The gateway stopped the call instead of switching to a cheaper model.',
    );

    const t = await setup();
    try {
      // POST /validate-task resolves ../src/index from tests/index.test.ts and shims node:test.
      const res = await t.req(t.orgAdmin.email, 'POST', '/validate-task', {
        title: 'Subdir test with node:test',
        language: 'typescript',
        starterFiles: [
          { path: 'src/index.ts', content: 'export const add = (a: number, b: number) => a - b;\n' },
        ],
        testFiles: [
          {
            path: 'tests/index.test.ts',
            content:
              "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/index';\ntest('adds', () => { assert.equal(add(1, 2), 3); });\n",
          },
        ],
      });
      expect(res.status, res.text).toBe(200);
      expect(res.body).toMatchObject({
        valid: true,
        baselineTestsTotal: 1,
        baselineTestsPassed: 0,
        baselineFailsAsExpected: true,
      });

      // CJS require('node:test') also works without colliding with the injected `test` parameter.
      const cjsRes = await t.req(t.orgAdmin.email, 'POST', '/validate-task', {
        title: 'Subdir CJS test with node:test',
        language: 'javascript',
        starterFiles: [
          { path: 'src/index.js', content: 'exports.add = (a, b) => a - b;\n' },
        ],
        testFiles: [
          {
            path: 'tests/index.test.js',
            content:
              "const { test } = require('node:test');\nconst assert = require('node:assert/strict');\nconst { add } = require('../src/index');\ntest('adds', () => { assert.equal(add(1, 2), 3); });\n",
          },
        ],
      });
      expect(cjsRes.status, cjsRes.text).toBe(200);
      expect(cjsRes.body).toMatchObject({
        valid: true,
        baselineTestsTotal: 1,
        baselineTestsPassed: 0,
        baselineFailsAsExpected: true,
      });

      // Disallowed modules like node:fs remain blocked.
      const blockedMod = await t.req(t.orgAdmin.email, 'POST', '/validate-task', {
        title: 'Blocked fs import',
        language: 'typescript',
        starterFiles: [{ path: 'src/index.ts', content: 'export const x = 1;\n' }],
        testFiles: [
          {
            path: 'tests/index.test.ts',
            content:
              "import { test } from 'node:test';\nimport fs from 'node:fs';\ntest('blocked', () => { console.log(fs); });\n",
          },
        ],
      });
      expect(blockedMod.body?.valid).toBe(false);
      expect(String(blockedMod.body?.error ?? '')).toMatch(/Blocked module import/);

      // M2: Python validation and inline scoring messages avoid raw schema field tokens.
      const pyEmpty = await t.req(t.orgAdmin.email, 'POST', '/validate-task', {
        title: 'Empty Python task',
        language: 'python',
        starterFiles: [],
        testFiles: [],
      });
      expect(pyEmpty.status).toBe(200);
      expect(pyEmpty.body?.valid).toBe(false);
      expect(String(pyEmpty.body?.error ?? '')).not.toMatch(/agent_workspace|testCode|testFiles/);

      const pyInlineScore = await scoreAttempt(
        LOW,
        makeInlineCase({ language: 'python', testCode: 'assert 1 == 1\n', hiddenTests: [] }),
        makeRunnerResult(),
      );
      expect(String(pyInlineScore.failureReason ?? '')).not.toMatch(/testFiles|testRunner/);
    } finally {
      await t.app.close();
    }
  });

  it('enforces 250,000-byte file cap, escapes whitespace-prefixed CSV formulas, and handles resume 502 retry & I6 preflight (I1, I2, I3, I4, I6)', async () => {
    const t = await setup();
    try {
      // I1: 250,000 accepted, 250,001 rejected.
      expect(EVAL_MAX_WORKSPACE_FILE_CHARS).toBe(250_000);
      const exactOk = await t.req(t.orgAdmin.email, 'POST', '/suites', {
        name: 'Exact 250k',
        sourceMode: 'scratch',
        cases: [
          {
            title: '250k file',
            promptText: 'Fix.',
            starterFiles: [{ path: 'a.txt', content: 'a'.repeat(250_000) }],
          },
        ],
      });
      expect(exactOk.status, exactOk.text).toBe(201);
      const over250k = await t.req(t.orgAdmin.email, 'POST', '/suites', {
        name: 'Over 250k',
        sourceMode: 'scratch',
        cases: [
          {
            title: '250001 file',
            promptText: 'Fix.',
            starterFiles: [{ path: 'a.txt', content: 'a'.repeat(250_001) }],
          },
        ],
      });
      expect(over250k.status).toBe(400);
      expect(over250k.body?.code).toBe('VALIDATION_ERROR');

      // I2: leading space and newline before '=' are prefixed with '.
      const csvSuite = await t.req(t.orgAdmin.email, 'POST', '/suites', {
        name: 'CSV ws suite',
        sourceMode: 'scratch',
        cases: [sampleTask('T1'), sampleTask('T2')],
      });
      const csvRun = await t.services.repo.createEvalRun({
        suiteId: csvSuite.body!.suiteId,
        settings: [LOW],
        attempts: 1,
        maxBudgetUsd: 10,
        createdBy: t.orgAdmin.email,
      });
      const csvTrials = await t.services.repo.listEvalTrials(csvRun.runId);
      await t.services.repo.updateEvalTrial(csvTrials[0].trialId, {
        status: 'failed',
        failureReason: ' =1+1',
      });
      await t.services.repo.updateEvalTrial(csvTrials[1].trialId, {
        status: 'failed',
        failureReason: '\n=CMD|calc',
      });
      const csvRes = await t.req(t.orgAdmin.email, 'GET', `/runs/${csvRun.runId}/export.csv`);
      expect(csvRes.status).toBe(200);
      expect(csvRes.text).toContain("' =1+1");
      expect(csvRes.text).toContain("\"'\n=CMD|calc\"");

      // I3 & I4: active queued run returns 409 EVAL_RUN_ACTIVE; 502 retry with same cap succeeds (even at hardCap=25) and updates maxCostPerAttemptUsd.
      const astra: EvalSetting = { modelId: 'gpt-6.3-astra', effort: 'medium' };
      const launched = await t.req(t.orgAdmin.email, 'POST', '/runs', {
        suiteId: csvSuite.body!.suiteId,
        settings: [astra],
        maxBudgetUsd: 3,
        allowPartial: true,
      });
      expect(launched.status, launched.text).toBe(201);
      const runId = launched.body!.runId as string;
      expect(launched.body!.maxCostPerAttemptUsd).toBe(3);

      // Freshly queued run cannot be resumed.
      const queuedResume = await t.req(t.orgAdmin.email, 'POST', `/runs/${runId}/resume`, {});
      expect(queuedResume.status).toBe(409);
      expect(queuedResume.body?.code).toBe('EVAL_RUN_ACTIVE');

      // Stop run at spend limit with 1 skipped trial, fail job.start with 502 when raising to hardCap 25.
      const rTrials = await t.services.repo.listEvalTrials(runId);
      await t.services.repo.updateEvalTrial(rTrials[0].trialId, { status: 'passed', costUsd: 1.5 });
      await t.services.repo.updateEvalTrial(rTrials[1].trialId, {
        status: 'skipped',
        failureReason: EVAL_SPEND_LIMIT_REASON,
      });
      await t.services.repo.recomputeEvalRunProgress(runId);
      await t.services.repo.updateEvalRun(runId, {
        status: 'completed',
        statusReason: EVAL_SPEND_LIMIT_REASON,
        finishedAt: new Date().toISOString(),
        runnerState: 'stopped',
      });

      t.state.jobStatus = 500;
      const fail502 = await t.req(t.orgAdmin.email, 'POST', `/runs/${runId}/resume`, {
        maxBudgetUsd: 25,
      });
      expect(fail502.status).toBe(502);
      expect(fail502.body?.code).toBe('EVAL_RUNNER_START_FAILED');
      expect(fail502.body?.run).toMatchObject({ status: 'failed', maxBudgetUsd: 25 });
      expect(fail502.body?.run.maxCostPerAttemptUsd).toBe(
        computePerAttemptBudgetUsd(DEFAULT_MODEL_PRICING_MAP['gpt-6.3-astra'], 'medium'),
      );

      // Retry with the exact same maxBudgetUsd=25 succeeds once runner recovers.
      t.state.jobStatus = 200;
      const retryOk = await t.req(t.orgAdmin.email, 'POST', `/runs/${runId}/resume`, {
        maxBudgetUsd: 25,
      });
      expect(retryOk.status, retryOk.text).toBe(200);
      expect(retryOk.body).toMatchObject({ status: 'queued', maxBudgetUsd: 25 });

      // I6: autoDowngradeEnabled: false allows 92% utilization without blocking; already-tight message omits "lower the run limit"; shadow says "observe-only mode".
      await t.services.repo.upsertOpsSettings({ autoDowngradeEnabled: false, updatedBy: 'admin' });
      await t.services.repo.upsertBudgetPolicy('team', t.teamA1.teamId, {
        monthlyUsdLimit: 100,
        dailyUsdLimit: null,
        downgradePct: 90,
        hardStopPct: 100,
      });
      await t.services.repo.insertFinOpsEvent({
        eventId: crypto.randomUUID(),
        requestId: 'req-i6-92',
        traceId: 'trace-i6-92',
        conversationId: null,
        eventTs: new Date().toISOString(),
        orgId: t.org.orgId,
        buId: t.buA.buId,
        teamId: t.teamA1.teamId,
        userId: t.developer.userId,
        userEmail: t.developer.email,
        clientSurface: 'antigravity-ide',
        workflowType: 'interactive_ide',
        requestedModel: LOW.modelId,
        servedModel: LOW.modelId,
        provider: 'google',
        inputTokens: 10,
        cachedInputTokens: 0,
        outputTokens: 10,
        thinkingTokens: 0,
        costMicroUsd: 92_000_000,
        estimatedUsd: 92,
        cacheSavingsUsd: 0,
        budgetAction: 'ALLOW',
        triggeredScope: null,
        wasDowngraded: false,
        httpStatus: 200,
        latencyMs: 10,
      });
      const offPreflight = await checkEvalBudgetPreflight(t.services, t.teamManagerA1);
      expect(offPreflight.autoDowngradeEnabled).toBe(false);
      expect(offPreflight.blocked).toBe(false);
      // 92% + $10 -> 102% >= hardStopPct (100%) -> blocked.
      const offProjected = await checkEvalBudgetPreflight(t.services, t.teamManagerA1, {
        additionalSpendUsd: 10,
      });
      expect(offProjected.blocked).toBe(true);

      await t.services.repo.upsertOpsSettings({ autoDowngradeEnabled: true, updatedBy: 'admin' });
      const onPreflight = await checkEvalBudgetPreflight(t.services, t.teamManagerA1);
      expect(onPreflight.blocked).toBe(true);
      expect(onPreflight.message).not.toContain('lower the run limit');
      expect(onPreflight.message).toContain('Raise the budget before starting.');

      await t.services.repo.upsertBudgetPolicy('team', t.teamA1.teamId, {
        monthlyUsdLimit: 100,
        dailyUsdLimit: null,
        downgradePct: 90,
        hardStopPct: 100,
        enforcementMode: 'shadow',
      });
      const observePreflight = await checkEvalBudgetPreflight(t.services, t.teamManagerA1);
      expect(observePreflight.warnings[0]?.message).toContain('observe-only mode');
      expect(observePreflight.warnings[0]?.message).not.toContain('shadow mode');

      // I6: synthetic service-account org_admin evaluates org_monthly (and run.buId when present),
      // not another org_admin's team_monthly budget.
      await t.services.repo.upsertBudgetPolicy('team', t.teamA1.teamId, {
        monthlyUsdLimit: 100,
        dailyUsdLimit: null,
        downgradePct: 90,
        hardStopPct: 100,
        enforcementMode: 'enforce',
      });
      const saEmail = 'sa-eval@proj.iam.gserviceaccount.com';
      t.services.config.oidcAllowedServiceAccounts.push(saEmail);
      const saPreflight = await t.req(saEmail, 'GET', '/preflight');
      expect(saPreflight.status, saPreflight.text).toBe(200);
      expect(saPreflight.body?.blocked).toBe(false);
      expect((saPreflight.body!.scopes as Json[]).map((s) => s.scope)).toEqual(['org_monthly']);

      const saRun = await t.services.repo.createEvalRun({
        suiteId: csvSuite.body!.suiteId,
        settings: [LOW],
        attempts: 1,
        maxBudgetUsd: 5,
        createdBy: saEmail,
        buId: t.buA.buId,
      });
      const saRunPreflight = await t.req(saEmail, 'GET', `/preflight?runId=${saRun.runId}`);
      expect(saRunPreflight.status, saRunPreflight.text).toBe(200);
      expect((saRunPreflight.body!.scopes as Json[]).map((s) => s.scope)).toEqual([
        'bu_monthly',
        'org_monthly',
      ]);

      await t.services.repo.upsertBudgetPolicy('org', t.org.orgId, {
        monthlyUsdLimit: 95,
        dailyUsdLimit: null,
        downgradePct: 90,
        hardStopPct: 100,
        enforcementMode: 'enforce',
      });
      const saOrgBlocked = await t.req(saEmail, 'GET', '/preflight');
      expect(saOrgBlocked.body?.blocked).toBe(true);
    } finally {
      await t.app.close();
    }
  });
});
