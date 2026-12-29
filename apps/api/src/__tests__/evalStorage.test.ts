import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EvalSetting, FinOpsEvent } from '@agy/shared';
import { PgControlPlaneRepository } from '../db/pgRepository.js';
import {
  EVAL_BUILTIN_ENDED_REASON,
  EVAL_SPEND_LIMIT_REASON,
  EVAL_WORKER_LOST_REASON,
  SqliteControlPlaneRepository,
  type ControlPlaneRepository,
} from '../db/repository.js';

const postgresUrl = process.env.TEST_POSTGRES_URL?.trim() ?? '';
const tempDirs: string[] = [];

function tempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-eval-db-'));
  tempDirs.push(dir);
  return path.join(dir, 'control-plane.db');
}

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const LOW: EvalSetting = { modelId: 'm-a', effort: 'low' };
const HIGH: EvalSetting = { modelId: 'm-a', effort: 'high' };
const PLAIN: EvalSetting = { modelId: 'm-b', effort: 'default' };

const drivers: Array<{ name: string; open: () => ControlPlaneRepository; skip: boolean }> = [
  { name: 'sqlite', open: () => new SqliteControlPlaneRepository(tempDb()), skip: false },
  { name: 'postgres', open: () => new PgControlPlaneRepository(postgresUrl), skip: !postgresUrl },
];

