import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ConnectionOptions } from 'node:tls';
import type { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { computeActiveTopupUsd, type BudgetPolicy, type OpsSettings, type User } from '@agy/shared';
import { loadConfig } from '../config.js';
import { PgControlPlaneRepository, buildPgPoolConfig } from '../db/pgRepository.js';
import {
  SqliteControlPlaneRepository,
  type ControlPlaneRepository,
} from '../db/repository.js';
import { evaluateTopUpCanDecide } from '../routes/topups.js';
import { buildApp, type BuiltApp } from '../server.js';
import { BudgetEngine, computeDailyActiveTopup } from '../services/budgetEngine.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';

const postgresUrl = process.env.TEST_POSTGRES_URL?.trim() ?? '';
const PORTAL_HOST = 'https://portal.example.test';
const GATEWAY_HOST = 'https://gateway.example.test';
const TEST_SESSION_SECRET = 'wave1-storage-budgets-test-secret-32c';
const TEST_CA_CERT = '-----BEGIN CERTIFICATE-----\nWAVE1TESTCACERT\n-----END CERTIFICATE-----';

const tempDirs: string[] = [];
const builtApps: BuiltApp[] = [];

function makeTempSqlitePath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-w1-s1e-'));
  tempDirs.push(dir);
  return path.join(dir, 'control-plane.db');
}

