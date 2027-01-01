import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';
import type { Redis } from 'ioredis';
import {
  BrokerTopUpRequestSchema,
  CreateTopUpInputSchema,
  EmergencyTopUpInputSchema,
  PROJECT_TEAM_ID_HEADER,
  getRoleCapabilities,
  type BrokerPersonalUsageResponse,
  type EcP256PublicJwk,
  type PortalMeResponse,
  type User,
  type UserRole,
} from '@agy/shared';
import { DEFAULT_CLIENT_LATEST_VERSION } from '../config.js';
import { SqliteControlPlaneRepository } from '../db/repository.js';
import {
  dispatchBudgetAlertNotification,
  resolveOrgAdminEmails,
} from '../services/alertDispatcher.js';
import { computeDailyTopUpExpiresAt, getPeriodKeys } from '../services/budgetEngine.js';
import { computeAccessTokenHash, computeJwkThumbprint } from '../services/brokerCrypto.js';
import {
  TOPUP_ESCALATION_INTERVAL_MS,
  applyPendingDeveloperDefaults,
  escalatePendingTopUpRequests,
  runMaintenance,
} from '../services/maintenance.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';
import { computeAutoApproveExpiresAt } from '../routes/topups.js';
import { buildApp, type BuiltApp } from '../server.js';

const PORTAL_HOST = 'https://portal.example.test';
const EMAIL_URL = 'https://mail-relay.example.com/v1/send';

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

interface DeviceKeyPair {
  privateKey: crypto.KeyObject;
  publicJwk: EcP256PublicJwk;
}

function generateDeviceKeyPair(): DeviceKeyPair {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const exported = publicKey.export({ format: 'jwk' });
  const publicJwk: EcP256PublicJwk = {
    kty: 'EC',
    crv: 'P-256',
    x: String(exported.x),
    y: String(exported.y),
  };
  computeJwkThumbprint(publicJwk);
  return { privateKey, publicJwk };
}

async function createDpopProof(params: {
  keyPair: DeviceKeyPair;
  method: string;
  url: string;
  ath?: string;
}): Promise<string> {
  const claims: Record<string, unknown> = {
    jti: crypto.randomUUID(),
    htm: params.method.toUpperCase(),
    htu: params.url,
    iat: Math.floor(Date.now() / 1000),
  };
  if (params.ath) claims.ath = params.ath;
  return new SignJWT(claims)
    .setProtectedHeader({ typ: 'dpop+jwt', alg: 'ES256', jwk: params.keyPair.publicJwk })
    .sign(params.keyPair.privateKey);
}

async function cookieFor(
  built: BuiltApp,
  user: Pick<User, 'userId' | 'email' | 'role'>,
): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

async function enrollDevice(built: BuiltApp, user: User) {
  const cookie = await cookieFor(built, user);
  const kp = generateDeviceKeyPair();
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const startRes = await built.app.inject({
    method: 'POST',
    url: '/api/v1/broker/device/start',
    payload: {
      deviceName: `${user.displayName} laptop`,
      os: 'darwin',
      arch: 'arm64',
      clientVersion: '1.8.0',
      publicJwk: kp.publicJwk,
      codeChallenge,
    },
  });
  expect(startRes.statusCode, startRes.body).toBe(200);
  const { enrollmentId, userCode } = startRes.json() as { enrollmentId: string; userCode: string };
  const approveRes = await built.app.inject({
    method: 'POST',
    url: '/api/v1/broker/device/approve',
    headers: { cookie },
    payload: { enrollmentId, userCode },
  });
  expect(approveRes.statusCode, approveRes.body).toBe(200);
  const pollRes = await built.app.inject({
    method: 'GET',
    url: `/api/v1/broker/device/poll?enrollmentId=${encodeURIComponent(enrollmentId)}`,
  });
  expect(pollRes.statusCode, pollRes.body).toBe(200);
  const completeRes = await built.app.inject({
    method: 'POST',
    url: '/api/v1/broker/device/complete',
    headers: {
      dpop: await createDpopProof({
        keyPair: kp,
        method: 'POST',
        url: `${PORTAL_HOST}/api/v1/broker/device/complete`,
      }),
    },
    payload: {
      enrollmentId,
      exchangeCode: pollRes.json().exchangeCode,
      codeVerifier,
    },
  });
  expect(completeRes.statusCode, completeRes.body).toBe(200);
  return { kp, accessToken: completeRes.json().accessToken as string };
}