for (const driver of drivers) {
  describe.skipIf(driver.skip)(`evaluation storage (${driver.name})`, () => {
    let repo: ControlPlaneRepository;

    beforeAll(async () => {
      repo = driver.open();
      await repo.init();
    });
    afterAll(async () => {
      await repo.close();
    });
    beforeEach(() => {
      vi.useRealTimers();
    });

    async function createSuite(tasks = 2) {
      return repo.createEvalSuite({
        name: 'Suite',
        description: '',
        sourceMode: 'scratch',
        containsSocPrompt: false,
        sourceBuId: null,
        expiresAt: null,
        createdBy: 'admin@acme.example',
        cases: Array.from({ length: tasks }, (_, i) => ({
          title: `Task ${i}`,
          category: 'bug_fix',
          language: 'typescript',
          executionMode: 'agent_workspace' as const,
          promptText: 'Fix it',
          workspaceFiles: [],
          testCode: null,
          allowedPackages: [],
          expectedTools: [],
          baseline: null,
          hiddenTests: [{ path: `tests/${i}.test.js`, content: `secret-${i}` }],
          testRunner: 'node' as const,
        })),
      });
    }

    async function createRun(options: {
      tasks?: number;
      settings?: EvalSetting[];
      attempts?: number;
      maxBudgetUsd?: number;
      maxCostPerAttemptUsd?: number;
    } = {}) {
      const suite = await createSuite(options.tasks);
      const run = await repo.createEvalRun({
        suiteId: suite.suiteId,
        settings: options.settings ?? [LOW, HIGH],
        attempts: options.attempts,
        maxBudgetUsd: options.maxBudgetUsd ?? 25,
        maxCostPerAttemptUsd: options.maxCostPerAttemptUsd,
        createdBy: 'admin@acme.example',
      });
      return { suite, run };
    }

    async function claim(runId: string, workerId: string, staleMs?: number) {
      const res = await repo.claimNextPendingEvalTrial(runId, workerId, { staleMs });
      if (res.state !== 'claimed') throw new Error(`expected a claim, got ${res.state}`);
      return res.trial;
    }

    it('returns hidden tests only when asked, and keeps them across an edit', async () => {
      const suite = await createSuite(1);
      const [task] = suite.cases!;
      expect(JSON.stringify(suite)).not.toContain('secret');
      expect(task).toMatchObject({ hiddenTestCount: 1, jobType: 'bug_fix', testRunner: 'node' });

      // A browser sends back what it was given.
      const edited = await repo.updateEvalSuite(suite.suiteId, {
        cases: [{ ...task, title: 'Renamed' }],
      });
      expect(edited?.cases?.[0]).toMatchObject({ title: 'Renamed', hiddenTestCount: 1 });
      const [full] = await repo.listEvalCases(suite.suiteId, { includeHiddenTests: true });
      expect(full.hiddenTests).toEqual([{ path: 'tests/0.test.js', content: 'secret-0' }]);

      const { hiddenTests: _t, hiddenTestCount: _c, testRunner: _r, ...bare } = task;
      const kept = await repo.updateEvalSuite(suite.suiteId, { cases: [bare] });
      expect(kept?.cases?.[0]).toMatchObject({ hiddenTestCount: 1, testRunner: 'node' });

      const cleared = await repo.updateEvalSuite(suite.suiteId, {
        cases: [{ ...bare, hiddenTests: [], testRunner: null }],
      });
      expect(cleared?.cases?.[0]).toMatchObject({ hiddenTestCount: 0, testRunner: null });
    });

    it('keeps grading hidden from readers and preserves it across edits without grading', async () => {
      const grading = {
        taskId: 'ts-sample',
        rules: [{ check: 'checks edge', file: 'prompt', rule: 'Fix it', missed: 'Edge case' }],
        keepPassing: ['base'],
        stop: null,
      };
      const suite = await repo.createEvalSuite({
        name: 'Graded',
        description: '',
        sourceMode: 'scratch',
        containsSocPrompt: false,
        sourceBuId: null,
        expiresAt: null,
        createdBy: 'admin@acme.example',
        cases: [
          {
            title: 'Task',
            category: 'bug_fix',
            language: 'typescript',
            executionMode: 'agent_workspace',
            promptText: 'Fix it',
            workspaceFiles: [],
            testCode: null,
            allowedPackages: [],
            expectedTools: [],
            baseline: null,
            hiddenTests: [{ path: 'test/a.test.js', content: 'h' }],
            testRunner: 'node',
            grading,
          },
        ],
      });
      expect(JSON.stringify(suite)).not.toContain('Edge case');
      const [task] = suite.cases!;
      expect(task.grading).toBeUndefined();

      // Browser sends back the redacted task (omitting `grading` while `hiddenTestCount: 1`).
      await repo.updateEvalSuite(suite.suiteId, { cases: [{ ...task, title: 'Edited' }] });
      expect((await repo.getEvalCase(task.caseId, { includeHiddenTests: true }))?.grading).toEqual(grading);

      // Caller omits `grading`.
      const { grading: _g, hiddenTests: _t, hiddenTestCount: _c, ...bare } = task;
      await repo.updateEvalSuite(suite.suiteId, { cases: [bare] });
      expect((await repo.getEvalCase(task.caseId, { includeHiddenTests: true }))?.grading).toEqual(grading);

      // Clearing hidden tests and grading explicitly removes grading.
      await repo.updateEvalSuite(suite.suiteId, {
        cases: [{ ...bare, hiddenTests: [], testRunner: null, grading: null }],
      });
      expect((await repo.getEvalCase(task.caseId, { includeHiddenTests: true }))?.grading).toBeNull();
    });

    it('preserves empty finalDiff separately from null and stores re-check lifecycle safely', async () => {
      const { suite, run } = await createRun({ tasks: 1, settings: [LOW, HIGH] });
      const tEmpty = await claim(run.runId, 'w1');
      const tNull = await claim(run.runId, 'w2');
      await repo.saveEvalTrialResult({
        runId: run.runId,
        trialId: tEmpty.trialId,
        workerId: 'w1',
        status: 'failed',
        costUsd: 0.42,
        inputTokens: 123,
        stepsCount: 4,
        latencyMs: 5000,
        finalDiff: '',
        finalOutputText: 'Changed nothing.',
        failureCode: 'missed_rule',
        checks: { leaked_secret: { state: 'failed', evidence: ['a.ts:1'] } },
      });
      await repo.saveEvalTrialResult({
        runId: run.runId,
        trialId: tNull.trialId,
        workerId: 'w2',
        status: 'failed',
        costUsd: 0.25,
        finalDiff: null,
        failureCode: 'missed_rule',
        checks: null,
      });
      await repo.finishEvalRunIfDone(run.runId);
      expect((await repo.getEvalTrial(tEmpty.trialId))?.finalDiff).toBe('');
      expect((await repo.getEvalTrial(tNull.trialId))?.finalDiff).toBeNull();

      const started = await repo.startEvalRecheck({
        runId: run.runId,
        caseUpdates: [
          {
            caseId: suite.cases![0].caseId,
            hiddenTests: [{ path: 'test/0.test.js', content: 'v2' }],
            grading: { taskId: 't0', rules: [], keepPassing: [], stop: null },
            testRunner: 'node',
          },
        ],
        trialIds: [tEmpty.trialId, tNull.trialId],
        actorEmail: 'admin@acme.example',
        actorRole: 'org_admin',
      });
      expect(started).toMatchObject({ ok: true, queued: 1 });
      expect((await repo.getEvalTrial(tEmpty.trialId))?.recheckState).toBe('waiting');
      expect((await repo.getEvalTrial(tNull.trialId))?.recheckState).toBeNull();

      const hash = crypto.createHash('sha256').update('rtok').digest('hex');
      await repo.setEvalRunnerToken(run.runId, hash, new Date(Date.now() + 60_000).toISOString());
      expect(await repo.verifyEvalRunnerToken(run.runId, hash)).toBe(true);

      // Second start while active is rejected.
      expect(
        await repo.startEvalRecheck({
          runId: run.runId,
          caseUpdates: [],
          trialIds: [tEmpty.trialId],
          actorEmail: 'admin@acme.example',
          actorRole: 'org_admin',
        }),
      ).toEqual({ ok: false, reason: 'already_running' });

      const claimed = await repo.claimNextPendingEvalTrial(run.runId, 'rw1');
      expect(claimed).toMatchObject({
        state: 'claimed',
        trial: { trialId: tEmpty.trialId, status: 'failed', recheckState: 'running', finalDiff: '' },
      });
      expect(await repo.heartbeatEvalTrial(run.runId, tEmpty.trialId, 'rw1', 99)).toBe(true);
      expect(await repo.heartbeatEvalTrial(run.runId, tEmpty.trialId, 'rw2')).toBe(false);

      // Saving a re-check result updates only allowed columns.
      const saved = await repo.saveEvalTrialResult({
        runId: run.runId,
        trialId: tEmpty.trialId,
        workerId: 'rw1',
        status: 'passed',
        errorCode: null,
        failureReason: null,
        compilePassed: true,
        testsPassed: 2,
        testsTotal: 2,
        testsFailedNames: [],
        hallucinationCount: 0,
        hallucinations: [],
        checks: { leaked_secret: { state: 'failed', evidence: ['a.ts:1'] } },
        failureCode: null,
        // Disallowed fields must be ignored.
        costUsd: 0,
        inputTokens: 0,
        stepsCount: 0,
        latencyMs: 0,
        finalDiff: 'overwritten',
        finalOutputText: 'overwritten',
      });
      expect(saved.saved).toBe(true);
      expect(saved.trial).toMatchObject({
        status: 'passed',
        costUsd: 0.42,
        inputTokens: 123,
        stepsCount: 4,
        latencyMs: 5000,
        finalDiff: '',
        finalOutputText: 'Changed nothing.',
        recheckState: null,
        checks: { leaked_secret: { state: 'failed', evidence: ['a.ts:1'] } },
        failureCode: null,
      });

      const finished = await repo.finishEvalRecheckIfDone(run.runId);
      expect(finished).toMatchObject({
        total: 1,
        changed: 1,
        actorEmail: 'admin@acme.example',
        before: { passed: 0, failed: 2, error: 0, skipped: 0 },
        after: { passed: 1, failed: 1, error: 0, skipped: 0 },
      });
      expect(await repo.finishEvalRecheckIfDone(run.runId)).toBeNull();
      expect(await repo.verifyEvalRunnerToken(run.runId, hash)).toBe(false);
    });

    it('creates tasks x settings x attempts and drops repeated settings', async () => {
      const { run } = await createRun({ tasks: 2, settings: [LOW, HIGH, LOW, PLAIN], attempts: 3 });
      expect(run).toMatchObject({
        status: 'queued',
        settings: [LOW, HIGH, PLAIN],
        targetModels: ['m-a', 'm-b'],
        attempts: 3,
        harness: 'agy',
        totalTrials: 18,
        maxCostPerAttemptUsd: 1.5,
        runnerState: null,
      });
      const trials = await repo.listEvalTrials(run.runId);
      expect(trials).toHaveLength(18);
      expect(new Set(trials.map((t) => `${t.caseId}|${t.modelId}|${t.effort}|${t.attempt}`)).size).toBe(18);
    });

    it('hands out attempts by try, then task, then setting', async () => {
      const { suite, run } = await createRun({ attempts: 2, maxBudgetUsd: 100 });
      const caseIds = suite.cases!.map((c) => c.caseId);
      const order: string[] = [];
      for (let i = 0; i < 8; i += 1) {
        const t = await claim(run.runId, `w${i}`);
        order.push(`${t.attempt}/${caseIds.indexOf(t.caseId)}/${t.effort}`);
      }
      expect(order).toEqual([
        '1/0/low', '1/0/high', '1/1/low', '1/1/high',
        '2/0/low', '2/0/high', '2/1/low', '2/1/high',
      ]);
      expect(await repo.claimNextPendingEvalTrial(run.runId, 'w9')).toMatchObject({
        state: 'wait',
        inFlight: 8,
      });
      expect(await repo.getEvalRun(run.runId)).toMatchObject({
        status: 'running',
        runnerState: 'running',
      });
    });

    it('never gives one attempt to two workers', async () => {
      const { run } = await createRun({ tasks: 3, attempts: 2, maxBudgetUsd: 100 });
      const claims = await Promise.all(
        Array.from({ length: 12 }, (_, i) => repo.claimNextPendingEvalTrial(run.runId, `w${i}`)),
      );
      const ids = claims.map((c) => (c.state === 'claimed' ? c.trial.trialId : c.state));
      expect(new Set(ids).size).toBe(12);
    });

    it('takes back an attempt from a lost worker twice, then marks it as an error', async () => {
      const { run } = await createRun({ tasks: 1, settings: [LOW] });
      const { trialId } = await claim(run.runId, 'w1');

      for (const worker of ['w2', 'w3']) {
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 181_000 });
        const res = await repo.claimNextPendingEvalTrial(run.runId, worker);
        expect(res).toMatchObject({ state: 'claimed', recoveredTrialIds: [trialId] });
      }
      // The first worker comes back late and is turned away.
      expect(await repo.heartbeatEvalTrial(run.runId, trialId, 'w1')).toBe(false);
      expect(
        await repo.saveEvalTrialResult({ runId: run.runId, trialId, workerId: 'w1', status: 'passed' }),
      ).toEqual({ saved: false, retrying: false, trial: null });

      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 181_000 });
      expect(await repo.claimNextPendingEvalTrial(run.runId, 'w4')).toEqual({
        state: 'done',
        reason: 'finished',
        recoveredTrialIds: [trialId],
      });
      expect(await repo.getEvalTrial(trialId)).toMatchObject({
        status: 'error',
        errorCode: 'worker_lost',
        failureCode: 'platform_error',
        failureReason: EVAL_WORKER_LOST_REASON,
      });
      expect(await repo.finishEvalRunIfDone(run.runId)).toMatchObject({
        status: 'failed',
        statusReason: 'No attempt could finish.',
        completedTrials: 1,
      });
    });

    /** Moves the clock on without waiting. */
    const later = (ms: number) => {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });
    };

    it.runIf(driver.name === 'sqlite')('counts the last report of a lost attempt, or its whole limit without one', async () => {
      const { run } = await createRun({ tasks: 1, settings: [LOW], maxBudgetUsd: 3, maxCostPerAttemptUsd: 1 });
      await claim(run.runId, 'w1');
      later(200_000);
      const second = await claim(run.runId, 'w2');
      expect(await repo.getEvalRun(run.runId)).toMatchObject({ totalCostUsd: 1 });

      expect(await repo.heartbeatEvalTrial(run.runId, second.trialId, 'w2', 0.25)).toBe(true);
      // A heartbeat without a figure keeps the last one.
      expect(await repo.heartbeatEvalTrial(run.runId, second.trialId, 'w2')).toBe(true);
      later(200_000);
      await claim(run.runId, 'w3');
      expect(await repo.getEvalRun(run.runId)).toMatchObject({ totalCostUsd: 1.25 });

      // Lost for the last time: it ends as an error and still counts.
      later(200_000);
      expect(await repo.claimNextPendingEvalTrial(run.runId, 'w4')).toMatchObject({ state: 'done' });
      expect(await repo.finishEvalRunIfDone(run.runId)).toMatchObject({ status: 'failed', totalCostUsd: 2.25 });
    });

    it('counts attempts that were working when the run was canceled', async () => {
      const { run } = await createRun({ tasks: 3, settings: [LOW], maxCostPerAttemptUsd: 1 });
      const first = await claim(run.runId, 'w1');
      await claim(run.runId, 'w2');
      await repo.heartbeatEvalTrial(run.runId, first.trialId, 'w1', 0.4);
      expect(await repo.cancelEvalRun(run.runId)).toMatchObject({ status: 'canceled', totalCostUsd: 1.4 });
    });

    it.runIf(driver.name === 'sqlite')('shows a run as stopped when all its workers are gone', async () => {
      const { run } = await createRun({ tasks: 2, settings: [LOW] });
      const ids = async () => (await repo.stopQuietEvalRuns()).filter((r) => r.runId === run.runId);
      await repo.updateEvalRun(run.runId, { runnerState: 'starting' });
      later(5 * 60_000);
      expect(await ids(), 'a slow start is not a stop').toEqual([]);

      const trial = await claim(run.runId, 'w1');
      later(170_000);
      expect(await ids()).toEqual([]);
      later(20_000);
      expect(await ids()).toEqual([{ runId: run.runId, recoveredTrialIds: [trial.trialId] }]);
      expect(await ids(), 'reported once').toEqual([]);
      expect(await repo.getEvalRun(run.runId)).toMatchObject({
        status: 'running',
        runnerState: 'stopped',
        statusReason: 'The test runner stopped before the run was done.',
      });
      expect((await repo.listEvalTrials(run.runId)).map((t) => t.status)).toEqual(['pending', 'pending']);

      // A worker that comes back after all.
      await claim(run.runId, 'w1');
      expect(await repo.getEvalRun(run.runId)).toMatchObject({ runnerState: 'running', statusReason: null });

      // A runner that never came up.
      const other = await createRun({ tasks: 1, settings: [LOW] });
      await repo.updateEvalRun(other.run.runId, { runnerState: 'starting' });
      later(11 * 60_000);
      await repo.stopQuietEvalRuns();
      expect(await repo.getEvalRun(other.run.runId)).toMatchObject({ status: 'queued', runnerState: 'stopped' });
      expect(await repo.resumeEvalRun(other.run.runId)).toMatchObject({ runnerState: 'starting', statusReason: null });
      expect((await repo.stopQuietEvalRuns()).map((r) => r.runId)).not.toContain(other.run.runId);
    });

    it('keeps an attempt alive while its worker sends heartbeats', async () => {
      const { run } = await createRun({ tasks: 1, settings: [LOW] });
      const other = await createRun({ tasks: 1, settings: [LOW] });
      const { trialId } = await claim(run.runId, 'w1');
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + (driver.name === 'sqlite' ? 170_000 : 0) });
      expect(await repo.heartbeatEvalTrial(run.runId, trialId, 'w1')).toBe(true);
      expect(await repo.heartbeatEvalTrial(run.runId, trialId, 'w2')).toBe(false);
      expect(await repo.heartbeatEvalTrial(other.run.runId, trialId, 'w1')).toBe(false);
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 100_000 });
      expect(await repo.claimNextPendingEvalTrial(run.runId, 'w2')).toMatchObject({
        state: 'wait',
        recoveredTrialIds: [],
      });
    });

    it('saves a result once, only from the worker and run that hold it', async () => {
      const { run } = await createRun({ tasks: 1, settings: [LOW] });
      const other = await createRun({ tasks: 1, settings: [LOW] });
      const { trialId } = await claim(run.runId, 'w1');
      const result = {
        runId: run.runId,
        trialId,
        workerId: 'w1',
        status: 'failed' as const,
        costUsd: 0.25,
        stepsCount: 7,
        observedEfforts: ['low'],
        testsPassed: 1,
        testsTotal: 2,
        testsFailedNames: ['adds two numbers'],
        errorCode: 'timeout',
      };
      expect((await repo.saveEvalTrialResult({ ...result, workerId: 'w2' })).saved).toBe(false);
      expect((await repo.saveEvalTrialResult({ ...result, runId: other.run.runId })).saved).toBe(false);

      const saved = await repo.saveEvalTrialResult(result);
      expect(saved).toMatchObject({
        saved: true,
        retrying: false,
        trial: {
          status: 'failed',
          stepsCount: 7,
          observedEfforts: ['low'],
          testsFailedNames: ['adds two numbers'],
          errorCode: 'timeout',
        },
      });
      expect((await repo.saveEvalTrialResult({ ...result, status: 'passed' })).saved).toBe(false);
      expect((await repo.getEvalTrial(trialId))?.status).toBe('failed');

      const explained = await repo.updateEvalTrial(trialId, { explanation: 'It ran out of time.' });
      expect(explained).toMatchObject({ explanation: 'It ran out of time.', stepsCount: 7 });

      expect(await repo.finishEvalRunIfDone(run.runId)).toMatchObject({
        status: 'completed',
        runnerState: 'stopped',
        totalCostUsd: 0.25,
        completedTrials: 1,
      });
      expect(await repo.finishEvalRunIfDone(run.runId)).toBeNull();
    });

    it('retries infrastructure errors twice and still counts what they cost', async () => {
      const { run } = await createRun({ tasks: 1, settings: [LOW] });
      const outcomes: boolean[] = [];
      for (let i = 0; i < 3; i += 1) {
        const { trialId } = await claim(run.runId, 'w1');
        const saved = await repo.saveEvalTrialResult({
          runId: run.runId,
          trialId,
          workerId: 'w1',
          status: 'error',
          errorCode: 'infra_error',
          failureReason: 'sandbox failed',
          costUsd: 0.1,
        });
        outcomes.push(saved.retrying);
        expect(await repo.finishEvalRunIfDone(run.runId).then((r) => r?.status ?? null)).toBe(
          i < 2 ? null : 'failed',
        );
      }
      expect(outcomes).toEqual([true, true, false]);
      expect((await repo.getEvalRun(run.runId))?.totalCostUsd).toBeCloseTo(0.3);
      const [trial] = await repo.listEvalTrials(run.runId);
      expect(trial).toMatchObject({ status: 'error', costUsd: 0.1 });
    });

    it('stops at the spend limit, counting attempts still running', async () => {
      const { run } = await createRun({
        tasks: 3,
        settings: [LOW],
        maxBudgetUsd: 1,
        maxCostPerAttemptUsd: 0.4,
      });
      const a = await claim(run.runId, 'w1');
      const b = await claim(run.runId, 'w2');
      // A third attempt could take the total to 1.20.
      expect(await repo.claimNextPendingEvalTrial(run.runId, 'w3')).toMatchObject({ state: 'wait' });
      for (const [trial, workerId] of [[a, 'w1'], [b, 'w2']] as const) {
        await repo.saveEvalTrialResult({
          runId: run.runId,
          trialId: trial.trialId,
          workerId,
          status: 'passed',
          costUsd: 0.35,
        });
      }
      expect(await repo.claimNextPendingEvalTrial(run.runId, 'w1')).toMatchObject({
        state: 'done',
        reason: 'spend_limit',
      });
      expect(await repo.finishEvalRunIfDone(run.runId)).toMatchObject({
        status: 'completed',
        statusReason: EVAL_SPEND_LIMIT_REASON,
        completedTrials: 3,
      });
      expect((await repo.listEvalTrials(run.runId)).map((t) => t.status).sort()).toEqual([
        'passed', 'passed', 'skipped',
      ]);
    });

    it('caps the attempt cost at the run budget so a small run can start', async () => {
      const { run } = await createRun({ tasks: 1, settings: [LOW], maxBudgetUsd: 0.5 });
      expect(run.maxCostPerAttemptUsd).toBe(0.5);
      await claim(run.runId, 'w1');
    });

    it('checks runner tokens and drops them when the run ends', async () => {
      const { run } = await createRun({ tasks: 1, settings: [LOW] });
      const other = await createRun({ tasks: 1, settings: [LOW] });
      const hash = crypto.createHash('sha256').update('token').digest('hex');
      const later = new Date(Date.now() + 3_600_000).toISOString();

      expect(await repo.verifyEvalRunnerToken(run.runId, hash)).toBe(false);
      expect(await repo.verifyEvalRunnerToken(run.runId, '')).toBe(false);
      expect(await repo.setEvalRunnerToken(run.runId, hash, later)).toBe(true);
      expect(await repo.setEvalRunnerToken('missing', hash, later)).toBe(false);
      expect(await repo.verifyEvalRunnerToken(run.runId, hash)).toBe(true);
      expect(await repo.verifyEvalRunnerToken(run.runId, 'f'.repeat(64))).toBe(false);
      expect(await repo.verifyEvalRunnerToken(other.run.runId, hash)).toBe(false);
      expect(JSON.stringify(await repo.getEvalRun(run.runId))).not.toContain(hash);

      await repo.setEvalRunnerToken(run.runId, hash, new Date(Date.now() - 1000).toISOString());
      expect(await repo.verifyEvalRunnerToken(run.runId, hash)).toBe(false);

      await repo.setEvalRunnerToken(run.runId, hash, later);
      await repo.clearEvalRunnerToken(run.runId);
      expect(await repo.verifyEvalRunnerToken(run.runId, hash)).toBe(false);

      await repo.setEvalRunnerToken(run.runId, hash, later);
      await claim(run.runId, 'w1');
      await repo.cancelEvalRun(run.runId);
      expect(await repo.verifyEvalRunnerToken(run.runId, hash)).toBe(false);
      expect((await repo.getEvalRunnerInfo(run.runId))?.tokenExpiresAt).toBeNull();
    });

    it('ends a canceled run for good', async () => {
      const { run } = await createRun({ tasks: 1 });
      const { trialId } = await claim(run.runId, 'w1');
      expect(await repo.cancelEvalRun(run.runId)).toMatchObject({
        status: 'canceled',
        runnerState: 'stopped',
        completedTrials: 2,
      });
      expect(await repo.heartbeatEvalTrial(run.runId, trialId, 'w1')).toBe(false);
      expect(await repo.claimNextPendingEvalTrial(run.runId, 'w1')).toMatchObject({
        state: 'done',
        reason: 'inactive',
      });
      // A late state update must not bring it back.
      expect(await repo.updateEvalRun(run.runId, { runnerExecution: 'exec-1' })).toMatchObject({
        status: 'canceled',
      });
      expect(await repo.resumeEvalRun(run.runId)).toBeNull();
    });

    it('resumes a run whose runner failed to start', async () => {
      const { run } = await createRun({ tasks: 1 });
      await repo.updateEvalRun(run.runId, {
        status: 'failed',
        statusReason: 'The runner job did not start.',
        finishedAt: new Date().toISOString(),
      });
      expect(await repo.getEvalRun(run.runId)).toMatchObject({
        runnerState: 'stopped',
        statusReason: 'The runner job did not start.',
      });
      expect(await repo.resumeEvalRun(run.runId)).toMatchObject({
        status: 'queued',
        runnerState: 'starting',
        statusReason: null,
        finishedAt: null,
      });
      await repo.updateEvalRun(run.runId, { runnerExecution: 'exec-2', harnessVersion: '1.2.3' });
      expect(await repo.getEvalRunnerInfo(run.runId)).toMatchObject({ runnerExecution: 'exec-2' });
      await claim(run.runId, 'w1');
      expect((await repo.getEvalRun(run.runId))?.harnessVersion).toBe('1.2.3');
    });

    it('averages past cost per setting from scored attempts only', async () => {
      const model = `m-${crypto.randomUUID()}`;
      const { run } = await createRun({
        tasks: 4,
        settings: [{ modelId: model, effort: 'low' }],
      });
      const outcomes = [
        { status: 'passed' as const, costUsd: 0.1 },
        { status: 'failed' as const, costUsd: 0.3 },
        { status: 'passed' as const, costUsd: 9, wasDowngraded: true },
      ];
      for (const outcome of outcomes) {
        const { trialId } = await claim(run.runId, 'w1');
        await repo.saveEvalTrialResult({ runId: run.runId, trialId, workerId: 'w1', ...outcome });
      }
      const rows = (await repo.listEvalCostHistory()).filter((r) => r.modelId === model);
      expect(rows).toEqual([
        { modelId: model, effort: 'low', avgCostUsd: expect.closeTo(0.2, 6), attempts: 2 },
      ]);
      const future = await repo.listEvalCostHistory({ sinceIso: '2099-01-01T00:00:00.000Z' });
      expect(future.filter((r) => r.modelId === model)).toEqual([]);
    });

    it('finds the most used setting without test traffic', async () => {
      const event = (patch: Partial<FinOpsEvent>): FinOpsEvent => ({
        eventId: crypto.randomUUID(),
        requestId: crypto.randomUUID(),
        traceId: 't',
        eventTs: '2098-01-02T00:00:00.000Z',
        orgId: crypto.randomUUID(),
        buId: crypto.randomUUID(),
        teamId: crypto.randomUUID(),
        userId: crypto.randomUUID(),
        userEmail: 'dev@acme.example',
        clientSurface: 'antigravity',
        requestedModel: 'm-a',
        servedModel: 'm-a',
        provider: 'google',
        budgetAction: 'ALLOW' as FinOpsEvent['budgetAction'],
        triggeredScope: null,
        wasDowngraded: false,
        inputTokens: 1,
        cachedInputTokens: 0,
        outputTokens: 1,
        thinkingTokens: 0,
        costMicroUsd: 1,
        estimatedUsd: 0.000001,
        cacheSavingsUsd: 0,
        latencyMs: 1,
        httpStatus: 200,
        effort: 'Medium',
        ...patch,
      });
      const add = async (count: number, patch: Partial<FinOpsEvent>) => {
        for (let i = 0; i < count; i += 1) await repo.insertFinOpsEvent(event(patch));
      };
      await add(3, {});
      await add(1, { effort: 'low' });
      await add(5, { effort: 'max', clientSurface: 'ops-eval-runner' });
      await add(5, { effort: 'max', clientSurface: 'ops-model-preflight' });
      await add(5, { effort: 'max', httpStatus: 429 });
      await add(5, { effort: null });
      await add(5, { effort: 'max', eventTs: '2097-01-01T00:00:00.000Z' });

      const since = { sinceIso: '2098-01-01T00:00:00.000Z' };
      expect(await repo.getMostUsedSetting({ ...since, minRequests: 4 })).toEqual({
        setting: { modelId: 'm-a', effort: 'medium' },
        requests: 3,
        requestSharePct: 75,
      });
      expect(await repo.getMostUsedSetting(since)).toBeNull();
      const { events } = await repo.listFinOpsEvents({ fromIso: since.sinceIso, limit: 100 });
      expect(new Set(events.map((e) => e.effort))).toEqual(new Set(['medium', 'low', 'max', null]));
    });
  });
}