function createMockRedis() {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();
  const mockRedis = {
    hset: async (key: string, fields: Record<string, string>) => {
      hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
      return Object.keys(fields).length;
    },
    hgetall: async (key: string) => ({ ...(hashes.get(key) ?? {}) }),
    set: async (key: string, val: string, ...args: Array<string | number>) => {
      if (args.some((a) => String(a).toUpperCase() === 'NX') && kv.has(key)) return null;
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
    expire: async () => 1,
    ping: async () => 'PONG',
    quit: async () => 'OK',
    disconnect: () => {},
    on: () => mockRedis,
    pipeline: () => {
      const ops: Array<() => void> = [];
      const pipe = {
        hset: (key: string, fields: Record<string, string>) => {
          ops.push(() => {
            hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
          });
          return pipe;
        },
        set: (key: string, val: string) => {
          ops.push(() => kv.set(key, val));
          return pipe;
        },
        del: (key: string) => {
          ops.push(() => {
            kv.delete(key);
            hashes.delete(key);
          });
          return pipe;
        },
        expire: () => pipe,
        exec: async () => {
          for (const op of ops) op();
          return ops.map(() => [null, 'OK'] as [null, string]);
        },
      };
      return pipe;
    },
  };
  return { redis: mockRedis as unknown as Redis, kv, hashes };
}

async function seedHierarchy(repo: ControlPlaneRepository) {
  const org = await repo.createOrganization({ orgId: 'org-w1', name: 'Acme Org' });
  const bu = await repo.createBusinessUnit({ buId: 'bu-w1', orgId: org.orgId, name: 'Platform' });
  const team = await repo.createTeam({
    teamId: 'team-w1',
    buId: bu.buId,
    orgId: org.orgId,
    name: 'Core Team',
    managerEmail: 'mgr@acme.example',
  });
  const secondaryActive = await repo.createTeam({
    teamId: 'team-w1-sec',
    buId: bu.buId,
    orgId: org.orgId,
    name: 'Project Alpha',
    managerEmail: 'mgr@acme.example',
  });
  const secondaryInactive = await repo.createTeam({
    teamId: 'team-w1-inactive',
    buId: bu.buId,
    orgId: org.orgId,
    name: 'Archived Team',
    managerEmail: 'mgr@acme.example',
  });
  await repo.updateTeam(secondaryInactive.teamId, { active: false });
  const secondaryExpired = await repo.createTeam({
    teamId: 'team-w1-expired',
    buId: bu.buId,
    orgId: org.orgId,
    name: 'Expired Cohort',
    managerEmail: 'mgr@acme.example',
    expiresAt: '2026-01-01T00:00:00.000Z',
  });
  const user = await repo.createUser({
    idpProvider: 'standalone_local',
    idpSubject: `sub-dev-${crypto.randomUUID()}`,
    email: 'dev@acme.example',
    displayName: 'Dev User',
    orgId: org.orgId,
    buId: bu.buId,
    teamId: team.teamId,
    role: 'developer',
  });
  const policy = await repo.upsertBudgetPolicy('user', user.userId, {
    monthlyUsdLimit: 100,
    dailyUsdLimit: 25,
    updatedBy: 'test',
  });
  return {
    org,
    bu,
    team,
    secondaryActive,
    secondaryInactive,
    secondaryExpired,
    user,
    policy,
  };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (builtApps.length > 0) {
    const app = builtApps.pop()!;
    await app.app.close().catch(() => {});
  }
});

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('buildPgPoolConfig TLS semantics', () => {
  const envKeys = ['NODE_ENV', 'PG_CA_CERT', 'PGSSLROOTCERT', 'PGSSLMODE'] as const;
  const originalEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]])) as Record<
    (typeof envKeys)[number],
    string | undefined
  >;

  afterEach(() => {
    for (const k of envKeys) {
      if (originalEnv[k] === undefined) delete process.env[k];
      else process.env[k] = originalEnv[k];
    }
  });

  it('never downgrades sslmode=verify-full or verify-ca when sslRequire is true without CA cert', () => {
    delete process.env.PG_CA_CERT;
    delete process.env.PGSSLROOTCERT;
    delete process.env.PGSSLMODE;

    const fullCfg = buildPgPoolConfig(
      'postgresql://agy:pw@10.0.0.10:5432/agy?sslmode=verify-full',
      { sslRequire: true },
    );
    expect(fullCfg.ssl).toEqual({ rejectUnauthorized: true });

    const caCfg = buildPgPoolConfig(
      'postgresql://agy:pw@10.0.0.10:5432/agy?sslmode=verify-ca',
      { sslRequire: true },
    );
    const caSsl = caCfg.ssl as ConnectionOptions;
    expect(caSsl.rejectUnauthorized).toBe(true);
    expect(typeof caSsl.checkServerIdentity).toBe('function');
    expect(caSsl.checkServerIdentity?.('wrong.example', {} as never)).toBeUndefined();
  });

  it('loads PG_CA_CERT and verifies certificates across require, verify-ca, and verify-full', () => {
    process.env.PG_CA_CERT = TEST_CA_CERT.replace(/\n/g, '\\n');
    delete process.env.PGSSLROOTCERT;
    delete process.env.PGSSLMODE;

    const reqCfg = buildPgPoolConfig('postgresql://agy:pw@10.0.0.10:5432/agy?sslmode=require');
    expect(reqCfg.ssl).toEqual({ ca: TEST_CA_CERT, rejectUnauthorized: true });

    const fullCfg = buildPgPoolConfig(
      'postgresql://agy:pw@10.0.0.10:5432/agy?sslmode=verify-full',
    );
    expect(fullCfg.ssl).toEqual({ ca: TEST_CA_CERT, rejectUnauthorized: true });

    const caCfg = buildPgPoolConfig('postgresql://agy:pw@10.0.0.10:5432/agy?sslmode=verify-ca');
    const caSsl = caCfg.ssl as ConnectionOptions;
    expect(caSsl.ca).toBe(TEST_CA_CERT);
    expect(caSsl.rejectUnauthorized).toBe(true);
    expect(typeof caSsl.checkServerIdentity).toBe('function');
  });

  it('keeps sslmode=require without PG_CA_CERT working and emits a single warning in production', async () => {
    delete process.env.PG_CA_CERT;
    delete process.env.PGSSLROOTCERT;
    delete process.env.PGSSLMODE;
    process.env.NODE_ENV = 'production';

    vi.resetModules();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mod = await import('../db/pgRepository.js');

    const cfg1 = mod.buildPgPoolConfig('postgresql://agy:pw@10.0.0.10:5432/agy?sslmode=require');
    const cfg2 = mod.buildPgPoolConfig('postgresql://agy:pw@10.0.0.11:5432/agy?sslmode=require');
    expect(cfg1.ssl).toEqual({ rejectUnauthorized: false });
    expect(cfg2.ssl).toEqual({ rejectUnauthorized: false });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('sslmode=require');
  });
});

describe('withBootstrapLock release-on-unlock-failure', () => {
  it('destroys the pooled client when pg_advisory_unlock throws or returns false', async () => {
    const repo = new PgControlPlaneRepository('postgresql://agy:pw@127.0.0.1:5432/agy');
    const releaseCalls: Array<unknown> = [];
    let unlockShouldThrow = true;

    const fakePool = {
      connect: async () => ({
        query: async (sql: string) => {
          if (sql.includes('pg_advisory_lock(')) return { rows: [{ pg_advisory_lock: '' }] };
          if (sql.includes('pg_advisory_unlock(')) {
            if (unlockShouldThrow) throw new Error('connection reset');
            return { rows: [{ unlocked: false }] };
          }
          return { rows: [] };
        },
        release: (err?: unknown) => {
          releaseCalls.push(err);
        },
      }),
      end: async () => {},
    };
    (repo as unknown as { pool: typeof fakePool }).pool = fakePool;

    await repo.withBootstrapLock(async () => 'ok-1');
    expect(releaseCalls[0]).toBeInstanceOf(Error);

    unlockShouldThrow = false;
    await repo.withBootstrapLock(async () => 'ok-2');
    expect(releaseCalls[1]).toBeInstanceOf(Error);
    await repo.close();
  });
});

