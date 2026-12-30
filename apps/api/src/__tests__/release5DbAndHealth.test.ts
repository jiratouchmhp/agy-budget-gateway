import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import {
  CURRENT_SCHEMA_VERSION,
  DEFAULT_PG_INIT_LOCK_TIMEOUT_MS,
  DEFAULT_PG_INIT_RETRY_DELAYS_MS,
  PG_SCHEMA_META_TABLE,
  PgControlPlaneRepository,
  computePgSchemaVersion,
} from '../db/pgRepository.js';
import {
  SqliteControlPlaneRepository,
  type ControlPlaneRepository,
} from '../db/repository.js';
import { runIdpSyncJob } from '../idpSyncJob.js';
import { runMaintenanceJob } from '../maintenanceJob.js';
import type { AppServices } from '../routes/context.js';
import {
  BQ_DROPPED_ROWS_KEY_PREFIX,
  getLast7UtcDateKeys,
  readUsageRowGap,
} from '../routes/models.js';
import { buildApp } from '../server.js';
import { BudgetEngine } from '../services/budgetEngine.js';
import { syncInheritedMemberAllowances } from '../services/memberAllowanceSync.js';

const postgresUrl = process.env.TEST_POSTGRES_URL?.trim() ?? '';
const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-r5-db-'));
  tempDirs.push(dir);
  return path.join(dir, 'control-plane.db');
}

function createMockRedis() {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();
  const sets = new Map<string, Set<string>>();
  const lists = new Map<string, string[]>();
  const mgetCalls: string[][] = [];

  const mockRedis = {
    ping: async () => 'PONG',
    get: async (key: string) => kv.get(key) ?? null,
    set: async (key: string, value: string, ...args: unknown[]) => {
      if (args.includes('NX') && kv.has(key)) return null;
      kv.set(key, value);
      return 'OK';
    },
    mget: async (...keys: string[]) => {
      mgetCalls.push(keys);
      return keys.map((k) => kv.get(k) ?? null);
    },
    del: async (...keys: string[]) => {
      let count = 0;
      for (const k of keys) {
        if (kv.delete(k) || hashes.delete(k) || sets.delete(k) || lists.delete(k)) count += 1;
      }
      return count;
    },
    hset: async (key: string, fields: Record<string, string>) => {
      hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
      return Object.keys(fields).length;
    },
    hgetall: async (key: string) => ({ ...(hashes.get(key) ?? {}) }),
    sadd: async (key: string, ...members: string[]) => {
      const s = sets.get(key) ?? new Set<string>();
      for (const m of members) s.add(m);
      sets.set(key, s);
      return members.length;
    },
    srem: async (key: string, ...members: string[]) => {
      const s = sets.get(key);
      if (!s) return 0;
      let n = 0;
      for (const m of members) if (s.delete(m)) n += 1;
      return n;
    },
    smembers: async (key: string) => Array.from(sets.get(key) ?? []),
    lrange: async (key: string, start: number, stop: number) => {
      const items = lists.get(key) ?? [];
      return stop < 0 ? items.slice(start) : items.slice(start, stop + 1);
    },
    lpush: async (key: string, ...vals: string[]) => {
      const items = lists.get(key) ?? [];
      items.unshift(...vals);
      lists.set(key, items);
      return items.length;
    },
    ltrim: async () => 'OK',
    expire: async () => 1,
    script: async () => 'sha-mock',
    eval: async () => 1,
    evalsha: async () => ['ALLOW', '', 0, ''],
    scan: async () => ['0', [] as string[]],
    pipeline: () => {
      const api = {
        hset: () => api,
        set: () => api,
        del: () => api,
        sadd: () => api,
        expire: () => api,
        exec: async () => [],
      };
      return api;
    },
    quit: async () => 'OK',
    disconnect: () => {},
  } as unknown as Redis;

  return { mockRedis, kv, mgetCalls };
}

