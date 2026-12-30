import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_MODEL_PRICING_MAP,
  EVAL_HARD_MAX_BUDGET_USD,
  computeExpectedAttemptCostUsd,
  computePerAttemptBudgetUsd,
  type EvalSetting,
} from '@agy/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgControlPlaneRepository } from '../db/pgRepository.js';
import {
  EVAL_SPEND_LIMIT_REASON,
  SqliteControlPlaneRepository,
  evalSpendAllowsClaim,
  type ControlPlaneRepository,
} from '../db/repository.js';

const postgresUrl = process.env.TEST_POSTGRES_URL?.trim() ?? '';
const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-r4-s1-'));
  tempDirs.push(dir);
  return path.join(dir, 'control-plane.db');
}

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const MED_A: EvalSetting = { modelId: 'gemini-4-hydrogen', effort: 'medium' };

interface DriverHarness {
  name: 'sqlite' | 'postgres';
  skip: boolean;
  setup: () => Promise<{
    repo: ControlPlaneRepository;
    reinit: () => Promise<void>;
    execRaw: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
    cleanup: () => Promise<void>;
  }>;
}

const harnesses: DriverHarness[] = [
  {
    name: 'sqlite',
    skip: false,
    setup: async () => {
      const dbPath = makeTempDb();
      const repo = new SqliteControlPlaneRepository(dbPath);
      await repo.init();
      return {
        repo,
        reinit: async () => {
          const second = new SqliteControlPlaneRepository(dbPath);
          await second.init();
          await second.close();
        },
        execRaw: async (sql, params = []) => {
          const raw = new DatabaseSync(dbPath);
          try {
            const stmt = raw.prepare(sql);
            const args = params as Array<string | number | null | Uint8Array>;
            if (/^\s*(?:SELECT|PRAGMA)\b/i.test(sql)) {
              return stmt.all(...args) as Record<string, unknown>[];
            }
            stmt.run(...args);
            return [];
          } finally {
            raw.close();
          }
        },
        cleanup: async () => {
          await repo.close();
        },
      };
    },
  },
  {
    name: 'postgres',
    skip: !postgresUrl,
    setup: async () => {
      const schema = `r4s1_${crypto.randomBytes(4).toString('hex')}`;
      const admin = new pg.Client({ connectionString: postgresUrl });
      await admin.connect();
      await admin.query(`CREATE SCHEMA ${schema}`);
      await admin.query(`SET search_path TO ${schema}, public`);
      const scopedUrl = new URL(postgresUrl);
      scopedUrl.searchParams.set('options', `-c search_path=${schema},public`);
      const repo = new PgControlPlaneRepository(scopedUrl.toString());
      await repo.init();
      return {
        repo,
        reinit: async () => {
          const second = new PgControlPlaneRepository(scopedUrl.toString());
          await second.init({ skipIfVersionMatches: false });
          await second.close();
        },
        execRaw: async (sql, params = []) => {
          const res = await admin.query(sql, params);
          return res.rows as Record<string, unknown>[];
        },
        cleanup: async () => {
          await repo.close();
          await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
          await admin.end();
        },
      };
    },
  },
];

describe('Release 4 Stage 1 pure claim holdback helper', () => {
  it('holds back expected cost instead of full worst-case per-attempt cap when supplied', () => {
    const astra = DEFAULT_MODEL_PRICING_MAP['gpt-6.3-astra'];
    const cap = computePerAttemptBudgetUsd(astra, 'medium');
    const expected = computeExpectedAttemptCostUsd(astra, 'standard', 'medium');
    expect(cap).toBeGreaterThan(6);
    expect(expected).toBeLessThan(2.5);
    expect(EVAL_HARD_MAX_BUDGET_USD).toBe(25);

    // Without expectedCostUsd, a 4th worker is blocked on a $10 run with ~$7.76 cap.
    expect(evalSpendAllowsClaim(0, 3, cap, 10)).toBe(false);
    // With expectedCostUsd (~$1.94), 4 workers fit comfortably inside $10, 6th waits.
    expect(evalSpendAllowsClaim(0, 3, cap, 10, expected)).toBe(true);
    expect(evalSpendAllowsClaim(0, 5, cap, 10, expected)).toBe(false);
    // Holdback never exceeds maxCostPerAttemptUsd even if expectedCostUsd is higher.
    expect(evalSpendAllowsClaim(0, 1, 2.0, 4.0, 5.0)).toBe(true);
    // Exhausted budget still denies claims.
    expect(evalSpendAllowsClaim(10.01, 0, cap, 10, 0)).toBe(false);
    // Zero, negative, or NaN expectedCostUsd falls back to maxCostPerAttemptUsd (never $0 holdback).
    expect(evalSpendAllowsClaim(0, 0, 2.0, 1.0, 0)).toBe(false);
    expect(evalSpendAllowsClaim(0, 0, 2.0, 1.0, -0.5)).toBe(false);
    expect(evalSpendAllowsClaim(0, 0, 2.0, 1.0, Number.NaN)).toBe(false);
    expect(evalSpendAllowsClaim(0, 0, 2.0, 2.0, 0)).toBe(true);
  });
});

