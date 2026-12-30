import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import {
  SqliteControlPlaneRepository,
  type ScopeAggregate,
  type ScopeSpendRollup,
} from '../db/repository.js';
import type { AppServices } from '../routes/context.js';
import { BigQueryTelemetryService } from '../services/bigqueryTelemetry.js';
import {
  BudgetEngine,
  DAILY_SPEND_TTL_SECONDS,
  MONTHLY_SPEND_TTL_SECONDS,
  RELEASE_LOCK_LUA,
  SET_SPEND_IF_HIGHER_LUA,
  getPeriodKeys,
  type BudgetUsageWarehouse,
} from '../services/budgetEngine.js';
import {
  BUDGET_SNAPSHOT_LOCK_KEY,
  BudgetSnapshotService,
  parseActiveBudgetSpendKey,
  writeBudgetSpendSnapshotNow,
} from '../services/budgetSnapshot.js';
import { issueTrialKey, revokeTrialKeys } from '../services/evalRunner.js';
import { runMaintenance } from '../services/maintenance.js';

const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-r1-budget-'));
  tempDirs.push(dir);
  return path.join(dir, 'control-plane.db');
}

function execRawSqlite(
  dbPath: string,
  sql: string,
  params: Array<string | number | null | Uint8Array> = [],
): Array<Record<string, unknown>> {
  const db = new DatabaseSync(dbPath);
  try {
    const stmt = db.prepare(sql);
    if (/^\s*SELECT\b/i.test(sql)) {
      return stmt.all(...params) as Array<Record<string, unknown>>;
    }
    stmt.run(...params);
    return [];
  } finally {
    db.close();
  }
}

function emptyRollup(): ScopeSpendRollup {
  return {
    monthlyByUser: new Map(),
    dailyByUser: new Map(),
    monthlyByTeam: new Map(),
    monthlyByBu: new Map(),
    monthlyByOrg: new Map(),
  };
}

function agg(spendMicroUsd: number): ScopeAggregate {
  return {
    spendMicroUsd,
    requestCount: 10,
    downgradedCount: 0,
    blockedCount: 0,
  };
}

interface MockRedisOptions {
  withEval?: boolean;
  withPipelineEval?: boolean;
  withScan?: boolean;
  scanPageSize?: number;
  scanDuplicateFirstKey?: boolean;
}