describe('BudgetEngine targetPeriod & maxParallelRequests: 0', () => {
  it('excludes monthly top-up grants from computeDailyActiveTopup while keeping daily and legacy grants', () => {
    const nowMs = Date.parse('2027-01-10T10:00:00.000Z');
    const expiresAt = '2027-01-20T00:00:00.000Z';
    const policy = {
      policyId: 'pol-1',
      scopeType: 'user',
      scopeId: 'usr-1',
      monthlyUsdLimit: 100,
      monthlyUncapped: false,
      dailyUsdLimit: 25,
      alertPct1: 70,
      alertPct2: 85,
      downgradePct: 90,
      hardStopPct: 100,
      downgradeMap: {},
      tempTopupUsd: 115,
      tempTopupExpiresAt: expiresAt,
      activeTopupGrants: [
        { requestId: 'r-month', amountUsd: 100, expiresAt, targetPeriod: 'monthly' },
        { requestId: 'r-day', amountUsd: 10, expiresAt, targetPeriod: 'daily' },
        { requestId: 'r-legacy', amountUsd: 5, expiresAt },
      ],
      resetTimezone: 'UTC',
      updatedAt: '2027-01-10T00:00:00.000Z',
    } as BudgetPolicy;

    expect(computeActiveTopupUsd(policy, new Date(nowMs))).toBeCloseTo(115, 4);
    expect(computeDailyActiveTopup(policy, nowMs).sumUsd).toBeCloseTo(15, 4);
  });

  it('serializes maxParallelRequests: 0 as "0" instead of empty string in Redis', async () => {
    const repo = new SqliteControlPlaneRepository(':memory:');
    await repo.init();
    try {
      const { redis, hashes } = createMockRedis();
      const config = loadConfig({ nodeEnv: 'test', sqlitePath: ':memory:', redisUrl: '' });
      const engine = new BudgetEngine(repo, config, redis);
      await engine.init();

      const zeroPolicy = await repo.upsertBudgetPolicy('team', 'team-zero', {
        monthlyUsdLimit: 500,
        maxParallelRequests: 0,
        updatedBy: 'test',
      });
      await engine.syncPolicyToRedis(zeroPolicy);
      expect(hashes.get('agy:policy:team:team-zero')?.max_parallel_requests).toBe('0');

      const unsetPolicy = await repo.upsertBudgetPolicy('team', 'team-unset', {
        monthlyUsdLimit: 500,
        maxParallelRequests: null,
        updatedBy: 'test',
      });
      await engine.syncPolicyToRedis(unsetPolicy);
      expect(hashes.get('agy:policy:team:team-unset')?.max_parallel_requests).toBe('');
    } finally {
      await repo.close();
    }
  });
});

