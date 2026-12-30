import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BudgetPolicy, User } from '@agy/shared';
import type { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import { PgControlPlaneRepository } from '../db/pgRepository.js';
import {
  SqliteControlPlaneRepository,
  type ControlPlaneRepository,
} from '../db/repository.js';
import type { AppServices } from '../routes/context.js';
import { buildApp, type BuiltApp } from '../server.js';
import {
  BudgetEngine,
  FALLBACK_LUA_SCRIPT,
  SET_SPEND_IF_HIGHER_LUA,
  buildBudgetAlertDedupKey,
  getMonthKey,
  getNextBillingCycleResetIso,
  getPeriodKeys,
  resolveEffectiveBillingCycleStartDay,
} from '../services/budgetEngine.js';
import { BudgetSnapshotService } from '../services/budgetSnapshot.js';
import { syncInheritedMemberAllowances } from '../services/memberAllowanceSync.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';

const postgresUrl = process.env.TEST_POSTGRES_URL?.trim() ?? '';
const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-r3-budget-'));
  tempDirs.push(dir);
  return path.join(dir, 'control-plane.db');
}

function createMockRedis() {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();
  const lists = new Map<string, string[]>();
  const sets = new Map<string, Set<string>>();
  const ttls = new Map<string, number>();
  const runEval = (
    script: string,
    _numKeys: number,
    key: string,
    ...argv: Array<string | number>
  ) => {
    if (script.trim() === SET_SPEND_IF_HIGHER_LUA.trim()) {
      const cur = Number.parseInt(kv.get(key) ?? '0', 10) || 0;
      const next = Number.parseInt(String(argv[0] ?? '0'), 10) || 0;
      if (next > cur) {
        kv.set(key, String(next));
        return 1;
      }
      return 0;
    }
    return 0;
  };
  const mockRedis = {
    hset: async (key: string, fields: Record<string, string>) => {
      hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
      return Object.keys(fields).length;
    },
    hgetall: async (key: string) => ({ ...(hashes.get(key) ?? {}) }),
    set: async (key: string, val: string) => {
      kv.set(key, val);
      return 'OK';
    },
    get: async (key: string) => kv.get(key) ?? null,
    mget: async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null),
    del: async (key: string) => {
      kv.delete(key);
      hashes.delete(key);
      return 1;
    },
    script: async () => 'sha-mock',
    eval: async (
      script: string,
      numKeys: number,
      key: string,
      ...argv: Array<string | number>
    ) => runEval(script, numKeys, key, ...argv),
    evalsha: async (): Promise<unknown[]> => ['ALLOW', '', 0, ''],
    lrange: async (key: string, start: number, stop: number) => {
      const items = lists.get(key) ?? [];
      return stop < 0 ? items.slice(start) : items.slice(start, stop + 1);
    },
    sadd: async (key: string, ...members: string[]) => {
      const bucket = sets.get(key) ?? new Set<string>();
      let added = 0;
      for (const m of members) {
        if (!bucket.has(m)) {
          bucket.add(m);
          added += 1;
        }
      }
      sets.set(key, bucket);
      return added;
    },
    smembers: async (key: string) => Array.from(sets.get(key) ?? []),
    expire: async (key: string, seconds: number) => {
      ttls.set(key, seconds);
      return 1;
    },
    ping: async () => 'PONG',
    quit: async () => 'OK',
    disconnect: () => {},
    pipeline: () => {
      const ops: Array<() => unknown> = [];
      const pipe = {
        hset: (key: string, fields: Record<string, string>) => {
          ops.push(() => {
            hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
            return 'OK';
          });
          return pipe;
        },
        set: (key: string, val: string) => {
          ops.push(() => {
            kv.set(key, val);
            return 'OK';
          });
          return pipe;
        },
        del: (key: string) => {
          ops.push(() => {
            kv.delete(key);
            hashes.delete(key);
            return 1;
          });
          return pipe;
        },
        eval: (
          script: string,
          numKeys: number,
          key: string,
          ...argv: Array<string | number>
        ) => {
          ops.push(() => runEval(script, numKeys, key, ...argv));
          return pipe;
        },
        exec: async () => ops.map((fn) => [null, fn()]),
      };
      return pipe;
    },
  } as unknown as Redis;
  return { mockRedis, kv, hashes, lists, sets, ttls };
}

async function createSqliteHarness() {
  const dbPath = makeTempDb();
  const repo = new SqliteControlPlaneRepository(dbPath);
  await repo.init();
  const config = loadConfig({
    nodeEnv: 'test',
    sqlitePath: dbPath,
    seedMode: 'none',
    logLevel: 'silent',
  });
  return {
    repo,
    config,
    cleanup: async () => {
      await repo.close();
    },
  };
}