describe('upgrading a SQLite database from before effort levels', () => {
  // Copied from the schema on main before this change.
  const OLD_SCHEMA = `
CREATE TABLE IF NOT EXISTS finops_events (
    event_id             TEXT PRIMARY KEY,
    request_id           TEXT NOT NULL UNIQUE,
    trace_id             TEXT NOT NULL,
    event_ts             TEXT NOT NULL,
    org_id               TEXT NOT NULL,
    bu_id                TEXT NOT NULL,
    team_id              TEXT NOT NULL,
    user_id              TEXT NOT NULL,
    user_email           TEXT NOT NULL,
    client_surface       TEXT NOT NULL,
    requested_model      TEXT NOT NULL,
    served_model         TEXT NOT NULL,
    provider             TEXT NOT NULL,
    budget_action        TEXT NOT NULL,
    triggered_scope      TEXT,
    was_downgraded       INTEGER NOT NULL DEFAULT 0,
    input_tokens         INTEGER NOT NULL DEFAULT 0,
    cached_input_tokens  INTEGER NOT NULL DEFAULT 0,
    output_tokens        INTEGER NOT NULL DEFAULT 0,
    thinking_tokens      INTEGER NOT NULL DEFAULT 0,
    cost_micro_usd       INTEGER NOT NULL DEFAULT 0,
    estimated_usd        REAL NOT NULL DEFAULT 0,
    cache_savings_usd    REAL NOT NULL DEFAULT 0,
    latency_ms           INTEGER NOT NULL DEFAULT 0,
    http_status          INTEGER NOT NULL DEFAULT 200,
    auth_method          TEXT,
    error_code           TEXT,
    ttft_ms              INTEGER,
    budget_check_ms      INTEGER,
    model_armor_ms       INTEGER,
    tool_call_count      INTEGER NOT NULL DEFAULT 0,
    tool_names_json      TEXT,
    declared_tool_count  INTEGER,
    tool_schema_est_tokens INTEGER,
    repo_slug            TEXT,
    project_tag          TEXT,
    workflow_type        TEXT,
    conversation_id      TEXT
  );
CREATE TABLE IF NOT EXISTS eval_suites (
    suite_id             TEXT PRIMARY KEY,
    name                 TEXT NOT NULL,
    description          TEXT NOT NULL DEFAULT '',
    source_mode          TEXT NOT NULL CHECK (source_mode IN ('logs_soc', 'logs_telemetry', 'scratch')),
    contains_soc_prompt  INTEGER NOT NULL DEFAULT 0,
    source_bu_id         TEXT,
    expires_at           TEXT,
    created_by           TEXT NOT NULL,
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL
  );
CREATE TABLE IF NOT EXISTS eval_cases (
    case_id                TEXT PRIMARY KEY,
    suite_id               TEXT NOT NULL REFERENCES eval_suites(suite_id) ON DELETE CASCADE,
    title                  TEXT NOT NULL,
    category               TEXT NOT NULL DEFAULT 'custom',
    language               TEXT NOT NULL DEFAULT 'typescript',
    execution_mode         TEXT NOT NULL DEFAULT 'agent_workspace'
                           CHECK (execution_mode IN ('agent_workspace', 'single_shot')),
    prompt_text            TEXT NOT NULL,
    workspace_files_json   TEXT NOT NULL DEFAULT '[]',
    test_code              TEXT,
    allowed_packages_json  TEXT NOT NULL DEFAULT '[]',
    expected_tools_json    TEXT NOT NULL DEFAULT '[]',
    schema_columns_json    TEXT,
    baseline_json          TEXT,
    sort_order             INTEGER NOT NULL DEFAULT 0
  );
CREATE TABLE IF NOT EXISTS eval_runs (
    run_id             TEXT PRIMARY KEY,
    suite_id           TEXT NOT NULL REFERENCES eval_suites(suite_id) ON DELETE CASCADE,
    status             TEXT NOT NULL DEFAULT 'queued'
                       CHECK (status IN ('queued', 'running', 'judging', 'completed', 'failed', 'canceled')),
    target_models_json TEXT NOT NULL DEFAULT '[]',
    judge_model_id     TEXT,
    judge_mode         TEXT NOT NULL DEFAULT 'expert_blind'
                       CHECK (judge_mode IN ('expert_blind', 'deterministic_only')),
    max_turns          INTEGER NOT NULL DEFAULT 6,
    max_budget_usd     REAL NOT NULL DEFAULT 2.0,
    total_trials       INTEGER NOT NULL DEFAULT 0,
    completed_trials   INTEGER NOT NULL DEFAULT 0,
    total_cost_usd     REAL NOT NULL DEFAULT 0,
    verdict_json       TEXT,
    created_by         TEXT NOT NULL,
    bu_id              TEXT,
    created_at         TEXT NOT NULL,
    finished_at        TEXT
  );
CREATE TABLE IF NOT EXISTS eval_trials (
    trial_id            TEXT PRIMARY KEY,
    run_id              TEXT NOT NULL REFERENCES eval_runs(run_id) ON DELETE CASCADE,
    case_id             TEXT NOT NULL REFERENCES eval_cases(case_id) ON DELETE CASCADE,
    model_id            TEXT NOT NULL,
    status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'running', 'passed', 'failed', 'error', 'skipped')),
    claimed_by          TEXT,
    heartbeat_at        TEXT,
    served_model        TEXT,
    was_downgraded      INTEGER NOT NULL DEFAULT 0,
    model_armor_verdict TEXT,
    error_code          TEXT,
    block_category      TEXT,
    turns_count         INTEGER NOT NULL DEFAULT 0,
    tool_calls_count    INTEGER NOT NULL DEFAULT 0,
    tool_errors_count   INTEGER NOT NULL DEFAULT 0,
    input_tokens        INTEGER NOT NULL DEFAULT 0,
    cached_tokens       INTEGER NOT NULL DEFAULT 0,
    output_tokens       INTEGER NOT NULL DEFAULT 0,
    thinking_tokens     INTEGER NOT NULL DEFAULT 0,
    cost_usd            REAL NOT NULL DEFAULT 0,
    latency_ms          REAL NOT NULL DEFAULT 0,
    ttft_ms             REAL,
    compile_passed      INTEGER,
    tests_passed        INTEGER NOT NULL DEFAULT 0,
    tests_total         INTEGER NOT NULL DEFAULT 0,
    hallucination_count INTEGER NOT NULL DEFAULT 0,
    hallucinations_json TEXT NOT NULL DEFAULT '[]',
    deterministic_score REAL,
    judge_score         REAL,
    judge_rubric_json   TEXT,
    composite_score     REAL,
    final_diff          TEXT,
    final_output_text   TEXT,
    failure_reason      TEXT
  );
CREATE TABLE IF NOT EXISTS eval_trial_turns (
    turn_id             TEXT PRIMARY KEY,
    trial_id            TEXT NOT NULL REFERENCES eval_trials(trial_id) ON DELETE CASCADE,
    turn_index          INTEGER NOT NULL,
    request_id          TEXT,
    trace_id            TEXT,
    tool_calls_json     TEXT NOT NULL DEFAULT '[]',
    tool_results_json   TEXT NOT NULL DEFAULT '[]',
    input_tokens        INTEGER NOT NULL DEFAULT 0,
    cached_tokens       INTEGER NOT NULL DEFAULT 0,
    output_tokens       INTEGER NOT NULL DEFAULT 0,
    thinking_tokens     INTEGER NOT NULL DEFAULT 0,
    cost_usd            REAL NOT NULL DEFAULT 0,
    latency_ms          REAL NOT NULL DEFAULT 0,
    model_armor_verdict TEXT
  );
CREATE UNIQUE INDEX idx_eval_trials_run_case_model ON eval_trials (run_id, case_id, model_id);
`;

  it('keeps old runs readable, ends unfinished ones and can start new runs', async () => {
    const file = tempDb();
    const old = new DatabaseSync(file);
    old.exec(OLD_SCHEMA);
    old.exec(`
      INSERT INTO eval_suites VALUES ('es-1', 'Old suite', '', 'scratch', 0, NULL, NULL, 'a@acme.example', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      INSERT INTO eval_cases (case_id, suite_id, title, category, prompt_text) VALUES ('ec-1', 'es-1', 'Old task', 'security', 'p');
      INSERT INTO eval_runs (run_id, suite_id, status, target_models_json, total_trials, completed_trials, total_cost_usd, verdict_json, created_by, created_at, finished_at)
        VALUES ('er-done', 'es-1', 'completed', '["m-a","m-b"]', 2, 2, 0.5, '{"summary":"Use m-a"}', 'a@acme.example', '2026-12-01T00:00:00.000Z', '2026-12-01T01:00:00.000Z');
      INSERT INTO eval_runs (run_id, suite_id, status, target_models_json, total_trials, completed_trials, created_by, created_at)
        VALUES ('er-open', 'es-1', 'running', '["m-a"]', 1, 0, 'a@acme.example', '2026-12-02T00:00:00.000Z');
      INSERT INTO eval_trials (trial_id, run_id, case_id, model_id, status, cost_usd, turns_count) VALUES
        ('et-1', 'er-done', 'ec-1', 'm-a', 'passed', 0.2, 3),
        ('et-2', 'er-done', 'ec-1', 'm-b', 'failed', 0.3, 4),
        ('et-3', 'er-open', 'ec-1', 'm-a', 'pending', 0, 0);
      INSERT INTO eval_trial_turns (turn_id, trial_id, turn_index) VALUES ('ett-1', 'et-1', 0);
      INSERT INTO finops_events (event_id, request_id, trace_id, event_ts, org_id, bu_id, team_id, user_id, user_email, client_surface, requested_model, served_model, provider, budget_action)
        VALUES ('e1', 'r1', 't1', '2026-12-01T00:00:00.000Z', 'o', 'b', 't', 'u', 'dev@acme.example', 'antigravity', 'm-a', 'm-a', 'google', 'ALLOW');
    `);
    old.close();

    // Start twice: the second start must change nothing.
    for (let i = 0; i < 2; i += 1) {
      const repo = new SqliteControlPlaneRepository(file);
      await repo.init();

      expect(await repo.getEvalRun('er-done')).toMatchObject({
        status: 'completed',
        settings: [
          { modelId: 'm-a', effort: 'default' },
          { modelId: 'm-b', effort: 'default' },
        ],
        attempts: 1,
        harness: 'builtin',
        harnessVersion: null,
        runnerState: null,
        totalCostUsd: 0.5,
        finishedAt: '2026-12-01T01:00:00.000Z',
        verdict: { summary: 'Use m-a' },
      });
      const trials = await repo.listEvalTrials('er-done', { includeTurns: true });
      expect(trials).toMatchObject([
        {
          trialId: 'et-1',
          effort: 'default',
          attempt: 1,
          stepsCount: 0,
          observedEfforts: [],
          turnsCount: 3,
          failureCode: null,
          checks: null,
          recheckState: null,
        },
        { trialId: 'et-2', status: 'failed', checks: null, recheckState: null },
      ]);
      expect(trials[0].turns).toHaveLength(1);

      expect(await repo.getEvalRun('er-open')).toMatchObject({
        status: 'failed',
        statusReason: EVAL_BUILTIN_ENDED_REASON,
        finishedAt: expect.any(String),
      });
      expect((await repo.getEvalTrial('et-3'))?.status).toBe('skipped');
      expect(await repo.listEvalCases('es-1')).toMatchObject([
        { jobType: 'security', hiddenTests: [], hiddenTestCount: 0, testRunner: null },
      ]);
      expect((await repo.getEventByTraceId('t1'))?.effort).toBeNull();
      expect(await repo.listEvalCostHistory()).toEqual([]);
      expect(await repo.resumeEvalRun('er-open')).toBeNull();

      const run = await repo.createEvalRun({
        suiteId: 'es-1',
        settings: [LOW, HIGH],
        attempts: 2,
        maxBudgetUsd: 5,
        createdBy: 'a@acme.example',
      });
      expect(await repo.listEvalTrials(run.runId)).toHaveLength(4);
      await repo.close();
    }

    const after = new DatabaseSync(file);
    const indexes = (after.prepare('PRAGMA index_list(eval_trials)').all() as Array<{ name: string }>).map((r) => r.name);
    const trialCols = (after.prepare('PRAGMA table_info(eval_trials)').all() as Array<{ name: string }>).map((r) => r.name);
    const caseCols = (after.prepare('PRAGMA table_info(eval_cases)').all() as Array<{ name: string }>).map((r) => r.name);
    after.close();
    expect(indexes).toContain('idx_eval_trials_attempt');
    expect(indexes).toContain('idx_eval_trials_recheck');
    expect(indexes).not.toContain('idx_eval_trials_run_case_model');
    expect(caseCols).toContain('grading_json');
    for (const col of ['failure_code', 'checks_json', 'recheck_state', 'recheck_claimed_by', 'recheck_heartbeat_at']) {
      expect(trialCols).toContain(col);
    }
  });
});