describe('topups.ts SoD & approval ceiling enforcement', () => {
  const strictOps: Pick<
    OpsSettings,
    'topupBuAdminThresholdUsd' | 'topupOrgAdminThresholdUsd' | 'allowOrgAdminSelfApproval'
  > = {
    topupBuAdminThresholdUsd: 50,
    topupOrgAdminThresholdUsd: 200,
    allowOrgAdminSelfApproval: false,
  };

  const makeUser = (userId: string, role: User['role']): User =>
    ({
      userId,
      idpProvider: 'standalone_local',
      idpSubject: `sub-${userId}`,
      email: `${userId}@acme.example`,
      displayName: userId,
      orgId: 'org-1',
      buId: 'bu-1',
      teamId: 'team-1',
      role,
      status: 'active',
      sessionVersion: 1,
      mfaEnabled: false,
      mustChangePassword: false,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
    }) as User;

  it('blocks org_admin self-approval on spoofed requesterUserId, self target, and PAT ownerUserId', () => {
    const adminA = makeUser('admin-a', 'org_admin');
    const adminB = makeUser('admin-b', 'org_admin');
    const patAsAdminA = makeUser('pat:tok-1', 'org_admin');

    expect(
      evaluateTopUpCanDecide(
        {
          status: 'pending',
          requesterUserId: 'dev-1',
          submittedByUserId: 'admin-a',
          scopeType: 'team',
          scopeId: 'team-1',
          requestedUsd: 100,
        },
        { authUser: adminA, opsSettings: strictOps },
      ),
    ).toMatchObject({ allowed: false, reason: 'self_requester' });

    expect(
      evaluateTopUpCanDecide(
        {
          status: 'pending',
          requesterUserId: 'dev-1',
          submittedByUserId: 'dev-1',
          scopeType: 'user',
          scopeId: 'admin-a',
          requestedUsd: 100,
        },
        { authUser: adminA, opsSettings: strictOps },
      ),
    ).toMatchObject({ allowed: false, reason: 'self_requester' });

    expect(
      evaluateTopUpCanDecide(
        {
          status: 'pending',
          requesterUserId: null,
          submittedByUserId: 'admin-a',
          scopeType: 'team',
          scopeId: 'team-1',
          requestedUsd: 100,
        },
        { authUser: patAsAdminA, ownerUserId: 'admin-a', opsSettings: strictOps },
      ),
    ).toMatchObject({ allowed: false, reason: 'self_requester' });

    expect(
      evaluateTopUpCanDecide(
        {
          status: 'pending',
          requesterUserId: null,
          submittedByUserId: 'admin-a',
          scopeType: 'user',
          scopeId: 'admin-a',
          requestedUsd: 100,
        },
        { authUser: adminB, opsSettings: strictOps },
      ),
    ).toMatchObject({ allowed: true });
  });

  it('blocks /topups/emergency self-grant and enforces daily multiplier and inline ceiling delta on /decide', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-12T09:00:00.000Z'));

    const { redis } = createMockRedis();
    const built = await buildApp(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: makeTempSqlitePath(),
        redisUrl: '',
        litellmInternalUrl: '',
        seedMode: 'bootstrap',
        authMode: 'local_pilot',
        controlPlaneHost: PORTAL_HOST,
        gatewayPublicHost: GATEWAY_HOST,
        sessionSecret: TEST_SESSION_SECRET,
      },
      { redisClient: redis },
    );
    builtApps.push(built);

    const { repo } = built.services;
    const orgs = await repo.listOrganizations();
    const bus = await repo.listBusinessUnits();
    const teams = await repo.listTeams();
    const orgId = orgs[0]!.orgId;
    const buId = bus[0]!.buId;
    const teamId = teams[0]!.teamId;

    await repo.upsertOpsSettings({
      defaultResetTimezone: 'UTC',
      topupBuAdminThresholdUsd: 50,
      topupOrgAdminThresholdUsd: 200,
      allowOrgAdminSelfApproval: false,
      topupAutoApproveMaxUsd: 0,
    });

    const orgAdmin = await repo.createUser({
      idpProvider: 'standalone_local',
      idpSubject: `admin-${crypto.randomUUID()}`,
      email: 'org-admin@acme.example',
      displayName: 'Org Admin',
      orgId,
      buId,
      teamId,
      role: 'org_admin',
    });
    const manager = await repo.createUser({
      idpProvider: 'standalone_local',
      idpSubject: `mgr-${crypto.randomUUID()}`,
      email: 'manager@acme.example',
      displayName: 'Team Manager',
      orgId,
      buId,
      teamId,
      role: 'team_manager',
    });
    const dev = await repo.createUser({
      idpProvider: 'standalone_local',
      idpSubject: `dev-${crypto.randomUUID()}`,
      email: 'dev-route@acme.example',
      displayName: 'Dev Route',
      orgId,
      buId,
      teamId,
      role: 'developer',
    });

    await repo.upsertBudgetPolicy('user', orgAdmin.userId, { monthlyUsdLimit: 200, dailyUsdLimit: 50 });
    await repo.upsertBudgetPolicy('user', dev.userId, { monthlyUsdLimit: 100, dailyUsdLimit: 20 });

    const authHeaders = async (u: User) => ({
      cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(await createSessionToken(u, built.services.sessionSecret))}`,
      host: '127.0.0.1:8080',
      origin: 'http://127.0.0.1:8080',
    });

    // 1. org_admin self-emergency blocked when allowOrgAdminSelfApproval === false
    const emergencyRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: await authHeaders(orgAdmin),
      payload: {
        scopeType: 'user',
        scopeId: orgAdmin.userId,
        amountUsd: 10,
        durationDays: 1,
        targetPeriod: 'daily',
        reason: 'Self emergency attempt',
      },
    });
    expect(emergencyRes.statusCode).toBe(403);
    expect(emergencyRes.json()).toMatchObject({ code: 'SELF_APPROVAL_FORBIDDEN' });

    // 2. team_manager with $50 ceiling blocked on $30/day x 3 days = $90
    const multiDayReq = await repo.createTopUpRequest({
      requesterUserId: dev.userId,
      submittedByUserId: dev.userId,
      scopeType: 'user',
      scopeId: dev.userId,
      requestedUsd: 30,
      durationDays: 3,
      targetPeriod: 'daily',
      justification: 'Multi-day burst',
    });
    const multiDayRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${multiDayReq.requestId}/decide`,
      headers: await authHeaders(manager),
      payload: { decision: 'approved' },
    });
    expect(multiDayRes.statusCode).toBe(403);

    // 3. team_manager with $50 ceiling blocked on inline monthly ceiling increase > $50
    const singleDayReq = await repo.createTopUpRequest({
      requesterUserId: dev.userId,
      submittedByUserId: dev.userId,
      scopeType: 'user',
      scopeId: dev.userId,
      requestedUsd: 10,
      durationDays: 1,
      targetPeriod: 'daily',
      justification: 'Small daily boost',
    });
    const ceilingRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${singleDayReq.requestId}/decide`,
      headers: await authHeaders(manager),
      payload: { decision: 'approved', newMonthlyCeilingUsd: 300 },
    });
    expect(ceilingRes.statusCode).toBe(403);
    // Request remains pending after rollback
    expect((await repo.getTopUpRequest(singleDayReq.requestId))?.status).toBe('pending');
  });
});

interface RepoFixture {
  name: 'sqlite' | 'postgres';
  skip: boolean;
  open: () => Promise<{ repo: ControlPlaneRepository; cleanup: () => Promise<void> }>;
}

const fixtures: RepoFixture[] = [
  {
    name: 'sqlite',
    skip: false,
    open: async () => {
      const repo = new SqliteControlPlaneRepository(makeTempSqlitePath());
      await repo.init();
      return { repo, cleanup: () => repo.close() };
    },
  },
  {
    name: 'postgres',
    skip: !postgresUrl,
    open: async () => {
      const schema = `w1s1e_${crypto.randomBytes(4).toString('hex')}`;
      const admin = new pg.Client({ connectionString: postgresUrl });
      await admin.connect();
      await admin.query('CREATE EXTENSION IF NOT EXISTS "pgcrypto" SCHEMA public');
      await admin.query(`CREATE SCHEMA ${schema}`);
      const scoped = new URL(postgresUrl);
      scoped.searchParams.set('options', `-c search_path=${schema},public`);
      const repo = new PgControlPlaneRepository(scoped.toString());
      await repo.init();
      return {
        repo,
        cleanup: async () => {
          await repo.close().catch(() => {});
          await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
          await admin.end().catch(() => {});
        },
      };
    },
  },
];

for (const fixture of fixtures) {
  describe.skipIf(fixture.skip)(`Repository Wave 1 contracts (${fixture.name})`, () => {
    it('records and prunes SAML assertion replays atomically', async () => {
      const { repo, cleanup } = await fixture.open();
      try {
        const futureIso = new Date(Date.now() + 60_000).toISOString();
        const pastIso = new Date(Date.now() - 60_000).toISOString();

        expect(await repo.recordSamlAssertionReplay('assert-1', futureIso)).toBe(true);
        expect(await repo.recordSamlAssertionReplay('assert-1', futureIso)).toBe(false);

        expect(await repo.recordSamlAssertionReplay('assert-exp', pastIso)).toBe(true);
        // Once expired, an assertion ID can be replaced or pruned.
        expect(await repo.recordSamlAssertionReplay('assert-exp', pastIso)).toBe(true);
        expect(await repo.pruneExpiredSamlAssertionReplays(new Date().toISOString(), 100)).toBe(1);
        expect(await repo.recordSamlAssertionReplay('assert-1', futureIso)).toBe(false);
      } finally {
        await cleanup();
      }
    });

    it('supports revocation outbox enqueue, due listing, backoff failure, and completion', async () => {
      const { repo, cleanup } = await fixture.open();
      try {
        const t0 = new Date('2027-01-12T10:00:00.000Z');
        const tFuture = new Date('2027-01-12T10:05:00.000Z');

        const first = await repo.enqueueRevocationOutbox({
          kind: 'litellm_delete_key',
          targetId: 'key-hash-1',
          payload: { reason: 'offboard' },
          nextRetryAt: t0.toISOString(),
        });
        await repo.enqueueRevocationOutbox({
          kind: 'redis_revoke_user',
          targetId: 'usr-later',
          nextRetryAt: tFuture.toISOString(),
        });

        const dueNow = await repo.listDueRevocationOutbox(t0.toISOString(), 10);
        expect(dueNow.map((e) => e.id)).toEqual([first.id]);

        expect(
          await repo.markRevocationOutboxFailed(first.id, 'upstream 503', tFuture.toISOString()),
        ).toBe(true);
        expect(await repo.listDueRevocationOutbox(t0.toISOString(), 10)).toEqual([]);

        const dueLater = await repo.listDueRevocationOutbox(tFuture.toISOString(), 10);
        expect(dueLater).toHaveLength(2);
        const retried = dueLater.find((e) => e.id === first.id)!;
        expect(retried.attempts).toBe(1);
        expect(retried.lastError).toBe('upstream 503');

        expect(await repo.markRevocationOutboxDone(first.id)).toBe(true);
        expect(await repo.markRevocationOutboxDone(first.id)).toBe(false);
      } finally {
        await cleanup();
      }
    });

    it('persists targetPeriod on top-up grants, checks allowedStatuses on cancel/revoke, and preserves approved top-ups on deleteUser', async () => {
      const { repo, cleanup } = await fixture.open();
      try {
        const { org, bu, team, secondaryActive, secondaryInactive, secondaryExpired, user } =
          await seedHierarchy(repo);
        const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();

        // isUserMemberOfTeam filters inactive and expired teams
        await repo.upsertUserMembership({
          userId: user.userId,
          orgId: org.orgId,
          buId: bu.buId,
          teamId: secondaryActive.teamId,
          membershipType: 'secondary',
        });
        await repo.upsertUserMembership({
          userId: user.userId,
          orgId: org.orgId,
          buId: bu.buId,
          teamId: secondaryInactive.teamId,
          membershipType: 'secondary',
        });
        await repo.upsertUserMembership({
          userId: user.userId,
          orgId: org.orgId,
          buId: bu.buId,
          teamId: secondaryExpired.teamId,
          membershipType: 'secondary',
        });
        const now = new Date('2027-01-12T10:00:00.000Z');
        expect(await repo.isUserMemberOfTeam(user.userId, team.teamId, now)).toBe(true);
        expect(await repo.isUserMemberOfTeam(user.userId, secondaryActive.teamId, now)).toBe(true);
        expect(await repo.isUserMemberOfTeam(user.userId, secondaryInactive.teamId, now)).toBe(false);
        expect(await repo.isUserMemberOfTeam(user.userId, secondaryExpired.teamId, now)).toBe(false);

        // targetPeriod round-trip
        const approvedReq = await repo.createTopUpRequest({
          requesterUserId: user.userId,
          submittedByUserId: user.userId,
          scopeType: 'user',
          scopeId: user.userId,
          requestedUsd: 80,
          durationDays: 14,
          targetPeriod: 'monthly',
          justification: 'Monthly boost',
          status: 'approved',
          approverEmail: 'admin@acme.example',
          decidedAt: now.toISOString(),
          expiresAt,
        });
        const updatedPol = await repo.applyTopUpToPolicy(
          'user',
          user.userId,
          80,
          expiresAt,
          'admin@acme.example',
          approvedReq.requestId,
          'monthly',
        );
        expect(updatedPol?.activeTopupGrants?.[0]?.targetPeriod).toBe('monthly');

        // allowedStatuses=['pending'] refuses to revoke approved grant
        expect(
          await repo.cancelOrRevokeTopUpRequest(
            approvedReq.requestId,
            user.email,
            'Requester cancel race',
            { allowedStatuses: ['pending'] },
          ),
        ).toBeNull();
        expect((await repo.getTopUpRequest(approvedReq.requestId))?.status).toBe('approved');

        // Default cancelOrRevokeTopUpRequest revokes approved grant and removes credit
        const revoked = await repo.cancelOrRevokeTopUpRequest(
          approvedReq.requestId,
          'admin@acme.example',
          'Admin revoke',
        );
        expect(revoked?.priorStatus).toBe('approved');
        expect(revoked?.revokedGrantUsd).toBe(80);
        expect(revoked?.policy?.tempTopupUsd).toBe(0);

        // service_accounts.revokedBefore persists on update & revoke
        const sa = await repo.createServiceAccount({
          name: 'ci-runner',
          orgId: org.orgId,
          buId: bu.buId,
          teamId: team.teamId,
          wifIssuer: 'https://token.actions.example.com',
          wifSubjectPattern: 'repo:acme/platform:*',
          monthlyUsdLimit: 50,
        });
        const narrowed = await repo.updateServiceAccount(sa.saId, {
          revokedBefore: '2027-01-12T08:00:00.000Z',
        });
        expect(narrowed?.revokedBefore).toBe('2027-01-12T08:00:00.000Z');
        const revokedSa = await repo.revokeServiceAccount(sa.saId);
        expect(revokedSa?.status).toBe('revoked');
        expect(revokedSa?.revokedBefore).toBeTruthy();

        // deleteUser preserves approved team top-up with requesterUserId = null
        const teamApproved = await repo.createTopUpRequest({
          requesterUserId: user.userId,
          submittedByUserId: user.userId,
          scopeType: 'team',
          scopeId: team.teamId,
          requestedUsd: 120,
          durationDays: 7,
          targetPeriod: 'monthly',
          justification: 'Keep audit row',
          status: 'approved',
          approverEmail: 'admin@acme.example',
          decidedAt: now.toISOString(),
          expiresAt,
        });
        const userPending = await repo.createTopUpRequest({
          requesterUserId: user.userId,
          submittedByUserId: user.userId,
          scopeType: 'user',
          scopeId: user.userId,
          requestedUsd: 15,
          durationDays: 1,
          targetPeriod: 'daily',
          justification: 'Pending user boost',
        });

        expect(await repo.deleteUser(user.userId)).toBe(true);
        const preserved = await repo.getTopUpRequest(teamApproved.requestId);
        expect(preserved).not.toBeNull();
        expect(preserved?.status).toBe('approved');
        expect(preserved?.requesterUserId).toBeNull();
        expect((await repo.getTopUpRequest(userPending.requestId))?.status).toBe('rejected');
      } finally {
        await cleanup();
      }
    });
  });
}

describe.skipIf(!postgresUrl)('PostgreSQL 16 locking, concurrency & audit immutability', () => {
  async function openPg() {
    const schema = `w1pg_${crypto.randomBytes(4).toString('hex')}`;
    const admin = new pg.Client({ connectionString: postgresUrl });
    await admin.connect();
    await admin.query('CREATE EXTENSION IF NOT EXISTS "pgcrypto" SCHEMA public');
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`SET search_path TO ${schema}, public`);
    const scoped = new URL(postgresUrl);
    scoped.searchParams.set('options', `-c search_path=${schema},public`);
    const repo = new PgControlPlaneRepository(scoped.toString());
    await repo.init();
    return {
      repo,
      admin,
      cleanup: async () => {
        await repo.close().catch(() => {});
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
        await admin.end().catch(() => {});
      },
    };
  }

  it('enforces admin_audit_events immutability trigger, allows scoped override, and clears eval/auth tables on reset', async () => {
    const { repo, admin, cleanup } = await openPg();
    try {
      await repo.recordAdminAuditEvent({
        actorEmail: 'admin@acme.example',
        actorRole: 'org_admin',
        action: 'ops.test',
        targetType: 'system',
        targetId: 'default',
        summary: 'Immutable row',
      });

      await expect(
        admin.query("UPDATE admin_audit_events SET summary = 'tampered'"),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(admin.query('DELETE FROM admin_audit_events')).rejects.toMatchObject({
        code: '42501',
      });

      // Seed eval_*, saml_assertion_replays, revocation_outbox
      await admin.query(
        `INSERT INTO eval_suites (suite_id, name, source_mode, created_by) VALUES ('es-1', 'Suite', 'scratch', 'admin@acme.example')`,
      );
      await admin.query(
        `INSERT INTO eval_cases (case_id, suite_id, title, prompt_text) VALUES ('ec-1', 'es-1', 'Case', 'prompt')`,
      );
      await admin.query(
        `INSERT INTO eval_runs (run_id, suite_id, created_by) VALUES ('er-1', 'es-1', 'admin@acme.example')`,
      );
      await admin.query(
        `INSERT INTO eval_trials (trial_id, run_id, case_id, model_id) VALUES ('et-1', 'er-1', 'ec-1', 'gemini-4-hydrogen')`,
      );
      await admin.query(
        `INSERT INTO eval_trial_turns (turn_id, trial_id, turn_index) VALUES ('ett-1', 'et-1', 0)`,
      );
      await repo.recordSamlAssertionReplay('saml-reset', new Date(Date.now() + 60_000).toISOString());
      await repo.enqueueRevocationOutbox({ kind: 'litellm_delete_key', targetId: 'k-reset' });

      // Verify resetAllControlPlaneTables sets SET LOCAL app.allow_audit_purge = 'on' inside its tx
      const origQuery = pg.Client.prototype.query;
      let sawLocalPurgeOverride = false;
      const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
        this: pg.Client,
        ...args: unknown[]
      ) {
        const sql = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string })?.text ?? '';
        if (sql.includes("SET LOCAL app.allow_audit_purge = 'on'")) {
          sawLocalPurgeOverride = true;
        }
        return (origQuery as (...a: unknown[]) => unknown).apply(this, args);
      });
      try {
        await repo.resetAllControlPlaneTables();
      } finally {
        spy.mockRestore();
      }
      expect(sawLocalPurgeOverride).toBe(true);

      for (const table of [
        'eval_suites',
        'eval_cases',
        'eval_runs',
        'eval_trials',
        'eval_trial_turns',
        'saml_assertion_replays',
        'revocation_outbox',
      ]) {
        const cntRes = await admin.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM ${table}`);
        expect(cntRes.rows[0]?.cnt, `${table} should be emptied by reset`).toBe(0);
      }
      // admin_audit_events stays preserved (append-only) and trigger remains active after reset
      const auditCnt = await admin.query<{ cnt: number }>(
        'SELECT COUNT(*)::int AS cnt FROM admin_audit_events',
      );
      expect(auditCnt.rows[0]?.cnt).toBe(1);

      // Scoped SET LOCAL override inside explicit transaction works and does not leak
      await admin.query('BEGIN');
      await admin.query("SET LOCAL app.allow_audit_purge = 'on'");
      await admin.query('DELETE FROM admin_audit_events');
      await admin.query('COMMIT');
      const settingAfter = await admin.query<{ val: string | null }>(
        "SELECT current_setting('app.allow_audit_purge', true) AS val",
      );
      expect(settingAfter.rows[0]?.val || '').not.toBe('on');
    } finally {
      await cleanup();
    }
  });

  it('serializes cancelOrRevokeTopUpRequest behind concurrent FOR UPDATE approval and avoids rebalance deadlocks', async () => {
    const { repo, cleanup } = await openPg();
    try {
      const { user, team } = await seedHierarchy(repo);
      await repo.upsertBudgetPolicy('team', team.teamId, { monthlyUsdLimit: 500, updatedBy: 'test' });
      const expiresAt = new Date(Date.now() + 86_400_000).toISOString();

      const req = await repo.createTopUpRequest({
        requesterUserId: user.userId,
        submittedByUserId: user.userId,
        scopeType: 'user',
        scopeId: user.userId,
        requestedUsd: 25,
        durationDays: 1,
        targetPeriod: 'daily',
        justification: 'Race test',
      });

      let releaseApproval!: () => void;
      const approvalLocked = new Promise<void>((resolve) => {
        releaseApproval = resolve;
      });

      const approveTx = repo.withTransaction(async () => {
        const updated = await repo.updateTopUpDecision(req.requestId, {
          status: 'approved',
          approverEmail: 'admin@acme.example',
          decisionNote: 'Approved',
          decidedAt: new Date().toISOString(),
          expiresAt,
        });
        expect(updated?.status).toBe('approved');
        await repo.applyTopUpToPolicy(
          'user',
          user.userId,
          25,
          expiresAt,
          'admin@acme.example',
          req.requestId,
          'daily',
        );
        await approvalLocked;
      });

      await new Promise((r) => setTimeout(r, 40));
      const cancelPromise = repo.cancelOrRevokeTopUpRequest(
        req.requestId,
        user.email,
        'Late cancel',
        { allowedStatuses: ['pending'] },
      );
      await new Promise((r) => setTimeout(r, 40));
      releaseApproval();

      const [, cancelResult] = await Promise.all([approveTx, cancelPromise]);
      expect(cancelResult).toBeNull();
      expect((await repo.getTopUpRequest(req.requestId))?.status).toBe('approved');
      expect((await repo.getBudgetPolicy('user', user.userId))?.tempTopupUsd).toBe(25);

      // Concurrent upsertBudgetPolicy and applyTopUpToPolicy do not clobber each other (FOR UPDATE)
      await Promise.all([
        repo.applyTopUpToPolicy('user', user.userId, 15, expiresAt, 'admin@acme.example', undefined, 'daily'),
        repo.upsertBudgetPolicy('user', user.userId, {
          monthlyUsdLimit: 100,
          allowedModelIds: ['gemini-4-hydrogen'],
          updatedBy: 'admin@acme.example',
        }),
      ]);
      const finalPol = await repo.getBudgetPolicy('user', user.userId);
      expect(finalPol?.tempTopupUsd).toBe(40);
      expect(finalPol?.allowedModelIds).toEqual(['gemini-4-hydrogen']);

      // Opposite-order lockScopePairForRebalance calls complete without deadlock
      const scopeA = { scopeType: 'team' as const, scopeId: team.teamId };
      const scopeB = { scopeType: 'user' as const, scopeId: user.userId };
      await Promise.all([
        repo.withTransaction(async () => {
          await repo.lockScopePairForRebalance(scopeA, scopeB);
          await new Promise((r) => setTimeout(r, 25));
        }),
        repo.withTransaction(async () => {
          await repo.lockScopePairForRebalance(scopeB, scopeA);
          await new Promise((r) => setTimeout(r, 25));
        }),
      ]);
    } finally {
      await cleanup();
    }
  });
});