async function seedOrgHierarchy(repo: ControlPlaneRepository, userCount: number) {
  await repo.createOrganization({ orgId: 'org-1', name: 'Acme Corp' });
  await repo.createBusinessUnit({ buId: 'bu-1', orgId: 'org-1', name: 'Engineering' });
  await repo.createTeam({
    teamId: 'team-1',
    orgId: 'org-1',
    buId: 'bu-1',
    name: 'Platform',
    managerEmail: 'mgr@acme.example',
  });
  await repo.upsertBudgetPolicy('org', 'org-1', {
    monthlyUsdLimit: 50_000,
    monthlyUncapped: false,
    updatedBy: 'ops@acme.example',
  });
  await repo.upsertBudgetPolicy('bu', 'bu-1', {
    monthlyUsdLimit: 25_000,
    monthlyUncapped: false,
    updatedBy: 'ops@acme.example',
  });
  await repo.upsertBudgetPolicy('team', 'team-1', {
    monthlyUsdLimit: 10_000,
    monthlyUncapped: false,
    updatedBy: 'ops@acme.example',
  });
  const users: User[] = [];
  for (let i = 0; i < userCount; i += 1) {
    const idx = String(i + 1).padStart(3, '0');
    const user = await repo.createUser({
      email: `dev-${idx}@acme.example`,
      displayName: `Dev ${idx}`,
      orgId: 'org-1',
      buId: 'bu-1',
      teamId: 'team-1',
      role: 'developer',
    });
    users.push(user);
  }
  return users;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Item #59 (bu1): billing start day counter keys and scheduled switch', () => {
  it('qualifies non-1st getPeriodKeys monthKey with -d<day> while keeping day 1 and getMonthKey unchanged', () => {
    const dec10 = new Date('2026-12-10T10:00:00.000Z');
    const dec15 = new Date('2026-12-15T00:00:00.000Z');
    const jan01 = new Date('2027-01-01T00:00:00.000Z');
    const jan14 = new Date('2027-01-14T23:59:59.000Z');
    const jan15 = new Date('2027-01-15T00:00:00.000Z');

    // Day 1 and invalid values stay plain YYYY-MM so existing counters do not reset.
    expect(getPeriodKeys(dec10, 'UTC', 1)).toMatchObject({
      dayKey: '2026-12-10',
      monthKey: '2026-12',
      monthStartIso: '2026-12-01T00:00:00.000Z',
    });
    expect(getPeriodKeys(dec10, 'UTC', 0).monthKey).toBe('2026-12');
    expect(getPeriodKeys(dec10, 'UTC', 29).monthKey).toBe('2026-12');
    expect(getPeriodKeys(dec10, 'UTC', Number.NaN).monthKey).toBe('2026-12');

    // Non-1st days append unpadded `-d<day>` and never collide with plain `YYYY-MM`.
    expect(getPeriodKeys(dec10, 'UTC', 15)).toMatchObject({
      monthKey: '2026-11-d15',
      monthStartIso: '2026-11-15T00:00:00.000Z',
    });
    expect(getMonthKey(dec10, 'UTC', 15)).toBe('2026-11');
    expect(getPeriodKeys(dec15, 'UTC', 15)).toMatchObject({
      monthKey: '2026-12-d15',
      monthStartIso: '2026-12-15T00:00:00.000Z',
    });
    expect(getPeriodKeys(jan01, 'UTC', 15).monthKey).toBe('2026-12-d15');
    expect(getPeriodKeys(jan01, 'UTC', 15).monthKey).not.toBe(
      getPeriodKeys(dec10, 'UTC', 1).monthKey,
    );
    expect(getPeriodKeys(jan14, 'UTC', 15).monthKey).toBe('2026-12-d15');
    expect(getPeriodKeys(jan15, 'UTC', 15).monthKey).toBe('2027-01-d15');

    expect(getPeriodKeys(dec10, 'UTC', 5).monthKey).toBe('2026-12-d5');
    expect(getPeriodKeys(dec15, 'UTC', 15.9).monthKey).toBe('2026-12-d15');

    // Timezone boundary: 2026-12-14 16:59:59Z is Dec 14 in Asia/Bangkok; +1s is Dec 15.
    expect(getPeriodKeys(new Date('2026-12-14T16:59:59.000Z'), 'Asia/Bangkok', 15).monthKey).toBe(
      '2026-11-d15',
    );
    expect(getPeriodKeys(new Date('2026-12-14T17:00:00.000Z'), 'Asia/Bangkok', 15).monthKey).toBe(
      '2026-12-d15',
    );
  });

  it('computes the end of the active billing period for getNextBillingCycleResetIso', () => {
    expect(getNextBillingCycleResetIso(new Date('2026-12-10T10:00:00.000Z'), 'UTC', 1)).toBe(
      '2027-01-01T00:00:00.000Z',
    );
    expect(
      getNextBillingCycleResetIso(new Date('2026-12-10T10:00:00.000Z'), 'Asia/Bangkok', 1),
    ).toBe('2026-12-31T17:00:00.000Z');
    expect(getNextBillingCycleResetIso(new Date('2026-12-10T10:00:00.000Z'), 'UTC', 15)).toBe(
      '2026-12-15T00:00:00.000Z',
    );
    expect(getNextBillingCycleResetIso(new Date('2026-12-20T10:00:00.000Z'), 'UTC', 15)).toBe(
      '2027-01-15T00:00:00.000Z',
    );
    expect(getNextBillingCycleResetIso(new Date('2027-01-28T00:00:00.000Z'), 'UTC', 28)).toBe(
      '2027-02-28T00:00:00.000Z',
    );
  });

  it('schedules billingCycleStartDay changes via PUT/PATCH /api/v1/ops/settings, syncs to Redis, and supports cancellation', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-10T10:00:00.000Z'));

    const { mockRedis, hashes } = createMockRedis();
    const built: BuiltApp = await buildApp(
      {
        sqlitePath: makeTempDb(),
        seedMode: 'none',
        authMode: 'local_pilot',
        sessionSecret: 'r3-budget-engine-test-secret-0123456789abcdef',
        logLevel: 'silent',
      },
      { redisClient: mockRedis },
    );

    const [seededUser] = await seedOrgHierarchy(built.services.repo, 1);
    const admin = await built.services.repo.createUser({
      email: 'ops-admin@acme.example',
      displayName: 'Ops Admin',
      orgId: seededUser.orgId,
      buId: seededUser.buId,
      teamId: seededUser.teamId,
      role: 'org_admin',
    });
    const mintAdminCookie = async () => {
      const token = await createSessionToken(
        {
          userId: admin.userId,
          email: admin.email,
          role: admin.role,
          sessionVersion: admin.sessionVersion ?? 1,
        },
        built.services.sessionSecret,
      );
      return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
    };
    const sendSettings = async (method: 'PUT' | 'PATCH', payload: Record<string, unknown>) =>
      built.app.inject({
        method,
        url: '/api/v1/ops/settings',
        headers: { cookie: await mintAdminCookie() },
        payload,
      });

    try {
      const initialRedis = hashes.get('agy:ops:settings');
      expect(initialRedis?.billing_cycle_start_day).toBe('1');
      expect(initialRedis?.pending_billing_cycle_start_day).toBe('');
      expect(initialRedis?.pending_billing_cycle_effective_at).toBe('');

      // Changing from 1 to 15 mid-month keeps active day at 1 and schedules 15 for Jan 1.
      const scheduleRes = await sendSettings('PUT', { billingCycleStartDay: 15 });
      expect(scheduleRes.statusCode).toBe(200);
      expect(scheduleRes.json()).toMatchObject({
        billingCycleStartDay: 1,
        pendingBillingCycleStartDay: 15,
        pendingBillingCycleEffectiveAt: '2027-01-01T00:00:00.000Z',
      });
      expect(hashes.get('agy:ops:settings')).toMatchObject({
        billing_cycle_start_day: '1',
        pending_billing_cycle_start_day: '15',
        pending_billing_cycle_effective_at: '2027-01-01T00:00:00.000Z',
      });

      // Unrelated PATCH preserves pending billing cycle schedule.
      const unrelatedRes = await sendSettings('PATCH', { cacheTargetPct: 60 });
      expect(unrelatedRes.statusCode).toBe(200);
      expect(unrelatedRes.json()).toMatchObject({
        cacheTargetPct: 60,
        billingCycleStartDay: 1,
        pendingBillingCycleStartDay: 15,
        pendingBillingCycleEffectiveAt: '2027-01-01T00:00:00.000Z',
      });

      // Updating the target day ignores any caller-supplied backdated effectiveAt.
      const updatePendingRes = await sendSettings('PATCH', {
        billingCycleStartDay: 20,
        pendingBillingCycleEffectiveAt: '2026-12-01T00:00:00.000Z',
      });
      expect(updatePendingRes.statusCode).toBe(200);
      expect(updatePendingRes.json()).toMatchObject({
        billingCycleStartDay: 1,
        pendingBillingCycleStartDay: 20,
        pendingBillingCycleEffectiveAt: '2027-01-01T00:00:00.000Z',
      });

      // Full-object echo of GET keeps pending day intact.
      const echoRes = await sendSettings('PUT', {
        billingCycleStartDay: 1,
        pendingBillingCycleStartDay: 20,
        pendingBillingCycleEffectiveAt: '2027-01-01T00:00:00.000Z',
        cacheTargetPct: 62,
      });
      expect(echoRes.statusCode).toBe(200);
      expect(echoRes.json()).toMatchObject({
        billingCycleStartDay: 1,
        pendingBillingCycleStartDay: 20,
        pendingBillingCycleEffectiveAt: '2027-01-01T00:00:00.000Z',
      });

      // Explicit null clears both pending fields in DB and Redis.
      const cancelNullRes = await sendSettings('PATCH', { pendingBillingCycleStartDay: null });
      expect(cancelNullRes.statusCode).toBe(200);
      expect(cancelNullRes.json()).toMatchObject({
        billingCycleStartDay: 1,
        pendingBillingCycleStartDay: null,
        pendingBillingCycleEffectiveAt: null,
      });
      expect(hashes.get('agy:ops:settings')).toMatchObject({
        billing_cycle_start_day: '1',
        pending_billing_cycle_start_day: '',
        pending_billing_cycle_effective_at: '',
      });

      // Saving the active day back also cancels a pending schedule.
      await sendSettings('PUT', { billingCycleStartDay: 15 });
      const cancelActiveRes = await sendSettings('PUT', { billingCycleStartDay: 1 });
      expect(cancelActiveRes.statusCode).toBe(200);
      expect(cancelActiveRes.json()).toMatchObject({
        billingCycleStartDay: 1,
        pendingBillingCycleStartDay: null,
        pendingBillingCycleEffectiveAt: null,
      });

      // Re-schedule 15, jump past Jan 1 without reading getOrgPeriodConfig first, and change to 20:
      // route promotes 15 first, then schedules 20 for Jan 15 (end of active day-15 cycle).
      await sendSettings('PUT', { billingCycleStartDay: 15 });
      vi.setSystemTime(new Date('2027-01-02T09:00:00.000Z'));
      const afterRolloverRes = await sendSettings('PUT', { billingCycleStartDay: 20 });
      expect(afterRolloverRes.statusCode).toBe(200);
      expect(afterRolloverRes.json()).toMatchObject({
        billingCycleStartDay: 15,
        pendingBillingCycleStartDay: 20,
        pendingBillingCycleEffectiveAt: '2027-01-15T00:00:00.000Z',
      });
    } finally {
      vi.useRealTimers();
      await built.app.close();
    }
  });

  it('lazily promotes pendingBillingCycleStartDay in getOrgPeriodConfig once effective, deduplicates concurrent promotions, and isolates Redis counters', async () => {
    const harness = await createSqliteHarness();
    const { mockRedis, kv, hashes } = createMockRedis();
    const engine = new BudgetEngine(harness.repo, harness.config, mockRedis);
    try {
      await engine.init();
      const [user] = await seedOrgHierarchy(harness.repo, 1);

      await harness.repo.upsertOpsSettings({
        defaultResetTimezone: 'UTC',
        billingCycleStartDay: 1,
        pendingBillingCycleStartDay: 15,
        pendingBillingCycleEffectiveAt: '2027-01-01T00:00:00.000Z',
        updatedBy: 'ops@acme.example',
      });

      // Before rollover: stays on day 1 and does not promote.
      const before = await engine.getOrgPeriodConfig(new Date('2026-12-31T23:59:59.000Z'));
      expect(before).toEqual({ timeZone: 'UTC', billingCycleStartDay: 1 });
      const stillPending = await harness.repo.getOpsSettings();
      expect(stillPending.billingCycleStartDay).toBe(1);
      expect(stillPending.pendingBillingCycleStartDay).toBe(15);

      // Seed December day-1 counter with $9,500.
      kv.set('agy:spend:team_monthly:team-1:2026-12', '9500000000');

      // Concurrent reads right at rollover promote once (single-flight).
      const upsertSpy = vi.spyOn(harness.repo, 'upsertOpsSettings');
      const atRollover = new Date('2027-01-01T00:00:00.000Z');
      const [cfgA, cfgB, cfgC] = await Promise.all([
        engine.getOrgPeriodConfig(atRollover),
        engine.getOrgPeriodConfig(atRollover),
        engine.getOrgPeriodConfig(atRollover),
      ]);
      expect(cfgA).toEqual({ timeZone: 'UTC', billingCycleStartDay: 15 });
      expect(cfgB).toEqual({ timeZone: 'UTC', billingCycleStartDay: 15 });
      expect(cfgC).toEqual({ timeZone: 'UTC', billingCycleStartDay: 15 });
      expect(upsertSpy).toHaveBeenCalledTimes(1);

      const promoted = await harness.repo.getOpsSettings();
      expect(promoted.billingCycleStartDay).toBe(15);
      expect(promoted.pendingBillingCycleStartDay).toBeNull();
      expect(promoted.pendingBillingCycleEffectiveAt).toBeNull();
      expect(hashes.get('agy:ops:settings')).toMatchObject({
        billing_cycle_start_day: '15',
        pending_billing_cycle_start_day: '',
        pending_billing_cycle_effective_at: '',
      });

      // Live Redis spend snapshot reads `2026-12-d15` ($0), never the prior `2026-12` ($9,500).
      const snap = await engine.getLiveRedisSpendSnapshot(
        { orgIds: ['org-1'], buIds: ['bu-1'], teamIds: ['team-1'], userIds: [user.userId] },
        atRollover,
      );
      expect(snap.monthlyByTeam.get('team-1') ?? 0).toBe(0);

      // Warming spend writes to `2026-12-d15`, leaving `2026-12` untouched.
      kv.set('agy:spend:team_monthly:team-1:2026-12-d15', '100000000');
      const snapAfter = await engine.getLiveRedisSpendSnapshot(
        { orgIds: [], buIds: [], teamIds: ['team-1'], userIds: [] },
        atRollover,
      );
      expect(snapAfter.monthlyByTeam.get('team-1')).toBe(100_000_000);
      expect(kv.get('agy:spend:team_monthly:team-1:2026-12')).toBe('9500000000');

      // Local-mode checkAndReserve promotes a due pending switch and indexes localInflight under `-d20`.
      const localEngine = new BudgetEngine(harness.repo, harness.config);
      await harness.repo.upsertOpsSettings({
        billingCycleStartDay: 15,
        pendingBillingCycleStartDay: 20,
        pendingBillingCycleEffectiveAt: '2027-01-15T00:00:00.000Z',
        updatedBy: 'ops@acme.example',
      });
      await harness.repo.upsertBudgetPolicy('user', user.userId, {
        monthlyUsdLimit: 500,
        monthlyUncapped: false,
        dailyUsdLimit: null,
        updatedBy: 'ops@acme.example',
      });
      const jan16 = new Date('2027-01-16T08:00:00.000Z');
      const ctx = await localEngine.checkAndReserve({
        user,
        requestedModel: 'gemini-4-hydrogen',
        estReserveMicroUsd: 2_500_000,
        now: jan16,
      });
      expect(ctx.action).toBe('ALLOW');
      expect((await harness.repo.getOpsSettings()).billingCycleStartDay).toBe(20);
      expect(localEngine.getLocalInflightMicroUsd('team_monthly', 'team-1', jan16, 20, 'UTC')).toBe(
        2_500_000,
      );
      expect(localEngine.getLocalInflightMicroUsd('team_monthly', 'team-1', jan16, 1, 'UTC')).toBe(
        0,
      );
      await localEngine.settle(ctx, 2_500_000);
      expect(localEngine.getLocalInflightMicroUsd('team_monthly', 'team-1', jan16, 20, 'UTC')).toBe(
        0,
      );
    } finally {
      await engine.close();
      await harness.cleanup();
    }
  });

  it('ignores missing or invalid pending effective timestamps', () => {
    expect(
      resolveEffectiveBillingCycleStartDay(
        {
          billingCycleStartDay: 1,
          pendingBillingCycleStartDay: 15,
          pendingBillingCycleEffectiveAt: null,
        },
        new Date('2027-05-01T00:00:00.000Z'),
      ),
    ).toMatchObject({ billingCycleStartDay: 1, shouldPromote: false });

    expect(
      resolveEffectiveBillingCycleStartDay(
        {
          billingCycleStartDay: 1,
          pendingBillingCycleStartDay: 15,
          pendingBillingCycleEffectiveAt: 'not-a-date',
        },
        new Date('2027-05-01T00:00:00.000Z'),
      ),
    ).toMatchObject({ billingCycleStartDay: 1, shouldPromote: false });
  });
});