for (const harness of harnesses) {
  describe.skipIf(harness.skip)(`Release 4 Stage 1 storage (${harness.name})`, () => {
    let repo: ControlPlaneRepository;
    let reinit: () => Promise<void>;
    let execRaw: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
    let cleanup: () => Promise<void>;

    beforeAll(async () => {
      const ctx = await harness.setup();
      repo = ctx.repo;
      reinit = ctx.reinit;
      execRaw = ctx.execRaw;
      cleanup = ctx.cleanup;
    });

    afterAll(async () => {
      if (cleanup) await cleanup();
    });

    async function createSuite(name: string, taskCount = 4) {
      return repo.createEvalSuite({
        name,
        description: 'Stage 1 test suite',
        sourceMode: 'scratch',
        containsSocPrompt: false,
        sourceBuId: null,
        expiresAt: null,
        createdBy: 'admin@acme.example',
        cases: Array.from({ length: taskCount }, (_, i) => ({
          title: `${name} task ${i + 1}`,
          category: 'bug_fix',
          language: 'typescript',
          executionMode: 'agent_workspace' as const,
          promptText: 'Fix the bug.',
          workspaceFiles: [],
          testCode: null,
          allowedPackages: [],
          expectedTools: [],
          baseline: null,
          hiddenTests: [{ path: `tests/t${i}.test.js`, content: 'assert(true);' }],
          testRunner: 'node' as const,
        })),
      });
    }

    it('runs migrations idempotently and allows budget_capped after upgrading legacy CHECK constraint', async () => {
      await expect(reinit()).resolves.toBeUndefined();
      if (harness.name === 'postgres') {
        await execRaw(
          `ALTER TABLE eval_trials DROP CONSTRAINT IF EXISTS eval_trials_status_check;
           ALTER TABLE eval_trials ADD CONSTRAINT eval_trials_status_check
             CHECK (status IN ('pending', 'running', 'passed', 'failed', 'error', 'skipped'));`,
        );
        await expect(reinit()).resolves.toBeUndefined();
        await expect(reinit()).resolves.toBeUndefined();
      } else {
        const fk = await execRaw('PRAGMA foreign_key_check');
        expect(fk).toEqual([]);
      }
    });

    it('soft-archives and restores task sets without deleting runs or trials (#74)', async () => {
      const suite = await createSuite('Archivable suite', 2);
      expect(suite.archivedAt).toBeNull();
      const run = await repo.createEvalRun({
        suiteId: suite.suiteId,
        settings: [MED_A],
        attempts: 1,
        maxBudgetUsd: 5,
        createdBy: 'admin@acme.example',
      });
      const claim = await repo.claimNextPendingEvalTrial(run.runId, 'w1');
      expect(claim.state).toBe('claimed');

      const archivedAt = '2026-12-30T10:15:00.000Z';
      expect(await repo.archiveEvalSuite(suite.suiteId, archivedAt)).toBe(true);
      // Already archived -> idempotent false, timestamp preserved.
      expect(await repo.archiveEvalSuite(suite.suiteId, '2026-12-31T00:00:00.000Z')).toBe(false);
      expect(await repo.archiveEvalSuite('missing-suite', archivedAt)).toBe(false);

      const fetched = await repo.getEvalSuite(suite.suiteId);
      expect(fetched?.archivedAt).toBe(archivedAt);

      const activeList = await repo.listEvalSuites();
      expect(activeList.map((s) => s.suiteId)).not.toContain(suite.suiteId);

      const fullList = await repo.listEvalSuites({ includeArchived: true });
      expect(fullList.find((s) => s.suiteId === suite.suiteId)?.archivedAt).toBe(archivedAt);

      // Historical and in-flight runs + trials stay intact while archived (including listEvalRuns).
      expect((await repo.getEvalRun(run.runId))?.suiteName).toBe('Archivable suite');
      expect((await repo.listEvalRuns({ suiteId: suite.suiteId })).map((r) => r.runId)).toContain(
        run.runId,
      );
      expect(await repo.listEvalTrials(run.runId)).toHaveLength(2);
      if (claim.state === 'claimed') {
        expect(await repo.heartbeatEvalTrial(run.runId, claim.trial.trialId, 'w1', 0.2)).toBe(true);
      }

      expect(await repo.restoreEvalSuite(suite.suiteId)).toBe(true);
      expect(await repo.restoreEvalSuite(suite.suiteId)).toBe(false);
      expect(await repo.restoreEvalSuite('missing-suite')).toBe(false);
      expect((await repo.getEvalSuite(suite.suiteId))?.archivedAt).toBeNull();
      expect((await repo.listEvalSuites()).map((s) => s.suiteId)).toContain(suite.suiteId);
    });

    it('continues a spend-limit-stopped run with a higher limit while keeping finished trials (#73)', async () => {
      const suite = await createSuite('Resumable suite', 4);
      const run = await repo.createEvalRun({
        suiteId: suite.suiteId,
        settings: [MED_A],
        attempts: 1,
        maxBudgetUsd: 1.0,
        maxCostPerAttemptUsd: 0.4,
        createdBy: 'admin@acme.example',
      });

      const c1 = await repo.claimNextPendingEvalTrial(run.runId, 'w1');
      const c2 = await repo.claimNextPendingEvalTrial(run.runId, 'w2');
      expect(c1.state).toBe('claimed');
      expect(c2.state).toBe('claimed');
      if (c1.state !== 'claimed' || c2.state !== 'claimed') return;

      await repo.saveEvalTrialResult({
        runId: run.runId,
        trialId: c1.trial.trialId,
        workerId: 'w1',
        status: 'passed',
        costUsd: 0.35,
      });
      await repo.saveEvalTrialResult({
        runId: run.runId,
        trialId: c2.trial.trialId,
        workerId: 'w2',
        status: 'failed',
        costUsd: 0.35,
      });

      // Next claim hits spend limit and skips the remaining 2 trials.
      expect(await repo.claimNextPendingEvalTrial(run.runId, 'w1')).toMatchObject({
        state: 'done',
        reason: 'spend_limit',
      });
      const stopped = await repo.finishEvalRunIfDone(run.runId);
      expect(stopped).toMatchObject({
        status: 'completed',
        statusReason: EVAL_SPEND_LIMIT_REASON,
        completedTrials: 4,
      });
      expect(stopped?.totalCostUsd).toBeCloseTo(0.7, 5);

      // Cannot resume without raising budget, with a lower/equal budget, or above absolute cap.
      expect(await repo.resumeEvalRun(run.runId)).toBeNull();
      expect(await repo.resumeEvalRun(run.runId, 1.0)).toBeNull();
      expect(await repo.resumeEvalRun(run.runId, 0.5)).toBeNull();
      expect(await repo.resumeEvalRun(run.runId, 501)).toBeNull();
      expect(await repo.resumeEvalRun(run.runId, Number.NaN)).toBeNull();

      // Raising the budget re-queues only the 2 skipped trials and keeps passed/failed & spend intact.
      const resumed = await repo.resumeEvalRun(run.runId, 2.5);
      expect(resumed).toMatchObject({
        status: 'queued',
        maxBudgetUsd: 2.5,
        finishedAt: null,
        statusReason: null,
        runnerState: 'starting',
        completedTrials: 2,
      });
      expect(resumed?.totalCostUsd).toBeCloseTo(0.7, 5);

      const trialsAfter = await repo.listEvalTrials(run.runId);
      expect(trialsAfter.find((t) => t.trialId === c1.trial.trialId)?.status).toBe('passed');
      expect(trialsAfter.find((t) => t.trialId === c2.trial.trialId)?.status).toBe('failed');
      const requeued = trialsAfter.filter(
        (t) => t.trialId !== c1.trial.trialId && t.trialId !== c2.trial.trialId,
      );
      expect(requeued.map((t) => t.status)).toEqual(['pending', 'pending']);
      expect(requeued.every((t) => t.failureReason === null && t.claimedBy === null)).toBe(true);

      // Finish the remaining two trials and confirm no further resume even with a higher cap.
      for (const _ of requeued) {
        const next = await repo.claimNextPendingEvalTrial(run.runId, 'w1');
        expect(next.state).toBe('claimed');
        if (next.state === 'claimed') {
          await repo.saveEvalTrialResult({
            runId: run.runId,
            trialId: next.trial.trialId,
            workerId: 'w1',
            status: 'passed',
            costUsd: 0.3,
          });
        }
      }
      expect(await repo.finishEvalRunIfDone(run.runId)).toMatchObject({
        status: 'completed',
        completedTrials: 4,
      });
      expect(await repo.resumeEvalRun(run.runId, 10)).toBeNull();
      expect((await repo.getEvalRun(run.runId))?.maxBudgetUsd).toBe(2.5);
    });

    it('requeueInterruptedEvalTrials never resets passed, failed, error, budget_capped, blocked, downgraded, or canceled runs', async () => {
      const suite = await createSuite('Selective requeue', 7);
      const run = await repo.createEvalRun({
        suiteId: suite.suiteId,
        settings: [MED_A],
        attempts: 1,
        maxBudgetUsd: 10,
        createdBy: 'admin@acme.example',
      });
      const trials = await repo.listEvalTrials(run.runId);
      await repo.updateEvalTrial(trials[0].trialId, { status: 'passed', costUsd: 0.2 });
      await repo.updateEvalTrial(trials[1].trialId, { status: 'failed', costUsd: 0.2 });
      await repo.updateEvalTrial(trials[2].trialId, { status: 'error', costUsd: 0.1 });
      await repo.updateEvalTrial(trials[3].trialId, {
        status: 'budget_capped',
        errorCode: 'spend_limit',
        costUsd: 1.5,
      });
      await repo.updateEvalTrial(trials[4].trialId, {
        status: 'skipped',
        modelArmorVerdict: 'BLOCKED',
        blockCategory: 'prompt_injection',
      });
      await repo.updateEvalTrial(trials[5].trialId, {
        status: 'skipped',
        wasDowngraded: true,
      });
      await repo.updateEvalTrial(trials[6].trialId, {
        status: 'skipped',
        failureReason: EVAL_SPEND_LIMIT_REASON,
      });

      expect(await repo.requeueInterruptedEvalTrials(run.runId)).toBe(1);
      expect(await repo.requeueInterruptedEvalTrials(run.runId)).toBe(0);

      const byId = new Map((await repo.listEvalTrials(run.runId)).map((t) => [t.trialId, t]));
      expect(byId.get(trials[0].trialId)?.status).toBe('passed');
      expect(byId.get(trials[1].trialId)?.status).toBe('failed');
      expect(byId.get(trials[2].trialId)?.status).toBe('error');
      expect(byId.get(trials[3].trialId)?.status).toBe('budget_capped');
      expect(byId.get(trials[4].trialId)?.status).toBe('skipped');
      expect(byId.get(trials[5].trialId)?.status).toBe('skipped');
      expect(byId.get(trials[6].trialId)).toMatchObject({ status: 'pending', failureReason: null });

      // Canceled runs cannot be requeued or resumed even with a higher budget.
      await repo.cancelEvalRun(run.runId);
      expect(await repo.requeueInterruptedEvalTrials(run.runId)).toBe(0);
      expect(await repo.resumeEvalRun(run.runId, 20)).toBeNull();
    });

    it('uses expectedCostPerAttemptUsd holdback during claim and persists budget_capped status (#78)', async () => {
      const suite = await createSuite('Holdback suite', 6);
      const run = await repo.createEvalRun({
        suiteId: suite.suiteId,
        settings: [{ modelId: 'gpt-6.3-astra', effort: 'medium' }],
        attempts: 1,
        maxBudgetUsd: 10,
        maxCostPerAttemptUsd: 6.0,
        createdBy: 'admin@acme.example',
      });

      // With expectedCostPerAttemptUsd = 1.5, 4 workers can claim concurrently inside $10 (whereas full cap $6 would block worker 2).
      const claimedIds: string[] = [];
      for (let i = 1; i <= 4; i += 1) {
        const res = await repo.claimNextPendingEvalTrial(run.runId, `w${i}`, {
          expectedCostPerAttemptUsd: 1.5,
        });
        expect(res.state).toBe('claimed');
        if (res.state === 'claimed') claimedIds.push(res.trial.trialId);
      }

      // Save one attempt as budget_capped and confirm it counts toward completedTrials and totalCostUsd.
      const saved = await repo.saveEvalTrialResult({
        runId: run.runId,
        trialId: claimedIds[0],
        workerId: 'w1',
        status: 'budget_capped',
        errorCode: 'spend_limit',
        failureCode: 'hit_limit',
        failureReason: 'Stopped at the spend limit for one attempt.',
        costUsd: 6.0,
      });
      expect(saved).toMatchObject({ saved: true, retrying: false, trial: { status: 'budget_capped' } });

      // Now spent = 6.0, inFlight = 3 -> (3 + 1) * 1.5 = 6.0 -> 12.0 > 10.0 -> wait!
      expect(
        await repo.claimNextPendingEvalTrial(run.runId, 'w5', { expectedCostPerAttemptUsd: 1.5 }),
      ).toMatchObject({ state: 'wait', inFlight: 3 });

      const refreshed = await repo.getEvalRun(run.runId);
      expect(refreshed?.completedTrials).toBe(1);
      expect(refreshed?.totalCostUsd).toBeCloseTo(6.0, 5);
    });

    it('accounts for running_cost_usd holdback and rejects zero expectedCostPerAttemptUsd during claim (B1)', async () => {
      const suite = await createSuite('Running cost holdback', 4);
      const run = await repo.createEvalRun({
        suiteId: suite.suiteId,
        settings: [MED_A],
        attempts: 1,
        maxBudgetUsd: 3.0,
        maxCostPerAttemptUsd: 4.0,
        createdBy: 'admin@acme.example',
      });

      // First claim with expectedCostPerAttemptUsd=0.50 succeeds; remainingBudgetUsd=3.0.
      const c1 = await repo.claimNextPendingEvalTrial(run.runId, 'w1', {
        expectedCostPerAttemptUsd: 0.5,
      });
      expect(c1.state).toBe('claimed');
      if (c1.state !== 'claimed') return;
      expect(c1.remainingBudgetUsd).toBeCloseTo(3.0, 5);

      // Report running_cost_usd=2.00 (> holdback 0.50): W2 sees remaining 1.00 and can claim.
      expect(await repo.heartbeatEvalTrial(run.runId, c1.trial.trialId, 'w1', 2.0)).toBe(true);
      const c2 = await repo.claimNextPendingEvalTrial(run.runId, 'w2', {
        expectedCostPerAttemptUsd: 0.5,
      });
      expect(c2.state).toBe('claimed');
      if (c2.state !== 'claimed') return;
      expect(c2.remainingBudgetUsd).toBeCloseTo(1.0, 5);

      // Report running_cost_usd=0.60 on W2: 2.00 + 0.60 + 0.50 = 3.10 > 3.00 -> W3 waits.
      expect(await repo.heartbeatEvalTrial(run.runId, c2.trial.trialId, 'w2', 0.6)).toBe(true);
      expect(
        await repo.claimNextPendingEvalTrial(run.runId, 'w3', { expectedCostPerAttemptUsd: 0.5 }),
      ).toMatchObject({ state: 'wait', inFlight: 2 });

      // Zero expectedCostPerAttemptUsd falls back to maxCostPerAttemptUsd ($3.00) -> denied on fresh run with 1 in-flight.
      expect(
        await repo.claimNextPendingEvalTrial(run.runId, 'w3', { expectedCostPerAttemptUsd: 0 }),
      ).toMatchObject({ state: 'wait', inFlight: 2 });
    });

    it('rejects active queued/running resume inside tx, updates maxCostPerAttemptUsd, and allows failed same-cap retry (I3, I4)', async () => {
      const suite = await createSuite('Transactional resume', 3);
      const run = await repo.createEvalRun({
        suiteId: suite.suiteId,
        settings: [{ modelId: 'gpt-6.3-astra', effort: 'medium' }],
        attempts: 1,
        maxBudgetUsd: 3.0,
        maxCostPerAttemptUsd: 7.5,
        createdBy: 'admin@acme.example',
      });
      expect(run.maxCostPerAttemptUsd).toBe(3.0);

      // Freshly queued run (runnerState null or starting) must be rejected inside transaction.
      expect(await repo.resumeEvalRun(run.runId)).toBeNull();
      await repo.updateEvalRun(run.runId, { runnerState: 'starting' });
      expect(await repo.resumeEvalRun(run.runId)).toBeNull();

      // Active running run must also be rejected inside transaction.
      const claimed = await repo.claimNextPendingEvalTrial(run.runId, 'w1', {
        expectedCostPerAttemptUsd: 1.0,
      });
      expect(claimed.state).toBe('claimed');
      expect(await repo.resumeEvalRun(run.runId)).toBeNull();

      // Mark run stopped-at-limit and verify hardMaxBudgetUsd + maxCostPerAttemptUsd update.
      if (claimed.state === 'claimed') {
        await repo.saveEvalTrialResult({
          runId: run.runId,
          trialId: claimed.trial.trialId,
          workerId: 'w1',
          status: 'passed',
          costUsd: 2.5,
        });
      }
      expect(
        await repo.claimNextPendingEvalTrial(run.runId, 'w1', { expectedCostPerAttemptUsd: 1.0 }),
      ).toMatchObject({ state: 'done', reason: 'spend_limit' });
      await repo.finishEvalRunIfDone(run.runId);

      // Above hardMaxBudgetUsd rejected inside transaction.
      expect(
        await repo.resumeEvalRun(run.runId, 20, { maxCostPerAttemptUsd: 7.5, hardMaxBudgetUsd: 15 }),
      ).toBeNull();

      const raised = await repo.resumeEvalRun(run.runId, 12, {
        maxCostPerAttemptUsd: 7.5,
        hardMaxBudgetUsd: 15,
      });
      expect(raised).toMatchObject({
        status: 'queued',
        maxBudgetUsd: 12,
        maxCostPerAttemptUsd: 7.5,
      });

      // Simulate runner dispatch failure (502): retrying with the exact same cap succeeds when cap > spent.
      await repo.updateEvalRun(run.runId, {
        status: 'failed',
        statusReason: 'The test runner did not start.',
        finishedAt: new Date().toISOString(),
      });
      const retried = await repo.resumeEvalRun(run.runId, 12, { hardMaxBudgetUsd: 12 });
      expect(retried).toMatchObject({
        status: 'queued',
        maxBudgetUsd: 12,
        runnerState: 'starting',
      });
    });
  });
}