function createMockRedis(options: MockRedisOptions = {}) {
  const {
    withEval = true,
    withPipelineEval = true,
    withScan = true,
    scanPageSize = 2,
    scanDuplicateFirstKey = false,
  } = options;

  const kv = new Map<string, string>();
  const ttls = new Map<string, number>();
  const hashes = new Map<string, Record<string, string>>();
  let evalCalls = 0;
  let pipelineEvalCalls = 0;
  let hsetCalls = 0;
  let scanCalls = 0;
  let keysCalls = 0;
  let mgetCalls = 0;
  const setCalls: Array<{ key: string; value: string; args: unknown[] }> = [];

  const runLua = (script: string, _numKeys: number, key: string, ...argv: Array<string | number>) => {
    if (script.trim() === SET_SPEND_IF_HIGHER_LUA.trim()) {
      const cur = Number(kv.get(key) ?? '0') || 0;
      const next = Number(argv[0] ?? '0') || 0;
      const ttl = Number(argv[1] ?? '0') || 0;
      if (next > cur) {
        kv.set(key, String(argv[0]));
        ttls.set(key, ttl);
        return 1;
      }
      return 0;
    }
    if (script.trim() === RELEASE_LOCK_LUA.trim()) {
      if (kv.get(key) === String(argv[0])) {
        kv.delete(key);
        ttls.delete(key);
        return 1;
      }
      return 0;
    }
    throw new Error(`Unexpected Lua script in mock Redis: ${script.slice(0, 80)}`);
  };

  const applySet = (key: string, value: string, args: unknown[]) => {
    setCalls.push({ key, value, args });
    const hasNx = args.some((a) => String(a).toUpperCase() === 'NX');
    if (hasNx && kv.has(key)) return null;
    kv.set(key, value);
    const exIdx = args.findIndex((a) => String(a).toUpperCase() === 'EX');
    if (exIdx >= 0 && args[exIdx + 1] !== undefined) {
      ttls.set(key, Number(args[exIdx + 1]));
    }
    return 'OK';
  };

  const matchGlob = (pattern: string, key: string): boolean => {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`).test(key);
  };

  const client: Record<string, unknown> = {
    script: async () => 'sha-mock',
    get: async (key: string) => kv.get(key) ?? null,
    mget: async (...keys: string[]) => {
      mgetCalls += 1;
      return keys.map((k) => kv.get(k) ?? null);
    },
    set: async (key: string, value: string, ...args: unknown[]) => applySet(key, value, args),
    del: async (...keys: string[]) => {
      let deleted = 0;
      for (const k of keys) {
        if (kv.delete(k) || hashes.delete(k)) deleted += 1;
        ttls.delete(k);
      }
      return deleted;
    },
    hset: async (key: string, fields: Record<string, string>) => {
      hsetCalls += 1;
      hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
      return Object.keys(fields).length;
    },
    hgetall: async (key: string) => ({ ...(hashes.get(key) ?? {}) }),
    expire: async (key: string, seconds: number) => {
      ttls.set(key, seconds);
      return 1;
    },
    ping: async () => 'PONG',
    quit: async () => 'OK',
    disconnect: () => undefined,
    on: () => client,
    pipeline: () => {
      const queued: Array<() => [Error | null, unknown]> = [];
      const pipe: Record<string, unknown> = {
        set: (key: string, value: string, ...args: unknown[]) => {
          queued.push(() => [null, applySet(key, value, args)]);
          return pipe;
        },
        hset: (key: string, fields: Record<string, string>) => {
          queued.push(() => {
            hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
            return [null, Object.keys(fields).length];
          });
          return pipe;
        },
        del: (...keys: string[]) => {
          queued.push(() => {
            let deleted = 0;
            for (const k of keys) {
              if (kv.delete(k) || hashes.delete(k)) deleted += 1;
              ttls.delete(k);
            }
            return [null, deleted];
          });
          return pipe;
        },
        expire: (key: string, seconds: number) => {
          queued.push(() => {
            ttls.set(key, seconds);
            return [null, 1];
          });
          return pipe;
        },
        exec: async () => queued.map((fn) => fn()),
      };
      if (withEval && withPipelineEval) {
        pipe.eval = (script: string, numKeys: number, key: string, ...argv: Array<string | number>) => {
          queued.push(() => {
            pipelineEvalCalls += 1;
            return [null, runLua(script, numKeys, key, ...argv)];
          });
          return pipe;
        };
      }
      return pipe;
    },
  };

  if (withEval) {
    client.eval = async (
      script: string,
      numKeys: number,
      key: string,
      ...argv: Array<string | number>
    ) => {
      evalCalls += 1;
      return runLua(script, numKeys, key, ...argv);
    };
  }

  if (withScan) {
    client.scan = async (cursor: string, ...args: Array<string | number>) => {
      scanCalls += 1;
      const matchIdx = args.findIndex((a) => String(a).toUpperCase() === 'MATCH');
      const pattern = matchIdx >= 0 ? String(args[matchIdx + 1]) : '*';
      const allKeys = [...kv.keys()].filter((k) => matchGlob(pattern, k)).sort();
      const offset = Number(cursor) || 0;
      const batch = allKeys.slice(offset, offset + scanPageSize);
      if (scanDuplicateFirstKey && offset > 0 && allKeys.length > 0) {
        batch.push(allKeys[0]!);
      }
      const next = offset + scanPageSize >= allKeys.length ? '0' : String(offset + scanPageSize);
      return [next, batch] as [string, string[]];
    };
  } else {
    client.keys = async (pattern: string) => {
      keysCalls += 1;
      return [...kv.keys()].filter((k) => matchGlob(pattern, k)).sort();
    };
  }

  return {
    redis: client as unknown as Redis,
    kv,
    ttls,
    hashes,
    setCalls,
    get evalCalls() {
      return evalCalls;
    },
    get pipelineEvalCalls() {
      return pipelineEvalCalls;
    },
    get hsetCalls() {
      return hsetCalls;
    },
    resetHsetCalls() {
      hsetCalls = 0;
    },
    get scanCalls() {
      return scanCalls;
    },
    get keysCalls() {
      return keysCalls;
    },
    get mgetCalls() {
      return mgetCalls;
    },
  };
}

async function triggerRedisReady(engine: BudgetEngine): Promise<void> {
  await (engine as unknown as { handleRedisReady: () => Promise<void> }).handleRedisReady();
}

async function setupRepo() {
  const dbPath = makeTempDb();
  const repo = new SqliteControlPlaneRepository(dbPath);
  await repo.init();
  await repo.createOrganization({ orgId: 'org-1', name: 'Acme Corp' });
  await repo.createBusinessUnit({ buId: 'bu-1', orgId: 'org-1', name: 'Engineering' });
  await repo.createTeam({
    teamId: 'team-1',
    orgId: 'org-1',
    buId: 'bu-1',
    name: 'Platform',
    managerEmail: 'mgr@acme.example',
  });
  const user = await repo.createUser({
    email: 'owner@acme.example',
    displayName: 'Alex Owner',
    orgId: 'org-1',
    buId: 'bu-1',
    teamId: 'team-1',
    role: 'org_admin',
  });
  const config = loadConfig({
    nodeEnv: 'test',
    sqlitePath: dbPath,
    seedMode: 'none',
    logLevel: 'silent',
  });
  return { dbPath, repo, user, config };
}

function makeEvalCase() {
  return {
    title: 'Fix parser',
    category: 'bug_fix' as const,
    language: 'typescript' as const,
    executionMode: 'agent_workspace' as const,
    promptText: 'Handle empty input safely.',
    workspaceFiles: [],
    testCode: null,
    allowedPackages: [],
    expectedTools: [],
    baseline: null,
    hiddenTests: [],
    testRunner: 'node' as const,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Release 1: Budget rebuild, 1-min snapshot, Model Armor ops sync, eval rollback & prompt retention', () => {
  it('rebuilds all 5 scope counters from BigQuery after Redis flush and sets policies_ready (merging snapshot max)', async () => {
    const { repo, user, config } = await setupRepo();
    const now = new Date();
    const { dayKey, monthKey } = getPeriodKeys(now, 'UTC', 1);
    const totalMicro = 16_316_140_000; // $16,316.14

    // SQL FinOps is intentionally empty (BigQuery mode); seed one fresher snapshot for user_daily.
    await repo.upsertBudgetCounterSnapshots([
      {
        redisKey: `agy:spend:user_daily:${user.userId}:${dayKey}`,
        scopeType: 'user_daily',
        scopeId: user.userId,
        periodKey: dayKey,
        spendMicroUsd: 250_000_000,
      },
      {
        redisKey: `agy:spend:org_monthly:org-1:${monthKey}`,
        scopeType: 'org_monthly',
        scopeId: 'org-1',
        periodKey: monthKey,
        spendMicroUsd: 16_000_000_000,
      },
    ]);

    const bqRollup = emptyRollup();
    bqRollup.dailyByUser.set(user.userId, 120_000_000); // lower than snapshot -> snapshot wins
    bqRollup.monthlyByUser.set(user.userId, agg(4_200_000_000));
    bqRollup.monthlyByTeam.set('team-1', agg(8_500_000_000));
    bqRollup.monthlyByBu.set('bu-1', agg(12_100_000_000));
    bqRollup.monthlyByOrg.set('org-1', agg(totalMicro));

    const warehouse: BudgetUsageWarehouse = {
      isFinOpsEnabled: true,
      getScopeSpendSummary: vi.fn().mockResolvedValue(bqRollup),
    };

    const mock = createMockRedis({ withEval: true, withPipelineEval: true });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const engine = new BudgetEngine(repo, config, mock.redis, warehouse);
    await engine.init();

    // Simulate Redis flush and reconnect ready sync.
    mock.kv.clear();
    mock.hashes.clear();
    await triggerRedisReady(engine);

    expect(mock.kv.get(`agy:spend:user_daily:${user.userId}:${dayKey}`)).toBe('250000000');
    expect(mock.kv.get(`agy:spend:user_monthly:${user.userId}:${monthKey}`)).toBe('4200000000');
    expect(mock.kv.get(`agy:spend:team_monthly:team-1:${monthKey}`)).toBe('8500000000');
    expect(mock.kv.get(`agy:spend:bu_monthly:bu-1:${monthKey}`)).toBe('12100000000');
    expect(mock.kv.get(`agy:spend:org_monthly:org-1:${monthKey}`)).toBe(String(totalMicro));
    expect(mock.ttls.get(`agy:spend:user_daily:${user.userId}:${dayKey}`)).toBe(
      DAILY_SPEND_TTL_SECONDS,
    );
    expect(mock.ttls.get(`agy:spend:org_monthly:org-1:${monthKey}`)).toBe(
      MONTHLY_SPEND_TTL_SECONDS,
    );
    expect(mock.kv.get('agy:bootstrap:policies_ready')).toBe('1');
    expect(engine.policiesSynced).toBe(true);
    expect(mock.pipelineEvalCalls).toBe(5);

    const summaryLine = logSpy.mock.calls
      .map((args) => String(args[0]))
      .find((line) => line.includes('"budget_spend_warmed"'));
    expect(summaryLine).toBeDefined();
    expect(JSON.parse(summaryLine!)).toMatchObject({
      severity: 'INFO',
      event: 'budget_spend_warmed',
      sqlCounters: 0,
      bqCounters: 5,
      snapshotCounters: 2,
      mergedCounters: 5,
      updatedCount: 5,
      totalOrgMonthlyMicroUsd: totalMicro,
      bqFailed: false,
      snapFailed: false,
      dayKey,
      monthKey,
    });

    await engine.close();
    await repo.close();
  });

  it('falls back to SQL snapshot with WARNING and sets policies_ready when BigQuery fails', async () => {
    const { repo, user, config } = await setupRepo();
    const { dayKey, monthKey } = getPeriodKeys(new Date(), 'UTC', 1);

    await repo.upsertBudgetCounterSnapshots([
      {
        redisKey: `agy:spend:user_daily:${user.userId}:${dayKey}`,
        scopeType: 'user_daily',
        scopeId: user.userId,
        periodKey: dayKey,
        spendMicroUsd: 75_000_000,
      },
      {
        redisKey: `agy:spend:org_monthly:org-1:${monthKey}`,
        scopeType: 'org_monthly',
        scopeId: 'org-1',
        periodKey: monthKey,
        spendMicroUsd: 9_800_000_000,
      },
    ]);

    const warehouse: BudgetUsageWarehouse = {
      isFinOpsEnabled: true,
      getScopeSpendSummary: vi.fn().mockRejectedValue(new Error('BigQuery unavailable')),
    };

    const mock = createMockRedis();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const engine = new BudgetEngine(repo, config, mock.redis, warehouse);
    await engine.init();
    mock.kv.clear();
    await triggerRedisReady(engine);

    expect(mock.kv.get(`agy:spend:user_daily:${user.userId}:${dayKey}`)).toBe('75000000');
    expect(mock.kv.get(`agy:spend:org_monthly:org-1:${monthKey}`)).toBe('9800000000');
    expect(mock.kv.get('agy:bootstrap:policies_ready')).toBe('1');
    expect(engine.policiesSynced).toBe(true);

    const warnLine = warnSpy.mock.calls
      .map((args) => String(args[0]))
      .find((line) => line.includes('"budget_spend_warm_bq_fallback"'));
    expect(warnLine).toBeDefined();
    expect(JSON.parse(warnLine!)).toMatchObject({
      severity: 'WARNING',
      event: 'budget_spend_warm_bq_fallback',
      bqError: 'BigQuery unavailable',
      snapshotCounters: 2,
    });

    await engine.close();
    await repo.close();
  });

  it('refuses to set policies_ready when BigQuery is enabled and both BigQuery and snapshot fail', async () => {
    const { repo, config } = await setupRepo();
    const warehouse: BudgetUsageWarehouse = {
      isFinOpsEnabled: true,
      getScopeSpendSummary: vi.fn().mockRejectedValue(new Error('BQ timeout')),
    };
    const snapSpy = vi
      .spyOn(repo, 'listBudgetCounterSnapshots')
      .mockRejectedValue(new Error('snapshot query failed'));

    const mock = createMockRedis();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const engine = new BudgetEngine(repo, config, mock.redis, warehouse);
    await engine.init();
    mock.kv.clear();

    await triggerRedisReady(engine);
    expect(mock.kv.get('agy:bootstrap:policies_ready')).toBeUndefined();
    expect(engine.policiesSynced).toBe(false);

    const errLine = errSpy.mock.calls
      .map((args) => String(args[0]))
      .find((line) => line.includes('"budget_spend_warm_failed"'));
    expect(errLine).toBeDefined();

    // A policy re-sync must not prematurely flip policies_ready while spend warm-up is failed.
    await engine.syncAllPoliciesToRedis();
    expect(mock.kv.get('agy:bootstrap:policies_ready')).toBeUndefined();
    expect(engine.policiesSynced).toBe(false);

    // Once snapshot recovers, a subsequent ready sync succeeds and sets policies_ready.
    snapSpy.mockResolvedValueOnce([]);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await triggerRedisReady(engine);
    expect(mock.kv.get('agy:bootstrap:policies_ready')).toBe('1');
    expect(engine.policiesSynced).toBe(true);

    await engine.close();
    await repo.close();
  });

  it('never lowers a counter that is already higher in Redis (Lua eval and get/set fallback)', async () => {
    const { repo, user, config } = await setupRepo();
    const now = new Date('2026-12-30T05:00:00.000Z');
    const { dayKey, monthKey } = getPeriodKeys(now, 'UTC', 1);

    const bqRollup = emptyRollup();
    bqRollup.dailyByUser.set(user.userId, 500_000);
    bqRollup.monthlyByOrg.set('org-1', agg(1_000_000));

    const warehouse: BudgetUsageWarehouse = {
      isFinOpsEnabled: true,
      getScopeSpendSummary: vi.fn().mockResolvedValue(bqRollup),
    };
    vi.spyOn(console, 'log').mockImplementation(() => {});

    for (const mode of [
      { withEval: true, withPipelineEval: true },
      { withEval: true, withPipelineEval: false },
      { withEval: false, withPipelineEval: false },
    ]) {
      const mock = createMockRedis(mode);
      mock.kv.set(`agy:spend:user_daily:${user.userId}:${dayKey}`, '900000'); // higher than 500_000
      mock.kv.set(`agy:spend:org_monthly:org-1:${monthKey}`, '250000'); // lower than 1_000_000

      const engine = new BudgetEngine(repo, config, mock.redis, warehouse);
      await engine.init();
      await engine.warmRedisSpendFromSql(now);

      expect(mock.kv.get(`agy:spend:user_daily:${user.userId}:${dayKey}`)).toBe('900000');
      expect(mock.kv.get(`agy:spend:org_monthly:org-1:${monthKey}`)).toBe('1000000');
      if (mode.withEval && mode.withPipelineEval) {
        expect(mock.pipelineEvalCalls).toBe(2);
      } else if (mode.withEval) {
        expect(mock.evalCalls).toBe(2);
      }
      await engine.close();
    }

    await repo.close();
  });

  it('snapshots only changed active counters, respects Redis lock, handles fallback & retries on failure', async () => {
    const { repo, config } = await setupRepo();
    const now = new Date('2026-12-30T05:00:00.000Z');
    const { dayKey, monthKey } = getPeriodKeys(now, 'UTC', 1);

    // Colon-containing scopeId parsing check.
    expect(parseActiveBudgetSpendKey(`agy:spend:org_monthly:org:acme:${monthKey}`, dayKey, monthKey))
      .toEqual({
        redisKey: `agy:spend:org_monthly:org:acme:${monthKey}`,
        scopeType: 'org_monthly',
        scopeId: 'org:acme',
        periodKey: monthKey,
      });
    expect(parseActiveBudgetSpendKey('agy:spend:user_daily:u1:2026-12-29', dayKey, monthKey)).toBeNull();
    expect(parseActiveBudgetSpendKey('agy:spend:unknown:u1:2026-12', dayKey, monthKey)).toBeNull();

    const mock = createMockRedis({ withScan: true, scanPageSize: 2, scanDuplicateFirstKey: true });
    mock.kv.set(`agy:spend:user_daily:u-1:${dayKey}`, '1000');
    mock.kv.set(`agy:spend:user_monthly:u-1:${monthKey}`, '5000');
    mock.kv.set(`agy:spend:team_monthly:t-1:${monthKey}`, '9000');
    mock.kv.set(`agy:spend:bu_monthly:b-1:${monthKey}`, '12000');
    mock.kv.set(`agy:spend:org_monthly:org:acme:${monthKey}`, '20000');
    // Ignored keys: yesterday's daily, wrong month, zero value, unrelated prefix.
    mock.kv.set('agy:spend:user_daily:u-1:2026-12-29', '9999');
    mock.kv.set('agy:spend:org_monthly:org-1:2026-11', '8888');
    mock.kv.set(`agy:spend:user_daily:u-zero:${dayKey}`, '0');
    mock.kv.set('agy:policy:org:org-1', '1');

    const engine = new BudgetEngine(repo, config, mock.redis);
    // Before init, Redis client is not connected -> skippedLock: true.
    const snapshot = new BudgetSnapshotService({ repo, budgetEngine: engine, mgetChunkSize: 2 });
    expect(await snapshot.runOnce(now)).toEqual({ written: 0, skippedLock: true });

    await engine.init();

    // Lock held by another replica -> skipped without clobbering token.
    mock.kv.set(BUDGET_SNAPSHOT_LOCK_KEY, 'other-replica');
    expect(await snapshot.runOnce(now)).toEqual({ written: 0, skippedLock: true });
    expect(mock.kv.get(BUDGET_SNAPSHOT_LOCK_KEY)).toBe('other-replica');
    mock.kv.delete(BUDGET_SNAPSHOT_LOCK_KEY);

    const upsertSpy = vi.spyOn(repo, 'upsertBudgetCounterSnapshots');

    // First run writes all 5 active counters, paginates SCAN and MGET, and releases lock.
    const first = await snapshot.runOnce(now);
    expect(first).toEqual({ written: 5, skippedLock: false });
    expect(mock.kv.has(BUDGET_SNAPSHOT_LOCK_KEY)).toBe(false);
    expect(mock.scanCalls).toBeGreaterThan(1);
    expect(mock.mgetCalls).toBe(3); // 5 keys chunked by 2
    expect(upsertSpy).toHaveBeenCalledTimes(1);

    const stored = await repo.listBudgetCounterSnapshots({ dayKey, monthKey });
    expect(stored).toHaveLength(5);
    expect(stored.find((s) => s.scopeType === 'org_monthly')?.scopeId).toBe('org:acme');

    // Second run with unchanged counters skips SQL upsert.
    const second = await snapshot.runOnce(now);
    expect(second).toEqual({ written: 0, skippedLock: false });
    expect(upsertSpy).toHaveBeenCalledTimes(1);

    // Bump one counter; simulate transient upsert failure -> returns 0 without caching, retries next tick.
    mock.kv.set(`agy:spend:user_daily:u-1:${dayKey}`, '2500');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    upsertSpy.mockRejectedValueOnce(new Error('transient sql error'));
    const failed = await snapshot.runOnce(now);
    expect(failed).toEqual({ written: 0, skippedLock: false });
    expect(mock.kv.has(BUDGET_SNAPSHOT_LOCK_KEY)).toBe(false);
    expect(warnSpy).toHaveBeenCalled();

    const retried = await snapshot.runOnce(now);
    expect(retried).toEqual({ written: 1, skippedLock: false });
    expect(upsertSpy.mock.calls[2]?.[0]).toEqual([
      {
        redisKey: `agy:spend:user_daily:u-1:${dayKey}`,
        scopeType: 'user_daily',
        scopeId: 'u-1',
        periodKey: dayKey,
        spendMicroUsd: 2500,
      },
    ]);

    // Fallback to `keys` when Redis mock lacks `scan` via writeBudgetSpendSnapshotNow.
    const noScanMock = createMockRedis({ withScan: false });
    noScanMock.kv.set(`agy:spend:org_monthly:org:acme:${monthKey}`, '25000');
    const noScanEngine = new BudgetEngine(repo, config, noScanMock.redis);
    await noScanEngine.init();
    const oneShot = await writeBudgetSpendSnapshotNow(
      { repo, budgetEngine: noScanEngine },
      now,
    );
    expect(oneShot).toEqual({ written: 1, skippedLock: false });
    expect(noScanMock.keysCalls).toBe(1);

    // Timer start/stop schedules unref'd interval cleanly.
    vi.useFakeTimers();
    const runSpy = vi.spyOn(snapshot, 'runOnce').mockResolvedValue({ written: 0, skippedLock: false });
    snapshot.start();
    snapshot.start(); // idempotent
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runSpy).toHaveBeenCalledTimes(1);
    snapshot.stop();
    expect(vi.getTimerCount()).toBe(0);

    await noScanEngine.close();
    await engine.close();
    await repo.close();
  });

  it('syncs Model Armor tool-result PI action and template updated timestamp to agy:ops:settings', async () => {
    const { repo, config } = await setupRepo();
    const mock = createMockRedis();
    const engine = new BudgetEngine(repo, config, mock.redis);
    await engine.init();

    expect(mock.hashes.get('agy:ops:settings')?.model_armor_tool_result_pi_action).toBe('leave_out');
    // Untouched replicas omit model_armor_template_updated_at on init so they never wipe Redis.
    expect(mock.hashes.get('agy:ops:settings')?.model_armor_template_updated_at).toBeUndefined();

    const updated = await repo.upsertOpsSettings({
      modelArmorToolResultPiAction: 'stop_call',
      updatedBy: 'owner@acme.example',
    });
    await engine.syncOpsSettingsToRedis(updated);
    expect(mock.hashes.get('agy:ops:settings')?.model_armor_tool_result_pi_action).toBe('stop_call');

    mock.resetHsetCalls();
    await engine.setModelArmorTemplateUpdatedAt('2026-12-30T04:55:00.000Z');
    expect(mock.hsetCalls).toBe(1);
    expect(mock.hashes.get('agy:ops:settings')?.model_armor_template_updated_at).toBe(
      '2026-12-30T04:55:00.000Z',
    );

    // Unchanged value skips redundant Redis HSET.
    await engine.setModelArmorTemplateUpdatedAt('2026-12-30T04:55:00.000Z');
    expect(mock.hsetCalls).toBe(1);

    // Reconnect ready sync preserves the latest timestamp.
    mock.hashes.clear();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await triggerRedisReady(engine);
    expect(mock.hashes.get('agy:ops:settings')?.model_armor_tool_result_pi_action).toBe('stop_call');
    expect(mock.hashes.get('agy:ops:settings')?.model_armor_template_updated_at).toBe(
      '2026-12-30T04:55:00.000Z',
    );

    await engine.setModelArmorTemplateUpdatedAt(null);
    expect(mock.hashes.get('agy:ops:settings')?.model_armor_template_updated_at).toBe('');

    await engine.close();
    await repo.close();
  });

  it('purges expired SOC eval suites with audit entry, prunes >45d snapshots, and removes inactive eval keys in maintenance', async () => {
    const { dbPath, repo, user, config } = await setupRepo();
    await repo.upsertOpsSettings({ promptAuditRetentionDays: 90, updatedBy: 'owner@acme.example' });

    const now = new Date();
    const past = new Date(now.getTime() - 2 * 86_400_000).toISOString();
    const future = new Date(now.getTime() + 15 * 86_400_000).toISOString();

    const expiredSoc = await repo.createEvalSuite({
      name: 'Expired SOC Prompts',
      description: '',
      sourceMode: 'logs_soc',
      containsSocPrompt: true,
      sourceBuId: 'bu-1',
      expiresAt: past,
      createdBy: user.email,
      cases: [makeEvalCase()],
    });
    const oldSoc = await repo.createEvalSuite({
      name: 'Aged SOC Prompts',
      description: '',
      sourceMode: 'logs_soc',
      containsSocPrompt: true,
      sourceBuId: 'bu-1',
      expiresAt: null,
      createdBy: user.email,
      cases: [makeEvalCase()],
    });
    execRawSqlite(
      dbPath,
      'UPDATE eval_suites SET created_at = ? WHERE suite_id = ?',
      [new Date(now.getTime() - 40 * 86_400_000).toISOString(), oldSoc.suiteId],
    );
    const activeSoc = await repo.createEvalSuite({
      name: 'Fresh SOC Prompts',
      description: '',
      sourceMode: 'logs_soc',
      containsSocPrompt: true,
      sourceBuId: 'bu-1',
      expiresAt: future,
      createdBy: user.email,
      cases: [makeEvalCase()],
    });
    const manualOld = await repo.createEvalSuite({
      name: 'Scratch Old Suite',
      description: '',
      sourceMode: 'scratch',
      containsSocPrompt: false,
      sourceBuId: 'bu-1',
      expiresAt: null,
      createdBy: user.email,
      cases: [makeEvalCase()],
    });
    execRawSqlite(
      dbPath,
      'UPDATE eval_suites SET created_at = ? WHERE suite_id = ?',
      [new Date(now.getTime() - 200 * 86_400_000).toISOString(), manualOld.suiteId],
    );

    // One expired SOC audit log event + one recent event.
    await repo.insertSocAuditEvent({
      auditId: 'soc-old-1',
      requestId: 'req-old-1',
      traceId: 'trace-old-1',
      eventTs: new Date(now.getTime() - 60 * 86_400_000).toISOString(),
      userEmail: user.email,
      buId: 'bu-1',
      teamId: 'team-1',
      servedModel: 'gemini-4-argon',
      modelArmorVerdict: 'PASS',
      detectedFindings: [],
      redactedPromptJson: '{}',
      redactedResponseText: '',
      clientIpHash: null,
    });
    await repo.insertSocAuditEvent({
      auditId: 'soc-fresh-1',
      requestId: 'req-fresh-1',
      traceId: 'trace-fresh-1',
      eventTs: new Date(now.getTime() - 86_400_000).toISOString(),
      userEmail: user.email,
      buId: 'bu-1',
      teamId: 'team-1',
      servedModel: 'gemini-4-argon',
      modelArmorVerdict: 'PASS',
      detectedFindings: [],
      redactedPromptJson: '{}',
      redactedResponseText: '',
      clientIpHash: null,
    });

    // Old (>45d) and fresh budget counter snapshots.
    await repo.upsertBudgetCounterSnapshots([
      {
        redisKey: 'agy:spend:user_daily:u-1:2026-10-01',
        scopeType: 'user_daily',
        scopeId: 'u-1',
        periodKey: '2026-10-01',
        spendMicroUsd: 100,
      },
      {
        redisKey: 'agy:spend:org_monthly:org-1:2026-12',
        scopeType: 'org_monthly',
        scopeId: 'org-1',
        periodKey: '2026-12',
        spendMicroUsd: 200,
      },
    ]);
    execRawSqlite(
      dbPath,
      'UPDATE budget_counter_snapshots SET updated_at = ? WHERE redis_key = ?',
      [new Date(now.getTime() - 60 * 86_400_000).toISOString(), 'agy:spend:user_daily:u-1:2026-10-01'],
    );

    // One expired eval key, one active eval key, one revoked regular key.
    await repo.createIssuedKey({
      userId: user.userId,
      keyPrefix: 'ev-exp',
      litellmKeyHash: 'hash-ev-exp',
      keyAlias: 'ops-eval-old-00000001',
      authPhase: 'eval_runner',
      expiresAt: new Date(now.getTime() - 60_000).toISOString(),
    });
    const activeEvalKey = await repo.createIssuedKey({
      userId: user.userId,
      keyPrefix: 'ev-act',
      litellmKeyHash: 'hash-ev-act',
      keyAlias: 'ops-eval-live-00000002',
      authPhase: 'eval_runner',
      expiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
    });
    const regularKey = await repo.createIssuedKey({
      userId: user.userId,
      keyPrefix: 'reg-rev',
      litellmKeyHash: 'hash-reg-rev',
      keyAlias: 'broker-user-key',
      authPhase: 'phase2_broker',
      expiresAt: new Date(now.getTime() - 60_000).toISOString(),
    });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const clampedConfig = { ...config, deployedPromptAuditRetentionDays: 30 };
    const run = await runMaintenance(
      {
        config: clampedConfig,
        repo,
        bqTelemetry: new BigQueryTelemetryService(clampedConfig),
      },
      { now },
    );

    expect(run.ok).toBe(true);
    expect(run.tasks.map((t) => t.id)).toEqual([
      'spend_check',
      'prompt_retention',
      'topup_expiry',
      'model_reconciliation',
      'personal_budget_digest',
    ]);
    const retentionTask = run.tasks.find((t) => t.id === 'prompt_retention');
    expect(retentionTask).toEqual({ id: 'prompt_retention', ok: true, count: 3 });

    // Expired SOC suites removed; fresh SOC and old manual suites remain.
    expect(await repo.getEvalSuite(expiredSoc.suiteId)).toBeNull();
    expect(await repo.getEvalSuite(oldSoc.suiteId)).toBeNull();
    expect(await repo.getEvalSuite(activeSoc.suiteId)).not.toBeNull();
    expect(await repo.getEvalSuite(manualOld.suiteId)).not.toBeNull();

    // Admin audit entry recorded with actorEmail, action, suite IDs/names, and count.
    const audit = await repo.listAdminAuditEvents({ action: 'eval_suite.retention_purged' });
    expect(audit.events).toHaveLength(1);
    const entry = audit.events[0]!;
    expect(entry.actorEmail).toBe('system-maintenance');
    expect(entry.summary).toContain('Expired SOC Prompts');
    expect(entry.summary).toContain(expiredSoc.suiteId);
    expect(entry.summary).toContain('Aged SOC Prompts');
    expect(entry.summary).toContain(oldSoc.suiteId);
    const parsedAfter = JSON.parse(entry.afterJson ?? '{}') as {
      purgedCount: number;
      suites: Array<{ suiteId: string; name: string }>;
    };
    expect(parsedAfter.purgedCount).toBe(2);
    expect(parsedAfter.suites.map((s) => s.suiteId).sort()).toEqual(
      [expiredSoc.suiteId, oldSoc.suiteId].sort(),
    );

    // Structured log reports purgedAudit and purgedSuites separately.
    const retentionLog = logSpy.mock.calls
      .map((args) => String(args[0]))
      .find((line) => line.includes('"maintenance_prompt_retention"'));
    expect(retentionLog).toBeDefined();
    expect(JSON.parse(retentionLog!)).toMatchObject({
      severity: 'INFO',
      event: 'maintenance_prompt_retention',
      effectiveRetentionDays: 30,
      purgedAudit: 1,
      purgedSuites: 2,
    });

    // Old budget counter snapshot pruned; fresh snapshot kept.
    const snapRows = execRawSqlite(dbPath, 'SELECT redis_key FROM budget_counter_snapshots');
    expect(snapRows.map((r) => r.redis_key)).toEqual(['agy:spend:org_monthly:org-1:2026-12']);

    // Expired eval key deleted; active eval key and regular expired broker key preserved.
    const remainingKeys = execRawSqlite(
      dbPath,
      'SELECT key_id FROM issued_keys ORDER BY key_alias ASC',
    );
    expect(remainingKeys.map((r) => r.key_id).sort()).toEqual(
      [activeEvalKey.keyId, regularKey.keyId].sort(),
    );

    await repo.close();
  });

  it('issueTrialKey and revokeTrialKeys leave zero eval_runner auth_phase rows and delete revoked key row', async () => {
    const { dbPath, repo, user, config } = await setupRepo();
    const deletedHashes: string[] = [];
    const services = {
      config,
      repo,
      litellmClient: {
        generateKey: vi.fn().mockResolvedValue({
          apiKey: 'mock-eval-token-1',
          keyPrefix: 'mock-ev',
          keyHash: 'hash-eval-1',
          expiresAt: new Date(Date.now() + 45 * 60_000).toISOString(),
        }),
        deleteKey: vi.fn().mockImplementation(async (hash: string) => {
          deletedHashes.push(hash);
        }),
      },
    } as unknown as AppServices;

    const apiKey = await issueTrialKey(services, user, 'trial-abc');
    expect(apiKey).toBe('mock-eval-token-1');

    // While active, raw SQL stores v1.1.0-compatible auth_phase with is_eval_runner = 1.
    const rawActive = execRawSqlite(
      dbPath,
      'SELECT key_id, auth_phase, is_eval_runner FROM issued_keys',
    );
    expect(rawActive).toHaveLength(1);
    expect(rawActive[0]).toMatchObject({ auth_phase: 'phase2_broker', is_eval_runner: 1 });
    expect(
      execRawSqlite(dbPath, "SELECT key_id FROM issued_keys WHERE auth_phase = 'eval_runner'"),
    ).toEqual([]);

    // Revoking deletes the key in LiteLLM, revokes it, and removes the issued_keys row.
    await revokeTrialKeys(services, ['trial-abc'], 'eval_attempt_finished');
    expect(deletedHashes).toEqual(['hash-eval-1']);
    expect(execRawSqlite(dbPath, 'SELECT key_id FROM issued_keys')).toEqual([]);

    // Transient row-delete failure during revokeTrialKeys is non-fatal and cleaned by hourly maintenance.
    (services.litellmClient.generateKey as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      apiKey: 'mock-eval-token-2',
      keyPrefix: 'mock-ev',
      keyHash: 'hash-eval-2',
      expiresAt: new Date(Date.now() + 45 * 60_000).toISOString(),
    });
    await issueTrialKey(services, user, 'trial-def');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(repo, 'deleteIssuedKeysByIds').mockRejectedValueOnce(new Error('sqlite busy'));
    await revokeTrialKeys(services, ['trial-def'], 'eval_attempt_finished');
    expect(warnSpy).toHaveBeenCalled();
    expect(await repo.listIssuedKeys({ activeOnly: true, authPhase: 'eval_runner' })).toEqual([]);
    expect(execRawSqlite(dbPath, 'SELECT key_id FROM issued_keys')).toHaveLength(1);

    vi.spyOn(console, 'log').mockImplementation(() => {});
    const bqTelemetry = new BigQueryTelemetryService(config);
    await runMaintenance({ config, repo, bqTelemetry });
    expect(execRawSqlite(dbPath, 'SELECT key_id FROM issued_keys')).toEqual([]);

    await repo.close();
  });
});
