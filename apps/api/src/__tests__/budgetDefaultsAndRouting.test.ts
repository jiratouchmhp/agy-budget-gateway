import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SignJWT } from 'jose';
import type { Redis } from 'ioredis';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  NO_DOWNGRADE_SENTINEL,
  type BrokerPersonalUsageResponse,
  type DeveloperAllowanceDefaultsResponse,
  type EcP256PublicJwk,
  type FinOpsEvent,
  type ModelRoutingRulesResponse,
  type PortalMeResponse,
  type UpdateDeveloperAllowanceDefaultsResponse,
  type User,
} from '@agy/shared';
import { SqliteControlPlaneRepository } from '../db/repository.js';
import { computeAccessTokenHash, computeJwkThumbprint } from '../services/brokerCrypto.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';
import { buildApp, type BuiltApp } from '../server.js';

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function createMockRedis() {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();

  const mockRedis = {
    hset: async (key: string, fields: Record<string, string>) => {
      const existing = hashes.get(key) ?? {};
      hashes.set(key, { ...existing, ...fields });
      return Object.keys(fields).length;
    },
    hgetall: async (key: string) => ({ ...(hashes.get(key) ?? {}) }),
    set: async (key: string, val: string, ...args: Array<string | number>) => {
      const hasNx = args.some((a) => String(a).toUpperCase() === 'NX');
      if (hasNx && kv.has(key)) return null;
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
    incr: async (key: string) => {
      const next = (Number.parseInt(kv.get(key) ?? '0', 10) || 0) + 1;
      kv.set(key, String(next));
      return next;
    },
    expire: async () => 1,
    ping: async () => 'PONG',
    quit: async () => 'OK',
    disconnect: () => {},
    pipeline: () => {
      const ops: Array<() => void> = [];
      const pipe = {
        hset: (key: string, fields: Record<string, string>) => {
          ops.push(() => {
            const existing = hashes.get(key) ?? {};
            hashes.set(key, { ...existing, ...fields });
          });
          return pipe;
        },
        set: (key: string, val: string) => {
          ops.push(() => {
            kv.set(key, val);
          });
          return pipe;
        },
        del: (key: string) => {
          ops.push(() => {
            kv.delete(key);
            hashes.delete(key);
          });
          return pipe;
        },
        exec: async () => {
          for (const fn of ops) fn();
          return ops.map(() => [null, 'OK']);
        },
      };
      return pipe;
    },
  } as unknown as Redis;

  return { mockRedis, kv, hashes };
}

async function buildSessionCookie(
  built: BuiltApp,
  user: Pick<User, 'userId' | 'email' | 'role'>,
): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

async function enrollDpopDevice(built: BuiltApp, user: User) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const exported = publicKey.export({ format: 'jwk' });
  const publicJwk: EcP256PublicJwk = {
    kty: 'EC',
    crv: 'P-256',
    x: String(exported.x),
    y: String(exported.y),
  };
  const thumbprint = computeJwkThumbprint(publicJwk);
  const device = await built.services.repo.createEnrolledDevice({
    userId: user.userId,
    deviceName: 'workstation-1',
    os: 'linux',
    arch: 'amd64',
    clientVersion: '1.2.0',
    publicJwkJson: JSON.stringify(publicJwk),
    jwkThumbprint: thumbprint,
    refreshTokenHash: built.services.brokerCrypto.hashOpaqueToken(
      `rt_${crypto.randomBytes(24).toString('base64url')}`,
    ),
    refreshExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  });
  const accessToken = await built.services.brokerCrypto.signBrokerAccessToken({
    user,
    deviceId: device.deviceId,
    jwkThumbprint: thumbprint,
    ttlSeconds: 900,
    cohortExpiresAt: null,
  });

  const signProof = async (method: string, url: string) =>
    new SignJWT({
      jti: crypto.randomUUID(),
      htm: method.toUpperCase(),
      htu: url,
      iat: Math.floor(Date.now() / 1000),
      ath: computeAccessTokenHash(accessToken),
    })
      .setProtectedHeader({ typ: 'dpop+jwt', alg: 'ES256', jwk: publicJwk })
      .sign(privateKey);

  return { device, accessToken, signProof };
}