describe('Release 4 Stage 1 legacy SQLite upgrade for eval_suites and eval_trials', () => {
  it('upgrades a legacy SQLite DB without archived_at or budget_capped CHECK while keeping eval_trial_turns FK intact', async () => {
    const dbPath = makeTempDb();
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE eval_suites (
        suite_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        source_mode TEXT NOT NULL CHECK (source_mode IN ('logs_soc', 'logs_telemetry', 'scratch')),
        contains_soc_prompt INTEGER NOT NULL DEFAULT 0,
        source_bu_id TEXT,
        expires_at TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE eval_cases (
        case_id TEXT PRIMARY KEY,
        suite_id TEXT NOT NULL REFERENCES eval_suites(suite_id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'custom',
        language TEXT NOT NULL DEFAULT 'typescript',
        execution_mode TEXT NOT NULL DEFAULT 'agent_workspace' CHECK (execution_mode IN ('agent_workspace', 'single_shot')),
        prompt_text TEXT NOT NULL,
        workspace_files_json TEXT NOT NULL DEFAULT '[]',
        test_code TEXT,
        allowed_packages_json TEXT NOT NULL DEFAULT '[]',
        expected_tools_json TEXT NOT NULL DEFAULT '[]',
        schema_columns_json TEXT,
        baseline_json TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE eval_runs (
        run_id TEXT PRIMARY KEY,
        suite_id TEXT NOT NULL REFERENCES eval_suites(suite_id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'judging', 'completed', 'failed', 'canceled')),
        target_models_json TEXT NOT NULL DEFAULT '[]',
        judge_model_id TEXT,
        judge_mode TEXT NOT NULL DEFAULT 'expert_blind' CHECK (judge_mode IN ('expert_blind', 'deterministic_only')),
        max_turns INTEGER NOT NULL DEFAULT 6,
        max_budget_usd REAL NOT NULL DEFAULT 2.0,
        total_trials INTEGER NOT NULL DEFAULT 0,
        completed_trials INTEGER NOT NULL DEFAULT 0,
        total_cost_usd REAL NOT NULL DEFAULT 0,
        verdict_json TEXT,
        created_by TEXT NOT NULL,
        bu_id TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE TABLE eval_trials (
        trial_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES eval_runs(run_id) ON DELETE CASCADE,
        case_id TEXT NOT NULL REFERENCES eval_cases(case_id) ON DELETE CASCADE,
        model_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'passed', 'failed', 'error', 'skipped')),
        claimed_by TEXT,
        heartbeat_at TEXT,
        served_model TEXT,
        was_downgraded INTEGER NOT NULL DEFAULT 0,
        model_armor_verdict TEXT,
        error_code TEXT,
        block_category TEXT,
        turns_count INTEGER NOT NULL DEFAULT 0,
        tool_calls_count INTEGER NOT NULL DEFAULT 0,
        tool_errors_count INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        thinking_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        latency_ms REAL NOT NULL DEFAULT 0,
        ttft_ms REAL,
        compile_passed INTEGER,
        tests_passed INTEGER NOT NULL DEFAULT 0,
        tests_total INTEGER NOT NULL DEFAULT 0,
        hallucination_count INTEGER NOT NULL DEFAULT 0,
        hallucinations_json TEXT NOT NULL DEFAULT '[]',
        deterministic_score REAL,
        judge_score REAL,
        judge_rubric_json TEXT,
        composite_score REAL,
        final_diff TEXT,
        final_output_text TEXT,
        failure_reason TEXT
      );
      CREATE TABLE eval_trial_turns (
        turn_id TEXT PRIMARY KEY,
        trial_id TEXT NOT NULL REFERENCES eval_trials(trial_id) ON DELETE CASCADE,
        turn_index INTEGER NOT NULL
      );
      INSERT INTO eval_suites VALUES ('es-old', 'Legacy', '', 'scratch', 0, NULL, NULL, 'a@acme.example', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      INSERT INTO eval_cases (case_id, suite_id, title, prompt_text) VALUES ('ec-old', 'es-old', 'Legacy task', 'Fix');
      INSERT INTO eval_runs (run_id, suite_id, status, created_by, created_at) VALUES ('er-old', 'es-old', 'completed', 'a@acme.example', '2026-12-01T00:00:00.000Z');
      INSERT INTO eval_trials (trial_id, run_id, case_id, model_id, status) VALUES ('et-old', 'er-old', 'ec-old', 'm-a', 'passed');
      INSERT INTO eval_trial_turns (turn_id, trial_id, turn_index) VALUES ('ett-old', 'et-old', 0);
    `);
    raw.close();

    const repo = new SqliteControlPlaneRepository(dbPath);
    await repo.init();
    expect(await repo.archiveEvalSuite('es-old', '2026-12-30T12:00:00.000Z')).toBe(true);
    expect((await repo.updateEvalTrial('et-old', { status: 'budget_capped' }))?.status).toBe('budget_capped');
    await repo.close();

    const verify = new DatabaseSync(dbPath);
    expect(verify.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    const fkList = verify.prepare('PRAGMA foreign_key_list(eval_trial_turns)').all() as Array<{ table: string }>;
    expect(fkList.map((r) => r.table)).toEqual(['eval_trials']);
    const turnCount = verify.prepare('SELECT COUNT(*) AS cnt FROM eval_trial_turns').get() as { cnt: number };
    expect(turnCount.cnt).toBe(1);
    verify.close();
  });
});
