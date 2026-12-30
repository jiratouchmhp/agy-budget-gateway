import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DecideTopUpInputSchema,
  formatBlockReason,
  type BudgetAlertEvent,
  type EnforcementScope,
} from '@agy/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgControlPlaneRepository } from '../db/pgRepository.js';
import {
  SqliteControlPlaneRepository,
  type ControlPlaneRepository,
} from '../db/repository.js';

const postgresUrl = process.env.TEST_POSTGRES_URL?.trim() ?? '';
const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-r3-s1-'));
  tempDirs.push(dir);
  return path.join(dir, 'control-plane.db');
}

function makeAlert(overrides: Partial<BudgetAlertEvent> & { alertId: string }): BudgetAlertEvent {
  return {
    eventTs: '2026-12-30T06:00:00.000Z',
    scopeType: 'user_daily',
    scopeId: 'usr-1',
    scopeName: 'Dana Dev',
    thresholdPct: 70,
    actualPct: 72.5,
    spendUsd: 18.12,
    effectiveLimitUsd: 25,
    requestedModel: 'gemini-4-hydrogen',
    actionTaken: 'NOTIFY',
    userEmail: 'dev@acme.example',
    acknowledged: false,
    ...overrides,
  };
}

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

interface DriverHarness {
  name: 'sqlite' | 'postgres';
  skip: boolean;
  setup: () => Promise<{
    repo: ControlPlaneRepository;
    reinit: () => Promise<void>;
    execRaw: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
    countQueriesDuring: <T>(fn: () => Promise<T>) => Promise<{ result: T; count: number }>;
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
            if (/^\s*SELECT\b/i.test(sql) || /^\s*PRAGMA\b/i.test(sql)) {
              return stmt.all(...args) as Record<string, unknown>[];
            }
            stmt.run(...args);
            return [];
          } finally {
            raw.close();
          }
        },
        countQueriesDuring: async <T>(fn: () => Promise<T>) => {
          const db = (repo as unknown as { db: DatabaseSync }).db;
          const origPrepare = db.prepare.bind(db);
          let count = 0;
          (db as unknown as { prepare: DatabaseSync['prepare'] }).prepare = ((sql: string) => {
            count += 1;
            return origPrepare(sql);
          }) as DatabaseSync['prepare'];
          try {
            const result = await fn();
            return { result, count };
          } finally {
            (db as unknown as { prepare: DatabaseSync['prepare'] }).prepare = origPrepare;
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
      const schema = `r3s1_${crypto.randomBytes(4).toString('hex')}`;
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
        countQueriesDuring: async <T>(fn: () => Promise<T>) => {
          const pool = (repo as unknown as { pool: pg.Pool }).pool;
          const origQuery = pool.query.bind(pool);
          let count = 0;
          (pool as unknown as { query: (...args: unknown[]) => unknown }).query = (
            ...args: unknown[]
          ) => {
            count += 1;
            return (origQuery as (...a: unknown[]) => unknown)(...args);
          };
          try {
            const result = await fn();
            return { result, count };
          } finally {
            (pool as unknown as { query: pg.Pool['query'] }).query = origQuery;
          }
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

describe('Release 3 Stage 1 shared smoke checks', () => {
  it('classifies in-flight budget reservation rejections separately from exhausted budgets', () => {
    expect(
      formatBlockReason({ errorCode: 'BUDGET_RESERVED_IN_FLIGHT', triggeredScope: 'user_daily' }),
    ).toEqual({
      category: 'rate_limit',
      label: 'Too many calls are running at once. Try again in a few seconds.',
    });
    expect(
      formatBlockReason({
        errorCode: 'CONCURRENCY_RESERVATION_LIMIT',
        triggeredScope: 'user_daily',
      }),
    ).toEqual({
      category: 'rate_limit',
      label: 'Too many calls are running at once. Try again in a few seconds.',
    });
    expect(
      DecideTopUpInputSchema.parse({ decision: 'approved', newMonthlyCeilingUsd: 2500 })
        .newMonthlyCeilingUsd,
    ).toBe(2500);
  });
});

for (const harness of harnesses) {
  describe.skipIf(harness.skip)(`Release 3 Stage 1 storage (${harness.name})`, () => {
    let repo: ControlPlaneRepository;
    let reinit: () => Promise<void>;
    let execRaw: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
    let countQueriesDuring: <T>(fn: () => Promise<T>) => Promise<{ result: T; count: number }>;
    let cleanup: () => Promise<void>;
    let adminId: string;
    let bu1UserId: string;
    let bu2UserId: string;

    beforeAll(async () => {
      const ctx = await harness.setup();
      repo = ctx.repo;
      reinit = ctx.reinit;
      execRaw = ctx.execRaw;
      countQueriesDuring = ctx.countQueriesDuring;
      cleanup = ctx.cleanup;

      await repo.createOrganization({ orgId: 'org-1', name: 'Acme Corp' });
      await repo.createBusinessUnit({ buId: 'bu-1', orgId: 'org-1', name: 'Core Platform' });
      await repo.createBusinessUnit({ buId: 'bu-2', orgId: 'org-1', name: 'Applied Risk' });
      await repo.createBusinessUnit({ buId: 'bu-3', orgId: 'org-1', name: 'Temporary Unit' });
      await repo.createTeam({
        teamId: 'team-1',
        orgId: 'org-1',
        buId: 'bu-1',
        name: 'Payments',
        managerEmail: 'mgr1@acme.example',
      });
      await repo.createTeam({
        teamId: 'team-2',
        orgId: 'org-1',
        buId: 'bu-2',
        name: 'Fraud',
        managerEmail: 'mgr2@acme.example',
      });
      const admin = await repo.createUser({
        email: 'admin@acme.example',
        displayName: 'Alex Admin',
        orgId: 'org-1',
        buId: 'bu-1',
        teamId: 'team-1',
        role: 'org_admin',
      });
      const u1 = await repo.createUser({
        email: 'dev1@acme.example',
        displayName: 'Dana One',
        orgId: 'org-1',
        buId: 'bu-1',
        teamId: 'team-1',
        role: 'developer',
      });
      const u2 = await repo.createUser({
        email: 'dev2@acme.example',
        displayName: 'Sam Two',
        orgId: 'org-1',
        buId: 'bu-2',
        teamId: 'team-2',
        role: 'developer',
      });
      adminId = admin.userId;
      bu1UserId = u1.userId;
      bu2UserId = u2.userId;
    });

    afterAll(async () => {
      if (cleanup) await cleanup();
    });

    it('runs additive migrations idempotently and backfills dropped Release 3 columns on reinit', async () => {
      await expect(reinit()).resolves.toBeUndefined();

      if (harness.name === 'postgres') {
        await execRaw('DROP INDEX IF EXISTS idx_pg_topups_expiry_warning');
        await execRaw('DROP INDEX IF EXISTS idx_pg_alerts_digest_pending');
        await execRaw('DROP TABLE IF EXISTS alert_channel_deliveries');
        await execRaw(
          'ALTER TABLE ops_settings DROP COLUMN IF EXISTS pending_billing_cycle_start_day, DROP COLUMN IF EXISTS pending_billing_cycle_effective_at',
        );
        await execRaw('ALTER TABLE budget_alerts DROP COLUMN IF EXISTS digest_sent_at');
        await execRaw('ALTER TABLE topup_requests DROP COLUMN IF EXISTS expiry_warning_sent_at');
        await execRaw(
          'ALTER TABLE teams DROP COLUMN IF EXISTS moved_from_bu_id, DROP COLUMN IF EXISTS moved_from_bu_name, DROP COLUMN IF EXISTS moved_at',
        );
      } else {
        await execRaw('DROP INDEX IF EXISTS idx_topups_expiry_warning');
        await execRaw('DROP INDEX IF EXISTS idx_alerts_digest_pending');
        await execRaw('DROP TABLE IF EXISTS alert_channel_deliveries');
        await execRaw('ALTER TABLE ops_settings DROP COLUMN pending_billing_cycle_start_day');
        await execRaw('ALTER TABLE ops_settings DROP COLUMN pending_billing_cycle_effective_at');
        await execRaw('ALTER TABLE budget_alerts DROP COLUMN digest_sent_at');
        await execRaw('ALTER TABLE topup_requests DROP COLUMN expiry_warning_sent_at');
        await execRaw('ALTER TABLE teams DROP COLUMN moved_from_bu_id');
        await execRaw('ALTER TABLE teams DROP COLUMN moved_from_bu_name');
        await execRaw('ALTER TABLE teams DROP COLUMN moved_at');
      }

      await expect(reinit()).resolves.toBeUndefined();
      const ops = await repo.getOpsSettings();
      expect(ops.pendingBillingCycleStartDay).toBeNull();
      expect(ops.pendingBillingCycleEffectiveAt).toBeNull();
    });

    it('persists, preserves, clamps, and clears pending billing cycle start day on ops_settings (#59)', async () => {
      const initial = await repo.getOpsSettings();
      expect(initial.pendingBillingCycleStartDay).toBeNull();
      expect(initial.pendingBillingCycleEffectiveAt).toBeNull();

      const scheduled = await repo.upsertOpsSettings({
        pendingBillingCycleStartDay: 15,
        pendingBillingCycleEffectiveAt: '2027-01-15T00:00:00.000Z',
      });
      expect(scheduled.billingCycleStartDay).toBe(1);
      expect(scheduled.pendingBillingCycleStartDay).toBe(15);
      expect(scheduled.pendingBillingCycleEffectiveAt).toBe('2027-01-15T00:00:00.000Z');

      const preserved = await repo.upsertOpsSettings({ cacheTargetPct: 75 });
      expect(preserved.pendingBillingCycleStartDay).toBe(15);
      expect(preserved.pendingBillingCycleEffectiveAt).toBe('2027-01-15T00:00:00.000Z');

      const clamped = await repo.upsertOpsSettings({ pendingBillingCycleStartDay: 31 });
      expect(clamped.pendingBillingCycleStartDay).toBe(28);

      const cleared = await repo.upsertOpsSettings({
        billingCycleStartDay: 15,
        pendingBillingCycleStartDay: null,
        pendingBillingCycleEffectiveAt: null,
      });
      expect(cleared.billingCycleStartDay).toBe(15);
      expect(cleared.pendingBillingCycleStartDay).toBeNull();
      expect(cleared.pendingBillingCycleEffectiveAt).toBeNull();

      const reloaded = await repo.getOpsSettings();
      expect(reloaded.billingCycleStartDay).toBe(15);
      expect(reloaded.pendingBillingCycleStartDay).toBeNull();
      expect(reloaded.pendingBillingCycleEffectiveAt).toBeNull();
    });

    it('filters listBudgetAlerts by scopeTypes and tracks personal daily digest delivery (#55)', async () => {
      const add = async (
        id: string,
        scopeType: EnforcementScope,
        eventTs: string,
        acknowledged = false,
      ) => {
        const saved = await repo.recordBudgetAlertIfNew(
          `dedup:${id}`,
          makeAlert({ alertId: id, scopeType, eventTs, acknowledged }),
        );
        expect(saved).not.toBeNull();
        expect(saved?.digestSentAt).toBeNull();
      };

      await add('alt-org', 'org_monthly', '2026-12-30T01:00:00.000Z');
      await add('alt-bu', 'bu_monthly', '2026-12-30T01:05:00.000Z');
      await add('alt-team', 'team_monthly', '2026-12-30T01:10:00.000Z');
      await add('alt-user-old', 'user_daily', '2026-12-28T23:59:59.000Z');
      await add('alt-user-daily', 'user_daily', '2026-12-30T02:00:00.000Z');
      await add('alt-user-monthly', 'user_monthly', '2026-12-30T03:00:00.000Z');

      // Simulate many newer personal alerts pushing older team/BU/org alerts past a small limit
      for (let i = 0; i < 12; i += 1) {
        const sec = String(i).padStart(2, '0');
        await add(`alt-flood-${i}`, 'user_daily', `2026-12-30T04:00:${sec}.000Z`, true);
      }

      const empty = await repo.listBudgetAlerts({ scopeTypes: [] });
      expect(empty).toEqual({ alerts: [], total: 0 });

      const sharedAlias = await repo.listBudgetAlerts({
        scopeTypes: ['org', 'bu', 'team'],
        acknowledged: false,
        limit: 5,
      });
      expect(sharedAlias.total).toBe(3);
      expect(sharedAlias.alerts.map((a) => a.alertId)).toEqual(['alt-team', 'alt-bu', 'alt-org']);

      const exactTeam = await repo.listBudgetAlerts({ scopeTypes: ['team_monthly'] });
      expect(exactTeam.total).toBe(1);
      expect(exactTeam.alerts[0]?.alertId).toBe('alt-team');

      const userAlias = await repo.listBudgetAlerts({ scopeTypes: ['user'], limit: 100 });
      expect(userAlias.total).toBe(15);

      const userMonthlyOnly = await repo.listBudgetAlerts({ scopeTypes: ['user_monthly'] });
      expect(userMonthlyOnly.total).toBe(1);
      expect(userMonthlyOnly.alerts[0]?.alertId).toBe('alt-user-monthly');

      const pending = await repo.listPendingPersonalAlertDigest('2026-12-30T00:00:00.000Z');
      expect(pending.length).toBe(14);
      expect(pending[0]?.alertId).toBe('alt-user-daily');
      expect(pending[1]?.alertId).toBe('alt-user-monthly');
      expect(pending.some((a) => a.alertId === 'alt-user-old')).toBe(false);
      expect(pending.some((a) => a.alertId === 'alt-team')).toBe(false);

      const sentAt = '2026-12-30T08:00:00.000Z';
      const marked = await repo.markAlertsDigestSent(
        ['alt-user-daily', 'alt-user-daily', 'alt-user-monthly', 'missing-id'],
        sentAt,
      );
      expect(marked).toBe(2);

      // Idempotent second call does not overwrite original timestamp or recount
      const markedAgain = await repo.markAlertsDigestSent(
        ['alt-user-daily'],
        '2026-12-30T09:00:00.000Z',
      );
      expect(markedAgain).toBe(0);
      expect(await repo.markAlertsDigestSent([], sentAt)).toBe(0);

      const after = await repo.listPendingPersonalAlertDigest('2026-12-30T00:00:00.000Z');
      expect(after.some((a) => a.alertId === 'alt-user-daily')).toBe(false);
      expect(after.some((a) => a.alertId === 'alt-user-monthly')).toBe(false);
      expect(after.length).toBe(12);

      const fetched = await repo.listBudgetAlerts({ scopeTypes: ['user_monthly'] });
      expect(fetched.alerts[0]?.digestSentAt).toBe(sentAt);

      // Chunking beyond 400 IDs works cleanly on both drivers
      const manyIds = Array.from({ length: 450 }, (_, idx) => `nonexistent-${idx}`);
      manyIds.push('alt-flood-0');
      expect(await repo.markAlertsDigestSent(manyIds, sentAt)).toBe(1);
    });

    it('finds, updates, auto-closes by scope, and bulk-closes open anomalies (#56)', async () => {
      await repo.upsertFinOpsAnomaly({
        anomalyId: 'anm-t1-resolved',
        scopeType: 'team',
        scopeId: 'team-1',
        scopeName: 'Payments',
        anomalyType: 'daily_spike',
        severity: 'warning',
        observedUsd: 400,
        baselineUsd: 100,
        zScore: 4,
        status: 'resolved',
        detectedAt: '2026-12-20T00:00:00.000Z',
      });
      await repo.upsertFinOpsAnomaly({
        anomalyId: 'anm-t1-open',
        scopeType: 'team',
        scopeId: 'team-1',
        scopeName: 'Payments',
        anomalyType: 'daily_spike',
        severity: 'warning',
        observedUsd: 500,
        baselineUsd: 120,
        zScore: 4.5,
        status: 'open',
        detailJson: JSON.stringify({ date: '2026-12-29', notified: true }),
        detectedAt: '2026-12-29T00:00:00.000Z',
      });
      await repo.upsertFinOpsAnomaly({
        anomalyId: 'anm-t1-runaway',
        scopeType: 'team',
        scopeId: 'team-1',
        scopeName: 'Payments',
        anomalyType: 'hourly_runaway',
        severity: 'critical',
        observedUsd: 90,
        baselineUsd: 15,
        zScore: 6,
        status: 'open',
        detailJson: '{not-valid-json',
        detectedAt: '2026-12-30T01:00:00.000Z',
      });
      await repo.upsertFinOpsAnomaly({
        anomalyId: 'anm-t1-acked',
        scopeType: 'team',
        scopeId: 'team-1',
        scopeName: 'Payments',
        anomalyType: 'daily_spike',
        severity: 'warning',
        observedUsd: 350,
        baselineUsd: 100,
        zScore: 3.5,
        status: 'acked',
        detectedAt: '2026-12-28T00:00:00.000Z',
      });
      await repo.upsertFinOpsAnomaly({
        anomalyId: 'anm-bu1',
        scopeType: 'bu',
        scopeId: 'bu-1',
        scopeName: 'Core Platform',
        anomalyType: 'daily_spike',
        severity: 'critical',
        observedUsd: 1200,
        baselineUsd: 300,
        zScore: 5,
        status: 'open',
        detailJson: JSON.stringify({ peakDate: '2026-12-30' }),
        detectedAt: '2026-12-30T02:00:00.000Z',
      });
      await repo.upsertFinOpsAnomaly({
        anomalyId: 'anm-u1',
        scopeType: 'user',
        scopeId: bu1UserId,
        scopeName: 'Dana One',
        anomalyType: 'daily_spike',
        severity: 'warning',
        observedUsd: 180,
        baselineUsd: 20,
        zScore: 8,
        status: 'open',
        detectedAt: '2026-12-30T02:30:00.000Z',
      });
      await repo.upsertFinOpsAnomaly({
        anomalyId: 'anm-t2',
        scopeType: 'team',
        scopeId: 'team-2',
        scopeName: 'Fraud',
        anomalyType: 'daily_spike',
        severity: 'warning',
        observedUsd: 600,
        baselineUsd: 200,
        zScore: 4,
        status: 'open',
        detectedAt: '2026-12-30T03:00:00.000Z',
      });
      await repo.upsertFinOpsAnomaly({
        anomalyId: 'anm-u2',
        scopeType: 'user',
        scopeId: bu2UserId,
        scopeName: 'Sam Two',
        anomalyType: 'daily_spike',
        severity: 'warning',
        observedUsd: 160,
        baselineUsd: 20,
        zScore: 7,
        status: 'open',
        detectedAt: '2026-12-30T03:15:00.000Z',
      });
      await repo.upsertFinOpsAnomaly({
        anomalyId: 'anm-org',
        scopeType: 'org',
        scopeId: 'org-1',
        scopeName: 'Acme Corp',
        anomalyType: 'daily_spike',
        severity: 'critical',
        observedUsd: 3000,
        baselineUsd: 800,
        zScore: 5.5,
        status: 'open',
        detectedAt: '2026-12-30T03:30:00.000Z',
      });

      const newestOpen = await repo.findOpenAnomalyByScope('team', 'team-1');
      expect(newestOpen?.anomalyId).toBe('anm-t1-runaway');

      const dailyOpen = await repo.findOpenAnomalyByScope('team', 'team-1', 'daily_spike');
      expect(dailyOpen?.anomalyId).toBe('anm-t1-open');
      expect(await repo.findOpenAnomalyByScope('team', 'missing-team')).toBeNull();

      const updated = await repo.updateAnomalyEvent('anm-t1-open', {
        observedUsd: 775,
        severity: 'critical',
        zScore: 6.2,
        updatedBy: 'spend-scan',
      });
      expect(updated?.observedUsd).toBe(775);
      expect(updated?.baselineUsd).toBe(120);
      expect(updated?.severity).toBe('critical');
      expect(updated?.scopeName).toBe('Payments');
      expect(updated?.updatedBy).toBe('spend-scan');
      expect(await repo.updateAnomalyEvent('missing-anm', { observedUsd: 10 })).toBeNull();

      const closedCount = await repo.closeOpenAnomalyByScope(
        'team',
        'team-1',
        'Spend returned to normal',
        '2026-12-30T05:00:00.000Z',
      );
      expect(closedCount).toBe(2);
      expect(
        await repo.closeOpenAnomalyByScope(
          'team',
          'team-1',
          'Spend returned to normal',
          '2026-12-30T06:00:00.000Z',
        ),
      ).toBe(0);
      expect(await repo.findOpenAnomalyByScope('team', 'team-1')).toBeNull();

      const closedDaily = await repo.getFinOpsAnomalyById('anm-t1-open');
      expect(closedDaily?.status).toBe('resolved');
      expect(closedDaily?.updatedAt).toBe('2026-12-30T05:00:00.000Z');
      expect(JSON.parse(closedDaily?.detailJson ?? '{}')).toEqual({
        date: '2026-12-29',
        notified: true,
        closedReason: 'Spend returned to normal',
        closedBy: 'system',
        closedAt: '2026-12-30T05:00:00.000Z',
      });

      const closedRunaway = await repo.getFinOpsAnomalyById('anm-t1-runaway');
      expect(closedRunaway?.status).toBe('resolved');
      expect(JSON.parse(closedRunaway?.detailJson ?? '{}')).toMatchObject({
        closedReason: 'Spend returned to normal',
      });

      const stillAcked = await repo.getFinOpsAnomalyById('anm-t1-acked');
      expect(stillAcked?.status).toBe('acked');

      // Empty buId closes nothing rather than widening to the whole org
      expect(
        await repo.closeAllOpenAnomalies({
          buId: '',
          closedBy: 'admin@acme.example',
          reason: 'No-op empty scope',
        }),
      ).toBe(0);

      // BU-scoped bulk close closes bu-1 and u1 (team-1 already closed), leaving bu-2 and org open
      const closedBu1 = await repo.closeAllOpenAnomalies({
        buId: 'bu-1',
        closedBy: 'bu1-admin@acme.example',
        reason: 'Reviewed rollout step-up',
      });
      expect(closedBu1).toBe(2);
      expect((await repo.getFinOpsAnomalyById('anm-bu1'))?.status).toBe('resolved');
      expect((await repo.getFinOpsAnomalyById('anm-u1'))?.status).toBe('resolved');
      expect((await repo.getFinOpsAnomalyById('anm-t2'))?.status).toBe('open');
      expect((await repo.getFinOpsAnomalyById('anm-u2'))?.status).toBe('open');
      expect((await repo.getFinOpsAnomalyById('anm-org'))?.status).toBe('open');

      const closedBu1Row = await repo.getFinOpsAnomalyById('anm-bu1');
      expect(closedBu1Row?.updatedBy).toBe('bu1-admin@acme.example');
      expect(JSON.parse(closedBu1Row?.detailJson ?? '{}')).toMatchObject({
        peakDate: '2026-12-30',
        closedReason: 'Reviewed rollout step-up',
        closedBy: 'bu1-admin@acme.example',
      });

      // Org-wide bulk close closes remaining 3 open anomalies (t2, u2, org)
      const closedAll = await repo.closeAllOpenAnomalies({
        closedBy: 'admin@acme.example',
        reason: 'Bulk cleanup',
      });
      expect(closedAll).toBe(3);
      expect(await repo.listFinOpsAnomalies({ status: 'open' })).toEqual([]);
      expect((await repo.getFinOpsAnomalyById('anm-t1-acked'))?.status).toBe('acked');
    });

    it('lists expiring approved shared-pool top-ups and marks expiry warnings idempotently (#62)', async () => {
      const nowIso = '2026-12-15T12:00:00.000Z';
      const withinIso = '2026-12-17T12:00:00.000Z';

      const teamSoon = await repo.createTopUpRequest({
        requesterUserId: adminId,
        scopeType: 'team',
        scopeId: 'team-1',
        requestedUsd: 500,
        durationDays: 7,
        justification: 'Sprint load test',
        status: 'approved',
        approverEmail: 'admin@acme.example',
        decidedAt: '2026-12-10T00:00:00.000Z',
        expiresAt: '2026-12-16T09:00:00.000Z',
      });
      const buBoundary = await repo.createTopUpRequest({
        requesterUserId: adminId,
        scopeType: 'bu',
        scopeId: 'bu-1',
        requestedUsd: 1000,
        durationDays: 7,
        justification: 'Unit migration',
        status: 'approved',
        approverEmail: 'admin@acme.example',
        decidedAt: '2026-12-10T00:00:00.000Z',
        expiresAt: withinIso,
      });
      await repo.createTopUpRequest({
        requesterUserId: adminId,
        scopeType: 'user',
        scopeId: bu1UserId,
        requestedUsd: 50,
        durationDays: 2,
        justification: 'Personal bump',
        status: 'approved',
        approverEmail: 'admin@acme.example',
        decidedAt: '2026-12-15T00:00:00.000Z',
        expiresAt: '2026-12-16T00:00:00.000Z',
      });
      await repo.createTopUpRequest({
        requesterUserId: adminId,
        scopeType: 'team',
        scopeId: 'team-1',
        requestedUsd: 300,
        durationDays: 7,
        justification: 'Already expired',
        status: 'approved',
        approverEmail: 'admin@acme.example',
        decidedAt: '2026-12-01T00:00:00.000Z',
        expiresAt: '2026-12-15T12:00:00.000Z',
      });
      await repo.createTopUpRequest({
        requesterUserId: adminId,
        scopeType: 'team',
        scopeId: 'team-1',
        requestedUsd: 300,
        durationDays: 14,
        justification: 'Still pending',
        status: 'pending',
        expiresAt: '2026-12-16T00:00:00.000Z',
      });
      await repo.createTopUpRequest({
        requesterUserId: adminId,
        scopeType: 'team',
        scopeId: 'team-1',
        requestedUsd: 300,
        durationDays: 30,
        justification: 'Expires much later',
        status: 'approved',
        approverEmail: 'admin@acme.example',
        decidedAt: '2026-12-15T00:00:00.000Z',
        expiresAt: '2026-12-25T00:00:00.000Z',
      });

      const { result: expiring, count } = await countQueriesDuring(() =>
        repo.listExpiringTeamTopUps(withinIso, nowIso),
      );
      expect(count).toBe(1);
      expect(expiring.map((r) => r.requestId)).toEqual([teamSoon.requestId, buBoundary.requestId]);
      expect(expiring[0]?.status).toBe('approved');
      expect(expiring[0]?.scopeName).toBe('Payments');
      expect(expiring[0]?.expiryWarningSentAt).toBeNull();
      expect(expiring[1]?.scopeName).toBe('Core Platform');

      const sentAt = '2026-12-15T12:05:00.000Z';
      expect(await repo.markTopUpExpiryWarningSent(teamSoon.requestId, sentAt)).toBe(true);
      expect(
        await repo.markTopUpExpiryWarningSent(teamSoon.requestId, '2026-12-15T13:00:00.000Z'),
      ).toBe(false);
      expect(await repo.markTopUpExpiryWarningSent('not-a-uuid', sentAt)).toBe(false);

      const reloaded = await repo.getTopUpRequest(teamSoon.requestId);
      expect(reloaded?.expiryWarningSentAt).toBe(sentAt);

      const remaining = await repo.listExpiringTeamTopUps(withinIso, nowIso);
      expect(remaining.map((r) => r.requestId)).toEqual([buBoundary.requestId]);
    });

    it('tracks per-channel alert delivery state and summarizes recent channel health (#69)', async () => {
      expect(await repo.getAlertChannelDeliveries('alt-none')).toEqual({});
      await expect(repo.recordAlertChannelDelivery('', 'slack', 'sent')).rejects.toThrow();

      // Works for arbitrary IDs (including anomaly IDs outside budget_alerts)
      const longErr = 'E'.repeat(2_500);
      const firstFail = await repo.recordAlertChannelDelivery(
        'anm-t1-open',
        '  Slack ',
        'failed',
        longErr,
      );
      expect(firstFail.status).toBe('failed');
      expect(firstFail.error?.length).toBe(2_000);

      await repo.recordAlertChannelDelivery('anm-t1-open', 'teams', 'sent', 'ignored-on-sent');

      const initialMap = await repo.getAlertChannelDeliveries('anm-t1-open');
      expect(initialMap.slack?.status).toBe('failed');
      expect(initialMap.slack?.error?.length).toBe(2_000);
      expect(initialMap.teams).toEqual({
        status: 'sent',
        updatedAt: initialMap.teams.updatedAt,
      });
      expect('error' in initialMap.teams).toBe(false);

      // Retry succeeds and clears stored error
      await repo.recordAlertChannelDelivery('anm-t1-open', 'slack', 'sent');
      const retriedMap = await repo.getAlertChannelDeliveries('anm-t1-open');
      expect(retriedMap.slack?.status).toBe('sent');
      expect('error' in retriedMap.slack).toBe(false);

      // Seed deterministic timestamps for listRecentChannelHealth ordering & windowing
      await repo.recordAlertChannelDelivery('alt-old-fail', 'pagerduty', 'failed', 'Old outage');
      await repo.recordAlertChannelDelivery('alt-s1', 'slack', 'failed', 'HTTP 503');
      await repo.recordAlertChannelDelivery('alt-s2', 'slack', 'sent');
      await repo.recordAlertChannelDelivery('alt-e1', 'email_smtp', 'failed', 'Auth failed');

      if (harness.name === 'postgres') {
        await execRaw(
          'UPDATE alert_channel_deliveries SET updated_at = $1::timestamptz WHERE alert_id = $2 AND channel = $3',
          ['2026-12-01T00:00:00.000Z', 'alt-old-fail', 'pagerduty'],
        );
        await execRaw(
          'UPDATE alert_channel_deliveries SET updated_at = $1::timestamptz WHERE alert_id = $2 AND channel = $3',
          ['2026-12-29T10:00:00.000Z', 'alt-s1', 'slack'],
        );
        await execRaw(
          'UPDATE alert_channel_deliveries SET updated_at = $1::timestamptz WHERE alert_id = $2 AND channel = $3',
          ['2026-12-29T12:00:00.000Z', 'alt-s2', 'slack'],
        );
        await execRaw(
          'UPDATE alert_channel_deliveries SET updated_at = $1::timestamptz WHERE alert_id = $2 AND channel = $3',
          ['2026-12-29T09:00:00.000Z', 'anm-t1-open', 'slack'],
        );
        await execRaw(
          'UPDATE alert_channel_deliveries SET updated_at = $1::timestamptz WHERE alert_id = $2 AND channel = $3',
          ['2026-12-29T11:00:00.000Z', 'alt-e1', 'email_smtp'],
        );
        await execRaw(
          'UPDATE alert_channel_deliveries SET updated_at = $1::timestamptz WHERE alert_id = $2 AND channel = $3',
          ['2026-12-29T08:00:00.000Z', 'anm-t1-open', 'teams'],
        );
      } else {
        await execRaw(
          'UPDATE alert_channel_deliveries SET updated_at = ? WHERE alert_id = ? AND channel = ?',
          ['2026-12-01T00:00:00.000Z', 'alt-old-fail', 'pagerduty'],
        );
        await execRaw(
          'UPDATE alert_channel_deliveries SET updated_at = ? WHERE alert_id = ? AND channel = ?',
          ['2026-12-29T10:00:00.000Z', 'alt-s1', 'slack'],
        );
        await execRaw(
          'UPDATE alert_channel_deliveries SET updated_at = ? WHERE alert_id = ? AND channel = ?',
          ['2026-12-29T12:00:00.000Z', 'alt-s2', 'slack'],
        );
        await execRaw(
          'UPDATE alert_channel_deliveries SET updated_at = ? WHERE alert_id = ? AND channel = ?',
          ['2026-12-29T09:00:00.000Z', 'anm-t1-open', 'slack'],
        );
        await execRaw(
          'UPDATE alert_channel_deliveries SET updated_at = ? WHERE alert_id = ? AND channel = ?',
          ['2026-12-29T11:00:00.000Z', 'alt-e1', 'email_smtp'],
        );
        await execRaw(
          'UPDATE alert_channel_deliveries SET updated_at = ? WHERE alert_id = ? AND channel = ?',
          ['2026-12-29T08:00:00.000Z', 'anm-t1-open', 'teams'],
        );
      }

      const health = await repo.listRecentChannelHealth('2026-12-29T00:00:00.000Z');
      expect(health).toEqual([
        {
          channel: 'email_smtp',
          lastStatus: 'failed',
          lastSuccessAt: null,
          lastFailureAt: '2026-12-29T11:00:00.000Z',
          lastError: 'Auth failed',
          recentFailureCount: 1,
          recentSuccessCount: 0,
        },
        {
          channel: 'slack',
          lastStatus: 'sent',
          lastSuccessAt: '2026-12-29T12:00:00.000Z',
          lastFailureAt: '2026-12-29T10:00:00.000Z',
          lastError: 'HTTP 503',
          recentFailureCount: 1,
          recentSuccessCount: 2,
        },
        {
          channel: 'teams',
          lastStatus: 'sent',
          lastSuccessAt: '2026-12-29T08:00:00.000Z',
          lastFailureAt: null,
          lastError: null,
          recentFailureCount: 0,
          recentSuccessCount: 1,
        },
      ]);
    });

    it('records and preserves team move provenance in updateTeam even after deleting the old BU (#72)', async () => {
      const team = await repo.createTeam({
        teamId: 'team-move',
        orgId: 'org-1',
        buId: 'bu-3',
        name: 'Ledger',
        managerEmail: 'ledger@acme.example',
      });
      expect(team.movedFromBuId).toBeNull();
      expect(team.movedFromBuName).toBeNull();
      expect(team.movedAt).toBeNull();

      // Unrelated edit does not populate move provenance
      const renamed = await repo.updateTeam('team-move', { name: 'Core Ledger' });
      expect(renamed?.movedFromBuId).toBeNull();
      expect(renamed?.movedFromBuName).toBeNull();
      expect(renamed?.movedAt).toBeNull();

      // Moving to another BU captures previous BU ID, snapshot name, and timestamp
      const moved = await repo.updateTeam('team-move', { buId: 'bu-2' });
      expect(moved?.buId).toBe('bu-2');
      expect(moved?.movedFromBuId).toBe('bu-3');
      expect(moved?.movedFromBuName).toBe('Temporary Unit');
      expect(moved?.movedAt).toBeTruthy();
      const firstMovedAt = moved!.movedAt;

      // Subsequent non-move edit preserves provenance unchanged
      const renamedAfterMove = await repo.updateTeam('team-move', { name: 'Core Payments Ledger' });
      expect(renamedAfterMove?.movedFromBuId).toBe('bu-3');
      expect(renamedAfterMove?.movedFromBuName).toBe('Temporary Unit');
      expect(renamedAfterMove?.movedAt).toBe(firstMovedAt);

      // Deleting the old BU keeps the provenance snapshot intact (no FK cascade/failure)
      await repo.deleteBusinessUnit('bu-3');
      const afterDelete = await repo.getTeam('team-move');
      expect(afterDelete?.movedFromBuId).toBe('bu-3');
      expect(afterDelete?.movedFromBuName).toBe('Temporary Unit');
      expect(afterDelete?.movedAt).toBe(firstMovedAt);
    });

    it('clears alert_channel_deliveries during resetAllControlPlaneTables', async () => {
      await repo.recordAlertChannelDelivery('alt-reset-check', 'slack', 'sent');
      await repo.resetAllControlPlaneTables();
      expect(await repo.getAlertChannelDeliveries('alt-reset-check')).toEqual({});
    });
  });
}