async function createIsolatedPgSchema() {
  const schema = `r5_${crypto.randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: postgresUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.query(`SET search_path TO ${schema}, public`);
  const scopedUrl = new URL(postgresUrl);
  scopedUrl.searchParams.set('options', `-c search_path=${schema},public`);
  return {
    schema,
    scopedUrl: scopedUrl.toString(),
    admin,
    cleanup: async () => {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    },
  };
}

function spyPgStatements(repo: PgControlPlaneRepository): string[] {
  const executed: string[] = [];
  const pool = (repo as unknown as { pool: pg.Pool }).pool;
  const wrapClient = (client: pg.PoolClient) => {
    const wrapped = client as unknown as { __r5Wrapped?: boolean; query: (...a: unknown[]) => unknown };
    if (wrapped.__r5Wrapped) return;
    wrapped.__r5Wrapped = true;
    const origClientQuery = client.query.bind(client);
    wrapped.query = (...qArgs: unknown[]) => {
      const text =
        typeof qArgs[0] === 'string' ? qArgs[0] : (qArgs[0] as { text?: string })?.text ?? '';
      executed.push(text);
      return (origClientQuery as (...a: unknown[]) => unknown)(...qArgs);
    };
  };
  // `pg-pool` emits `acquire` for every checkout (both `pool.query` and `pool.connect`),
  // so wrapping only `client.query` records each executed SQL statement exactly once.
  pool.on('acquire', wrapClient);
  return executed;
}

afterEach(() => {
  delete process.env.SKIP_SCHEMA_INIT;
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Release 5 #88 (db4): PostgreSQL schema version skip and lock_timeout retry', () => {
  it('uses expected lock_timeout defaults and hashes normalized DDL deterministically', () => {
    expect(DEFAULT_PG_INIT_LOCK_TIMEOUT_MS).toBe(2_000);
    expect(DEFAULT_PG_INIT_RETRY_DELAYS_MS).toEqual([500, 1_000, 2_000, 4_000]);
    expect(CURRENT_SCHEMA_VERSION).toMatch(/^pg-v1-[0-9a-f]{64}$/);
    expect(computePgSchemaVersion('CREATE TABLE   foo (\n  id INT\n);')).toBe(
      computePgSchemaVersion('CREATE TABLE foo ( id INT );'),
    );
    expect(computePgSchemaVersion('CREATE TABLE foo (id INT);')).not.toBe(
      computePgSchemaVersion('CREATE TABLE foo (id BIGINT);'),
    );
  });

  const pgDescribe = postgresUrl ? describe : describe.skip;

  pgDescribe('live PostgreSQL 16', () => {
    it('skips all DDL and advisory locking on subsequent init() when schema_version matches', async () => {
      const ctx = await createIsolatedPgSchema();
      const first = new PgControlPlaneRepository(ctx.scopedUrl);
      const second = new PgControlPlaneRepository(ctx.scopedUrl);
      const third = new PgControlPlaneRepository(ctx.scopedUrl);
      try {
        await first.init();
        const metaRows = await ctx.admin.query(
          `SELECT id, schema_version FROM ${PG_SCHEMA_META_TABLE}`,
        );
        expect(metaRows.rows).toEqual([{ id: 'default', schema_version: CURRENT_SCHEMA_VERSION }]);

        // Drop a column manually while keeping agy_schema_meta matching to prove default init skips DDL.
        await ctx.admin.query('ALTER TABLE ops_settings DROP COLUMN seat_price_confirmed');
        const secondSql = spyPgStatements(second);
        await second.init();
        expect(
          secondSql.some((s) => /\b(CREATE|ALTER|DROP)\s+(TABLE|INDEX|EXTENSION)\b/i.test(s)),
        ).toBe(false);
        expect(secondSql.some((s) => /pg_advisory_lock/i.test(s))).toBe(false);

        const missingCol = await ctx.admin.query(
          `SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'ops_settings' AND column_name = 'seat_price_confirmed'`,
          [ctx.schema],
        );
        expect(missingCol.rows).toHaveLength(0);

        // Explicit skipIfVersionMatches: false re-runs DDL and restores the column.
        await third.init({ skipIfVersionMatches: false });
        const restoredCol = await ctx.admin.query(
          `SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'ops_settings' AND column_name = 'seat_price_confirmed'`,
          [ctx.schema],
        );
        expect(restoredCol.rows).toHaveLength(1);
      } finally {
        await third.close();
        await second.close();
        await first.close();
        await ctx.cleanup();
      }
    });

    it('skips DDL with skipSchemaInit only when schema_version matches, and runs init() on empty, stale, or legacy schemas', async () => {
      const ctx = await createIsolatedPgSchema();
      const emptyJobRepo = new PgControlPlaneRepository(ctx.scopedUrl);
      const matchedJobRepo = new PgControlPlaneRepository(ctx.scopedUrl);
      const envJobRepo = new PgControlPlaneRepository(ctx.scopedUrl);
      const staleJobRepo = new PgControlPlaneRepository(ctx.scopedUrl);
      const legacyJobRepo = new PgControlPlaneRepository(ctx.scopedUrl);
      try {
        // Completely empty DB -> skipSchemaInit still initializes schema cleanly.
        await emptyJobRepo.init({ skipSchemaInit: true });
        const metaRows = await ctx.admin.query(
          `SELECT schema_version FROM ${PG_SCHEMA_META_TABLE} WHERE id = 'default'`,
        );
        expect(metaRows.rows[0]?.schema_version).toBe(CURRENT_SCHEMA_VERSION);

        // Matching version -> skipSchemaInit skips all DDL & advisory locking with no warning
        // (even when skipIfVersionMatches is false, proving skipSchemaInit itself skipped).
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const matchedSql = spyPgStatements(matchedJobRepo);
        await matchedJobRepo.init({ skipSchemaInit: true, skipIfVersionMatches: false });
        expect(
          matchedSql.some((s) => /\b(CREATE|ALTER|DROP)\s+(TABLE|INDEX|EXTENSION)\b/i.test(s)),
        ).toBe(false);
        expect(matchedSql.some((s) => /pg_advisory_lock/i.test(s))).toBe(false);
        expect(warnSpy).not.toHaveBeenCalled();

        // SKIP_SCHEMA_INIT=true env var is also honored when opts omit skipSchemaInit.
        process.env.SKIP_SCHEMA_INIT = 'true';
        const envSql = spyPgStatements(envJobRepo);
        await envJobRepo.init({ skipIfVersionMatches: false });
        expect(
          envSql.some((s) => /\b(CREATE|ALTER|DROP)\s+(TABLE|INDEX|EXTENSION)\b/i.test(s)),
        ).toBe(false);
        delete process.env.SKIP_SCHEMA_INIT;

        // Stale schema_version -> skipSchemaInit runs lock-timeout-bounded DDL and repairs schema.
        await ctx.admin.query('ALTER TABLE ops_settings DROP COLUMN seat_price_confirmed');
        await ctx.admin.query(`UPDATE ${PG_SCHEMA_META_TABLE} SET schema_version = 'pg-v0-stale'`);
        const staleSql = spyPgStatements(staleJobRepo);
        await staleJobRepo.init({ skipSchemaInit: true });
        expect(staleSql.some((s) => /SET LOCAL lock_timeout =/i.test(s))).toBe(true);
        expect(
          staleSql.some((s) => /\b(CREATE|ALTER|DROP)\s+(TABLE|INDEX|EXTENSION)\b/i.test(s)),
        ).toBe(true);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('skipSchemaInit=true'));
        const restoredCol = await ctx.admin.query(
          `SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'ops_settings' AND column_name = 'seat_price_confirmed'`,
          [ctx.schema],
        );
        expect(restoredCol.rows).toHaveLength(1);
        const refreshedMeta = await ctx.admin.query(
          `SELECT schema_version FROM ${PG_SCHEMA_META_TABLE} WHERE id = 'default'`,
        );
        expect(refreshedMeta.rows[0]?.schema_version).toBe(CURRENT_SCHEMA_VERSION);

        // Legacy DB without agy_schema_meta -> skipSchemaInit runs init() and writes metadata row.
        warnSpy.mockClear();
        await ctx.admin.query(`DROP TABLE ${PG_SCHEMA_META_TABLE}`);
        const legacySql = spyPgStatements(legacyJobRepo);
        await legacyJobRepo.init({ skipSchemaInit: true });
        expect(
          legacySql.some((s) => /\b(CREATE|ALTER|DROP)\s+(TABLE|INDEX|EXTENSION)\b/i.test(s)),
        ).toBe(true);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('skipSchemaInit=true'));
        const legacyMeta = await ctx.admin.query(
          `SELECT schema_version FROM ${PG_SCHEMA_META_TABLE} WHERE id = 'default'`,
        );
        expect(legacyMeta.rows[0]?.schema_version).toBe(CURRENT_SCHEMA_VERSION);
      } finally {
        await legacyJobRepo.close();
        await staleJobRepo.close();
        await envJobRepo.close();
        await matchedJobRepo.close();
        await emptyJobRepo.close();
        await ctx.cleanup();
      }
    });

    it('retries on PostgreSQL 55P03 lock_timeout and succeeds once contention clears', async () => {
      const ctx = await createIsolatedPgSchema();
      const seedRepo = new PgControlPlaneRepository(ctx.scopedUrl);
      const retryRepo = new PgControlPlaneRepository(ctx.scopedUrl);
      const blocker = new pg.Client({ connectionString: ctx.scopedUrl });
      let blockerConnected = false;
      try {
        await seedRepo.init();
        await ctx.admin.query(`UPDATE ${PG_SCHEMA_META_TABLE} SET schema_version = 'pg-v0-stale'`);

        await blocker.connect();
        blockerConnected = true;
        await blocker.query('BEGIN');
        await blocker.query('LOCK TABLE budget_policies IN SHARE MODE');

        let released = false;
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
          if (!released && String(args[0] ?? '').includes('55P03')) {
            released = true;
            void blocker.query('ROLLBACK');
          }
        });
        const sqlLog = spyPgStatements(retryRepo);
        await retryRepo.init({
          lockTimeoutMs: 120,
          retryDelaysMs: [150, 200, 300, 400],
        });

        expect(sqlLog.some((s) => /SET LOCAL lock_timeout = '120ms'/.test(s))).toBe(true);
        expect(
          warnSpy.mock.calls.some((args) => String(args[0] ?? '').includes('55P03')),
        ).toBe(true);
        const metaRows = await ctx.admin.query(
          `SELECT schema_version FROM ${PG_SCHEMA_META_TABLE} WHERE id = 'default'`,
        );
        expect(metaRows.rows[0]?.schema_version).toBe(CURRENT_SCHEMA_VERSION);
      } finally {
        if (blockerConnected) {
          await blocker.query('ROLLBACK').catch(() => {});
          await blocker.end().catch(() => {});
        }
        await retryRepo.close();
        await seedRepo.close();
        await ctx.cleanup();
      }
    });

    it('surfaces 55P03 after exhausting all configured retry attempts', async () => {
      const ctx = await createIsolatedPgSchema();
      const seedRepo = new PgControlPlaneRepository(ctx.scopedUrl);
      const failRepo = new PgControlPlaneRepository(ctx.scopedUrl);
      const blocker = new pg.Client({ connectionString: ctx.scopedUrl });
      let blockerConnected = false;
      try {
        await seedRepo.init();
        await blocker.connect();
        blockerConnected = true;
        await blocker.query('BEGIN');
        await blocker.query('LOCK TABLE budget_policies IN SHARE MODE');

        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        let caught: unknown;
        try {
          await failRepo.init({
            skipIfVersionMatches: false,
            lockTimeoutMs: 60,
            retryDelaysMs: [25, 25],
          });
        } catch (err) {
          caught = err;
        }
        expect((caught as { code?: string })?.code).toBe('55P03');
        const retryWarnings = warnSpy.mock.calls.filter((args) =>
          String(args[0] ?? '').includes('55P03'),
        );
        expect(retryWarnings).toHaveLength(2);
      } finally {
        if (blockerConnected) {
          await blocker.query('ROLLBACK').catch(() => {});
          await blocker.end().catch(() => {});
        }
        await failRepo.close();
        await seedRepo.close();
        await ctx.cleanup();
      }
    });

    it('passes skipSchemaInit: true from runMaintenanceJob and runIdpSyncJob (and honors SKIP_SCHEMA_INIT=false)', async () => {
      const initSpy = vi
        .spyOn(PgControlPlaneRepository.prototype, 'init')
        .mockRejectedValue(new Error('stop-after-init'));
      vi.spyOn(PgControlPlaneRepository.prototype, 'close').mockResolvedValue(undefined);

      await expect(
        runMaintenanceJob({
          nodeEnv: 'test',
          databaseUrl: postgresUrl,
          redisUrl: '',
          sqlitePath: makeTempDb(),
          seedMode: 'none',
        }),
      ).rejects.toThrow('stop-after-init');
      await expect(
        runIdpSyncJob({
          nodeEnv: 'test',
          databaseUrl: postgresUrl,
          redisUrl: '',
          sqlitePath: makeTempDb(),
          seedMode: 'none',
        }),
      ).rejects.toThrow('stop-after-init');

      expect(initSpy).toHaveBeenNthCalledWith(1, { skipSchemaInit: true });
      expect(initSpy).toHaveBeenNthCalledWith(2, { skipSchemaInit: true });

      process.env.SKIP_SCHEMA_INIT = 'false';
      await expect(
        runMaintenanceJob({
          nodeEnv: 'test',
          databaseUrl: postgresUrl,
          redisUrl: '',
          sqlitePath: makeTempDb(),
          seedMode: 'none',
        }),
      ).rejects.toThrow('stop-after-init');
      expect(initSpy).toHaveBeenNthCalledWith(3, { skipSchemaInit: false });
    });
  });
});

interface BulkDriver {
  name: 'sqlite' | 'postgres';
  skip: boolean;
  setup: () => Promise<{
    repo: ControlPlaneRepository;
    sqlLog: string[] | null;
    cleanup: () => Promise<void>;
  }>;
}

const bulkDrivers: BulkDriver[] = [
  {
    name: 'sqlite',
    skip: false,
    setup: async () => {
      const repo = new SqliteControlPlaneRepository(makeTempDb());
      await repo.init();
      return {
        repo,
        sqlLog: null,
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
      const ctx = await createIsolatedPgSchema();
      const repo = new PgControlPlaneRepository(ctx.scopedUrl);
      await repo.init();
      const sqlLog = spyPgStatements(repo);
      return {
        repo,
        sqlLog,
        cleanup: async () => {
          await repo.close();
          await ctx.cleanup();
        },
      };
    },
  },
];

describe('Release 5 #89 (db6): batched default allowance sync and bulk threshold update', () => {
  for (const driver of bulkDrivers) {
    const suite = driver.skip ? describe.skip : describe;
    suite(`driver=${driver.name}`, () => {
      it('updates existing inheriting users in a single UPDATE, inserts missing rows, preserves top-ups/custom caps, and handles mixed team overrides', async () => {
        const { repo, sqlLog, cleanup } = await driver.setup();
        const { mockRedis } = createMockRedis();
        const config = loadConfig({
          nodeEnv: 'test',
          sqlitePath: makeTempDb(),
          seedMode: 'none',
          logLevel: 'silent',
        });
        const engine = new BudgetEngine(repo, config, mockRedis);
        try {
          await engine.init();
          await repo.createOrganization({ orgId: 'org-1', name: 'Acme Corp' });
          await repo.createBusinessUnit({ buId: 'bu-1', orgId: 'org-1', name: 'Engineering' });
          await repo.createTeam({
            teamId: 'team-1',
            orgId: 'org-1',
            buId: 'bu-1',
            name: 'Platform',
            managerEmail: 'mgr1@acme.example',
          });
          await repo.createTeam({
            teamId: 'team-2',
            orgId: 'org-1',
            buId: 'bu-1',
            name: 'Data',
            managerEmail: 'mgr2@acme.example',
          });
          await repo.upsertBudgetPolicy('org', 'org-1', {
            monthlyUsdLimit: 100_000,
            defaultMemberMonthlyUsdLimit: 200,
            defaultMemberDailyUsdLimit: 20,
            updatedBy: 'ops@acme.example',
          });

          const existingIds: string[] = [];
          for (let i = 0; i < 35; i += 1) {
            const u = await repo.createUser({
              orgId: 'org-1',
              buId: 'bu-1',
              teamId: 'team-1',
              email: `dev-${String(i).padStart(2, '0')}@acme.example`,
              displayName: `Dev ${i}`,
              role: 'developer',
              idpProvider: 'standalone_local',
              idpSubject: `sub-dev-${i}`,
            });
            existingIds.push(u.userId);
            await repo.upsertBudgetPolicy('user', u.userId, {
              monthlyUsdLimit: 100,
              dailyUsdLimit: 10,
              allowanceSource: 'inherited',
              updatedBy: 'ops@acme.example',
            });
          }

          // Give user 0 a custom top-up and allowlist to prove bulk UPDATE preserves unrelated columns.
          const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
          await repo.upsertBudgetPolicy('user', existingIds[0]!, {
            monthlyUsdLimit: 100,
            dailyUsdLimit: 10,
            allowanceSource: 'inherited',
            alertPct1: 65,
            allowedModelIds: ['gemini-4-neon'],
            updatedBy: 'ops@acme.example',
          });
          await repo.applyTopUpToPolicy(
            'user',
            existingIds[0]!,
            50,
            expiresAt,
            'approver@acme.example',
            crypto.randomUUID(),
          );
          const originalPolicy0 = await repo.getBudgetPolicy('user', existingIds[0]!);

          // 1 custom user preserved.
          const customUser = await repo.createUser({
            orgId: 'org-1',
            buId: 'bu-1',
            teamId: 'team-1',
            email: 'custom@acme.example',
            displayName: 'Custom User',
            role: 'developer',
            idpProvider: 'standalone_local',
            idpSubject: 'sub-custom',
          });
          await repo.upsertBudgetPolicy('user', customUser.userId, {
            monthlyUsdLimit: 777,
            dailyUsdLimit: 77,
            allowanceSource: 'custom',
            updatedBy: 'ops@acme.example',
          });

          // Raise org default to $300/mo, null daily cap (uniform update across all 35 existing users).
          // Clear ops_settings.defaultUserDailyUsdLimit as well since null org daily falls back to it.
          await repo.upsertOpsSettings({
            defaultUserDailyUsdLimit: null,
            updatedBy: 'ops@acme.example',
          });
          await repo.upsertBudgetPolicy('org', 'org-1', {
            monthlyUsdLimit: 100_000,
            defaultMemberMonthlyUsdLimit: 300,
            defaultMemberDailyUsdLimit: null,
            updatedBy: 'ops@acme.example',
          });

          if (sqlLog) sqlLog.length = 0;
          const uniformRes = await syncInheritedMemberAllowances(
            { repo, budgetEngine: engine } as unknown as AppServices,
            { scopeType: 'org', scopeId: 'org-1', updatedBy: 'admin@acme.example' },
          );
          expect(uniformRes.affectedCount).toBe(35);
          expect(uniformRes.preservedCustomCount).toBe(1);

          if (sqlLog) {
            const policyWrites = sqlLog.filter((s) =>
              /^\s*(UPDATE|INSERT\s+INTO)\s+budget_policies\b/i.test(s),
            );
            expect(policyWrites).toHaveLength(1);
            expect(policyWrites[0]).toMatch(/WHERE scope_type = 'user'\s+AND scope_id = ANY\(\$1::text\[\]\)/);
          }

          const updated0 = await repo.getBudgetPolicy('user', existingIds[0]!);
          expect(updated0).toMatchObject({
            policyId: originalPolicy0?.policyId,
            monthlyUsdLimit: 300,
            dailyUsdLimit: null,
            allowanceSource: 'inherited',
            alertPct1: 65,
            allowedModelIds: ['gemini-4-neon'],
            tempTopupUsd: 50,
            updatedBy: 'admin@acme.example',
          });
          expect(updated0?.activeTopupGrants).toHaveLength(1);

          const stillCustom = await repo.getBudgetPolicy('user', customUser.userId);
          expect(stillCustom).toMatchObject({
            monthlyUsdLimit: 777,
            dailyUsdLimit: 77,
            allowanceSource: 'custom',
          });

          // Now add a brand-new user with no policy row yet on team-2, give team-2 a custom monthly override,
          // and change org defaults again to test heterogeneous + insert batching.
          await repo.upsertBudgetPolicy('team', 'team-2', {
            monthlyUsdLimit: 10_000,
            defaultMemberMonthlyUsdLimit: 150,
            defaultMemberDailyUsdLimit: null,
            updatedBy: 'ops@acme.example',
          });
          const newTeam2User = await repo.createUser({
            orgId: 'org-1',
            buId: 'bu-1',
            teamId: 'team-2',
            email: 'new-team2@acme.example',
            displayName: 'New Team 2',
            role: 'developer',
            idpProvider: 'standalone_local',
            idpSubject: 'sub-new-t2',
          });
          await repo.upsertBudgetPolicy('org', 'org-1', {
            monthlyUsdLimit: 100_000,
            defaultMemberMonthlyUsdLimit: 400,
            defaultMemberDailyUsdLimit: 40,
            updatedBy: 'ops@acme.example',
          });

          if (sqlLog) sqlLog.length = 0;
          const mixedRes = await syncInheritedMemberAllowances(
            { repo, budgetEngine: engine } as unknown as AppServices,
            { scopeType: 'org', scopeId: 'org-1', updatedBy: 'admin2@acme.example' },
          );
          expect(mixedRes.affectedCount).toBe(36);
          if (sqlLog) {
            const policyWrites = sqlLog.filter((s) =>
              /^\s*(UPDATE|INSERT\s+INTO)\s+budget_policies\b/i.test(s),
            );
            expect(policyWrites).toHaveLength(1);
          }
          expect(await repo.getBudgetPolicy('user', existingIds[1]!)).toMatchObject({
            monthlyUsdLimit: 400,
            dailyUsdLimit: 40,
            allowanceSource: 'inherited',
          });
          expect(await repo.getBudgetPolicy('user', newTeam2User.userId)).toMatchObject({
            monthlyUsdLimit: 150,
            dailyUsdLimit: 40,
            allowanceSource: 'inherited',
          });

          // Verify bulkUpdateBudgetPolicyThresholds updates across scopes in 1 UPDATE and clamps alertPct2.
          await repo.upsertBudgetPolicy('user', existingIds[2]!, {
            monthlyUsdLimit: 400,
            alertPct1: 50,
            alertPct2: 95,
            downgradePct: 90,
            hardStopPct: 100,
            updatedBy: 'ops@acme.example',
          });
          if (sqlLog) sqlLog.length = 0;
          const thresholdUpdated = await repo.bulkUpdateBudgetPolicyThresholds(
            [
              { scopeType: 'org', scopeId: 'org-1' },
              { scopeType: 'user', scopeId: existingIds[2]! },
            ],
            { alertPct1: 60, downgradePct: 80, hardStopPct: 95, updatedBy: 'lead@acme.example' },
          );
          expect(thresholdUpdated.map((p) => `${p.scopeType}:${p.scopeId}`)).toEqual([
            'org:org-1',
            `user:${existingIds[2]!}`,
          ]);
          expect(thresholdUpdated[1]).toMatchObject({
            alertPct1: 60,
            alertPct2: 80,
            downgradePct: 80,
            hardStopPct: 95,
            updatedBy: 'lead@acme.example',
          });
          // Unlisted policy stays at prior thresholds.
          expect((await repo.getBudgetPolicy('user', existingIds[0]!))?.alertPct1).toBe(65);
          if (sqlLog) {
            const thresholdWrites = sqlLog.filter((s) =>
              /^\s*UPDATE\s+budget_policies\b/i.test(s),
            );
            expect(thresholdWrites).toHaveLength(1);
          }
        } finally {
          await engine.close();
          await cleanup();
        }
      });
    });
  }
  it('PUT /api/v1/budgets/limits inserts a missing org budget_policies row and excludes concurrently deleted children from changed counts', async () => {
    const { mockRedis } = createMockRedis();
    const adminEmail = 'ops-admin@acme.example';
    const { app, services } = await buildApp(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        sqlitePath: makeTempDb(),
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'bootstrap',
        bootstrapAdminEmail: adminEmail,
      },
      { redisClient: mockRedis },
    );
    const headers = {
      'x-goog-authenticated-user-email': `accounts.google.com:${adminEmail}`,
      'x-goog-authenticated-user-id': 'accounts.google.com:ops-1',
    };
    try {
      const [org] = await services.repo.listOrganizations();
      expect(org).toBeDefined();
      const unit = await services.repo.createBusinessUnit({
        orgId: org!.orgId,
        name: 'Platform Unit',
        costCenter: 'CC-R5',
      });
      const team = await services.repo.createTeam({
        orgId: org!.orgId,
        buId: unit.buId,
        name: 'Core Team',
        managerEmail: 'mgr@acme.example',
      });
      // Remove the persisted org policy row so readBudgets() synthesizes a fallback row.
      await services.repo.deleteBudgetPolicy('org', org!.orgId);
      expect(await services.repo.getBudgetPolicy('org', org!.orgId)).toBeNull();

      const keptUser = await services.repo.createUser({
        orgId: org!.orgId,
        buId: unit.buId,
        teamId: team.teamId,
        email: 'kept@acme.example',
        displayName: 'Kept User',
        role: 'developer',
        idpProvider: 'standalone_local',
        idpSubject: 'sub-kept',
      });
      const deletedUser = await services.repo.createUser({
        orgId: org!.orgId,
        buId: unit.buId,
        teamId: team.teamId,
        email: 'deleted@acme.example',
        displayName: 'Deleted User',
        role: 'developer',
        idpProvider: 'standalone_local',
        idpSubject: 'sub-deleted',
      });
      await services.repo.upsertBudgetPolicy('user', keptUser.userId, {
        monthlyUsdLimit: 100,
        alertPct1: 70,
        downgradePct: 90,
        hardStopPct: 100,
        updatedBy: adminEmail,
      });
      await services.repo.upsertBudgetPolicy('user', deletedUser.userId, {
        monthlyUsdLimit: 100,
        alertPct1: 70,
        downgradePct: 90,
        hardStopPct: 100,
        updatedBy: adminEmail,
      });

      const beforeRes = await app.inject({ method: 'GET', url: '/api/v1/budgets/limits', headers });
      expect(beforeRes.statusCode).toBe(200);
      const beforeBody = beforeRes.json() as {
        rule: { alertPct1: number; downgradePct: number; hardStopPct: number };
        follow: { units: number; teams: number; people: number };
      };
      expect(beforeBody.rule).toEqual({ alertPct1: 70, downgradePct: 90, hardStopPct: 100 });

      // Simulate concurrent deletion of deletedUser's policy right before bulk UPDATE executes.
      const origBulk = services.repo.bulkUpdateBudgetPolicyThresholds.bind(services.repo);
      vi.spyOn(services.repo, 'bulkUpdateBudgetPolicyThresholds').mockImplementationOnce(
        async (targets, patch) => {
          await services.repo.deleteBudgetPolicy('user', deletedUser.userId);
          return origBulk(targets, patch);
        },
      );

      const nextRule = { alertPct1: 60, downgradePct: 80, hardStopPct: 95 };
      const putRes = await app.inject({
        method: 'PUT',
        url: '/api/v1/budgets/limits',
        headers,
        payload: { ...nextRule, expected: beforeBody.rule },
      });
      expect(putRes.statusCode, putRes.body).toBe(200);
      const putBody = putRes.json() as {
        rule: { alertPct1: number; downgradePct: number; hardStopPct: number };
        changed: { units: number; teams: number; people: number };
      };
      expect(putBody.rule).toEqual(nextRule);
      expect(putBody.changed).toEqual({
        units: beforeBody.follow.units,
        teams: beforeBody.follow.teams,
        people: beforeBody.follow.people - 1,
      });

      const persistedOrg = await services.repo.getBudgetPolicy('org', org!.orgId);
      expect(persistedOrg).not.toBeNull();
      expect(persistedOrg).toMatchObject({
        ...nextRule,
        alertPct2: 80,
        updatedBy: adminEmail,
      });
      expect(await services.repo.getBudgetPolicy('user', keptUser.userId)).toMatchObject(nextRule);
      expect(await services.repo.getBudgetPolicy('user', deletedUser.userId)).toBeNull();

      const afterRes = await app.inject({ method: 'GET', url: '/api/v1/budgets/limits', headers });
      expect(afterRes.statusCode).toBe(200);
      expect((afterRes.json() as { rule: unknown }).rule).toEqual(nextRule);
    } finally {
      await app.close();
    }
  });
});

describe('Release 5 #84 (op2): BigQuery dropped usage row gap in health-summary', () => {
  it('reads 7 UTC day keys via a single MGET, ignores older/invalid entries, and returns unknown when Redis is absent or errors', async () => {
    const fixedNow = new Date('2026-12-30T11:30:00.000Z');
    const days = getLast7UtcDateKeys(fixedNow);
    expect(days).toEqual([
      '2026-12-30',
      '2026-12-29',
      '2026-12-28',
      '2026-12-27',
      '2026-12-26',
      '2026-12-25',
      '2026-12-24',
    ]);

    expect(await readUsageRowGap({ getSharedRedisClient: () => null }, fixedNow)).toEqual({
      today: 0,
      last7Days: 0,
      status: 'unknown',
    });

    const { mockRedis, kv, mgetCalls } = createMockRedis();
    expect(await readUsageRowGap({ getSharedRedisClient: () => mockRedis }, fixedNow)).toEqual({
      today: 0,
      last7Days: 0,
      status: 'ok',
    });

    kv.set(`${BQ_DROPPED_ROWS_KEY_PREFIX}2026-12-30`, '7');
    kv.set(`${BQ_DROPPED_ROWS_KEY_PREFIX}2026-12-27`, '15');
    kv.set(`${BQ_DROPPED_ROWS_KEY_PREFIX}2026-12-25`, '-4');
    kv.set(`${BQ_DROPPED_ROWS_KEY_PREFIX}2026-12-24`, 'not-a-number');
    kv.set(`${BQ_DROPPED_ROWS_KEY_PREFIX}2026-12-23`, '999');

    const gap = await readUsageRowGap({ getSharedRedisClient: () => mockRedis }, fixedNow);
    expect(gap).toEqual({ today: 7, last7Days: 22, status: 'degraded' });
    expect(mgetCalls).toHaveLength(2);
    expect(mgetCalls[1]).toHaveLength(7);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const brokenRedis = {
      mget: async () => {
        throw new Error('ECONNRESET');
      },
    } as unknown as Redis;
    expect(await readUsageRowGap({ getSharedRedisClient: () => brokenRedis }, fixedNow)).toEqual({
      today: 0,
      last7Days: 0,
      status: 'unknown',
    });
    expect(warnSpy).toHaveBeenCalled();
  });

  it('exposes usageRowGap, bqDroppedRowsToday, and bqDroppedRows7d on GET /api/v1/ops/health-summary', async () => {
    const { mockRedis, kv } = createMockRedis();
    const adminEmail = 'ops-admin@acme.example';
    const { app } = await buildApp(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        sqlitePath: makeTempDb(),
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'bootstrap',
        bootstrapAdminEmail: adminEmail,
      },
      { redisClient: mockRedis },
    );
    const headers = {
      'x-goog-authenticated-user-email': `accounts.google.com:${adminEmail}`,
      'x-goog-authenticated-user-id': 'accounts.google.com:ops-1',
    };
    try {
      const okRes = await app.inject({
        method: 'GET',
        url: '/api/v1/ops/health-summary?force=1',
        headers,
      });
      expect(okRes.statusCode).toBe(200);
      const okBody = okRes.json() as {
        overallStatus: string;
        usageRowGap: { today: number; last7Days: number; status: string };
        bqDroppedRowsToday: number;
        bqDroppedRows7d: number;
      };
      expect(okBody.usageRowGap).toEqual({ today: 0, last7Days: 0, status: 'ok' });
      expect(okBody.bqDroppedRowsToday).toBe(0);
      expect(okBody.bqDroppedRows7d).toBe(0);

      const keys = getLast7UtcDateKeys();
      kv.set(`${BQ_DROPPED_ROWS_KEY_PREFIX}${keys[0]!}`, '12');
      kv.set(`${BQ_DROPPED_ROWS_KEY_PREFIX}${keys[3]!}`, '30');

      const warnRes = await app.inject({
        method: 'GET',
        url: '/api/v1/ops/health-summary?force=1',
        headers,
      });
      expect(warnRes.statusCode).toBe(200);
      const warnBody = warnRes.json() as {
        overallStatus: string;
        usageRowGap: { today: number; last7Days: number; status: string };
        bqDroppedRowsToday: number;
        bqDroppedRows7d: number;
      };
      expect(warnBody.usageRowGap).toEqual({ today: 12, last7Days: 42, status: 'degraded' });
      expect(warnBody.bqDroppedRowsToday).toBe(12);
      expect(warnBody.bqDroppedRows7d).toBe(42);
      expect(warnBody.overallStatus).toBe('degraded');
    } finally {
      await app.close();
    }
  });
});
