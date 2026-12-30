import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BillingPeriodClosureSchema,
  EvalRunDetailSchema,
  EvalTrialSchema,
  SocAuditEventSchema,
  SocLogsQuerySchema,
  TopUpRequestSchema,
  UpsertBillingPeriodClosureInputSchema,
  type BillingPeriodClosureSnapshot,
  type SocAuditEvent,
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-r2-s1-'));
  tempDirs.push(dir);
  return path.join(dir, 'control-plane.db');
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
            if (/^\s*SELECT\b/i.test(sql)) {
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
      const schema = `r2s1_${crypto.randomBytes(4).toString('hex')}`;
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

describe('Release 2 Stage 1 shared schemas', () => {
  it('validates BillingPeriodClosureSnapshot, SocAuditEvent test flags, and lazy EvalTrial fields', () => {
    const snapshot: BillingPeriodClosureSnapshot = {
      costCenters: [
        {
          costCenter: 'CC-ENG',
          buIds: ['bu-1'],
          buNames: ['Engineering'],
          allocatedBudgetUsd: 1000,
          effectiveBudgetUsd: 1200,
          actualSpendUsd: 950.25,
          varianceUsd: -249.75,
          utilizationPct: 79.19,
          allocationHealth: 'balanced',
        },
      ],
      totalSpendUsd: 950.25,
      totalBudgetUsd: 1200,
      unattributedSpendUsd: 12.5,
      displayCurrency: 'THB',
      exchangeRateToUsd: 33.5,
    };

    const upsert = UpsertBillingPeriodClosureInputSchema.parse({
      billingMonth: '2026-11',
      status: 'locked',
      frozenCurrency: 'THB',
      frozenFxRate: 33.5,
      snapshot,
    });
    expect(upsert.snapshot?.costCenters).toHaveLength(1);

    const soc = SocAuditEventSchema.parse({
      auditId: 'a-1',
      requestId: 'r-1',
      traceId: 't-1',
      eventTs: '2026-12-30T00:00:00.000Z',
      userEmail: 'dev@acme.example',
      buId: 'bu-1',
      teamId: 'team-1',
      servedModel: 'gemini-2.5-pro',
      modelArmorVerdict: 'BLOCKED',
      detectedFindings: ['PROMPT_INJECTION'],
      redactedPromptJson: '{}',
      redactedResponseText: '',
      clientIpHash: null,
      isTest: true,
      isEval: false,
      testActorEmail: 'admin@acme.example',
    });
    expect(soc.isTest).toBe(true);
    expect(soc.testActorEmail).toBe('admin@acme.example');

    expect(SocLogsQuerySchema.parse({ includeTest: 'false', includeEval: '1' })).toMatchObject({
      includeTest: false,
      includeEval: true,
    });

    const trial = EvalTrialSchema.parse({
      trialId: 'tr-1',
      runId: 'run-1',
      caseId: 'case-1',
      modelId: 'm-1',
      status: 'passed',
      hasDiff: true,
      hasFiles: true,
      diffOmitted: true,
      payloadLoaded: false,
    });
    expect(trial.diffOmitted).toBe(true);
    expect(trial.payloadLoaded).toBe(false);

    const runDetail = EvalRunDetailSchema.parse({
      runId: 'run-1',
      suiteId: 'suite-1',
      status: 'completed',
      harness: 'agy',
      targetModels: ['m-1'],
      settings: [{ modelId: 'm-1', effort: 'default' }],
      attempts: 1,
      judgeMode: 'deterministic_only',
      maxBudgetUsd: 5,
      totalTrials: 1,
      completedTrials: 1,
      totalCostUsd: 0.1,
      createdBy: 'admin@acme.example',
      createdAt: '2026-12-30T00:00:00.000Z',
      suite: {
        suiteId: 'suite-1',
        name: 'Suite',
        description: '',
        sourceMode: 'scratch',
        containsSocPrompt: false,
        createdBy: 'admin@acme.example',
        createdAt: '2026-12-30T00:00:00.000Z',
        updatedAt: '2026-12-30T00:00:00.000Z',
      },
      cases: [],
      trials: [trial],
      isLightweight: true,
    });
    expect(runDetail.isLightweight).toBe(true);
    expect(runDetail.trials[0]?.hasDiff).toBe(true);
  });
});

for (const harness of harnesses) {
  describe.skipIf(harness.skip)(`Release 2 Stage 1 storage (${harness.name})`, () => {
    let repo: ControlPlaneRepository;
    let reinit: () => Promise<void>;
    let execRaw: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
    let countQueriesDuring: <T>(fn: () => Promise<T>) => Promise<{ result: T; count: number }>;
    let cleanup: () => Promise<void>;
    let adminId: string;
    let devId: string;
    let dev2Id: string;

    beforeAll(async () => {
      const ctx = await harness.setup();
      repo = ctx.repo;
      reinit = ctx.reinit;
      execRaw = ctx.execRaw;
      countQueriesDuring = ctx.countQueriesDuring;
      cleanup = ctx.cleanup;

      await repo.createOrganization({ orgId: 'org-1', name: 'Acme Corp' });
      await repo.createBusinessUnit({ buId: 'bu-1', orgId: 'org-1', name: 'Engineering' });
      await repo.createTeam({
        teamId: 'team-1',
        orgId: 'org-1',
        buId: 'bu-1',
        name: 'Platform',
        managerEmail: 'admin@acme.example',
      });
      const admin = await repo.createUser({
        email: 'admin@acme.example',
        displayName: 'Alex Admin',
        orgId: 'org-1',
        buId: 'bu-1',
        teamId: 'team-1',
        role: 'org_admin',
      });
      const dev = await repo.createUser({
        email: 'dev@acme.example',
        displayName: 'Dana Dev',
        orgId: 'org-1',
        buId: 'bu-1',
        teamId: 'team-1',
        role: 'developer',
      });
      const dev2 = await repo.createUser({
        email: 'dev2@acme.example',
        displayName: 'Sam Second',
        orgId: 'org-1',
        buId: 'bu-1',
        teamId: 'team-1',
        role: 'developer',
      });
      adminId = admin.userId;
      devId = dev.userId;
      dev2Id = dev2.userId;
    });

    afterAll(async () => {
      if (cleanup) await cleanup();
    });

    it('resolves top-up joins in a single query, guards non-UUIDs, and paginates', async () => {
      const futureIso = '2099-01-01T00:00:00.000Z';
      const userReq = await repo.createTopUpRequest({
        requesterUserId: devId,
        scopeType: 'user',
        scopeId: devId,
        requestedUsd: 15,
        durationDays: 3,
        justification: 'Sprint load test',
        status: 'approved',
        approverEmail: 'admin@acme.example',
        decidedAt: '2026-12-10T10:00:00.000Z',
        expiresAt: futureIso,
        createdAt: '2026-12-10T09:00:00.000Z',
      });
      const teamReq = await repo.createTopUpRequest({
        requesterUserId: adminId,
        scopeType: 'team',
        scopeId: 'team-1',
        requestedUsd: 100,
        durationDays: 7,
        justification: 'Release week',
        createdAt: '2026-12-12T09:00:00.000Z',
      });
      const buReq = await repo.createTopUpRequest({
        requesterUserId: adminId,
        scopeType: 'bu',
        scopeId: 'bu-1',
        requestedUsd: 500,
        durationDays: 7,
        justification: 'Quarter push',
        status: 'approved',
        approverEmail: 'policy:auto_approve',
        decidedAt: '2026-12-11T09:00:00.000Z',
        expiresAt: futureIso,
        createdAt: '2026-12-11T08:00:00.000Z',
      });

      // Raw org-scope row and user-scope row with a non-UUID legacy scope_id
      const orgReqId = crypto.randomUUID();
      const orphanUserReqId = crypto.randomUUID();
      if (harness.name === 'postgres') {
        await execRaw(
          `INSERT INTO topup_requests (request_id, requester_user_id, scope_type, scope_id, requested_usd, duration_days, justification, status, created_at)
           VALUES ($1::uuid, $2::uuid, 'org', 'org-1', 250, 7, 'Org buffer', 'pending', '2026-12-13T00:00:00.000Z'),
                  ($3::uuid, $2::uuid, 'user', 'legacy-non-uuid', 10, 1, 'Legacy scope', 'rejected', '2026-12-09T00:00:00.000Z')`,
          [orgReqId, adminId, orphanUserReqId],
        );
      } else {
        await execRaw(
          `INSERT INTO topup_requests (request_id, requester_user_id, scope_type, scope_id, requested_usd, duration_days, justification, status, created_at)
           VALUES (?, ?, 'org', 'org-1', 250, 7, 'Org buffer', 'pending', '2026-12-13T00:00:00.000Z'),
                  (?, ?, 'user', 'legacy-non-uuid', 10, 1, 'Legacy scope', 'rejected', '2026-12-09T00:00:00.000Z')`,
          [orgReqId, adminId, orphanUserReqId, adminId],
        );
      }

      const { result: all, count } = await countQueriesDuring(() => repo.listTopUpRequests());
      expect(count).toBe(1);
      expect(all).toHaveLength(5);

      const byId = new Map(all.map((r) => [r.requestId, r]));
      expect(byId.get(userReq.requestId)).toMatchObject({
        requesterEmail: 'dev@acme.example',
        requesterName: 'Dana Dev',
        scopeName: 'Dana Dev (dev@acme.example)',
        approverEmail: 'admin@acme.example',
        approverName: 'Alex Admin',
      });
      expect(TopUpRequestSchema.safeParse(byId.get(userReq.requestId)).success).toBe(true);
      expect(byId.get(teamReq.requestId)).toMatchObject({
        scopeName: 'Platform',
        approverName: null,
      });
      expect(byId.get(buReq.requestId)).toMatchObject({
        scopeName: 'Engineering',
        approverName: null,
      });
      expect(byId.get(orgReqId)?.scopeName).toBe('Acme Corp');
      expect(byId.get(orphanUserReqId)?.scopeName).toBe('legacy-non-uuid');

      // Single-row lookup, pagination, count, and non-UUID guards
      expect((await repo.getTopUpRequest(userReq.requestId))?.approverName).toBe('Alex Admin');
      expect(await repo.getTopUpRequest('not-a-uuid')).toBeNull();
      expect(await repo.getUser('not-a-uuid')).toBeNull();
      expect((await repo.getUser(devId))?.email).toBe('dev@acme.example');
      expect(await repo.listTopUpRequests({ requesterUserId: 'not-a-uuid' })).toEqual([]);
      expect(await repo.countTopUpRequests({ requesterUserId: 'not-a-uuid' })).toBe(0);

      const page1 = await repo.listTopUpRequests({ limit: 2, offset: 0 });
      const page2 = await repo.listTopUpRequests({ limit: 2, offset: 2 });
      expect(page1).toHaveLength(2);
      expect(page2).toHaveLength(2);
      expect(page1[0]?.requestId).toBe(orgReqId);
      expect(page1[1]?.requestId).toBe(teamReq.requestId);
      expect(page2[0]?.requestId).toBe(buReq.requestId);
      expect(page2[1]?.requestId).toBe(userReq.requestId);

      expect(await repo.countTopUpRequests()).toBe(5);
      expect(await repo.countTopUpRequests({ scopeType: 'team', scopeId: 'team-1' })).toBe(1);
    });

    it('checks hasAutoApprovedTopUpInPeriod in one query with exact scope, status, and window semantics', async () => {
      const monthStart = '2026-12-01T00:00:00.000Z';
      const nextMonth = '2027-01-01T00:00:00.000Z';

      expect(await repo.hasAutoApprovedTopUpInPeriod({ userId: '', sinceIso: monthStart })).toBe(
        false,
      );
      expect(
        await repo.hasAutoApprovedTopUpInPeriod({ userId: dev2Id, sinceIso: monthStart }),
      ).toBe(false);

      // Rejected request mentioning policy:auto_approve and LIKE-wildcard false positive must not count
      await repo.createTopUpRequest({
        requesterUserId: dev2Id,
        scopeType: 'user',
        scopeId: dev2Id,
        requestedUsd: 50,
        durationDays: 1,
        justification: 'Too high',
        status: 'rejected',
        approverEmail: 'admin@acme.example',
        decisionNote: 'Over policy:auto_approve cap',
        decidedAt: '2026-12-05T00:00:00.000Z',
      });
      await repo.createTopUpRequest({
        requesterUserId: dev2Id,
        scopeType: 'user',
        scopeId: dev2Id,
        requestedUsd: 10,
        durationDays: 1,
        justification: 'Wildcard test',
        status: 'approved',
        approverEmail: 'admin@acme.example',
        decisionNote: 'Approved under policy:autoXapprove',
        decidedAt: '2026-12-05T00:00:00.000Z',
      });
      // Prior-month auto-approval must not count for December
      await repo.createTopUpRequest({
        requesterUserId: dev2Id,
        scopeType: 'user',
        scopeId: dev2Id,
        requestedUsd: 10,
        durationDays: 1,
        justification: 'Last month',
        status: 'approved',
        approverEmail: 'policy:auto_approve',
        decidedAt: '2026-11-30T23:59:59.000Z',
        createdAt: '2026-11-30T23:59:59.000Z',
      });
      expect(
        await repo.hasAutoApprovedTopUpInPeriod({
          userId: dev2Id,
          sinceIso: monthStart,
          untilIso: nextMonth,
        }),
      ).toBe(false);

      // Admin requesting on behalf of dev2 with an expired auto-approval counts for dev2 (not admin)
      await repo.createTopUpRequest({
        requesterUserId: adminId,
        scopeType: 'user',
        scopeId: dev2Id,
        requestedUsd: 10,
        durationDays: 1,
        justification: 'On behalf of dev2',
        status: 'approved',
        approverEmail: 'policy:auto_approve',
        decidedAt: '2026-12-15T12:00:00.000Z',
        expiresAt: '2026-12-16T12:00:00.000Z',
      });

      const { result: found, count } = await countQueriesDuring(() =>
        repo.hasAutoApprovedTopUpInPeriod({
          userId: dev2Id,
          sinceIso: monthStart,
          untilIso: nextMonth,
        }),
      );
      expect(count).toBe(1);
      expect(found).toBe(true);
      expect(
        await repo.hasAutoApprovedTopUpInPeriod({
          userId: adminId,
          sinceIso: monthStart,
        }),
      ).toBe(false);
      // untilIso is exclusive
      expect(
        await repo.hasAutoApprovedTopUpInPeriod({
          userId: dev2Id,
          sinceIso: monthStart,
          untilIso: '2026-12-15T12:00:00.000Z',
        }),
      ).toBe(false);
      // Legacy note-only auto-approval for dev with fallback to createdAt when decidedAt is null
      await repo.createTopUpRequest({
        requesterUserId: devId,
        scopeType: 'user',
        scopeId: devId,
        requestedUsd: 5,
        durationDays: 1,
        justification: 'Legacy note match',
        status: 'expired',
        approverEmail: 'system@acme.example',
        decisionNote: 'Auto-approved by policy:auto_approve',
        decidedAt: null,
        createdAt: '2026-12-02T00:00:00.000Z',
      });
      expect(
        await repo.hasAutoApprovedTopUpInPeriod({
          userId: devId,
          sinceIso: monthStart,
        }),
      ).toBe(true);
      // Respects scopeType (bu-1 auto-approved in previous test)
      expect(
        await repo.hasAutoApprovedTopUpInPeriod({
          userId: 'bu-1',
          scopeType: 'bu',
          sinceIso: monthStart,
        }),
      ).toBe(true);
      expect(
        await repo.hasAutoApprovedTopUpInPeriod({
          userId: 'bu-1',
          scopeType: 'team',
          sinceIso: monthStart,
        }),
      ).toBe(false);
    });

    it('round-trips billing period closure snapshots, preserves on locked update, clears on unlock, and migrates legacy tables', async () => {
      const snapshot: BillingPeriodClosureSnapshot = {
        costCenters: [
          {
            costCenter: 'CC-100',
            buIds: ['bu-1'],
            buNames: ['Engineering'],
            allocatedBudgetUsd: 5000,
            effectiveBudgetUsd: 5500,
            actualSpendUsd: 2732.63,
            varianceUsd: -2767.37,
            utilizationPct: 49.68,
            allocationHealth: 'balanced',
          },
        ],
        totalSpendUsd: 2732.63,
        totalBudgetUsd: 5500,
        unattributedSpendUsd: 0,
        displayCurrency: 'THB',
        exchangeRateToUsd: 33,
        periodStart: '2026-11-01',
        periodEnd: '2026-11-30',
      };

      const locked = await repo.upsertBillingPeriodClosure({
        billingMonth: '2026-11',
        status: 'locked',
        frozenCurrency: 'THB',
        frozenFxRate: 33,
        totalSpendUsd: 2732.63,
        totalBudgetUsd: 5500,
        lockedBy: 'admin@acme.example',
        snapshot,
      });
      expect(locked.snapshot).toEqual(snapshot);
      expect(BillingPeriodClosureSchema.safeParse(locked).success).toBe(true);

      // Updating disputeNotes while locked without passing snapshot preserves it
      const updated = await repo.upsertBillingPeriodClosure({
        billingMonth: '2026-11',
        status: 'locked',
        disputeNotes: 'Reviewed by finance',
      });
      expect(updated.disputeNotes).toBe('Reviewed by finance');
      expect(updated.snapshot).toEqual(snapshot);

      // Unlocking without passing snapshot clears it
      const unlocked = await repo.upsertBillingPeriodClosure({
        billingMonth: '2026-11',
        status: 'open',
      });
      expect(unlocked.snapshot).toBeNull();

      // Legacy row without snapshot column reads as snapshot: null after migration
      await repo.upsertBillingPeriodClosure({
        billingMonth: '2026-10',
        status: 'locked',
        frozenCurrency: 'USD',
        frozenFxRate: 1,
        totalSpendUsd: 100,
        totalBudgetUsd: 200,
      });
      expect((await repo.getBillingPeriodClosure('2026-10'))?.snapshot).toBeNull();

      await execRaw('ALTER TABLE billing_period_closures DROP COLUMN snapshot_json');
      await reinit();
      expect((await repo.getBillingPeriodClosure('2026-10'))?.snapshot).toBeNull();
    });

    it('counts active enrolled devices per user with optional userIds filtering and non-UUID safety', async () => {
      const expires = '2099-01-01T00:00:00.000Z';
      const mkDevice = (userId: string, name: string) =>
        repo.createEnrolledDevice({
          userId,
          deviceName: name,
          os: 'linux',
          arch: 'x64',
          clientVersion: '1.2.0',
          publicJwkJson: '{}',
          jwkThumbprint: `jkt-${crypto.randomUUID()}`,
          refreshTokenHash: crypto.randomUUID(),
          refreshExpiresAt: expires,
        });

      await mkDevice(devId, 'Laptop 1');
      const d2 = await mkDevice(devId, 'Laptop 2');
      await mkDevice(devId, 'Laptop 3');
      await mkDevice(adminId, 'Admin Mac');
      await repo.revokeEnrolledDevice(d2.deviceId, 'replaced');

      const all = await repo.countActiveDevicesByUser();
      expect(all.get(devId)).toBe(2);
      expect(all.get(adminId)).toBe(1);
      expect(all.has(dev2Id)).toBe(false);

      const subset = await repo.countActiveDevicesByUser([devId, devId, dev2Id, 'not-a-uuid']);
      expect(subset.size).toBe(1);
      expect(subset.get(devId)).toBe(2);
      expect(subset.has(adminId)).toBe(false);

      expect((await repo.countActiveDevicesByUser([])).size).toBe(0);
      expect((await repo.countActiveDevicesByUser(['not-a-uuid'])).size).toBe(0);
    });

    it('stores and filters isTest, isEval, and testActorEmail on soc_audit_events and migrates legacy tables', async () => {
      const base = (overrides: Partial<SocAuditEvent>): SocAuditEvent => ({
        auditId: `soc-${crypto.randomUUID()}`,
        requestId: `req-${crypto.randomUUID()}`,
        traceId: `tr-${crypto.randomUUID()}`,
        eventTs: '2026-12-20T12:00:00.000Z',
        userEmail: 'dev@acme.example',
        buId: 'bu-1',
        teamId: 'team-1',
        servedModel: 'gemini-2.5-pro',
        modelArmorVerdict: 'BLOCKED',
        detectedFindings: ['PROMPT_INJECTION'],
        redactedPromptJson: '{"text":"blocked"}',
        redactedResponseText: '',
        clientIpHash: null,
        ...overrides,
      });

      const realEv = base({ auditId: 'soc-real', eventTs: '2026-12-20T12:03:00.000Z' });
      const testEv = base({
        auditId: 'soc-test',
        eventTs: '2026-12-20T12:02:00.000Z',
        isTest: true,
        testActorEmail: '  admin@acme.example  ',
      });
      const evalEv = base({
        auditId: 'soc-eval',
        eventTs: '2026-12-20T12:01:00.000Z',
        isEval: true,
      });

      await repo.insertSocAuditEvent(realEv);
      await repo.insertSocAuditEvent(testEv);
      await repo.insertSocAuditEvent(evalEv);

      expect(await repo.getSocAuditEventById('soc-real')).toMatchObject({
        isTest: false,
        isEval: false,
        testActorEmail: null,
      });
      expect(await repo.getSocAuditEventById('soc-test')).toMatchObject({
        isTest: true,
        isEval: false,
        testActorEmail: 'admin@acme.example',
      });
      expect(await repo.getSocAuditEventById('soc-eval')).toMatchObject({
        isTest: false,
        isEval: true,
        testActorEmail: null,
      });

      // Raw audit log defaults to returning all rows
      const allLogs = await repo.listSocAuditEvents({ fromIso: '2026-12-20T00:00:00.000Z' });
      expect(allLogs.total).toBe(3);

      const noTest = await repo.listSocAuditEvents({
        fromIso: '2026-12-20T00:00:00.000Z',
        includeTest: false,
      });
      expect(noTest.total).toBe(2);
      expect(noTest.events.map((e) => e.auditId)).toEqual(['soc-real', 'soc-eval']);

      const noEval = await repo.listSocAuditEvents({
        fromIso: '2026-12-20T00:00:00.000Z',
        includeEval: false,
      });
      expect(noEval.total).toBe(2);
      expect(noEval.events.map((e) => e.auditId)).toEqual(['soc-real', 'soc-test']);

      const realOnly = await repo.listSocAuditEvents({
        fromIso: '2026-12-20T00:00:00.000Z',
        includeTest: false,
        includeEval: false,
      });
      expect(realOnly.total).toBe(1);
      expect(realOnly.events[0]?.auditId).toBe('soc-real');

      // Security findings metadata (used by Inbox) excludes test & eval by default
      const inboxDefault = await repo.listRecentSocFindingMetadata({
        sinceIso: '2026-12-20T00:00:00.000Z',
      });
      expect(inboxDefault.map((r) => r.auditId)).toEqual(['soc-real']);

      const inboxWithTest = await repo.listRecentSocFindingMetadata({
        sinceIso: '2026-12-20T00:00:00.000Z',
        includeTest: true,
      });
      expect(inboxWithTest.map((r) => r.auditId)).toEqual(['soc-real', 'soc-test']);
      expect(inboxWithTest[1]).toMatchObject({
        isTest: true,
        isEval: false,
        testActorEmail: 'admin@acme.example',
      });

      const inboxAll = await repo.listRecentSocFindingMetadata({
        sinceIso: '2026-12-20T00:00:00.000Z',
        includeTest: true,
        includeEval: true,
      });
      expect(inboxAll.map((r) => r.auditId)).toEqual(['soc-real', 'soc-test', 'soc-eval']);

      // Legacy migration re-adds columns with safe defaults
      await execRaw(
        harness.name === 'postgres'
          ? 'DROP INDEX IF EXISTS idx_pg_soc_real_ts'
          : 'DROP INDEX IF EXISTS idx_soc_real_ts',
      );
      await execRaw('ALTER TABLE soc_audit_events DROP COLUMN is_test');
      await execRaw('ALTER TABLE soc_audit_events DROP COLUMN is_eval');
      await execRaw('ALTER TABLE soc_audit_events DROP COLUMN test_actor_email');
      await reinit();
      expect(await repo.getSocAuditEventById('soc-real')).toMatchObject({
        isTest: false,
        isEval: false,
        testActorEmail: null,
      });
    });

    it('supports lightweight listEvalTrials and full getEvalTrialById lazy loading', async () => {
      const suite = await repo.createEvalSuite({
        name: 'Lazy Suite',
        description: 'Tests lazy payload loading',
        sourceMode: 'scratch',
        containsSocPrompt: false,
        sourceBuId: 'bu-1',
        expiresAt: null,
        createdBy: 'admin@acme.example',
        cases: [
          {
            caseId: 'ec-file',
            title: 'File diff',
            category: 'bug_fix',
            language: 'typescript',
            executionMode: 'agent_workspace',
            promptText: 'Fix bug',
            workspaceFiles: [],
            testCode: null,
            allowedPackages: [],
            expectedTools: [],
            baseline: null,
          },
          {
            caseId: 'ec-plain',
            title: 'Plain diff',
            category: 'bug_fix',
            language: 'typescript',
            executionMode: 'agent_workspace',
            promptText: 'Patch text',
            workspaceFiles: [],
            testCode: null,
            allowedPackages: [],
            expectedTools: [],
            baseline: null,
          },
          {
            caseId: 'ec-empty',
            title: 'Empty diff',
            category: 'bug_fix',
            language: 'typescript',
            executionMode: 'agent_workspace',
            promptText: 'No change',
            workspaceFiles: [],
            testCode: null,
            allowedPackages: [],
            expectedTools: [],
            baseline: null,
          },
        ],
      });
      const run = await repo.createEvalRun({
        suiteId: suite.suiteId,
        settings: [{ modelId: 'm-1', effort: 'default' }],
        attempts: 1,
        maxBudgetUsd: 5,
        createdBy: 'admin@acme.example',
      });
      const trials = await repo.listEvalTrials(run.runId);
      const byCase = new Map(trials.map((t) => [t.caseId, t]));
      const fileTrial = byCase.get('ec-file')!;
      const plainTrial = byCase.get('ec-plain')!;
      const emptyTrial = byCase.get('ec-empty')!;

      const fileDiff = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n';
      await repo.updateEvalTrial(fileTrial.trialId, {
        status: 'passed',
        finalDiff: fileDiff,
        finalOutputText: 'Applied fix to src/a.ts',
        turnsCount: 1,
      });
      await repo.insertEvalTrialTurn({
        trialId: fileTrial.trialId,
        turnIndex: 0,
        toolCalls: [],
        toolResults: [],
        inputTokens: 10,
        cachedTokens: 0,
        outputTokens: 5,
        thinkingTokens: 0,
        costUsd: 0.001,
        latencyMs: 50,
      });
      await repo.updateEvalTrial(plainTrial.trialId, {
        status: 'passed',
        finalDiff: '+just a line',
        finalOutputText: 'Done',
      });
      await repo.updateEvalTrial(emptyTrial.trialId, {
        status: 'failed',
        finalDiff: null,
        finalOutputText: 'No diff emitted',
      });

      const light = await repo.listEvalTrials(run.runId, { includePayload: false });
      const lightByCase = new Map(light.map((t) => [t.caseId, t]));
      expect(lightByCase.get('ec-file')).toMatchObject({
        finalDiff: null,
        finalOutputText: null,
        hasDiff: true,
        hasFiles: true,
        diffOmitted: true,
        payloadLoaded: false,
      });
      expect(lightByCase.get('ec-file')?.turns).toBeUndefined();

      expect(lightByCase.get('ec-plain')).toMatchObject({
        finalDiff: null,
        finalOutputText: null,
        hasDiff: true,
        hasFiles: false,
        diffOmitted: true,
        payloadLoaded: false,
      });
      expect(lightByCase.get('ec-empty')).toMatchObject({
        finalDiff: null,
        finalOutputText: null,
        hasDiff: false,
        hasFiles: false,
        diffOmitted: false,
        payloadLoaded: false,
      });

      const full = await repo.getEvalTrialById(fileTrial.trialId);
      expect(full).toMatchObject({
        trialId: fileTrial.trialId,
        finalDiff: fileDiff,
        finalOutputText: 'Applied fix to src/a.ts',
        hasDiff: true,
        hasFiles: true,
        diffOmitted: false,
        payloadLoaded: true,
      });
      expect(full?.turns).toHaveLength(1);

      expect(await repo.getEvalTrialById('does-not-exist')).toBeNull();
    });
  });
}