describe('Cascading Developer Allowances, Model Routing Rules & Privacy Redaction', () => {
  let built: BuiltApp | null = null;

  afterEach(async () => {
    if (built) {
      await built.app.close();
      built = null;
    }
  });

  it('safely migrates pre-existing SQLite DBs without overwriting customized user caps', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-migrate-allowance-'));
    tmpDirs.push(dir);
    const dbPath = path.join(dir, 'legacy.db');

    // Create minimal legacy tables WITHOUT the new columns
    const legacyDb = new DatabaseSync(dbPath);
    const now = new Date().toISOString();
    legacyDb.exec(`
      CREATE TABLE organizations (
        org_id TEXT PRIMARY KEY, name TEXT NOT NULL, cost_center TEXT,
        active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE business_units (
        bu_id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, cost_center TEXT,
        bu_admin_email TEXT, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE teams (
        team_id TEXT PRIMARY KEY, bu_id TEXT NOT NULL, org_id TEXT NOT NULL, name TEXT NOT NULL,
        manager_email TEXT NOT NULL, litellm_team_id TEXT, active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE users (
        user_id TEXT PRIMARY KEY, idp_provider TEXT NOT NULL, idp_subject TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE, display_name TEXT, org_id TEXT NOT NULL, bu_id TEXT NOT NULL,
        team_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'developer', status TEXT NOT NULL DEFAULT 'active',
        last_idp_sync_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE budget_policies (
        policy_id TEXT PRIMARY KEY, scope_type TEXT NOT NULL, scope_id TEXT NOT NULL,
        monthly_usd_limit REAL NOT NULL, daily_usd_limit REAL,
        alert_pct_1 INTEGER NOT NULL DEFAULT 70, alert_pct_2 INTEGER NOT NULL DEFAULT 85,
        downgrade_pct INTEGER NOT NULL DEFAULT 90, hard_stop_pct INTEGER NOT NULL DEFAULT 100,
        downgrade_map_json TEXT NOT NULL, temp_topup_usd REAL NOT NULL DEFAULT 0,
        temp_topup_expires_at TEXT, reset_timezone TEXT NOT NULL DEFAULT 'UTC',
        updated_by TEXT, updated_at TEXT NOT NULL, UNIQUE (scope_type, scope_id)
      );
      CREATE TABLE ops_settings (
        id TEXT PRIMARY KEY, model_armor_mode TEXT NOT NULL, model_armor_template_id TEXT NOT NULL,
        fail_closed_on_redis_error INTEGER NOT NULL DEFAULT 1, slack_webhook_url TEXT,
        teams_webhook_url TEXT, alert_email_recipients_json TEXT NOT NULL,
        default_reset_timezone TEXT NOT NULL DEFAULT 'UTC', gateway_public_host TEXT NOT NULL,
        control_plane_host TEXT NOT NULL, prompt_audit_retention_days INTEGER NOT NULL DEFAULT 90,
        auto_downgrade_enabled INTEGER NOT NULL DEFAULT 1,
        default_user_monthly_usd_limit REAL NOT NULL DEFAULT 200,
        default_user_daily_usd_limit REAL DEFAULT 25,
        updated_by TEXT, updated_at TEXT NOT NULL
      );
    `);

    legacyDb
      .prepare('INSERT INTO organizations VALUES (?, ?, ?, 1, ?, ?)')
      .run('org-acme', 'Acme Corp', 'CC-1', now, now);
    legacyDb
      .prepare('INSERT INTO business_units VALUES (?, ?, ?, ?, ?, 1, ?, ?)')
      .run('bu-eng', 'org-acme', 'Engineering', 'CC-ENG', 'bu@acme.example', now, now);
    legacyDb
      .prepare('INSERT INTO teams VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?)')
      .run('team-core', 'bu-eng', 'org-acme', 'Core', 'lead@acme.example', now, now);
    legacyDb
      .prepare(
        `INSERT INTO ops_settings (
           id, model_armor_mode, model_armor_template_id, fail_closed_on_redis_error,
           alert_email_recipients_json, default_reset_timezone, gateway_public_host,
           control_plane_host, prompt_audit_retention_days, auto_downgrade_enabled,
           default_user_monthly_usd_limit, default_user_daily_usd_limit, updated_by, updated_at
         ) VALUES ('default', 'disabled', '', 1, '[]', 'UTC', 'https://gw.acme.example', 'https://cp.acme.example', 90, 1, 200, 25, 'init', ?)`,
      )
      .run(now);
    legacyDb
      .prepare(
        `INSERT INTO users VALUES (?, 'standalone_local', ?, ?, ?, 'org-acme', 'bu-eng', 'team-core', 'developer', 'active', ?, ?, ?)`,
      )
      .run('u-default', 'sub-1', 'default-dev@acme.example', 'Default Dev', now, now, now);
    legacyDb
      .prepare(
        `INSERT INTO users VALUES (?, 'standalone_local', ?, ?, ?, 'org-acme', 'bu-eng', 'team-core', 'developer', 'active', ?, ?, ?)`,
      )
      .run('u-custom', 'sub-2', 'custom-dev@acme.example', 'Custom Dev', now, now, now);

    legacyDb
      .prepare(
        `INSERT INTO budget_policies (policy_id, scope_type, scope_id, monthly_usd_limit, daily_usd_limit, downgrade_map_json, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, '{}', 'init', ?)`,
      )
      .run('pol-org', 'org', 'org-acme', 10_000, null, now);
    legacyDb
      .prepare(
        `INSERT INTO budget_policies (policy_id, scope_type, scope_id, monthly_usd_limit, daily_usd_limit, downgrade_map_json, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, '{}', 'init', ?)`,
      )
      .run('pol-u1', 'user', 'u-default', 200, 25, now);
    legacyDb
      .prepare(
        `INSERT INTO budget_policies (policy_id, scope_type, scope_id, monthly_usd_limit, daily_usd_limit, downgrade_map_json, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, '{}', 'init', ?)`,
      )
      .run('pol-u2', 'user', 'u-custom', 500, 60, now);
    legacyDb.close();

    // Open with SqliteControlPlaneRepository -> runs additive migrations + backfill
    const repo = new SqliteControlPlaneRepository(dbPath);
    await repo.init();

    const orgPol = await repo.getBudgetPolicy('org', 'org-acme');
    expect(orgPol?.defaultMemberDailyUsdLimit).toBe(25);
    expect(orgPol?.defaultMemberMonthlyUsdLimit).toBe(200);
    expect(orgPol?.defaultMemberMonthlyUncapped).toBe(false);

    const u1Pol = await repo.getBudgetPolicy('user', 'u-default');
    const u2Pol = await repo.getBudgetPolicy('user', 'u-custom');
    expect(u1Pol?.allowanceSource).toBe('inherited');
    expect(u2Pol?.allowanceSource).toBe('custom');
    expect(u2Pol?.monthlyUsdLimit).toBe(500);
    expect(u2Pol?.dailyUsdLimit).toBe(60);

    const ops = await repo.getOpsSettings();
    expect(ops.defaultFallbackModelIds).toEqual([]);
    const updatedOps = await repo.upsertOpsSettings({
      defaultFallbackModelIds: ['gemini-4-hydrogen', 'gemini-4-argon'],
    });
    expect(updatedOps.defaultFallbackModelIds).toEqual(['gemini-4-hydrogen', 'gemini-4-argon']);
    // Partial update preserves defaultFallbackModelIds
    const partialOps = await repo.upsertOpsSettings({ cacheTargetPct: 75 });
    expect(partialOps.defaultFallbackModelIds).toEqual(['gemini-4-hydrogen', 'gemini-4-argon']);
    await repo.close();

    // Re-init is strictly idempotent
    const repo2 = new SqliteControlPlaneRepository(dbPath);
    await repo2.init();
    expect((await repo2.getBudgetPolicy('user', 'u-default'))?.allowanceSource).toBe('inherited');
    expect((await repo2.getBudgetPolicy('user', 'u-custom'))?.allowanceSource).toBe('custom');
    expect((await repo2.getOpsSettings()).defaultFallbackModelIds).toEqual([
      'gemini-4-hydrogen',
      'gemini-4-argon',
    ]);
    await repo2.close();
  });

  it('cascades company/BU/team developer allowance defaults with dryRun, preserves custom & lower overrides, and syncs Redis', async () => {
    const { mockRedis, hashes } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'local_pilot',
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'admin@acme.example',
        bootstrapAdminPassword: 'StrongAdminPassword!2026',
        sessionSecret: 'test-secret-cascading-defaults-1234567890',
        gatewayPublicHost: 'https://gw.acme.example',
        controlPlaneHost: 'https://cp.acme.example',
        logLevel: 'silent',
      },
      { redisClient: mockRedis },
    );

    const { repo } = built.services;
    const [org] = await repo.listOrganizations();
    const [bu] = await repo.listBusinessUnits();
    const teams = await repo.listTeams();
    const teamA = teams[0];
    const teamB = teams[1] ?? (await repo.createTeam({
      orgId: org.orgId,
      buId: bu.buId,
      name: 'SRE Team',
      managerEmail: 'sre-lead@acme.example',
    }));

    const adminUser = (await repo.getUserByEmail('admin@acme.example'))!;
    const buAdmin = await repo.createUser({
      email: 'bu-admin@acme.example',
      displayName: 'BU Admin',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: teamA.teamId,
      role: 'bu_admin',
      status: 'active',
    });
    const finopsViewer = await repo.createUser({
      email: 'finops@acme.example',
      displayName: 'FinOps Viewer',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: teamA.teamId,
      role: 'finops_viewer',
      status: 'active',
    });
    const auditor = await repo.createUser({
      email: 'auditor@acme.example',
      displayName: 'Security Auditor',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: teamA.teamId,
      role: 'security_auditor',
      status: 'active',
    });

    const devInherit = await repo.createUser({
      email: 'dev-inherit@acme.example',
      displayName: 'Inheriting Dev',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: teamA.teamId,
      role: 'developer',
      status: 'active',
    });
    const devCustom = await repo.createUser({
      email: 'dev-custom@acme.example',
      displayName: 'Custom Dev',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: teamA.teamId,
      role: 'developer',
      status: 'active',
    });
    const devTeamB = await repo.createUser({
      email: 'dev-teamb@acme.example',
      displayName: 'Team B Dev',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: teamB.teamId,
      role: 'developer',
      status: 'active',
    });

    await repo.upsertBudgetPolicy('user', devInherit.userId, {
      monthlyUsdLimit: 100,
      dailyUsdLimit: 25,
      allowanceSource: 'inherited',
    });
    await repo.upsertBudgetPolicy('user', devCustom.userId, {
      monthlyUsdLimit: 600,
      dailyUsdLimit: 80,
      allowanceSource: 'custom',
    });
    await repo.upsertBudgetPolicy('user', devTeamB.userId, {
      monthlyUsdLimit: 100,
      dailyUsdLimit: 25,
      allowanceSource: 'inherited',
    });

    const adminCookie = await buildSessionCookie(built, adminUser);
    const buAdminCookie = await buildSessionCookie(built, buAdmin);
    const finopsCookie = await buildSessionCookie(built, finopsViewer);
    const auditorCookie = await buildSessionCookie(built, auditor);
    const devCookie = await buildSessionCookie(built, devInherit);

    // RBAC checks on /api/v1/budgets/developer-defaults
    expect(
      (await built.app.inject({ method: 'GET', url: '/api/v1/budgets/developer-defaults', headers: { cookie: devCookie } })).statusCode,
    ).toBe(403);
    expect(
      (await built.app.inject({ method: 'GET', url: '/api/v1/budgets/developer-defaults', headers: { cookie: auditorCookie } })).statusCode,
    ).toBe(403);
    expect(
      (await built.app.inject({ method: 'GET', url: '/api/v1/budgets/developer-defaults', headers: { cookie: finopsCookie } })).statusCode,
    ).toBe(200);
    expect(
      (await built.app.inject({ method: 'GET', url: '/api/v1/budgets/developer-defaults', headers: { cookie: buAdminCookie } })).statusCode,
    ).toBe(200);
    expect(
      (await built.app.inject({
        method: 'PUT',
        url: '/api/v1/budgets/developer-defaults',
        headers: { cookie: buAdminCookie },
        payload: { dailyUsdLimit: 30, monthlyUsdLimit: 250 },
      })).statusCode,
    ).toBe(403);

    // Give Team B its own custom member default ($50/day · $400/mo) via PUT /api/v1/budgets/team/:teamId
    const teamPolRes = await built.app.inject({
      method: 'PUT',
      url: `/api/v1/budgets/team/${teamB.teamId}`,
      headers: { cookie: adminCookie },
      payload: {
        monthlyUsdLimit: 2500,
        defaultMemberDailyUsdLimit: 50,
        defaultMemberMonthlyUsdLimit: 400,
        defaultMemberMonthlyUncapped: false,
      },
    });
    expect(teamPolRes.statusCode, teamPolRes.body).toBe(200);
    // Dev in Team B immediately received Team B's allowance in DB and Redis!
    const devTeamBPol = await repo.getBudgetPolicy('user', devTeamB.userId);
    expect(devTeamBPol?.dailyUsdLimit).toBe(50);
    expect(devTeamBPol?.monthlyUsdLimit).toBe(400);
    expect(devTeamBPol?.allowanceSource).toBe('inherited');
    expect(hashes.get(`agy:policy:user:${devTeamB.userId}`)?.limit_micro_usd).toBe('400000000');
    expect(hashes.get(`agy:policy:user_daily:${devTeamB.userId}`)?.limit_micro_usd).toBe('50000000');

    // GET /api/v1/budgets/developer-defaults reflects Team B override & counts
    const summaryRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/budgets/developer-defaults',
      headers: { cookie: adminCookie },
    });
    expect(summaryRes.statusCode).toBe(200);
    const summary = summaryRes.json() as DeveloperAllowanceDefaultsResponse;
    expect(summary.scopeOverrides).toHaveLength(1);
    expect(summary.scopeOverrides[0]).toMatchObject({
      scopeType: 'team',
      scopeId: teamB.teamId,
      dailyUsdLimit: 50,
      monthlyUsdLimit: 400,
      inheritingUserCount: 1,
    });
    expect(summary.inheritingScopeOverrideCount).toBe(1);
    expect(summary.customOverrideCount).toBeGreaterThanOrEqual(1);

    // Dry-run company default update to $30/day · $250/mo -> previews without mutating
    const dryRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/budgets/developer-defaults',
      headers: { cookie: adminCookie },
      payload: { dailyUsdLimit: 30, monthlyUsdLimit: 250, dryRun: true },
    });
    expect(dryRes.statusCode).toBe(200);
    const dryBody = dryRes.json() as UpdateDeveloperAllowanceDefaultsResponse;
    expect(dryBody.dryRun).toBe(true);
    expect(dryBody.preservedCustomCount).toBeGreaterThanOrEqual(1);
    expect(dryBody.preservedLowerOverrideCount).toBe(1);
    expect(dryBody.sampleUsers?.some((u) => u.userId === devInherit.userId)).toBe(true);
    expect(dryBody.sampleUsers?.some((u) => u.userId === devCustom.userId)).toBe(false);
    expect(dryBody.sampleUsers?.some((u) => u.userId === devTeamB.userId)).toBe(false);
    // DB still untouched after dryRun
    expect((await repo.getBudgetPolicy('user', devInherit.userId))?.monthlyUsdLimit).toBe(100);

    // Live commit company default update to $30/day · $250/mo
    const liveRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/budgets/developer-defaults',
      headers: { cookie: adminCookie },
      payload: { dailyUsdLimit: 30, monthlyUsdLimit: 250, dryRun: false },
    });
    expect(liveRes.statusCode).toBe(200);
    const liveBody = liveRes.json() as UpdateDeveloperAllowanceDefaultsResponse;
    expect(liveBody.dryRun).toBe(false);
    expect(liveBody.dailyUsdLimit).toBe(30);
    expect(liveBody.monthlyUsdLimit).toBe(250);
    expect(liveBody.preservedLowerOverrideCount).toBe(1);

    // Verify DB & Redis & ops_settings lockstep
    const devInheritAfter = await repo.getBudgetPolicy('user', devInherit.userId);
    expect(devInheritAfter?.dailyUsdLimit).toBe(30);
    expect(devInheritAfter?.monthlyUsdLimit).toBe(250);
    expect(devInheritAfter?.allowanceSource).toBe('inherited');
    expect(hashes.get(`agy:policy:user:${devInherit.userId}`)?.limit_micro_usd).toBe('250000000');
    expect(hashes.get(`agy:policy:user_daily:${devInherit.userId}`)?.limit_micro_usd).toBe('30000000');

    // Custom dev and Team B dev were preserved!
    expect((await repo.getBudgetPolicy('user', devCustom.userId))?.monthlyUsdLimit).toBe(600);
    expect((await repo.getBudgetPolicy('user', devCustom.userId))?.dailyUsdLimit).toBe(80);
    expect((await repo.getBudgetPolicy('user', devTeamB.userId))?.monthlyUsdLimit).toBe(400);
    expect((await repo.getBudgetPolicy('user', devTeamB.userId))?.dailyUsdLimit).toBe(50);

    const opsAfter = await repo.getOpsSettings();
    expect(opsAfter.defaultUserDailyUsdLimit).toBe(30);
    expect(opsAfter.defaultUserMonthlyUsdLimit).toBe(250);

    // Verify audit event recorded
    const audits = await repo.listAdminAuditEvents({ action: 'budget.developer_defaults_update', limit: 5 });
    expect(audits.events.length).toBeGreaterThanOrEqual(1);

    // Creating a new user in Team B without explicit limits inherits Team B's $50/day · $400/mo!
    const createUserRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users',
      headers: { cookie: adminCookie },
      payload: {
        email: 'newhire@acme.example',
        displayName: 'New Hire',
        orgId: org.orgId,
        buId: bu.buId,
        teamId: teamB.teamId,
        role: 'developer',
      },
    });
    expect(createUserRes.statusCode, createUserRes.body).toBe(201);
    const newHire = createUserRes.json().user as User;
    expect(createUserRes.json().policy).toMatchObject({
      dailyUsdLimit: 50,
      monthlyUsdLimit: 400,
      allowanceSource: 'inherited',
    });

    // Moving New Hire from Team B to Team A re-inherits Company default ($30/day · $250/mo) in DB + Redis!
    const moveRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/users/${newHire.userId}`,
      headers: { cookie: adminCookie },
      payload: { teamId: teamA.teamId },
    });
    expect(moveRes.statusCode).toBe(200);
    const movedPol = await repo.getBudgetPolicy('user', newHire.userId);
    expect(movedPol?.dailyUsdLimit).toBe(30);
    expect(movedPol?.monthlyUsdLimit).toBe(250);
    expect(movedPol?.allowanceSource).toBe('inherited');
    expect(hashes.get(`agy:policy:user:${newHire.userId}`)?.limit_micro_usd).toBe('250000000');

    // Setting an explicit user cap marks them 'custom', and moving them preserves their custom cap!
    const customUserPut = await built.app.inject({
      method: 'PUT',
      url: `/api/v1/budgets/user/${newHire.userId}`,
      headers: { cookie: adminCookie },
      payload: { monthlyUsdLimit: 750, dailyUsdLimit: 95 },
    });
    expect(customUserPut.statusCode).toBe(200);
    expect(customUserPut.json().allowanceSource).toBe('custom');

    const bulkMoveRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users/bulk-assign',
      headers: { cookie: adminCookie },
      payload: { userIds: [newHire.userId], targetTeamId: teamB.teamId },
    });
    expect(bulkMoveRes.statusCode).toBe(200);
    const customPreserved = await repo.getBudgetPolicy('user', newHire.userId);
    expect(customPreserved?.monthlyUsdLimit).toBe(750);
    expect(customPreserved?.dailyUsdLimit).toBe(95);
    expect(customPreserved?.allowanceSource).toBe('custom');

    // Resetting single user via PUT /api/v1/budgets/user/:id with allowanceSource: 'inherited' snaps back to Team B!
    const resetSingleRes = await built.app.inject({
      method: 'PUT',
      url: `/api/v1/budgets/user/${newHire.userId}`,
      headers: { cookie: adminCookie },
      payload: { monthlyUsdLimit: 750, allowanceSource: 'inherited' },
    });
    expect(resetSingleRes.statusCode).toBe(200);
    expect(resetSingleRes.json()).toMatchObject({
      dailyUsdLimit: 50,
      monthlyUsdLimit: 400,
      allowanceSource: 'inherited',
    });

    // POST /api/v1/budgets/bulk-apply with orgWide: true is 403 for bu_admin, 200 for org_admin
    expect(
      (await built.app.inject({
        method: 'POST',
        url: '/api/v1/budgets/bulk-apply',
        headers: { cookie: buAdminCookie },
        payload: { orgWide: true, resetToInherited: true },
      })).statusCode,
    ).toBe(403);

    const bulkResetRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/budgets/bulk-apply',
      headers: { cookie: adminCookie },
      payload: { orgWide: true, resetToInherited: true },
    });
    expect(bulkResetRes.statusCode, bulkResetRes.body).toBe(200);
    // devCustom was reset back to Team A / Company default ($30/day · $250/mo)
    const devCustomReset = await repo.getBudgetPolicy('user', devCustom.userId);
    expect(devCustomReset?.dailyUsdLimit).toBe(30);
    expect(devCustomReset?.monthlyUsdLimit).toBe(250);
    expect(devCustomReset?.allowanceSource).toBe('inherited');
    // devTeamB still follows Team B ($50/day · $400/mo)
    const devTeamBAfterReset = await repo.getBudgetPolicy('user', devTeamB.userId);
    expect(devTeamBAfterReset?.dailyUsdLimit).toBe(50);
    expect(devTeamBAfterReset?.monthlyUsdLimit).toBe(400);

    // Clearing daily limit to null works cleanly via developer-defaults
    const noDailyRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/budgets/developer-defaults',
      headers: { cookie: adminCookie },
      payload: { dailyUsdLimit: null, monthlyUsdLimit: 300 },
    });
    expect(noDailyRes.statusCode).toBe(200);
    expect(noDailyRes.json().dailyUsdLimit).toBeNull();
    expect((await repo.getBudgetPolicy('user', devInherit.userId))?.dailyUsdLimit).toBeNull();
    expect((await repo.getOpsSettings()).defaultUserDailyUsdLimit).toBeNull();
  });

  it('manages unified model routing rules, validates targets, supports __none__ sentinel, and syncs Redis', async () => {
    const { mockRedis, hashes } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'local_pilot',
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'admin@acme.example',
        bootstrapAdminPassword: 'StrongAdminPassword!2026',
        sessionSecret: 'test-secret-model-routing-1234567890',
        logLevel: 'silent',
      },
      { redisClient: mockRedis },
    );

    const { repo } = built.services;
    const [org] = await repo.listOrganizations();
    const [bu] = await repo.listBusinessUnits();
    const [team] = await repo.listTeams();
    const adminUser = (await repo.getUserByEmail('admin@acme.example'))!;
    const devUser = await repo.createUser({
      email: 'dev-routing@acme.example',
      displayName: 'Dev Routing',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      role: 'developer',
      status: 'active',
    });
    const auditor = await repo.createUser({
      email: 'auditor-routing@acme.example',
      displayName: 'Auditor Routing',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      role: 'security_auditor',
      status: 'active',
    });

    const adminCookie = await buildSessionCookie(built, adminUser);
    const devCookie = await buildSessionCookie(built, devUser);
    const auditorCookie = await buildSessionCookie(built, auditor);

    // RBAC checks
    expect(
      (await built.app.inject({ method: 'GET', url: '/api/v1/models/routing-rules', headers: { cookie: devCookie } })).statusCode,
    ).toBe(403);
    expect(
      (await built.app.inject({ method: 'GET', url: '/api/v1/models/routing-rules', headers: { cookie: auditorCookie } })).statusCode,
    ).toBe(200);
    expect(
      (await built.app.inject({
        method: 'PUT',
        url: '/api/v1/models/routing-rules',
        headers: { cookie: auditorCookie },
        payload: { autoDowngradeEnabled: false },
      })).statusCode,
    ).toBe(403);

    // Reject unknown target model
    const badRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/models/routing-rules',
      headers: { cookie: adminCookie },
      payload: { defaultDowngradeModelId: 'non-existent-model-xyz' },
    });
    expect(badRes.statusCode).toBe(400);
    expect(badRes.json().code).toBe('INVALID_ROUTING_TARGET');

    // Atomically update global auto-downgrade target, global failover chain, and per-model overrides
    const putRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/models/routing-rules',
      headers: { cookie: adminCookie },
      payload: {
        autoDowngradeEnabled: true,
        defaultDowngradeModelId: 'gemini-4-hydrogen',
        defaultFallbackModelIds: ['gemini-4-hydrogen', 'gemini-4-argon'],
        overrides: [
          { modelId: 'gemini-4-neon', downgradeTargetModelId: null, fallbackModelIds: [] },
          { modelId: 'gemini-4-carbon', downgradeTargetModelId: NO_DOWNGRADE_SENTINEL, fallbackModelIds: ['gemini-4-argon'] },
        ],
      },
    });
    expect(putRes.statusCode, putRes.body).toBe(200);
    const rules = putRes.json() as ModelRoutingRulesResponse;
    expect(rules.autoDowngradeEnabled).toBe(true);
    expect(rules.defaultDowngradeModelId).toBe('gemini-4-hydrogen');
    expect(rules.defaultFallbackModelIds).toEqual(['gemini-4-hydrogen', 'gemini-4-argon']);
    expect(rules.downgradeThresholdPct).toBe(90);

    const neon = rules.items.find((i) => i.modelId === 'gemini-4-neon');
    const carbon = rules.items.find((i) => i.modelId === 'gemini-4-carbon');
    const helium = rules.items.find((i) => i.modelId === 'gemini-helium');
    expect(neon).toMatchObject({
      downgradeTargetModelId: null,
      effectiveDowngradeModelId: 'gemini-4-hydrogen',
      effectiveDowngradeSource: 'global',
      effectiveFallbackModelIds: ['gemini-4-hydrogen', 'gemini-4-argon'],
    });
    expect(neon?.downgradeSavingsPct).toBeGreaterThan(0);

    expect(carbon).toMatchObject({
      downgradeTargetModelId: NO_DOWNGRADE_SENTINEL,
      effectiveDowngradeModelId: null,
      effectiveDowngradeSource: 'never',
      effectiveFallbackModelIds: ['gemini-4-argon'],
      downgradeSavingsPct: null,
    });

    // Economy floor model (same/cheaper rate than defaultDowngradeModelId) never upgrades!
    expect(helium?.effectiveDowngradeModelId).toBeNull();
    expect(helium?.effectiveDowngradeSource).toBe('economy_floor');

    // Verify Redis hashes synced cleanly!
    expect(hashes.get('agy:ops:settings')?.default_downgrade_model_id).toBe('gemini-4-hydrogen');
    expect(JSON.parse(hashes.get('agy:ops:settings')?.default_fallback_model_ids ?? '[]')).toEqual([
      'gemini-4-hydrogen',
      'gemini-4-argon',
    ]);
    expect(hashes.get('agy:model:gemini-4-neon')?.downgrade_target_model_id).toBe('');
    expect(hashes.get('agy:model:gemini-4-carbon')?.downgrade_target_model_id).toBe(
      NO_DOWNGRADE_SENTINEL,
    );

    // PATCH /api/v1/models/:modelId accepts '__none__' cleanly without failing catalog lookup
    const patchRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/models/gemini-4-neon',
      headers: { cookie: adminCookie },
      payload: { downgradeTargetModelId: NO_DOWNGRADE_SENTINEL },
    });
    expect(patchRes.statusCode, patchRes.body).toBe(200);
    expect(patchRes.json().downgradeTargetModelId).toBe(NO_DOWNGRADE_SENTINEL);
    expect(hashes.get('agy:model:gemini-4-neon')?.downgrade_target_model_id).toBe(
      NO_DOWNGRADE_SENTINEL,
    );

    // Audit recorded
    const audits = await repo.listAdminAuditEvents({ action: 'model.routing_rules_update', limit: 5 });
    expect(audits.events.length).toBeGreaterThanOrEqual(1);
  });

  it('redacts team/BU/org dollar totals for developers while preserving allowanceMeta and prioritized sharedPoolNotice on /portal/me and /broker/me/usage', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'local_pilot',
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'admin@acme.example',
        bootstrapAdminPassword: 'StrongAdminPassword!2026',
        sessionSecret: 'test-secret-privacy-redaction-1234567890',
        gatewayPublicHost: 'https://gw.acme.example',
        controlPlaneHost: 'https://cp.acme.example',
        logLevel: 'silent',
      },
      { redisClient: mockRedis },
    );

    const { repo } = built.services;
    const [org] = await repo.listOrganizations();
    const [bu] = await repo.listBusinessUnits();
    const [team] = await repo.listTeams();
    const adminUser = (await repo.getUserByEmail('admin@acme.example'))!;

    const devUser = await repo.createUser({
      email: 'alice@acme.example',
      displayName: 'Alice Engineer',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      role: 'developer',
      status: 'active',
    });

    await repo.upsertBudgetPolicy('org', org.orgId, {
      monthlyUsdLimit: 5000,
      defaultMemberDailyUsdLimit: 25,
      defaultMemberMonthlyUsdLimit: 200,
      defaultMemberMonthlyUncapped: false,
    });
    await repo.upsertBudgetPolicy('bu', bu.buId, { monthlyUsdLimit: 2000 });
    await repo.upsertBudgetPolicy('team', team.teamId, { monthlyUsdLimit: 1000 });
    await repo.upsertBudgetPolicy('user', devUser.userId, {
      monthlyUsdLimit: 200,
      dailyUsdLimit: 25,
      allowanceSource: 'inherited',
    });
    await repo.upsertOpsSettings({ defaultDowngradeModelId: 'gemini-4-hydrogen' });

    const adminCookie = await buildSessionCookie(built, adminUser);
    const devCookie = await buildSessionCookie(built, devUser);
    const enrolled = await enrollDpopDevice(built, devUser);

    const fetchBrokerUsage = async () => {
      const url = 'https://cp.acme.example/api/v1/broker/me/usage';
      const proof = await enrolled.signProof('GET', url);
      const res = await built!.app.inject({
        method: 'GET',
        url: '/api/v1/broker/me/usage',
        headers: { authorization: `Bearer ${enrolled.accessToken}`, dpop: proof },
      });
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as BrokerPersonalUsageResponse;
    };

    // 1. Healthy state: team/bu/org dollars redacted for developer, sharedPoolNotice === null, allowanceMeta present
    const devPortalHealthyRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: { cookie: devCookie },
    });
    expect(devPortalHealthyRes.statusCode).toBe(200);
    const devPortalHealthy = devPortalHealthyRes.json() as PortalMeResponse;
    expect(devPortalHealthy.team.monthlySpendUsd).toBe(0);
    expect(devPortalHealthy.team.effectiveLimitUsd).toBe(0);
    expect(devPortalHealthy.team.utilizationPct).toBe(0);
    expect(devPortalHealthy.team.redacted).toBe(true);
    expect(devPortalHealthy.bu.monthlySpendUsd).toBe(0);
    expect(devPortalHealthy.bu.effectiveLimitUsd).toBe(0);
    expect(devPortalHealthy.bu.redacted).toBe(true);
    expect(devPortalHealthy.org.monthlySpendUsd).toBe(0);
    expect(devPortalHealthy.org.effectiveLimitUsd).toBe(0);
    expect(devPortalHealthy.org.redacted).toBe(true);
    expect(devPortalHealthy.user.effectiveLimitUsd).toBe(200);
    expect(devPortalHealthy.sharedPoolNotice).toBeNull();
    expect(devPortalHealthy.allowanceMeta).toMatchObject({
      source: 'org',
      sourceScopeName: org.name,
    });
    expect(devPortalHealthy.allowanceMeta!.daysRemainingInPeriod).toBeGreaterThanOrEqual(1);
    expect(devPortalHealthy.allowanceMeta!.safeDailyPaceUsd).toBeGreaterThan(0);

    // Admin previewing developer gets full unredacted Team/BU/Org dollar totals!
    const adminPreviewRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/portal/me?userId=${devUser.userId}`,
      headers: { cookie: adminCookie },
    });
    expect(adminPreviewRes.statusCode).toBe(200);
    const adminPreview = adminPreviewRes.json() as PortalMeResponse;
    expect(adminPreview.team.effectiveLimitUsd).toBe(1000);
    expect(adminPreview.team.redacted).toBeUndefined();
    expect(adminPreview.bu.effectiveLimitUsd).toBe(2000);
    expect(adminPreview.org.effectiveLimitUsd).toBe(5000);

    // Broker usage redacts teamMonthly & buMonthly for developer while preserving personal caps & allowanceMeta
    const brokerHealthy = await fetchBrokerUsage();
    expect(brokerHealthy.limits.teamMonthly).toMatchObject({
      spendUsd: 0,
      limitUsd: null,
      redacted: true,
      status: 'healthy',
    });
    expect(brokerHealthy.limits.buMonthly).toMatchObject({
      spendUsd: 0,
      limitUsd: null,
      redacted: true,
      status: 'healthy',
    });
    expect(brokerHealthy.limits.monthly.limitUsd).toBe(200);
    expect(brokerHealthy.limits.daily.limitUsd).toBe(25);
    expect(brokerHealthy.sharedPoolNotice).toBeNull();
    expect(brokerHealthy.allowanceMeta?.source).toBe('org');

    // 2. Push Team pool to 95% (downgraded) via another teammate's spend -> sharedPoolNotice emits downgraded + model name!
    const teammate = await repo.createUser({
      email: 'teammate@acme.example',
      displayName: 'Teammate',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      role: 'developer',
      status: 'active',
    });
    await repo.insertFinOpsEvent({
      eventId: crypto.randomUUID(),
      requestId: crypto.randomUUID(),
      traceId: crypto.randomUUID(),
      eventTs: new Date().toISOString(),
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      userId: teammate.userId,
      userEmail: teammate.email,
      clientSurface: 'antigravity',
      requestedModel: 'gemini-4-neon',
      servedModel: 'gemini-4-neon',
      provider: 'google',
      budgetAction: 'ALLOW',
      triggeredScope: null,
      wasDowngraded: false,
      inputTokens: 1000,
      cachedInputTokens: 0,
      outputTokens: 1000,
      thinkingTokens: 0,
      costMicroUsd: 950 * 1_000_000,
      estimatedUsd: 950,
      cacheSavingsUsd: 0,
      latencyMs: 100,
      httpStatus: 200,
    } as FinOpsEvent);

    const devPortalDowngraded = (
      await built.app.inject({
        method: 'GET',
        url: '/api/v1/portal/me',
        headers: { cookie: devCookie },
      })
    ).json() as PortalMeResponse;
    expect(devPortalDowngraded.team.status).toBe('downgraded');
    expect(devPortalDowngraded.team.monthlySpendUsd).toBe(0);
    expect(devPortalDowngraded.team.effectiveLimitUsd).toBe(0);
    expect(devPortalDowngraded.team.redacted).toBe(true);
    expect(devPortalDowngraded.user.limitingScope).toBe('team_monthly');
    expect(devPortalDowngraded.sharedPoolNotice).toEqual({
      scope: 'team',
      scopeName: team.name,
      teamId: team.teamId,
      teamName: team.name,
      state: 'downgraded',
      downgradeModelName: 'Gemini 4 Hydrogen',
    });

    const brokerDowngraded = await fetchBrokerUsage();
    expect(brokerDowngraded.limits.teamMonthly.status).toBe('downgraded');
    expect(brokerDowngraded.limits.teamMonthly.redacted).toBe(true);
    expect(brokerDowngraded.limits.teamMonthly.spendUsd).toBe(0);
    expect(brokerDowngraded.limits.teamMonthly.limitUsd).toBeNull();
    expect(brokerDowngraded.sharedPoolNotice).toEqual({
      scope: 'team',
      scopeName: team.name,
      teamId: team.teamId,
      teamName: team.name,
      state: 'downgraded',
      downgradeModelName: 'Gemini 4 Hydrogen',
    });

    // 3. Push BU pool to blocked (lower BU cap below $950 spend) -> blocked takes priority over team downgraded!
    await repo.upsertBudgetPolicy('bu', bu.buId, { monthlyUsdLimit: 900 });
    const devPortalBlocked = (
      await built.app.inject({
        method: 'GET',
        url: '/api/v1/portal/me',
        headers: { cookie: devCookie },
      })
    ).json() as PortalMeResponse;
    expect(devPortalBlocked.sharedPoolNotice).toEqual({
      scope: 'bu',
      scopeName: bu.name,
      state: 'blocked',
      downgradeModelName: null,
    });
    expect(devPortalBlocked.bu.redacted).toBe(true);
    expect(devPortalBlocked.bu.monthlySpendUsd).toBe(0);
    expect(devPortalBlocked.bu.effectiveLimitUsd).toBe(0);

    const brokerBlocked = await fetchBrokerUsage();
    expect(brokerBlocked.sharedPoolNotice).toEqual({
      scope: 'bu',
      scopeName: bu.name,
      state: 'blocked',
      downgradeModelName: null,
    });
  });

  it('re-inherits allowances on team deletion reassignment, CSV import, and IAP JIT provisioning', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'admin@acme.example',
        sessionSecret: 'test-secret-team-delete-jit-1234567890',
        logLevel: 'silent',
      },
      { redisClient: mockRedis },
    );

    const { repo } = built.services;
    const [org] = await repo.listOrganizations();
    const [bu] = await repo.listBusinessUnits();
    const teams = await repo.listTeams();
    const teamOld = teams[0];
    const teamTarget =
      teams[1] ??
      (await repo.createTeam({
        orgId: org.orgId,
        buId: bu.buId,
        name: 'Target Engineering',
        managerEmail: 'target-lead@acme.example',
      }));

    // Configure Org default ($20/day · $150/mo) and Target Team custom default ($45/day · $350/mo)
    const adminHeaders = { 'x-goog-authenticated-user-email': 'accounts.google.com:admin@acme.example' };
    await built.app.inject({
      method: 'PUT',
      url: '/api/v1/budgets/developer-defaults',
      headers: adminHeaders,
      payload: { dailyUsdLimit: 20, monthlyUsdLimit: 150 },
    });
    await built.app.inject({
      method: 'PUT',
      url: `/api/v1/budgets/team/${teamTarget.teamId}`,
      headers: adminHeaders,
      payload: {
        monthlyUsdLimit: 4000,
        defaultMemberDailyUsdLimit: 45,
        defaultMemberMonthlyUsdLimit: 350,
        defaultMemberMonthlyUncapped: false,
      },
    });

    // Configure platform_managed IAP JIT pointing to teamTarget via /api/v1/identity/config
    const idpCfgRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/identity/config',
      headers: adminHeaders,
      payload: {
        activeProvider: 'gcp_cloud_identity',
        gcpDomain: 'acme.example',
        gcpCustomerId: 'C0123acme',
        roleManagementMode: 'platform_managed',
        unmappedUserPolicy: 'jit_default_team',
        defaultTeamId: teamTarget.teamId,
      },
    });
    expect(idpCfgRes.statusCode, idpCfgRes.body).toBe(200);

    // IAP JIT user signing in via /api/v1/portal/whoami inherits teamTarget ($45/day · $350/mo)!
    const whoamiRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/whoami',
      headers: {
        'x-goog-authenticated-user-email': 'accounts.google.com:jit-dev@acme.example',
        'x-goog-authenticated-user-id': 'accounts.google.com:jit-sub-123',
      },
    });
    expect(whoamiRes.statusCode).toBe(200);
    const jitUser = (await repo.getUserByEmail('jit-dev@acme.example'))!;
    expect(jitUser).toBeTruthy();
    const jitPol = await repo.getBudgetPolicy('user', jitUser.userId);
    expect(jitPol).toMatchObject({
      dailyUsdLimit: 45,
      monthlyUsdLimit: 350,
      allowanceSource: 'inherited',
    });

    // Create two users in teamOld: one inheriting, one custom
    const devMoveInherit = await repo.createUser({
      email: 'move-inherit@acme.example',
      displayName: 'Move Inherit',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: teamOld.teamId,
      role: 'developer',
      status: 'active',
    });
    const devMoveCustom = await repo.createUser({
      email: 'move-custom@acme.example',
      displayName: 'Move Custom',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: teamOld.teamId,
      role: 'developer',
      status: 'active',
    });
    await repo.upsertBudgetPolicy('user', devMoveInherit.userId, {
      monthlyUsdLimit: 150,
      dailyUsdLimit: 20,
      allowanceSource: 'inherited',
    });
    await repo.upsertBudgetPolicy('user', devMoveCustom.userId, {
      monthlyUsdLimit: 900,
      dailyUsdLimit: 99,
      allowanceSource: 'custom',
    });

    // Delete teamOld reassigning to teamTarget -> inheriting user adopts $45/$350, custom user keeps $99/$900!
    const delTeamRes = await built.app.inject({
      method: 'DELETE',
      url: `/api/v1/hierarchy/teams/${teamOld.teamId}`,
      headers: adminHeaders,
      payload: { reassignToTeamId: teamTarget.teamId },
    });
    expect(delTeamRes.statusCode, delTeamRes.body).toBe(200);
    expect(await repo.getBudgetPolicy('user', devMoveInherit.userId)).toMatchObject({
      dailyUsdLimit: 45,
      monthlyUsdLimit: 350,
      allowanceSource: 'inherited',
    });
    expect(await repo.getBudgetPolicy('user', devMoveCustom.userId)).toMatchObject({
      dailyUsdLimit: 99,
      monthlyUsdLimit: 900,
      allowanceSource: 'custom',
    });
  });
});