describe('Item #61 (bu3): limit-qualified threshold alert deduplication', () => {
  it('formats dedup keys with effective limit in micro-USD before threshold', () => {
    expect(
      buildBudgetAlertDedupKey('team_monthly', 'team-1', '2026-12', 1_000_000_000, 70),
    ).toBe('team_monthly:team-1:2026-12:1000000000:70');
    expect(
      buildBudgetAlertDedupKey('team_monthly', 'team-1', '2026-12-d15', 2_000_000_000.4, 100),
    ).toBe('team_monthly:team-1:2026-12-d15:2000000000:100');
  });

  it('re-emits threshold alerts after a cap raise or top-up while deduplicating at the same limit', async () => {
    const harness = await createSqliteHarness();
    const engine = new BudgetEngine(harness.repo, harness.config);
    try {
      const [user] = await seedOrgHierarchy(harness.repo, 1);
      await harness.repo.upsertBudgetPolicy('org', 'org-1', {
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
        updatedBy: 'ops@acme.example',
      });
      await harness.repo.upsertBudgetPolicy('bu', 'bu-1', {
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
        updatedBy: 'ops@acme.example',
      });
      await harness.repo.upsertBudgetPolicy('team', 'team-1', {
        monthlyUsdLimit: 1_000,
        monthlyUncapped: false,
        alertPct1: 70,
        alertPct2: 85,
        downgradePct: 90,
        hardStopPct: 100,
        updatedBy: 'ops@acme.example',
      });
      await harness.repo.upsertBudgetPolicy('user', user.userId, {
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
        dailyUsdLimit: 20,
        updatedBy: 'ops@acme.example',
      });

      const now = new Date('2026-12-20T12:00:00.000Z');
      let teamSpendMicro = 1_010_000_000; // $1,010 (101% of $1,000)
      let userDailySpendMicro = 15_000_000; // $15 (75% of $20)
      vi.spyOn(harness.repo, 'getSingleScopeSpendMicroUsd').mockImplementation(async (scope) => {
        if (scope === 'team_monthly') return teamSpendMicro;
        if (scope === 'user_daily') return userDailySpendMicro;
        return 0;
      });
      const recordSpy = vi.spyOn(harness.repo, 'recordBudgetAlertIfNew');

      // Hit 101% of $1,000 team cap -> emits team_monthly alerts keyed by 1_000_000_000.
      const res1 = await engine.checkAndReserve({
        user,
        requestedModel: 'gemini-4-hydrogen',
        estReserveMicroUsd: 0,
        now,
      });
      expect(res1.action).toBe('BLOCK');
      expect(res1.alertsEmitted.map((a) => a.thresholdPct)).toEqual([70, 85, 90, 100]);
      expect(recordSpy.mock.calls.map(([key]) => key)).toEqual([
        'team_monthly:team-1:2026-12:1000000000:70',
        'team_monthly:team-1:2026-12:1000000000:85',
        'team_monthly:team-1:2026-12:1000000000:90',
        'team_monthly:team-1:2026-12:1000000000:100',
      ]);

      // Repeat at the same $1,000 cap -> no duplicate alerts emitted.
      const res2 = await engine.checkAndReserve({
        user,
        requestedModel: 'gemini-4-hydrogen',
        estReserveMicroUsd: 0,
        now,
      });
      expect(res2.alertsEmitted).toEqual([]);

      // Raise team cap from $1,000 to $2,000 and cross 75% ($1,500) -> fresh 70% alert emitted!
      await harness.repo.upsertBudgetPolicy('team', 'team-1', {
        monthlyUsdLimit: 2_000,
        monthlyUncapped: false,
        updatedBy: 'ops@acme.example',
      });
      teamSpendMicro = 1_500_000_000;
      userDailySpendMicro = 15_000_000; // also crosses 70% of $20 daily cap now that request is allowed
      const res3 = await engine.checkAndReserve({
        user,
        requestedModel: 'gemini-4-hydrogen',
        estReserveMicroUsd: 0,
        now,
      });
      expect(res3.action).toBe('ALLOW');
      expect(
        res3.alertsEmitted.map((a) => `${a.scopeType}:${a.effectiveLimitUsd}:${a.thresholdPct}`),
      ).toEqual(['user_daily:20:70', 'team_monthly:2000:70']);

      // Approve a $500 top-up on the team (effective $2,500) and a $10 top-up on the user (effective daily $30).
      const expiresAt = '2026-12-25T12:00:00.000Z';
      await harness.repo.applyTopUpToPolicy(
        'team',
        'team-1',
        500,
        expiresAt,
        'ops@acme.example',
        crypto.randomUUID(),
      );
      await harness.repo.applyTopUpToPolicy(
        'user',
        user.userId,
        10,
        expiresAt,
        'ops@acme.example',
        crypto.randomUUID(),
      );

      teamSpendMicro = 1_800_000_000; // 72% of $2,500
      userDailySpendMicro = 22_000_000; // 73.3% of $30
      recordSpy.mockClear();
      const res4 = await engine.checkAndReserve({
        user,
        requestedModel: 'gemini-4-hydrogen',
        estReserveMicroUsd: 0,
        now,
      });
      expect(res4.action).toBe('ALLOW');
      expect(
        res4.alertsEmitted.map((a) => `${a.scopeType}:${a.effectiveLimitUsd}:${a.thresholdPct}`),
      ).toEqual(['user_daily:30:70', 'team_monthly:2500:70']);
      expect(recordSpy.mock.calls.map(([key]) => key)).toEqual([
        `user_daily:${user.userId}:2026-12-20:30000000:70`,
        'team_monthly:team-1:2026-12:2500000000:70',
      ]);
    } finally {
      await engine.close();
      await harness.cleanup();
    }
  });
});