describe('PostgreSQL statements', () => {
  it('match their parameters in every evaluation method', async () => {
    const repo = new PgControlPlaneRepository('postgres://nobody@127.0.0.1:1/none');
    const sent: string[] = [];
    const run = {
      run_id: 'er-1',
      suite_id: 'es-1',
      status: 'running',
      harness: 'agy',
      target_models_json: ['m-a'],
      settings_json: [LOW],
      max_budget_usd: 5,
      created_at: new Date(),
    };
    const trial = { trial_id: 'et-1', run_id: 'er-1', case_id: 'ec-1', model_id: 'm-a', status: 'running', retry_count: 0 };
    let mode: 'normal' | 'recheck_start' | 'recheck_active' | 'recheck_done' = 'normal';
    const recheckMeta = {
      active: true,
      total: 1,
      changed: 0,
      actorEmail: 'a@acme.example',
      actorRole: 'org_admin',
      before: { passed: 0, failed: 1, error: 0, skipped: 0 },
      retryTrialIds: [],
    };
    const query = async (text: string, params: unknown[] = []) => {
      sent.push(text);
      const used = new Set([...text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      expect([...used].sort((a, b) => a - b), text).toEqual(params.map((_, i) => i + 1));
      expect(text).not.toMatch(/[=(,] ?\?/);
      if (/AS in_flight/.test(text)) {
        return { rows: [{ pending: 1, waiting: 1, in_flight: 0, spent: 0 }], rowCount: 1 };
      }
      if (/SELECT COUNT\(\*\)::int AS cnt FROM eval_trials/.test(text)) {
        return { rows: [{ cnt: mode === 'recheck_active' ? 1 : 0 }], rowCount: 1 };
      }
      if (/SELECT 1 AS ok FROM eval_trials/.test(text)) {
        return { rows: mode === 'recheck_active' ? [{ ok: 1 }] : [], rowCount: mode === 'recheck_active' ? 1 : 0 };
      }
      if (/GROUP BY status/.test(text)) {
        return { rows: [{ status: 'passed', cnt: 1 }], rowCount: 1 };
      }
      if (/AS has_usable_diff/.test(text)) {
        return {
          rows: [
            {
              trial_id: 'et-1',
              case_id: 'ec-1',
              status: mode === 'recheck_done' ? 'passed' : 'failed',
              recheck_state: mode === 'recheck_active' ? 'running' : null,
              has_usable_diff: 1,
              has_checks: 1,
            },
          ],
          rowCount: 1,
        };
      }
      if (/heartbeat_at < /.test(text)) return { rows: [], rowCount: 0 };
      if (/finops_events|AVG\(/.test(text)) return { rows: [], rowCount: 0 };
      if (/AS sum_cost/.test(text)) return { rows: [{ completed_cnt: 0, sum_cost: 0 }], rowCount: 1 };
      if (/claimed_by = \$3 AND status = 'running'/.test(text) && mode === 'recheck_active') {
        return { rows: [], rowCount: 0 };
      }
      if (/FROM eval_trials|UPDATE eval_trials/.test(text)) {
        const row =
          mode === 'recheck_start'
            ? { ...trial, status: 'failed', final_diff: '', recheck_state: null }
            : mode === 'recheck_active'
              ? { ...trial, status: 'failed', final_diff: '', recheck_state: 'running' }
              : mode === 'recheck_done'
                ? { ...trial, status: 'passed', final_diff: '', recheck_state: null }
                : trial;
        return { rows: [row], rowCount: 1 };
      }
      if (/FROM eval_cases/.test(text)) {
        return { rows: [{ case_id: 'ec-1', suite_id: 'es-1', hidden_tests_json: [{ path: 'a', content: 'b' }] }], rowCount: 1 };
      }
      if (/FROM eval_runs|FROM eval_suites/.test(text)) {
        const r =
          mode === 'recheck_start'
            ? { ...run, status: 'completed', recheck_meta_json: null }
            : mode === 'recheck_active' || mode === 'recheck_done'
              ? { ...run, status: 'completed', recheck_meta_json: recheckMeta }
              : run;
        return { rows: [r], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    };
    const pool = (repo as unknown as { pool: Record<string, unknown> }).pool;
    pool.query = query;
    pool.connect = async () => ({ query, release: () => {} });

    const task = {
      caseId: 'ec-1', title: 't', category: 'bug_fix', language: 'typescript',
      executionMode: 'agent_workspace' as const, promptText: 'p', workspaceFiles: [], testCode: null,
      allowedPackages: [], expectedTools: [], baseline: null,
    };
    await repo.createEvalSuite({
      name: 's', description: '', sourceMode: 'scratch', containsSocPrompt: false,
      sourceBuId: null, expiresAt: null, createdBy: 'a', cases: [task],
    });
    await repo.updateEvalSuite('es-1', { cases: [task] });
    await repo.createEvalRun({ suiteId: 'es-1', settings: [LOW, HIGH], attempts: 2, maxBudgetUsd: 5, createdBy: 'a' });
    await repo.updateEvalRun('er-1', {
      status: 'failed', completedTrials: 1, totalCostUsd: 1, verdict: null, finishedAt: null,
      statusReason: 'x', harnessVersion: '1', runnerState: 'stopped', runnerExecution: 'e',
    });
    expect((await repo.claimNextPendingEvalTrial('er-1', 'w1')).state).toBe('claimed');
    expect(await repo.heartbeatEvalTrial('er-1', 'et-1', 'w1')).toBe(true);
    const save = { runId: 'er-1', trialId: 'et-1', workerId: 'w1' };
    expect((await repo.saveEvalTrialResult({ ...save, status: 'passed' })).retrying).toBe(false);
    expect((await repo.saveEvalTrialResult({ ...save, status: 'error' })).retrying).toBe(true);
    await repo.finishEvalRunIfDone('er-1');
    await repo.resumeEvalRun('er-1');
    await repo.cancelEvalRun('er-1');
    await repo.setEvalRunnerToken('er-1', 'a'.repeat(64), new Date().toISOString());
    await repo.verifyEvalRunnerToken('er-1', 'a'.repeat(64));
    await repo.clearEvalRunnerToken('er-1');
    await repo.getEvalRunnerInfo('er-1');
    await repo.listEvalTrials('er-1');
    await repo.listEvalCostHistory();
    await repo.getMostUsedSetting({ sinceIso: new Date().toISOString() });

    mode = 'recheck_start';
    await repo.getEvalRecheckMeta('er-1');
    await repo.listEvalTrialRecheckSummaries('er-1');
    await repo.startEvalRecheck({
      runId: 'er-1',
      caseUpdates: [
        { caseId: 'ec-1', hiddenTests: [{ path: 'a', content: 'b' }], grading: null, testRunner: 'node' },
      ],
      trialIds: ['et-1'],
      actorEmail: 'a@acme.example',
      actorRole: 'org_admin',
      runnerTokenHash: 'b'.repeat(64),
      runnerTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    mode = 'recheck_active';
    await repo.setEvalRecheckExecution('er-1', 'b'.repeat(64), 'exec-1');
    await repo.claimNextPendingEvalTrial('er-1', 'w1');
    await repo.heartbeatEvalTrial('er-1', 'et-1', 'w1');
    await repo.saveEvalTrialResult({ ...save, status: 'passed', checks: {}, failureCode: null });
    await repo.saveEvalTrialResult({ ...save, status: 'error', errorCode: 'infra_error' });
    await repo.saveEvalTrialResult({ ...save, status: 'error', errorCode: 'diff_not_applied' });
    await repo.cancelEvalRecheck('er-1', { expectedTokenHash: 'b'.repeat(64) });
    await repo.cancelEvalRunDetailed('er-1');
    await repo.stopQuietEvalRuns();
    mode = 'recheck_done';
    await repo.finishEvalRecheckIfDone('er-1');
    expect(sent.length).toBeGreaterThan(45);
  });

  it('declares the same evaluation columns in schema.sql, PostgreSQL and SQLite', () => {
    const read = (file: string) => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    const columns = (sql: string, table: string) => {
      const start = sql.indexOf(`CREATE TABLE IF NOT EXISTS ${table} (`);
      return [...sql.slice(start, sql.indexOf('\n);', start) + 1 || undefined).split(/\n\s*\);/)[0].matchAll(/^\s+([a-z_0-9]+)\s+(?:TEXT|INT|REAL|DOUBLE|BOOLEAN|JSONB|TIMESTAMPTZ|BIGINT|NUMERIC|UUID)/gm)]
        .map((m) => m[1])
        .sort();
    };
    const files = [
      read('../db/repository.ts'),
      read('../db/pgRepository.ts'),
      read('../../../../db/schema.sql'),
    ];
    for (const table of ['eval_cases', 'eval_runs', 'eval_trials']) {
      const [sqlite, pg, schema] = files.map((f) => columns(f, table));
      expect(sqlite.length, table).toBeGreaterThan(10);
      expect(pg, table).toEqual(sqlite);
      expect(schema, table).toEqual(sqlite);
    }
  });
});