describe('Release 3: Asking for more budget (B1, B2, B5, B6, B7, B8, B9, M7)', () => {
  const openApps: BuiltApp[] = [];
  const tempDirs: string[] = [];
  const savedEnv = new Map<string, string | undefined>();

  function setEnv(key: string, value: string | undefined) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  function mockEmailWebhook() {
    setEnv('ALERT_EMAIL_WEBHOOK_URL', EMAIL_URL);
    setEnv('SMTP_HOST', undefined);
    setEnv('SMTP_PORT', undefined);
    const sent: Array<{ to: string[]; subject: string; text: string }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url === EMAIL_URL && init?.body) {
        sent.push(JSON.parse(String(init.body)) as { to: string[]; subject: string; text: string });
      }
      return new Response('{"ok":true}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    return sent;
  }

  async function makeFixture(opts?: { withRedis?: boolean }) {
    const redisCtx = opts?.withRedis ? createMockRedis() : null;
    const built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'none',
        authMode: 'local_pilot',
        sessionSecret: 'r3-budget-requests-session-secret-0123456789abcdef',
        controlPlaneHost: PORTAL_HOST,
        syncPublicHostsFromEnv: true,
      },
      redisCtx ? { redisClient: redisCtx.mockRedis } : undefined,
    );
    openApps.push(built);
    const { repo } = built.services;
    const org = await repo.createOrganization({ name: 'Acme Corp' });
    await repo.upsertBudgetPolicy('org', org.orgId, {
      monthlyUsdLimit: 50_000,
      dailyUsdLimit: null,
      defaultMemberDailyUsdLimit: 25,
      defaultMemberMonthlyUsdLimit: 0,
      defaultMemberMonthlyUncapped: true,
    });
    const buA = await repo.createBusinessUnit({ orgId: org.orgId, name: 'Payments' });
    await repo.upsertBudgetPolicy('bu', buA.buId, { monthlyUsdLimit: 10_000, dailyUsdLimit: null });
    const buEmpty = await repo.createBusinessUnit({ orgId: org.orgId, name: 'Research' });
    await repo.upsertBudgetPolicy('bu', buEmpty.buId, {
      monthlyUsdLimit: 5_000,
      dailyUsdLimit: null,
    });

    const teamA = await repo.createTeam({
      orgId: org.orgId,
      buId: buA.buId,
      name: 'Core Ledger',
      managerEmail: 'admin@example.com',
    });
    await repo.upsertBudgetPolicy('team', teamA.teamId, {
      monthlyUsdLimit: 1_000,
      dailyUsdLimit: null,
    });
    const teamNoMgr = await repo.createTeam({
      orgId: org.orgId,
      buId: buA.buId,
      name: 'Checkout',
      managerEmail: 'admin@example.com',
    });
    await repo.upsertBudgetPolicy('team', teamNoMgr.teamId, {
      monthlyUsdLimit: 1_000,
      dailyUsdLimit: null,
    });
    const teamOrphan = await repo.createTeam({
      orgId: org.orgId,
      buId: buEmpty.buId,
      name: 'Lab',
      managerEmail: 'admin@example.com',
    });
    await repo.upsertBudgetPolicy('team', teamOrphan.teamId, {
      monthlyUsdLimit: 500,
      dailyUsdLimit: null,
    });
    const projectTeam = await repo.createTeam({
      orgId: org.orgId,
      buId: buA.buId,
      name: 'Payments Rewrite',
      managerEmail: 'admin@example.com',
    });
    await repo.upsertBudgetPolicy('team', projectTeam.teamId, {
      monthlyUsdLimit: 500,
      dailyUsdLimit: null,
    });

    const mkUser = async (
      email: string,
      displayName: string,
      role: UserRole,
      team = teamA,
      daily = 25,
    ) => {
      const u = await repo.createUser({
        orgId: org.orgId,
        buId: team.buId,
        teamId: team.teamId,
        email,
        displayName,
        role,
        status: 'active',
        idpProvider: 'standalone_local',
        idpSubject: `sub-${email}`,
      });
      await repo.upsertBudgetPolicy('user', u.userId, {
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
        dailyUsdLimit: daily,
        allowanceSource: 'inherited',
      });
      return u;
    };

    const orgAdmin = await mkUser('org-admin@acme.example', 'Olivia Org', 'org_admin');
    const buAdmin = await mkUser('bu-admin@acme.example', 'Ben Unit', 'bu_admin');
    const mgrA = await mkUser('mgr-a@acme.example', 'Mia Manager', 'team_manager');
    const devA = await mkUser('dev-a@acme.example', 'Dana Dev', 'developer');
    const devB = await mkUser('dev-b@acme.example', 'Devon Dev', 'developer');
    const devNoMgr = await mkUser('dev-nm@acme.example', 'Nora Dev', 'developer', teamNoMgr);
    const devOther = await mkUser('dev-o@acme.example', 'Owen Other', 'developer', teamOrphan);

    return {
      built,
      redisCtx,
      repo,
      org,
      buA,
      buEmpty,
      teamA,
      teamNoMgr,
      teamOrphan,
      projectTeam,
      orgAdmin,
      buAdmin,
      mgrA,
      devA,
      devB,
      devNoMgr,
      devOther,
      mkUser,
    };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    while (openApps.length > 0) {
      await openApps.pop()!.app.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
    for (const [k, v] of savedEnv.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    savedEnv.clear();
  });

  it('B1: includes org in Inbox parentChain for user/team/bu requests and routes alerts with fallback', async () => {
    const sent = mockEmailWebhook();
    const fx = await makeFixture({ withRedis: true });
    await fx.repo.upsertOpsSettings({ alertEmailRecipients: [] });

    // Placeholder org_admin is excluded from resolveOrgAdminEmails
    await fx.mkUser('admin@example.com', 'Placeholder', 'org_admin');
    expect(await resolveOrgAdminEmails(fx.built.services)).toEqual([fx.orgAdmin.email]);

    // Exhaust org budget in Redis while team/BU remain healthy
    const { monthKey } = getPeriodKeys(new Date(), 'UTC', 1);
    fx.redisCtx!.kv.set(`agy:spend:org_monthly:${fx.org.orgId}:${monthKey}`, String(60_000 * 1_000_000));

    const devCookie = await cookieFor(fx.built, fx.devA);
    const adminCookie = await cookieFor(fx.built, fx.orgAdmin);
    for (const [scopeType, scopeId] of [
      ['user', fx.devA.userId],
      ['team', fx.teamA.teamId],
      ['bu', fx.buA.buId],
    ] as const) {
      const createRes = await fx.built.app.inject({
        method: 'POST',
        url: '/api/v1/topups',
        headers: { cookie: devCookie },
        payload: { scopeType, scopeId, requestedUsd: 25, justification: 'Need headroom today' },
      });
      expect(createRes.statusCode, createRes.body).toBe(201);
      const reqId = createRes.json().requestId as string;
      const detailRes = await fx.built.app.inject({
        method: 'GET',
        url: `/api/v1/inbox/request:${reqId}`,
        headers: { cookie: adminCookie },
      });
      expect(detailRes.statusCode, detailRes.body).toBe(200);
      const effects = detailRes.json().effects as Array<{ label: string; after: string }>;
      const accessEffect = effects.find((e) => e.label === 'Model access after approval');
      expect(accessEffect?.after).toContain('Acme Corp');
    }

    // Alert routing fallbacks
    const sendAlert = async (scopeType: 'org_monthly' | 'bu_monthly' | 'team_monthly', scopeId: string) => {
      sent.length = 0;
      await dispatchBudgetAlertNotification(fx.built.services, {
        alertId: crypto.randomUUID(),
        eventTs: new Date().toISOString(),
        scopeType,
        scopeId,
        scopeName: scopeId,
        thresholdPct: 100,
        actualPct: 101,
        spendUsd: 101,
        effectiveLimitUsd: 100,
        actionTaken: 'BLOCK',
        requestedModel: 'gemini-4-neon',
        userEmail: fx.devA.email,
        acknowledged: false,
      });
      return sent.flatMap((m) => m.to);
    };

    expect(await sendAlert('org_monthly', fx.org.orgId)).toEqual([fx.orgAdmin.email]);
    expect(await sendAlert('team_monthly', fx.teamNoMgr.teamId)).toEqual([fx.buAdmin.email]);
    expect(await sendAlert('team_monthly', fx.teamOrphan.teamId)).toEqual([fx.orgAdmin.email]);
    expect(await sendAlert('bu_monthly', fx.buEmpty.buId)).toEqual([fx.orgAdmin.email]);
  });

  it('B2: syncs team_name to Redis, allows secondary team requests, and reports teams on portal/me', async () => {
    const fx = await makeFixture({ withRedis: true });
    await fx.repo.upsertUserMembership({
      userId: fx.devA.userId,
      orgId: fx.org.orgId,
      buId: fx.buA.buId,
      teamId: fx.projectTeam.teamId,
      membershipType: 'secondary',
    });
    await fx.repo.upsertUserMembership({
      userId: fx.mgrA.userId,
      orgId: fx.org.orgId,
      buId: fx.buA.buId,
      teamId: fx.projectTeam.teamId,
      membershipType: 'secondary',
    });

    const teamPol = (await fx.repo.getBudgetPolicy('team', fx.projectTeam.teamId))!;
    await fx.built.services.budgetEngine.syncPolicyToRedis(teamPol);
    expect(fx.redisCtx!.hashes.get(`agy:policy:team:${fx.projectTeam.teamId}`)?.team_name).toBe(
      'Payments Rewrite',
    );

    // Rename team updates team_name in Redis
    const adminCookie = await cookieFor(fx.built, fx.orgAdmin);
    const patchRes = await fx.built.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/teams/${fx.projectTeam.teamId}`,
      headers: { cookie: adminCookie },
      payload: { name: 'Payments Rewrite v2' },
    });
    expect(patchRes.statusCode, patchRes.body).toBe(200);
    expect(fx.redisCtx!.hashes.get(`agy:policy:team:${fx.projectTeam.teamId}`)?.team_name).toBe(
      'Payments Rewrite v2',
    );

    // Block project team via Redis spend and check /portal/me
    const { monthKey } = getPeriodKeys(new Date(), 'UTC', 1);
    fx.redisCtx!.kv.set(
      `agy:spend:team_monthly:${fx.projectTeam.teamId}:${monthKey}`,
      String(550 * 1_000_000),
    );
    const devCookie = await cookieFor(fx.built, fx.devA);
    const portalRes = await fx.built.app.inject({
      method: 'GET',
      url: `/api/v1/portal/me?teamId=${encodeURIComponent(fx.projectTeam.teamId)}`,
      headers: { cookie: devCookie },
    });
    expect(portalRes.statusCode, portalRes.body).toBe(200);
    const portal = portalRes.json() as PortalMeResponse;
    expect(portal.teams).toEqual([
      { teamId: fx.teamA.teamId, name: 'Core Ledger', status: 'healthy', isPrimary: true },
      {
        teamId: fx.projectTeam.teamId,
        name: 'Payments Rewrite v2',
        status: 'blocked',
        isPrimary: false,
      },
    ]);
    expect(portal.sharedPoolNotice).toMatchObject({
      scope: 'team',
      state: 'blocked',
      teamId: fx.projectTeam.teamId,
      teamName: 'Payments Rewrite v2',
    });

    // Developer can request for secondary team via broker using `teamId`
    const enrolled = await enrollDevice(fx.built, fx.devA);
    const dpop = await createDpopProof({
      keyPair: enrolled.kp,
      method: 'POST',
      url: `${PORTAL_HOST}/api/v1/broker/me/topups`,
      ath: computeAccessTokenHash(enrolled.accessToken),
    });
    const brokerReq = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/me/topups',
      headers: { authorization: `DPoP ${enrolled.accessToken}`, dpop },
      payload: {
        scopeType: 'team',
        teamId: fx.projectTeam.teamId,
        requestedUsd: 250,
        justification: 'Project pool is empty',
      },
    });
    expect(brokerReq.statusCode, brokerReq.body).toBe(201);
    expect(brokerReq.json().scopeId).toBe(fx.projectTeam.teamId);

    // Team manager (secondary member) can also submit via /api/v1/topups (joins the open one)
    const mgrCookie = await cookieFor(fx.built, fx.mgrA);
    const mgrReq = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: mgrCookie },
      payload: {
        scopeType: 'team',
        scopeId: fx.projectTeam.teamId,
        requestedUsd: 250,
        justification: 'Also need project budget',
      },
    });
    expect(mgrReq.statusCode, mgrReq.body).toBe(200);
    expect(mgrReq.json().joined).toBe(true);

    // Non-member developer is still rejected
    const otherCookie = await cookieFor(fx.built, fx.devOther);
    const denyRes = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: otherCookie },
      payload: {
        scopeType: 'team',
        scopeId: fx.projectTeam.teamId,
        requestedUsd: 250,
        justification: 'Not on this project',
      },
    });
    expect(denyRes.statusCode).toBe(403);
  });

  it('M7 & B8: defaults user durationDays to 1 and expires daily top-ups at local midnight (+1 day if >= 18:00)', async () => {
    expect(
      CreateTopUpInputSchema.parse({
        scopeType: 'user',
        scopeId: 'u-1',
        requestedUsd: 20,
        justification: 'Need more today',
      }).durationDays,
    ).toBe(1);
    expect(
      CreateTopUpInputSchema.parse({
        scopeType: 'team',
        scopeId: 't-1',
        requestedUsd: 200,
        justification: 'Need more for team',
      }).durationDays,
    ).toBe(7);
    expect(
      EmergencyTopUpInputSchema.parse({ scopeType: 'user', scopeId: 'u-1', amountUsd: 20 })
        .durationDays,
    ).toBe(1);
    expect(
      EmergencyTopUpInputSchema.parse({ scopeType: 'team', scopeId: 't-1', amountUsd: 200 })
        .durationDays,
    ).toBe(7);
    expect(
      BrokerTopUpRequestSchema.parse({ requestedUsd: 20, justification: 'Need more today' })
        .durationDays,
    ).toBe(1);
    expect(
      BrokerTopUpRequestSchema.parse({
        scopeType: 'team',
        teamId: 't-1',
        requestedUsd: 200,
        justification: 'Need more for team',
      }).durationDays,
    ).toBe(7);

    // 15:00 Bangkok (08:00Z) -> midnight tonight (2027-01-06 00:00+07 = 2027-01-05T17:00:00.000Z)
    expect(computeDailyTopUpExpiresAt(new Date('2027-01-05T08:00:00.000Z'), 1, 'Asia/Bangkok')).toBe(
      '2027-01-05T17:00:00.000Z',
    );
    // 19:00 Bangkok (12:00Z) -> midnight tomorrow night (2027-01-07 00:00+07 = 2027-01-06T17:00:00.000Z)
    expect(computeDailyTopUpExpiresAt(new Date('2027-01-05T12:00:00.000Z'), 1, 'Asia/Bangkok')).toBe(
      '2027-01-06T17:00:00.000Z',
    );
    // 3 days at 15:00 Bangkok -> 2027-01-08 00:00+07 = 2027-01-07T17:00:00.000Z
    expect(computeDailyTopUpExpiresAt(new Date('2027-01-05T08:00:00.000Z'), 3, 'Asia/Bangkok')).toBe(
      '2027-01-07T17:00:00.000Z',
    );
    // Auto-approve caps at end of billing month even when granted at 19:00 on Jan 31
    expect(
      computeAutoApproveExpiresAt(new Date('2027-01-31T12:00:00.000Z'), 1, 'Asia/Bangkok', 1),
    ).toBe('2027-01-31T17:00:00.000Z');

    // End-to-end emergency & approval routes use Bangkok midnight
    const fx = await makeFixture();
    await fx.repo.upsertOpsSettings({ defaultResetTimezone: 'Asia/Bangkok' });
    const adminCookie = await cookieFor(fx.built, fx.orgAdmin);
    const devCookie = await cookieFor(fx.built, fx.devA);

    const emgRes = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: adminCookie },
      payload: { scopeType: 'user', scopeId: fx.devA.userId, amountUsd: 10, reason: 'Boost' },
    });
    expect(emgRes.statusCode, emgRes.body).toBe(201);
    expect(emgRes.json().topup.expiresAt).toBe(
      computeDailyTopUpExpiresAt(new Date(), 1, 'Asia/Bangkok'),
    );

    const reqRes = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devCookie },
      payload: {
        scopeType: 'user',
        scopeId: fx.devA.userId,
        requestedUsd: 15,
        justification: 'Extra work today',
      },
    });
    expect(reqRes.statusCode).toBe(201);
    expect(reqRes.json().durationDays).toBe(1);
    const decRes = await fx.built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${reqRes.json().requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'approved' },
    });
    expect(decRes.statusCode).toBe(200);
    expect(decRes.json().topup.expiresAt).toBe(
      computeDailyTopUpExpiresAt(new Date(), 1, 'Asia/Bangkok'),
    );
  });

  it('B5: allows team_manager Boost today and enforces approval ceiling on emergency, PUT, and bulk-apply', async () => {
    expect(getRoleCapabilities('team_manager').canIssueEmergencyTopUp).toBe(true);
    const fx = await makeFixture();
    await fx.repo.upsertOpsSettings({
      topupBuAdminThresholdUsd: 50,
      topupOrgAdminThresholdUsd: 150,
    });
    const mgrCookie = await cookieFor(fx.built, fx.mgrA);
    const buCookie = await cookieFor(fx.built, fx.buAdmin);

    // Self-boost blocked
    const selfRes = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: mgrCookie },
      payload: { scopeType: 'user', scopeId: fx.mgrA.userId, amountUsd: 10, reason: 'Self' },
    });
    expect(selfRes.statusCode).toBe(403);
    expect(selfRes.json().code).toBe('SELF_CAP_EDIT_FORBIDDEN');

    // Team scope, outsider, and higher admin blocked for team_manager
    for (const [scopeType, scopeId] of [
      ['team', fx.teamA.teamId],
      ['user', fx.devOther.userId],
      ['user', fx.orgAdmin.userId],
      ['user', fx.buAdmin.userId],
    ] as const) {
      const res = await fx.built.app.inject({
        method: 'POST',
        url: '/api/v1/topups/emergency',
        headers: { cookie: mgrCookie },
        payload: { scopeType, scopeId, amountUsd: 10, reason: 'Nope' },
      });
      expect(res.statusCode, `${scopeType}:${scopeId}`).toBe(403);
    }

    // Over ceiling (20 * 3 = 60 > 50) rejected with APPROVAL_LIMIT_EXCEEDED
    const overMgr = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: mgrCookie },
      payload: {
        scopeType: 'user',
        scopeId: fx.devA.userId,
        amountUsd: 20,
        durationDays: 3,
        reason: 'Too much',
      },
    });
    expect(overMgr.statusCode).toBe(403);
    expect(overMgr.json().code).toBe('APPROVAL_LIMIT_EXCEEDED');

    // Within ceiling succeeds for primary and secondary team member
    const okMgr = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: mgrCookie },
      payload: { scopeType: 'user', scopeId: fx.devA.userId, amountUsd: 50, reason: 'Sprint' },
    });
    expect(okMgr.statusCode, okMgr.body).toBe(201);

    await fx.repo.upsertUserMembership({
      userId: fx.devOther.userId,
      orgId: fx.org.orgId,
      buId: fx.buA.buId,
      teamId: fx.teamA.teamId,
      membershipType: 'secondary',
    });
    const okSec = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: mgrCookie },
      payload: { scopeType: 'user', scopeId: fx.devOther.userId, amountUsd: 25, reason: 'Help' },
    });
    expect(okSec.statusCode, okSec.body).toBe(201);

    // bu_admin over ceiling (151 > 150) -> 403 APPROVAL_LIMIT_EXCEEDED
    const overBu = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: buCookie },
      payload: { scopeType: 'user', scopeId: fx.devA.userId, amountUsd: 151, reason: 'Big' },
    });
    expect(overBu.statusCode).toBe(403);
    expect(overBu.json().code).toBe('APPROVAL_LIMIT_EXCEEDED');

    // PUT /api/v1/budgets/user/:id daily raise ceiling (25 -> 100 delta 75 > 50)
    const putOver = await fx.built.app.inject({
      method: 'PUT',
      url: `/api/v1/budgets/user/${fx.devA.userId}`,
      headers: { cookie: mgrCookie },
      payload: { monthlyUsdLimit: 0, monthlyUncapped: true, dailyUsdLimit: 100 },
    });
    expect(putOver.statusCode).toBe(403);
    expect(putOver.json().code).toBe('APPROVAL_LIMIT_EXCEEDED');

    // PUT within ceiling (25 -> 75 delta 50 <= 50) allowed
    const putOk = await fx.built.app.inject({
      method: 'PUT',
      url: `/api/v1/budgets/user/${fx.devA.userId}`,
      headers: { cookie: mgrCookie },
      payload: { monthlyUsdLimit: 0, monthlyUncapped: true, dailyUsdLimit: 75 },
    });
    expect(putOk.statusCode, putOk.body).toBe(200);

    // Bulk-apply daily raise over ceiling blocked for team_manager without mutating any user
    const bulkOver = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/budgets/bulk-apply',
      headers: { cookie: mgrCookie },
      payload: {
        userIds: [fx.devB.userId],
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
        dailyCapMode: 'set',
        dailyUsdLimit: 80,
      },
    });
    expect(bulkOver.statusCode).toBe(403);
    expect(bulkOver.json().code).toBe('APPROVAL_LIMIT_EXCEEDED');
    expect((await fx.repo.getBudgetPolicy('user', fx.devB.userId))?.dailyUsdLimit).toBe(25);
  });

  it('B6 & B7: joins open requests, notifies nearest approver first, escalates every 2h, shows decided link, and exposes latestTopUpRequest/limitingScope', async () => {
    const sent = mockEmailWebhook();
    const fx = await makeFixture({ withRedis: true });
    await fx.repo.upsertOpsSettings({ alertEmailRecipients: [] });

    const devACookie = await cookieFor(fx.built, fx.devA);
    const devBCookie = await cookieFor(fx.built, fx.devB);
    const adminCookie = await cookieFor(fx.built, fx.orgAdmin);

    // 1. User request -> notifies ONLY team manager (stage 0), not BU/org admin
    const u1 = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devACookie },
      payload: {
        scopeType: 'user',
        scopeId: fx.devA.userId,
        requestedUsd: 25,
        justification: 'More budget for today',
      },
    });
    expect(u1.statusCode).toBe(201);
    const uReqId = u1.json().requestId as string;
    expect(u1.json().escalationStage).toBe(0);
    await vi.waitFor(() => expect(sent.length).toBe(1));
    expect(sent[0]!.to).toEqual([fx.mgrA.email]);

    // Same user asking again joins own open request without sending duplicate mail
    const u2 = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devACookie },
      payload: {
        scopeType: 'user',
        scopeId: fx.devA.userId,
        requestedUsd: 50,
        justification: 'Asking again',
      },
    });
    expect(u2.statusCode).toBe(200);
    expect(u2.json()).toMatchObject({
      requestId: uReqId,
      joined: true,
      requesterCount: 1,
      message: 'Added your name to the open request.',
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(sent.length).toBe(1);

    // Escalation: after 2h -> stage 1 (BU admin), after another 2h -> stage 2 (org admin)
    const t0 = Date.parse(u1.json().createdAt as string);
    expect(await escalatePendingTopUpRequests(fx.built.services, new Date(t0 + 60_000))).toBe(0);
    expect(
      await escalatePendingTopUpRequests(
        fx.built.services,
        new Date(t0 + TOPUP_ESCALATION_INTERVAL_MS + 1_000),
      ),
    ).toBe(1);
    expect((await fx.repo.getTopUpRequest(uReqId))?.escalationStage).toBe(1);
    expect(sent.at(-1)!.to).toEqual([fx.buAdmin.email]);

    expect(
      await escalatePendingTopUpRequests(
        fx.built.services,
        new Date(t0 + 2 * TOPUP_ESCALATION_INTERVAL_MS + 2_000),
      ),
    ).toBe(1);
    expect((await fx.repo.getTopUpRequest(uReqId))?.escalationStage).toBe(2);
    expect(sent.at(-1)!.to).toEqual([fx.orgAdmin.email]);

    // 2. Team request -> notifies ONLY BU admin (stage 1); second dev joins -> requesterCount = 2
    sent.length = 0;
    const t1 = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devACookie },
      payload: {
        scopeType: 'team',
        scopeId: fx.teamA.teamId,
        requestedUsd: 200,
        justification: 'Team pool empty',
      },
    });
    expect(t1.statusCode).toBe(201);
    const tReqId = t1.json().requestId as string;
    expect(t1.json().escalationStage).toBe(1);
    await vi.waitFor(() => expect(sent.length).toBe(1));
    expect(sent[0]!.to).toEqual([fx.buAdmin.email]);

    const t2 = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devBCookie },
      payload: {
        scopeType: 'team',
        scopeId: fx.teamA.teamId,
        requestedUsd: 200,
        justification: 'Me too',
      },
    });
    expect(t2.statusCode).toBe(200);
    expect(t2.json()).toMatchObject({
      requestId: tReqId,
      joined: true,
      requesterCount: 2,
      message: 'Added your name to the open request.',
    });
    // Joining a third time by same supporter is idempotent
    const t2Dup = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devBCookie },
      payload: {
        scopeType: 'team',
        scopeId: fx.teamA.teamId,
        requestedUsd: 200,
        justification: 'Still me',
      },
    });
    expect(t2Dup.statusCode).toBe(200);
    expect(t2Dup.json().requesterCount).toBe(2);

    // 3. Broker /me/usage exposes latestTopUpRequest for supporter (devB) and limitingScope
    const { monthKey } = getPeriodKeys(new Date(), 'UTC', 1);
    fx.redisCtx!.kv.set(`agy:spend:team_monthly:${fx.teamA.teamId}:${monthKey}`, String(1200 * 1_000_000));
    const enrolledB = await enrollDevice(fx.built, fx.devB);
    const usageDpop = await createDpopProof({
      keyPair: enrolledB.kp,
      method: 'GET',
      url: `${PORTAL_HOST}/api/v1/broker/me/usage`,
      ath: computeAccessTokenHash(enrolledB.accessToken),
    });
    const usageRes = await fx.built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: { authorization: `DPoP ${enrolledB.accessToken}`, dpop: usageDpop },
    });
    expect(usageRes.statusCode, usageRes.body).toBe(200);
    const usage = usageRes.json() as BrokerPersonalUsageResponse;
    expect(usage.limitingScope).toBe('team_monthly');
    expect(usage.limitingTeamId).toBe(fx.teamA.teamId);
    expect(usage.limitingTeamName).toBe('Core Ledger');
    expect(usage.latestTopUpRequest).toMatchObject({
      requestId: tReqId,
      scopeType: 'team',
      scopeId: fx.teamA.teamId,
      status: 'pending',
      requesterCount: 2,
    });

    // 4. Approve team request -> Inbox list excludes it, but GET /api/v1/inbox/request:<id> returns 200 decided
    const approveRes = await fx.built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${tReqId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'approved', approvedUsd: 150, decisionNote: 'Granted partial' },
    });
    expect(approveRes.statusCode, approveRes.body).toBe(200);

    const listRes = await fx.built.app.inject({
      method: 'GET',
      url: '/api/v1/inbox?kind=request',
      headers: { cookie: adminCookie },
    });
    expect(listRes.statusCode).toBe(200);
    expect((listRes.json().items as Array<{ id: string }>).some((i) => i.id === `request:${tReqId}`)).toBe(
      false,
    );

    const decidedRes = await fx.built.app.inject({
      method: 'GET',
      url: `/api/v1/inbox/request:${tReqId}`,
      headers: { cookie: adminCookie },
    });
    expect(decidedRes.statusCode, decidedRes.body).toBe(200);
    expect(decidedRes.json()).toMatchObject({
      id: `request:${tReqId}`,
      kind: 'request',
      decided: true,
      status: 'approved',
      approverName: fx.orgAdmin.displayName,
      approverEmail: fx.orgAdmin.email,
      approvedUsd: 150,
      requestedUsd: 200,
      scopeType: 'team',
      scopeId: fx.teamA.teamId,
      scopeName: 'Core Ledger',
      requesterCount: 2,
    });
    // Unauthorized team_manager from another team still gets 404
    const outsiderMgr = await fx.mkUser('mgr-o@acme.example', 'Omar', 'team_manager', fx.teamOrphan);
    const outsiderRes = await fx.built.app.inject({
      method: 'GET',
      url: `/api/v1/inbox/request:${tReqId}`,
      headers: { cookie: await cookieFor(fx.built, outsiderMgr) },
    });
    expect(outsiderRes.statusCode).toBe(404);
  });

  it('B9: developer defaults preview (alreadyOverNewLimitCount), Start tomorrow, cancel, and Undo', async () => {
    const fx = await makeFixture({ withRedis: true });
    const adminCookie = await cookieFor(fx.built, fx.orgAdmin);
    const buCookie = await cookieFor(fx.built, fx.buAdmin);

    // Record live today spend in Redis: devA = $20, devB = $18, others = $0
    const { dayKey } = getPeriodKeys(new Date(), 'UTC', 1);
    fx.redisCtx!.kv.set(`agy:spend:user_daily:${fx.devA.userId}:${dayKey}`, String(20 * 1_000_000));
    fx.redisCtx!.kv.set(`agy:spend:user_daily:${fx.devB.userId}:${dayKey}`, String(18 * 1_000_000));

    // Dry run lowering daily default from $25 -> $15
    const previewRes = await fx.built.app.inject({
      method: 'PUT',
      url: '/api/v1/budgets/developer-defaults',
      headers: { cookie: adminCookie },
      payload: { dailyUsdLimit: 15, monthlyUsdLimit: 0, monthlyUncapped: true, dryRun: true },
    });
    expect(previewRes.statusCode, previewRes.body).toBe(200);
    expect(previewRes.json().alreadyOverNewLimitCount).toBe(2);
    expect(previewRes.json().sampleAlreadyOverUsers.map((u: { userId: string }) => u.userId)).toEqual([
      fx.devA.userId,
      fx.devB.userId,
    ]);

    // Schedule for tomorrow
    const tomorrowRes = await fx.built.app.inject({
      method: 'PUT',
      url: '/api/v1/budgets/developer-defaults',
      headers: { cookie: adminCookie },
      payload: {
        dailyUsdLimit: 15,
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
        effectiveMode: 'tomorrow',
      },
    });
    expect(tomorrowRes.statusCode, tomorrowRes.body).toBe(200);
    expect(tomorrowRes.json().scheduledForDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect((await fx.repo.getBudgetPolicy('user', fx.devA.userId))?.dailyUsdLimit).toBe(25);

    const getRes = await fx.built.app.inject({
      method: 'GET',
      url: '/api/v1/budgets/developer-defaults',
      headers: { cookie: adminCookie },
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().pendingDefault?.dailyUsdLimit).toBe(15);

    // Non-org_admin cannot cancel or undo
    expect(
      (
        await fx.built.app.inject({
          method: 'DELETE',
          url: '/api/v1/budgets/developer-defaults/pending',
          headers: { cookie: buCookie },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await fx.built.app.inject({
          method: 'POST',
          url: '/api/v1/budgets/developer-defaults/undo',
          headers: { cookie: buCookie },
          payload: { undoToken: 'abc' },
        })
      ).statusCode,
    ).toBe(403);

    // Applying before effectiveDate does nothing; applying on/after applies it
    const effDate = tomorrowRes.json().scheduledForDate as string;
    expect(
      await applyPendingDeveloperDefaults(fx.built.services, new Date()),
    ).toBe(false);
    expect(
      await applyPendingDeveloperDefaults(fx.built.services, new Date(`${effDate}T01:00:00.000Z`)),
    ).toBe(true);
    expect((await fx.repo.getBudgetPolicy('user', fx.devA.userId))?.dailyUsdLimit).toBe(15);
    expect(await fx.repo.getPendingDeveloperDefault()).toBeNull();

    // Schedule again and cancel via DELETE
    await fx.built.app.inject({
      method: 'PUT',
      url: '/api/v1/budgets/developer-defaults',
      headers: { cookie: adminCookie },
      payload: { dailyUsdLimit: 12, monthlyUsdLimit: 0, monthlyUncapped: true, effectiveMode: 'tomorrow' },
    });
    const cancelRes = await fx.built.app.inject({
      method: 'DELETE',
      url: '/api/v1/budgets/developer-defaults/pending',
      headers: { cookie: adminCookie },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json()).toEqual({ ok: true, canceled: true, pendingDefault: null });
    expect(await fx.repo.getPendingDeveloperDefault()).toBeNull();

    // Immediate change returns undoToken; manually edit devB in between -> undo restores others, skips devB
    const immRes = await fx.built.app.inject({
      method: 'PUT',
      url: '/api/v1/budgets/developer-defaults',
      headers: { cookie: adminCookie },
      payload: { dailyUsdLimit: 10, monthlyUsdLimit: 0, monthlyUncapped: true },
    });
    expect(immRes.statusCode, immRes.body).toBe(200);
    const undoToken = immRes.json().undoToken as string;
    expect(undoToken).toBeTruthy();
    expect((await fx.repo.getBudgetPolicy('user', fx.devA.userId))?.dailyUsdLimit).toBe(10);

    await fx.repo.upsertBudgetPolicy('user', fx.devB.userId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
      dailyUsdLimit: 42,
      allowanceSource: 'custom',
    });

    // Wrong token -> 409
    const badUndo = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/budgets/developer-defaults/undo',
      headers: { cookie: adminCookie },
      payload: { undoToken: 'wrong-token' },
    });
    expect(badUndo.statusCode).toBe(409);

    const undoRes = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/budgets/developer-defaults/undo',
      headers: { cookie: adminCookie },
      payload: { undoToken },
    });
    expect(undoRes.statusCode, undoRes.body).toBe(200);
    expect(undoRes.json().skippedChangedCount).toBe(1);
    expect(undoRes.json().restoredCount).toBeGreaterThanOrEqual(1);
    expect((await fx.repo.getBudgetPolicy('user', fx.devA.userId))?.dailyUsdLimit).toBe(15);
    expect((await fx.repo.getBudgetPolicy('user', fx.devB.userId))?.dailyUsdLimit).toBe(42);
    expect((await fx.repo.getBudgetPolicy('org', fx.org.orgId))?.defaultMemberDailyUsdLimit).toBe(15);

    // Reusing undo token -> 404
    const reuseUndo = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/budgets/developer-defaults/undo',
      headers: { cookie: adminCookie },
      payload: { undoToken },
    });
    expect(reuseUndo.statusCode).toBe(404);

    // runMaintenance preserves exact 5 MaintenanceTaskIds
    const run = await runMaintenance(fx.built.services, { now: new Date() });
    expect(run.tasks.map((t) => t.id)).toEqual([
      'spend_check',
      'prompt_retention',
      'topup_expiry',
      'model_reconciliation',
      'personal_budget_digest',
    ]);
  });

  it('keeps PG DDL, SQLite upgrade migration, 69-placeholder ops_settings insert, and 1.8.0 version in sync', async () => {
    expect(DEFAULT_CLIENT_LATEST_VERSION).toBe('1.8.0');
    const dockerfile = fs.readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8');
    expect(dockerfile.match(/ARG AGY_CONNECT_VERSION=1\.8\.0/g)).toHaveLength(2);

    const schemaSql = fs.readFileSync(new URL('../../../../db/schema.sql', import.meta.url), 'utf8');
    const pgSrc = fs.readFileSync(new URL('../db/pgRepository.ts', import.meta.url), 'utf8');
    for (const stmt of [
      'ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS requester_count INT NOT NULL DEFAULT 1;',
      "ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS supporter_user_ids_json TEXT NOT NULL DEFAULT '[]';",
      'ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS escalation_stage INT NOT NULL DEFAULT 0;',
      'ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS last_escalated_at TIMESTAMPTZ;',
      'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_daily_usd_limit NUMERIC(14, 4);',
      'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_monthly_usd_limit NUMERIC(14, 4);',
      'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_monthly_uncapped BOOLEAN;',
      'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_reset_custom BOOLEAN;',
      'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_effective_date TEXT;',
      'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_updated_by TEXT;',
      'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_set_at TIMESTAMPTZ;',
      'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS last_default_change_undo_json TEXT;',
    ]) {
      expect(schemaSql).toContain(stmt);
      expect(pgSrc).toContain(stmt);
    }

    const insertMatch = pgSrc.match(
      /INSERT INTO ops_settings \(([\s\S]*?)\) VALUES \(([\s\S]*?)\)\s*ON CONFLICT \(id\) DO UPDATE SET[\s\S]*?RETURNING \*`,\s*\[([\s\S]*?)\],\s*\);/,
    );
    expect(insertMatch).not.toBeNull();
    const placeholders = Array.from(insertMatch![2].matchAll(/\$(\d+)/g)).map((m) => Number(m[1]));
    expect(placeholders).toEqual(Array.from({ length: 69 }, (_, i) => i + 1));

    // SQLite upgrade migration
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-r3-mig-'));
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'upgrade.db');
    const first = new SqliteControlPlaneRepository(dbPath);
    await first.init();
    await first.close();

    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb.exec('DROP INDEX IF EXISTS idx_topups_pending_scope;');
      for (const col of [
        'requester_count',
        'supporter_user_ids_json',
        'escalation_stage',
        'last_escalated_at',
      ]) {
        rawDb.exec(`ALTER TABLE topup_requests DROP COLUMN ${col};`);
      }
      for (const col of [
        'pending_default_daily_usd_limit',
        'pending_default_monthly_usd_limit',
        'pending_default_monthly_uncapped',
        'pending_default_reset_custom',
        'pending_default_effective_date',
        'pending_default_updated_by',
        'pending_default_set_at',
        'last_default_change_undo_json',
      ]) {
        rawDb.exec(`ALTER TABLE ops_settings DROP COLUMN ${col};`);
      }
    } finally {
      rawDb.close();
    }

    const upgraded = new SqliteControlPlaneRepository(dbPath);
    await upgraded.init();
    try {
      expect(await upgraded.getPendingDeveloperDefault()).toBeNull();
      expect(await upgraded.getLastDeveloperDefaultUndo()).toBeNull();
      expect(await upgraded.findPendingTopUpRequest('team', 'missing')).toBeNull();
    } finally {
      await upgraded.close();
    }
  });

  it('B5/B6/B7/B9 regressions: blocks null daily-cap removal, long emergency expiresAt, redacts joined PII, serializes concurrent joins, and claims undo atomically', async () => {
    mockEmailWebhook();
    const fx = await makeFixture({ withRedis: true });
    await fx.repo.upsertOpsSettings({
      topupBuAdminThresholdUsd: 50,
      topupOrgAdminThresholdUsd: 500,
    });
    const mgrCookie = await cookieFor(fx.built, fx.mgrA);
    const adminCookie = await cookieFor(fx.built, fx.orgAdmin);
    const devACookie = await cookieFor(fx.built, fx.devA);
    const devBCookie = await cookieFor(fx.built, fx.devB);

    // Blocker 1: team_manager cannot remove a user's $25 daily cap by setting null via PUT or bulk-apply
    const putRemove = await fx.built.app.inject({
      method: 'PUT',
      url: `/api/v1/budgets/user/${fx.devA.userId}`,
      headers: { cookie: mgrCookie },
      payload: { monthlyUsdLimit: 0, monthlyUncapped: true, dailyUsdLimit: null },
    });
    expect(putRemove.statusCode, putRemove.body).toBe(403);
    expect(putRemove.json().code).toBe('APPROVAL_LIMIT_EXCEEDED');

    const bulkRemove = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/budgets/bulk-apply',
      headers: { cookie: mgrCookie },
      payload: { userIds: [fx.devA.userId], monthlyUsdLimit: 0, monthlyUncapped: true, dailyCapMode: 'remove', dailyUsdLimit: null },
    });
    expect(bulkRemove.statusCode, bulkRemove.body).toBe(403);
    expect(bulkRemove.json().code).toBe('APPROVAL_LIMIT_EXCEEDED');

    // Blocker 2: emergency top-up with expiresAt +365d cannot bypass $50 ceiling via 31-day clamp
    const farExpiry = new Date(Date.now() + 365 * 86_400_000).toISOString();
    const emergFar = await fx.built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: mgrCookie },
      payload: {
        scopeType: 'user',
        scopeId: fx.devA.userId,
        amountUsd: 1.5,
        targetPeriod: 'daily',
        expiresAt: farExpiry,
        reason: 'Trying 365d clamp bypass',
      },
    });
    expect(emergFar.statusCode, emergFar.body).toBe(403);
    expect(emergFar.json().code).toBe('APPROVAL_LIMIT_EXCEEDED');

    // Blocker 5 & 6: concurrent team submissions produce exactly 1 pending row and redact requester PII on join
    const [r1, r2] = await Promise.all([
      fx.built.app.inject({
        method: 'POST',
        url: '/api/v1/topups',
        headers: { cookie: devACookie },
        payload: {
          scopeType: 'team',
          scopeId: fx.teamA.teamId,
          requestedUsd: 100,
          justification: 'Private devA reason',
        },
      }),
      fx.built.app.inject({
        method: 'POST',
        url: '/api/v1/topups',
        headers: { cookie: devBCookie },
        payload: {
          scopeType: 'team',
          scopeId: fx.teamA.teamId,
          requestedUsd: 100,
          justification: 'Private devB reason',
        },
      }),
    ]);
    const codes = [r1.statusCode, r2.statusCode].sort();
    expect(codes).toEqual([200, 201]);
    const joinedResp = (r1.statusCode === 200 ? r1 : r2).json() as Record<string, unknown>;
    expect(joinedResp.joined).toBe(true);
    expect(joinedResp.requesterCount).toBe(2);
    expect(joinedResp.requesterEmail).toBeUndefined();
    expect(joinedResp.requesterUserId).toBeUndefined();
    expect(joinedResp.requesterName).toBeUndefined();
    expect(joinedResp.justification).toBeUndefined();
    expect(joinedResp.supporterUserIds).toBeUndefined();
    const pendingList = await fx.repo.listTopUpRequests({ status: 'pending' });
    expect(pendingList.filter((p) => p.scopeId === fx.teamA.teamId)).toHaveLength(1);

    // Blocker 5 (broker /me/usage): decisionNote & approverEmail omitted for supporter, kept for requester
    const teamReqId = pendingList.find((p) => p.scopeId === fx.teamA.teamId)!.requestId;
    const creator = (r1.statusCode === 201 ? fx.devA : fx.devB);
    const supporter = (r1.statusCode === 201 ? fx.devB : fx.devA);
    const decideRes = await fx.built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${teamReqId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'rejected', decisionNote: 'Confidential budget note' },
    });
    expect(decideRes.statusCode, decideRes.body).toBe(200);
    const creatorDev = await enrollDevice(fx.built, creator);
    const supporterDev = await enrollDevice(fx.built, supporter);
    const fetchUsage = async (dev: { kp: ReturnType<typeof generateDeviceKeyPair>; accessToken: string }) => {
      const url = `${PORTAL_HOST}/api/v1/broker/me/usage`;
      const res = await fx.built.app.inject({
        method: 'GET',
        url: '/api/v1/broker/me/usage',
        headers: {
          authorization: `DPoP ${dev.accessToken}`,
          dpop: await createDpopProof({
            keyPair: dev.kp,
            method: 'GET',
            url,
            ath: computeAccessTokenHash(dev.accessToken),
          }),
        },
      });
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as BrokerPersonalUsageResponse;
    };
    const creatorUsage = await fetchUsage(creatorDev);
    const supporterUsage = await fetchUsage(supporterDev);
    expect(creatorUsage.latestTopUpRequest?.decisionNote).toBe('Confidential budget note');
    expect(supporterUsage.latestTopUpRequest?.decisionNote).toBeNull();
    expect(supporterUsage.latestTopUpRequest?.approverEmail).toBeNull();

    // Blocker 7: user without prior policy row keeps inherited $25 daily cap after apply + undo, and concurrent undo only succeeds once
    const noRowUser = await fx.repo.createUser({
      orgId: fx.org.orgId,
      buId: fx.teamA.buId,
      teamId: fx.teamA.teamId,
      email: 'norow@acme.example',
      displayName: 'No Row',
      role: 'developer',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'sub-norow',
    });
    expect(await fx.repo.getBudgetPolicy('user', noRowUser.userId)).toBeNull();
    const applyRes = await fx.built.app.inject({
      method: 'PUT',
      url: '/api/v1/budgets/developer-defaults',
      headers: { cookie: adminCookie },
      payload: { dailyUsdLimit: 15, monthlyUsdLimit: 0, monthlyUncapped: true, dryRun: false },
    });
    expect(applyRes.statusCode, applyRes.body).toBe(200);
    const undoToken = applyRes.json().undoToken as string;
    expect(undoToken).toBeTruthy();
    expect((await fx.repo.getBudgetPolicy('user', noRowUser.userId))?.dailyUsdLimit).toBe(15);

    const [uA, uB] = await Promise.all([
      fx.built.app.inject({
        method: 'POST',
        url: '/api/v1/budgets/developer-defaults/undo',
        headers: { cookie: adminCookie },
        payload: { undoToken },
      }),
      fx.built.app.inject({
        method: 'POST',
        url: '/api/v1/budgets/developer-defaults/undo',
        headers: { cookie: adminCookie },
        payload: { undoToken },
      }),
    ]);
    const undoCodes = [uA.statusCode, uB.statusCode].sort();
    expect(undoCodes[0]).toBe(200);
    expect([404, 409]).toContain(undoCodes[1]);
    expect((await fx.repo.getBudgetPolicy('user', noRowUser.userId))?.dailyUsdLimit).toBe(25);
  });
});