interface SyncDriver {
  name: 'sqlite' | 'postgres';
  skip: boolean;
  setup: () => Promise<{
    repo: ControlPlaneRepository;
    secondRepo: ControlPlaneRepository;
    cleanup: () => Promise<void>;
  }>;
}

const syncDrivers: SyncDriver[] = [
  {
    name: 'sqlite',
    skip: false,
    setup: async () => {
      const dbPath = makeTempDb();
      const repo = new SqliteControlPlaneRepository(dbPath);
      await repo.init();
      return {
        repo,
        secondRepo: repo,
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
      const schema = `r3bu5_${crypto.randomBytes(4).toString('hex')}`;
      const admin = new pg.Client({ connectionString: postgresUrl });
      await admin.connect();
      await admin.query(`CREATE SCHEMA ${schema}`);
      const scopedUrl = new URL(postgresUrl);
      scopedUrl.searchParams.set('options', `-c search_path=${schema},public`);
      const repo = new PgControlPlaneRepository(scopedUrl.toString());
      const secondRepo = new PgControlPlaneRepository(scopedUrl.toString());
      await repo.init();
      return {
        repo,
        secondRepo,
        cleanup: async () => {
          await secondRepo.close();
          await repo.close();
          await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
          await admin.end();
        },
      };
    },
  },
];

describe('Item #71 (bu5): syncInheritedMemberAllowances re-reads each batch before Redis sync', () => {
  for (const driver of syncDrivers) {
    const suite = driver.skip ? describe.skip : describe;
    suite(`driver=${driver.name}`, () => {
      it('preserves top-ups and edits committed between the DB transaction and each Redis batch', async () => {
        const { repo, secondRepo, cleanup } = await driver.setup();
        const { mockRedis, hashes } = createMockRedis();
        const config = loadConfig({
          nodeEnv: 'test',
          sqlitePath: makeTempDb(),
          seedMode: 'none',
          logLevel: 'silent',
        });
        const engineA = new BudgetEngine(repo, config, mockRedis);
        const engineB = new BudgetEngine(secondRepo, config, mockRedis);
        try {
          await engineA.init();
          await engineB.init();

          // 30 inheriting users (2 Redis batches: 25 + 5) + 1 custom user preserved.
          const users = await seedOrgHierarchy(repo, 31);
          const customUser = users[30]!;
          for (let i = 0; i < 30; i += 1) {
            await repo.upsertBudgetPolicy('user', users[i]!.userId, {
              monthlyUsdLimit: 100,
              dailyUsdLimit: 10,
              allowanceSource: 'inherited',
              updatedBy: 'ops@acme.example',
            });
          }
          await repo.upsertBudgetPolicy('user', customUser.userId, {
            monthlyUsdLimit: 450,
            dailyUsdLimit: 45,
            allowanceSource: 'custom',
            updatedBy: 'ops@acme.example',
          });

          // Raise the org default to $300/mo, $30/day.
          await repo.upsertBudgetPolicy('org', 'org-1', {
            monthlyUsdLimit: 50_000,
            defaultMemberMonthlyUsdLimit: 300,
            defaultMemberDailyUsdLimit: 30,
            updatedBy: 'ops@acme.example',
          });

          // Determine exact user order that `listUsers` returns so indices 4 (batch 1) and
          // 27/28/29 (batch 2) are deterministic on both SQLite and Postgres.
          const orderedInheriting = (await repo.listUsers({ status: 'active' })).filter(
            (u) => u.userId !== customUser.userId,
          );
          const batch1TopupUser = orderedInheriting[4]!;
          const batch2TopupUser = orderedInheriting[27]!;
          const batch2CustomEditUser = orderedInheriting[28]!;
          const batch2DeletedUser = orderedInheriting[29]!;
          const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();

          // Simulate Admin B approving a $40 top-up for a batch-1 user right after Admin A's tx commits.
          let injectedBatch1Race = false;
          const origWithTx = repo.withTransaction.bind(repo);
          vi.spyOn(repo, 'withTransaction').mockImplementation(async (fn) => {
            const result = await origWithTx(fn);
            if (!injectedBatch1Race) {
              injectedBatch1Race = true;
              const credited = await secondRepo.applyTopUpToPolicy(
                'user',
                batch1TopupUser.userId,
                40,
                expiresAt,
                'approver-b@acme.example',
                crypto.randomUUID(),
              );
              if (credited) await engineB.syncPolicyToRedis(credited);
            }
            return result;
          });

          // Track chunked re-reads (should be 2 calls: 25 users, then 5 users).
          const batchReadSpy = vi.spyOn(repo, 'listBudgetPoliciesByScopeIds');

          // Simulate Admin B mutating batch-2 users while batch 1 is being pushed to Redis.
          let injectedBatch2Race = false;
          const origSync = engineA.syncPolicyToRedis.bind(engineA);
          vi.spyOn(engineA, 'syncPolicyToRedis').mockImplementation(async (policy: BudgetPolicy) => {
            if (!injectedBatch2Race) {
              injectedBatch2Race = true;
              const credited2 = await secondRepo.applyTopUpToPolicy(
                'user',
                batch2TopupUser.userId,
                75,
                expiresAt,
                'approver-b@acme.example',
                crypto.randomUUID(),
              );
              if (credited2) await engineB.syncPolicyToRedis(credited2);

              const raised = await secondRepo.upsertBudgetPolicy(
                'user',
                batch2CustomEditUser.userId,
                {
                  monthlyUsdLimit: 900,
                  dailyUsdLimit: 90,
                  allowanceSource: 'custom',
                  updatedBy: 'approver-b@acme.example',
                },
              );
              await engineB.syncPolicyToRedis(raised);

              await secondRepo.deleteBudgetPolicy('user', batch2DeletedUser.userId);
              hashes.delete(`agy:policy:user:${batch2DeletedUser.userId}`);
            }
            return origSync(policy);
          });

          const res = await syncInheritedMemberAllowances(
            { repo, budgetEngine: engineA } as unknown as AppServices,
            {
              scopeType: 'org',
              scopeId: 'org-1',
              updatedBy: 'admin-a@acme.example',
            },
          );

          expect(res.dryRun).toBe(false);
          expect(res.affectedCount).toBe(30);
          expect(res.preservedCustomCount).toBe(1);
          expect(res.syncedRedisCount).toBe(29);

          expect(batchReadSpy).toHaveBeenCalledTimes(2);
          expect(batchReadSpy.mock.calls[0]?.[1]).toHaveLength(25);
          expect(batchReadSpy.mock.calls[1]?.[1]).toHaveLength(5);

          // Batch-1 top-up survived alongside the new $300/$30 default.
          expect(hashes.get(`agy:policy:user:${batch1TopupUser.userId}`)).toMatchObject({
            limit_micro_usd: '300000000',
            topup_micro_usd: '40000000',
          });
          expect(hashes.get(`agy:policy:user_daily:${batch1TopupUser.userId}`)).toMatchObject({
            limit_micro_usd: '30000000',
            topup_micro_usd: '40000000',
          });

          // Batch-2 top-up survived alongside the new $300/$30 default.
          expect(hashes.get(`agy:policy:user:${batch2TopupUser.userId}`)).toMatchObject({
            limit_micro_usd: '300000000',
            topup_micro_usd: '75000000',
          });

          // Batch-2 concurrent custom cap raise was not overwritten back to $300.
          expect(hashes.get(`agy:policy:user:${batch2CustomEditUser.userId}`)).toMatchObject({
            limit_micro_usd: '900000000',
          });

          // Batch-2 deleted policy was not resurrected in Redis.
          expect(hashes.has(`agy:policy:user:${batch2DeletedUser.userId}`)).toBe(false);
        } finally {
          await engineB.close();
          await engineA.close();
          await cleanup();
        }
      });
    });
  }
});

describe('Release 3 review fixes: FALLBACK_LUA_SCRIPT parity, Redis ack, settled-only reserve, and snapshot clock', () => {
  it('keeps FALLBACK_LUA_SCRIPT verbatim identical to gateway/redis_budget.lua', () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../../..');
    const canonicalLua = fs.readFileSync(path.join(repoRoot, 'gateway/redis_budget.lua'), 'utf8');
    expect(FALLBACK_LUA_SCRIPT).toBe(canonicalLua);
    expect(FALLBACK_LUA_SCRIPT).toContain(
      'local is_inflight_blocked = is_over_hard_stop and (inflight > 0) and ((spend + est_micro) <= hard_stop_micro)',
    );
  });

  it('unconditionally SADD agy:alerts:acked in acknowledgeRedisAlert even when absent from recent list', async () => {
    const harness = await createSqliteHarness();
    const { mockRedis, lists, sets, ttls } = createMockRedis();
    const engine = new BudgetEngine(harness.repo, harness.config, mockRedis);
    try {
      await engine.init();
      const missingRes = await engine.acknowledgeRedisAlert('alt-not-in-top-200');
      expect(missingRes).toBeNull();
      expect(sets.get('agy:alerts:acked')?.has('alt-not-in-top-200')).toBe(true);
      expect(ttls.get('agy:alerts:acked')).toBe(90 * 86_400);

      // Present entry still returns hydrated acknowledged alert object.
      lists.set('agy:alerts:recent', [
        JSON.stringify({
          alertId: 'alt-in-recent',
          eventTs: '2026-12-30T00:00:00.000Z',
          scopeType: 'team_monthly',
          scopeId: 'team-1',
          scopeName: 'Platform',
          thresholdPct: 85,
          actualPct: 86,
          spendUsd: 860,
          effectiveLimitUsd: 1000,
          requestedModel: 'gemini-4-neon',
          actionTaken: 'NOTIFY',
          acknowledged: false,
        }),
      ]);
      const foundRes = await engine.acknowledgeRedisAlert('alt-in-recent');
      expect(foundRes).toMatchObject({ alertId: 'alt-in-recent', acknowledged: true });
      expect(sets.get('agy:alerts:acked')?.has('alt-in-recent')).toBe(true);
    } finally {
      await engine.close();
      await harness.cleanup();
    }
  });

  it('evaluates alerts on settled spend in Redis checkAndReserve path (not projected)', async () => {
    const harness = await createSqliteHarness();
    const { mockRedis, kv } = createMockRedis();
    const engine = new BudgetEngine(harness.repo, harness.config, mockRedis);
    try {
      await engine.init();
      const [user] = await seedOrgHierarchy(harness.repo, 1);
      await harness.repo.upsertBudgetPolicy('org', 'org-1', {
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
        updatedBy: 'ops@acme.example',
      });
      await harness.repo.upsertBudgetPolicy('bu', 'bu-1', {
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
        updatedBy: 'ops@acme.example',
      });
      await harness.repo.upsertBudgetPolicy('team', 'team-1', {
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
        updatedBy: 'ops@acme.example',
      });
      await harness.repo.upsertBudgetPolicy('user', user.userId, {
        monthlyUsdLimit: 100,
        monthlyUncapped: false,
        dailyUsdLimit: null,
        alertPct1: 70,
        alertPct2: 85,
        downgradePct: 90,
        hardStopPct: 100,
        updatedBy: 'ops@acme.example',
      });

      const now = new Date('2026-12-20T12:00:00.000Z');
      kv.set(`agy:spend:user_monthly:${user.userId}:2026-12`, '50000000'); // $50 settled (50%)
      (mockRedis as unknown as { evalsha: () => Promise<unknown[]> }).evalsha = async () => [
        'ALLOW',
        '',
        50,
        '',
      ];
      // $50 settled + $45 reserve = 95% projected -> zero alerts emitted because settled is 50%.
      const r1 = await engine.checkAndReserve({
        user,
        requestedModel: 'gemini-4-neon',
        estReserveMicroUsd: 45_000_000,
        now,
      });
      expect(r1.action).toBe('ALLOW');
      expect(r1.alertsEmitted).toEqual([]);

      // $75 settled + $20 reserve = 95% projected -> only 70% alert with spendUsd=75 / actualPct=75.
      kv.set(`agy:spend:user_monthly:${user.userId}:2026-12`, '75000000');
      (mockRedis as unknown as { evalsha: () => Promise<unknown[]> }).evalsha = async () => [
        'ALLOW',
        '',
        75,
        '',
      ];
      const r2 = await engine.checkAndReserve({
        user,
        requestedModel: 'gemini-4-neon',
        estReserveMicroUsd: 20_000_000,
        now,
      });
      expect(r2.alertsEmitted.map((a) => ({ t: a.thresholdPct, p: a.actualPct, s: a.spendUsd }))).toEqual([
        { t: 70, p: 75, s: 75 },
      ]);
    } finally {
      await engine.close();
      await harness.cleanup();
    }
  });

  it('mirrors settled-only alerts/downgrade and BUDGET_RESERVED_IN_FLIGHT vs BUDGET_EXCEEDED in local fallback', async () => {
    const harness = await createSqliteHarness();
    const engine = new BudgetEngine(harness.repo, harness.config);
    try {
      const [user] = await seedOrgHierarchy(harness.repo, 1);
      await harness.repo.upsertBudgetPolicy('org', 'org-1', {
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
        updatedBy: 'ops@acme.example',
      });
      await harness.repo.upsertBudgetPolicy('bu', 'bu-1', {
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
        updatedBy: 'ops@acme.example',
      });
      await harness.repo.upsertBudgetPolicy('team', 'team-1', {
        monthlyUsdLimit: 100,
        monthlyUncapped: false,
        updatedBy: 'ops@acme.example',
      });
      await harness.repo.upsertBudgetPolicy('user', user.userId, {
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
        dailyUsdLimit: 10,
        alertPct1: 70,
        alertPct2: 85,
        downgradePct: 90,
        hardStopPct: 100,
        updatedBy: 'ops@acme.example',
      });

      const now = new Date('2026-12-20T12:00:00.000Z');
      let dailySpendMicro = 4_000_000; // $4 / $10 (40%)
      let teamSpendMicro = 0;
      vi.spyOn(harness.repo, 'getSingleScopeSpendMicroUsd').mockImplementation(async (scope) => {
        if (scope === 'user_daily') return dailySpendMicro;
        if (scope === 'team_monthly') return teamSpendMicro;
        return 0;
      });

      // $4 settled + $5.50 reserve = 95% projected -> ALLOW (no downgrade or alert on projection).
      const first = await engine.checkAndReserve({
        user,
        requestedModel: 'gemini-4-neon',
        estReserveMicroUsd: 5_500_000,
        now,
      });
      expect(first.action).toBe('ALLOW');
      expect(first.wasDowngraded).toBe(false);
      expect(first.alertsEmitted).toEqual([]);

      // While $5.50 is held, $2.00 fits alone ($6 <= $10) but not with inflight ($11.50 > $10) -> BUDGET_RESERVED_IN_FLIGHT.
      const held = await engine.checkAndReserve({
        user,
        requestedModel: 'gemini-4-neon',
        estReserveMicroUsd: 2_000_000,
        now,
      });
      expect(held.action).toBe('BLOCK');
      expect(held.triggeredScope).toBe('user_daily');
      expect(held.rateLimitReason).toBe('BUDGET_RESERVED_IN_FLIGHT');
      expect(held.retryAfterSec).toBe(5);
      expect(held.alertsEmitted).toEqual([]);

      // Single call exceeding cap on its own ($4 + $7 = $11 > $10) -> BUDGET_EXCEEDED even with inflight > 0.
      const tooBig = await engine.checkAndReserve({
        user,
        requestedModel: 'gemini-4-neon',
        estReserveMicroUsd: 7_000_000,
        now,
      });
      expect(tooBig.action).toBe('BLOCK');
      expect(tooBig.triggeredScope).toBe('user_daily');
      expect(tooBig.rateLimitReason).toBeUndefined();

      // Broader exhausted team scope takes precedence over narrower user_daily in-flight hold block.
      teamSpendMicro = 100_000_000;
      const teamWins = await engine.checkAndReserve({
        user,
        requestedModel: 'gemini-4-neon',
        estReserveMicroUsd: 2_000_000,
        now,
      });
      expect(teamWins.action).toBe('BLOCK');
      expect(teamWins.triggeredScope).toBe('team_monthly');
      expect(teamWins.rateLimitReason).toBeUndefined();
      teamSpendMicro = 0;

      // Release hold (inflight == 0). At $9.50 / $10.00 + $1.00 -> BUDGET_EXCEEDED (not BUDGET_RESERVED_IN_FLIGHT).
      await engine.settle(first, 0);
      dailySpendMicro = 9_500_000;
      const zeroInflight = await engine.checkAndReserve({
        user,
        requestedModel: 'gemini-4-neon',
        estReserveMicroUsd: 1_000_000,
        now,
      });
      expect(zeroInflight.action).toBe('BLOCK');
      expect(zeroInflight.rateLimitReason).toBeUndefined();
      expect(zeroInflight.highestPct).toBe(95);
    } finally {
      await engine.close();
      await harness.cleanup();
    }
  });

  it('forwards the caller-supplied now Date from BudgetSnapshotService.runOnce to getOrgPeriodConfig', async () => {
    const getOrgPeriodConfig = vi.fn(async (_now?: Date) => ({
      timeZone: 'UTC',
      billingCycleStartDay: 15,
    }));
    const { mockRedis } = createMockRedis();
    (mockRedis as unknown as { scan: () => Promise<[string, string[]]> }).scan = async () => [
      '0',
      [],
    ];
    const snapshot = new BudgetSnapshotService({
      repo: { upsertBudgetCounterSnapshots: vi.fn(async () => 0) },
      budgetEngine: {
        getSharedRedisClient: () => mockRedis,
        getOrgPeriodConfig,
      },
    });
    const targetNow = new Date('2027-01-01T00:00:00.000Z');
    const result = await snapshot.runOnce(targetNow);
    expect(result).toEqual({ written: 0, skippedLock: false });
    expect(getOrgPeriodConfig).toHaveBeenCalledTimes(1);
    expect(getOrgPeriodConfig).toHaveBeenCalledWith(targetNow);
  });
});
