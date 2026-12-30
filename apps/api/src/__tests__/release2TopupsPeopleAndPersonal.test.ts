import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import type { Redis } from 'ioredis';
import {
  LiveCapStatusResponseSchema,
  type PaginatedUsersResponse,
  type TopUpRequest,
  type User,
} from '@agy/shared';
import { buildApp, type BuiltApp } from '../server.js';
import { BigQueryTelemetryService } from '../services/bigqueryTelemetry.js';
import {
  aggregatePersonalUsageBuckets,
  buildBrokerPersonalUsage,
  computeCacheHitRatePct,
} from '../services/personalUsageService.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';
import { SEED_ORG_ID } from '../db/seed.js';
import type { UsageAnalyticsBucketRow } from '../db/repository.js';

const TEST_SESSION_SECRET = 'release2-topups-people-personal-test-secret-0123456789';
const TEST_PORTAL_HOST = 'https://portal.example.test';

function createMockRedis() {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();

  const redis = {
    status: 'ready',
    on: () => redis,
    connect: async () => undefined,
    quit: async () => 'OK',
    disconnect: () => undefined,
    ping: async () => 'PONG',
    get: async (k: string) => kv.get(k) ?? null,
    mget: async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null),
    set: async (k: string, v: string, ...args: unknown[]) => {
      const hasNx = args.some((a) => String(a).toUpperCase() === 'NX');
      if (hasNx && kv.has(k)) return null;
      kv.set(k, v);
      return 'OK';
    },
    del: async (...keys: string[]) => {
      let n = 0;
      for (const k of keys) {
        if (kv.delete(k)) n += 1;
        hashes.delete(k);
      }
      return n;
    },
    incr: async (k: string) => {
      const next = (Number.parseInt(kv.get(k) ?? '0', 10) || 0) + 1;
      kv.set(k, String(next));
      return next;
    },
    expire: async () => 1,
    hset: async (k: string, fields: Record<string, string>) => {
      hashes.set(k, { ...(hashes.get(k) ?? {}), ...fields });
      return Object.keys(fields).length;
    },
    hgetall: async (k: string) => ({ ...(hashes.get(k) ?? {}) }),
    pipeline: () => {
      const ops: Array<() => void> = [];
      const pipe = {
        hset: (k: string, fields: Record<string, string>) => {
          ops.push(() => hashes.set(k, { ...(hashes.get(k) ?? {}), ...fields }));
          return pipe;
        },
        set: (k: string, v: string) => {
          ops.push(() => kv.set(k, v));
          return pipe;
        },
        del: (k: string) => {
          ops.push(() => {
            kv.delete(k);
            hashes.delete(k);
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

  return { redis, kv, hashes };
}

function makeBqJsonResponse(rows: Array<Record<string, string | null>>) {
  const names = Object.keys(rows[0] ?? {});
  return Response.json({
    jobComplete: true,
    schema: { fields: names.map((name) => ({ name, type: 'STRING' })) },
    rows: rows.map((r) => ({ f: names.map((n) => ({ v: r[n] })) })),
  });
}

function createFakeBqService(
  handler: (query: string) => Array<Record<string, string | null>>,
  options?: { initialNowMs?: number },
) {
  const nowMs = options?.initialNowMs ?? Date.UTC(2026, 11, 15, 12, 0, 0);
  const calls: string[] = [];
  const bq = new BigQueryTelemetryService(
    {
      bqFinopsTable: 'demo-proj.ag_finops.inference_usage_events',
      bqToolUsageTable: 'demo-proj.ag_finops.tool_usage_events',
      bqSocAuditTable: '',
      bqBillingExportTable: '',
    },
    {
      now: () => nowMs,
      tokenFetcher: async () => 'test-token',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string };
        const q = body.query ?? '';
        calls.push(q);
        return makeBqJsonResponse(handler(q));
      },
    },
  );
  return { bq, calls };
}

const activeApps: BuiltApp[] = [];

async function startApp(options?: {
  bqTelemetry?: BigQueryTelemetryService;
  redisClient?: Redis;
}): Promise<{ built: BuiltApp; kv: Map<string, string> }> {
  const { redis, kv } = createMockRedis();
  const built = await buildApp(
    {
      nodeEnv: 'test',
      logLevel: 'silent',
      sqlitePath: ':memory:',
      databaseUrl: '',
      redisUrl: '',
      litellmInternalUrl: '',
      authMode: 'local_pilot',
      seedMode: 'bootstrap',
      bootstrapAdminEmail: 'admin@acme.example',
      controlPlaneHost: TEST_PORTAL_HOST,
      sessionSecret: TEST_SESSION_SECRET,
    },
    {
      redisClient: options?.redisClient ?? redis,
      ...(options?.bqTelemetry ? { bqTelemetry: options.bqTelemetry } : {}),
    },
  );
  activeApps.push(built);
  return { built, kv };
}

async function cookieFor(built: BuiltApp, user: User): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret, {
    authMethod: 'password',
  });
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

async function enrollDevice(built: BuiltApp, user: User, deviceName: string) {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  const pubJwk = await exportJWK(publicKey);
  const jwkThumbprint = crypto
    .createHash('sha256')
    .update(JSON.stringify({ crv: pubJwk.crv, kty: pubJwk.kty, x: pubJwk.x, y: pubJwk.y }))
    .digest('base64url');
  const device = await built.services.repo.createEnrolledDevice({
    userId: user.userId,
    deviceName,
    os: 'linux',
    arch: 'x64',
    clientVersion: '1.2.0',
    publicJwkJson: JSON.stringify(pubJwk),
    jwkThumbprint,
    refreshTokenHash: built.services.brokerCrypto.hashOpaqueToken(
      `rt_${crypto.randomBytes(12).toString('hex')}`,
    ),
    refreshFamilyId: crypto.randomUUID(),
    refreshExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  });
  const accessToken = await built.services.brokerCrypto.signBrokerAccessToken({
    user,
    deviceId: device.deviceId,
    jwkThumbprint,
    ttlSeconds: 900,
    cohortExpiresAt: null,
  });
  return { device, accessToken, privateKey, pubJwk };
}

async function createDpop(params: {
  privateKey: Parameters<SignJWT['sign']>[0];
  pubJwk: JWK;
  method: string;
  url: string;
  accessToken: string;
}): Promise<string> {
  const ath = crypto.createHash('sha256').update(params.accessToken, 'utf8').digest('base64url');
  return new SignJWT({
    htm: params.method.toUpperCase(),
    htu: params.url,
    jti: crypto.randomUUID(),
    ath,
  })
    .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: params.pubJwk })
    .setIssuedAt()
    .sign(params.privateKey);
}

async function seedBase(built: BuiltApp) {
  const org = (await built.services.repo.listOrganizations())[0]!;
  const bu = (await built.services.repo.listBusinessUnits())[0]!;
  const team = (await built.services.repo.listTeams())[0]!;
  const admin = (await built.services.repo.listUsers({ status: 'active' })).find(
    (u) => u.email === 'admin@acme.example',
  )!;
  return { org, bu, team, admin };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (activeApps.length > 0) {
    const built = activeApps.pop()!;
    await built.app.close();
  }
});

describe('Release 2 Item #32 (db0): single-query auto-approve check', () => {
  it('uses hasAutoApprovedTopUpInPeriod without listing all top-ups on POST /api/v1/topups and /api/v1/broker/me/topups', async () => {
    const { built } = await startApp();
    const { org, bu, team, admin } = await seedBase(built);

    const devA = await built.services.repo.createUser({
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      email: 'deva@acme.example',
      displayName: 'Dev Alpha',
      role: 'developer',
    });
    const devB = await built.services.repo.createUser({
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      email: 'devb@acme.example',
      displayName: 'Dev Beta',
      role: 'developer',
    });
    await built.services.repo.upsertBudgetPolicy('user', devA.userId, {
      monthlyUsdLimit: 100,
      dailyUsdLimit: 20,
    });
    await built.services.repo.upsertBudgetPolicy('user', devB.userId, {
      monthlyUsdLimit: 100,
      dailyUsdLimit: 20,
    });
    await built.services.repo.upsertOpsSettings({ topupAutoApproveMaxUsd: 25 });

    const devACookie = await cookieFor(built, devA);
    const adminCookie = await cookieFor(built, admin);
    const listSpy = vi.spyOn(built.services.repo, 'listTopUpRequests');
    const hasAutoSpy = vi.spyOn(built.services.repo, 'hasAutoApprovedTopUpInPeriod');

    // Concurrent requests for devA: only one auto-approves, zero full-table listTopUpRequests calls
    const [r1, r2] = await Promise.all([
      built.app.inject({
        method: 'POST',
        url: '/api/v1/topups',
        headers: { cookie: devACookie },
        payload: {
          scopeType: 'user',
          scopeId: devA.userId,
          requestedUsd: 10,
          durationDays: 3,
          justification: 'Burst 1',
        },
      }),
      built.app.inject({
        method: 'POST',
        url: '/api/v1/topups',
        headers: { cookie: adminCookie },
        payload: {
          requesterUserId: admin.userId,
          scopeType: 'user',
          scopeId: devA.userId,
          requestedUsd: 10,
          durationDays: 3,
          justification: 'Burst 2',
        },
      }),
    ]);

    expect(r1.statusCode).toBe(201);
    expect(r2.statusCode).toBe(201);
    expect([r1.json().status, r2.json().status].sort()).toEqual(['approved', 'pending']);
    expect(listSpy).not.toHaveBeenCalled();
    expect(hasAutoSpy).toHaveBeenCalledTimes(2);
    expect(hasAutoSpy).toHaveBeenCalledWith(
      expect.objectContaining({ userId: devA.userId, scopeType: 'user' }),
    );

    // Broker DPoP endpoint for devB: first auto-approves, second stays pending, still zero listTopUpRequests calls
    const enrolled = await enrollDevice(built, devB, 'devb-laptop');
    const brokerUrl = `${TEST_PORTAL_HOST}/api/v1/broker/me/topups`;
    const sendBrokerTopUp = async (justification: string) =>
      built.app.inject({
        method: 'POST',
        url: '/api/v1/broker/me/topups',
        headers: {
          authorization: `Bearer ${enrolled.accessToken}`,
          dpop: await createDpop({
            privateKey: enrolled.privateKey,
            pubJwk: enrolled.pubJwk,
            method: 'POST',
            url: brokerUrl,
            accessToken: enrolled.accessToken,
          }),
        },
        payload: {
          scopeType: 'user',
          requestedUsd: 12,
          durationDays: 2,
          justification,
        },
      });

    const b1 = await sendBrokerTopUp('IDE burst 1');
    const b2 = await sendBrokerTopUp('IDE burst 2');
    expect(b1.statusCode, b1.body).toBe(201);
    expect(b1.json().status).toBe('approved');
    expect(b1.json().autoApproved).toBe(true);
    expect(b2.statusCode, b2.body).toBe(201);
    expect(b2.json().status).toBe('pending');
    expect(listSpy).not.toHaveBeenCalled();
    expect(hasAutoSpy).toHaveBeenCalledTimes(4);
    expect(hasAutoSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ userId: devB.userId, scopeType: 'user' }),
    );
  });
});

describe('Release 2 Item #31 (db1): GET /api/v1/topups SQL pagination and joined lookups', () => {
  it('passes limit/offset and countTopUpRequests to repo without per-row lookups, clamps pages, and keeps scoped/search filtering accurate', async () => {
    const { built } = await startApp();
    const { org, bu, team, admin } = await seedBase(built);

    const otherBu = await built.services.repo.createBusinessUnit({
      buId: 'bu-other',
      orgId: org.orgId || SEED_ORG_ID,
      name: 'Platform Other',
    });
    const otherTeam = await built.services.repo.createTeam({
      teamId: 'team-other',
      orgId: org.orgId || SEED_ORG_ID,
      buId: otherBu.buId,
      name: 'Other Team',
      managerEmail: 'mgr-other@acme.example',
    });
    const mgr = await built.services.repo.createUser({
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      email: 'mgr@acme.example',
      displayName: 'Team Manager',
      role: 'team_manager',
    });
    const dev = await built.services.repo.createUser({
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      email: 'dev@acme.example',
      displayName: 'Dana Dev',
      role: 'developer',
    });
    const otherDev = await built.services.repo.createUser({
      orgId: org.orgId,
      buId: otherBu.buId,
      teamId: otherTeam.teamId,
      email: 'other@acme.example',
      displayName: 'Sam Other',
      role: 'developer',
    });

    for (let i = 0; i < 7; i += 1) {
      await built.services.repo.createTopUpRequest({
        requesterUserId: i < 5 ? dev.userId : otherDev.userId,
        scopeType: 'user',
        scopeId: i < 5 ? dev.userId : otherDev.userId,
        requestedUsd: 10 + i,
        durationDays: 1,
        justification: i === 2 ? 'special-needle-request' : `Historical request ${i}`,
        status: 'rejected',
        approverEmail: admin.email,
        decidedAt: new Date(Date.UTC(2026, 11, 1 + i, 12, 0, 0)).toISOString(),
        createdAt: new Date(Date.UTC(2026, 11, 1 + i, 11, 0, 0)).toISOString(),
      });
    }

    const adminCookie = await cookieFor(built, admin);
    const devCookie = await cookieFor(built, dev);
    const mgrCookie = await cookieFor(built, mgr);

    const listSpy = vi.spyOn(built.services.repo, 'listTopUpRequests');
    const countSpy = vi.spyOn(built.services.repo, 'countTopUpRequests');
    const getUserSpy = vi.spyOn(built.services.repo, 'getUser');
    const getTeamSpy = vi.spyOn(built.services.repo, 'getTeam');
    const getBuSpy = vi.spyOn(built.services.repo, 'getBusinessUnit');

    // Page 2 of 3-item pages for org_admin
    const res = await built.app.inject({
      method: 'GET',
      url: '/api/v1/topups?page=2&pageSize=3',
      headers: { cookie: adminCookie },
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as {
      topups: TopUpRequest[];
      total: number;
      page: number;
      pageSize: number;
      totalPages: number;
    };
    expect(body.total).toBe(7);
    expect(body.page).toBe(2);
    expect(body.pageSize).toBe(3);
    expect(body.totalPages).toBe(3);
    expect(body.topups).toHaveLength(3);
    expect(body.topups[0]?.approverName).toBe(admin.displayName);
    expect(body.topups[0]?.requesterName).toBeTruthy();
    expect(body.topups[0]?.scopeName).toContain('(');
    expect(countSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledWith(expect.objectContaining({ limit: 3, offset: 3 }));
    // Only auth middleware may call getUser once (not per row)
    expect(getUserSpy.mock.calls.length).toBeLessThanOrEqual(1);
    expect(getTeamSpy).not.toHaveBeenCalled();
    expect(getBuSpy).not.toHaveBeenCalled();

    // Out-of-range page clamps to final page (page 3, 1 row)
    listSpy.mockClear();
    const clampedRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/topups?page=9&pageSize=3',
      headers: { cookie: adminCookie },
    });
    expect(clampedRes.statusCode).toBe(200);
    const clamped = clampedRes.json() as typeof body;
    expect(clamped.page).toBe(3);
    expect(clamped.totalPages).toBe(3);
    expect(clamped.topups).toHaveLength(1);
    expect(listSpy).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 3, offset: 6 }));

    // Developer sees only own requests via SQL pagination
    listSpy.mockClear();
    countSpy.mockClear();
    const devRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/topups?page=1&pageSize=2',
      headers: { cookie: devCookie },
    });
    expect(devRes.statusCode).toBe(200);
    const devBody = devRes.json() as typeof body;
    expect(devBody.total).toBe(5);
    expect(devBody.topups).toHaveLength(2);
    expect(devBody.topups.every((t) => t.requesterUserId === dev.userId)).toBe(true);
    expect(countSpy).toHaveBeenCalledWith(expect.objectContaining({ requesterUserId: dev.userId }));
    expect(listSpy).toHaveBeenCalledWith(
      expect.objectContaining({ requesterUserId: dev.userId, limit: 2, offset: 0 }),
    );

    // Search filter and team_manager scope still filter accurately
    const searchRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/topups?search=special-needle-request&page=1&pageSize=10',
      headers: { cookie: adminCookie },
    });
    expect(searchRes.statusCode).toBe(200);
    expect((searchRes.json() as typeof body).total).toBe(1);

    const mgrRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/topups?page=1&pageSize=10',
      headers: { cookie: mgrCookie },
    });
    expect(mgrRes.statusCode).toBe(200);
    const mgrBody = mgrRes.json() as typeof body;
    expect(mgrBody.total).toBe(5);
    expect(mgrBody.topups.every((t) => t.scopeId === dev.userId)).toBe(true);
  });
});

describe('Release 2 Item #38 (ws3): GET /api/v1/users activeDeviceCount and hasActiveWorkstation', () => {
  it('fetches device counts only for the current page and returns accurate flags for finops_viewer too', async () => {
    const { built } = await startApp();
    const { org, bu, team } = await seedBase(built);

    const finops = await built.services.repo.createUser({
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      email: 'a-finops@acme.example',
      displayName: 'A FinOps Viewer',
      role: 'finops_viewer',
    });
    const deviceOnly = await built.services.repo.createUser({
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      email: 'b-device@acme.example',
      displayName: 'B Device Only',
      role: 'developer',
    });
    const keyOnly = await built.services.repo.createUser({
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      email: 'c-key@acme.example',
      displayName: 'C Key Only',
      role: 'developer',
    });
    const neither = await built.services.repo.createUser({
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      email: 'd-neither@acme.example',
      displayName: 'D Neither',
      role: 'developer',
    });
    const offPage = await built.services.repo.createUser({
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      email: 'z-offpage@acme.example',
      displayName: 'Z Off Page',
      role: 'developer',
    });

    await enrollDevice(built, deviceOnly, 'laptop-1');
    await enrollDevice(built, deviceOnly, 'laptop-2');
    const revoked = await enrollDevice(built, neither, 'old-laptop');
    await built.services.repo.revokeEnrolledDevice(revoked.device.deviceId, 'admin@acme.example', 'replaced');
    await enrollDevice(built, offPage, 'offpage-laptop');
    await built.services.repo.createIssuedKey({
      userId: keyOnly.userId,
      keyPrefix: 'sk-test',
      litellmKeyHash: `hash-${crypto.randomUUID()}`,
      keyAlias: 'key-only',
      authPhase: 'phase1_portal',
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });

    const finopsCookie = await cookieFor(built, finops);
    const deviceCountSpy = vi.spyOn(built.services.repo, 'countActiveDevicesByUser');

    const res = await built.app.inject({
      method: 'GET',
      url: '/api/v1/users?page=1&pageSize=5&sortBy=name_asc',
      headers: { cookie: finopsCookie },
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as PaginatedUsersResponse;
    expect(body.items).toHaveLength(5);
    expect(deviceCountSpy).toHaveBeenCalledTimes(1);
    const queriedIds = deviceCountSpy.mock.calls[0]?.[0] ?? [];
    expect(queriedIds).toHaveLength(5);
    expect(queriedIds).not.toContain(offPage.userId);

    const byEmail = new Map(body.items.map((u) => [u.email, u]));
    expect(byEmail.get('b-device@acme.example')).toMatchObject({
      activeDeviceCount: 2,
      activeKeyCount: 0,
      hasActiveWorkstation: true,
    });
    expect(byEmail.get('c-key@acme.example')).toMatchObject({
      activeDeviceCount: 0,
      activeKeyCount: 1,
      hasActiveWorkstation: true,
    });
    expect(byEmail.get('d-neither@acme.example')).toMatchObject({
      activeDeviceCount: 0,
      activeKeyCount: 0,
      hasActiveWorkstation: false,
    });

    // Empty page does not query countActiveDevicesByUser
    deviceCountSpy.mockClear();
    const emptyRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/users?q=definitely-no-match-xyz',
      headers: { cookie: finopsCookie },
    });
    expect(emptyRes.statusCode).toBe(200);
    expect((emptyRes.json() as PaginatedUsersResponse).items).toEqual([]);
    expect(deviceCountSpy).not.toHaveBeenCalled();
  });
});

describe('Release 2 Item #43 (wm3): GET /api/v1/budgets/cap-status separates personal limits from shared pools', () => {
  it('counts near-cap people by their own limits, reports constrained shared pools once, and annotates limitingScope details', async () => {
    const fixedNow = new Date('2026-12-15T12:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);

    const { built, kv } = await startApp();
    const { org, bu, team: nearTeam, admin } = await seedBase(built);

    const blockedTeam = await built.services.repo.createTeam({
      teamId: 'team-blocked',
      orgId: org.orgId,
      buId: bu.buId,
      name: 'Blocked Pool Team',
      managerEmail: 'admin@acme.example',
    });
    const healthyTeam = await built.services.repo.createTeam({
      teamId: 'team-healthy',
      orgId: org.orgId,
      buId: bu.buId,
      name: 'Healthy Team',
      managerEmail: 'admin@acme.example',
    });

    // Keep org and BU uncapped so only team and user caps bind
    await built.services.repo.upsertBudgetPolicy('org', org.orgId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
    });
    await built.services.repo.upsertBudgetPolicy('bu', bu.buId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
    });
    await built.services.repo.upsertBudgetPolicy('team', nearTeam.teamId, {
      monthlyUsdLimit: 1000,
      monthlyUncapped: false,
      alertPct1: 70,
      downgradePct: 90,
      hardStopPct: 100,
    });
    await built.services.repo.upsertBudgetPolicy('team', blockedTeam.teamId, {
      monthlyUsdLimit: 500,
      monthlyUncapped: false,
      alertPct1: 70,
      downgradePct: 90,
      hardStopPct: 100,
    });
    await built.services.repo.upsertBudgetPolicy('team', healthyTeam.teamId, {
      monthlyUsdLimit: 5000,
      monthlyUncapped: false,
      alertPct1: 70,
      downgradePct: 90,
      hardStopPct: 100,
    });

    // 4 healthy members in nearTeam (plus bootstrap admin -> 5 healthy members + 1 near-cap member = 6 total in nearTeam)
    const healthyNearTeamUsers: User[] = [];
    for (let i = 0; i < 4; i += 1) {
      const u = await built.services.repo.createUser({
        orgId: org.orgId,
        buId: bu.buId,
        teamId: nearTeam.teamId,
        email: `healthy-nt-${i}@acme.example`,
        displayName: `Healthy NT ${i}`,
        role: 'developer',
      });
      await built.services.repo.upsertBudgetPolicy('user', u.userId, {
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
        dailyUsdLimit: null,
      });
      healthyNearTeamUsers.push(u);
    }
    await built.services.repo.upsertBudgetPolicy('user', admin.userId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
      dailyUsdLimit: 50,
    });
    const ownNearUser = await built.services.repo.createUser({
      orgId: org.orgId,
      buId: bu.buId,
      teamId: nearTeam.teamId,
      email: 'own-near@acme.example',
      displayName: 'Own Near User',
      role: 'developer',
    });
    await built.services.repo.upsertBudgetPolicy('user', ownNearUser.userId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
      dailyUsdLimit: 25,
      alertPct1: 70,
      downgradePct: 90,
      hardStopPct: 100,
    });

    // 2 personally healthy members inside blockedTeam
    const poolBlockedUsers: User[] = [];
    for (let i = 0; i < 2; i += 1) {
      const u = await built.services.repo.createUser({
        orgId: org.orgId,
        buId: bu.buId,
        teamId: blockedTeam.teamId,
        email: `pool-blocked-${i}@acme.example`,
        displayName: `Pool Blocked ${i}`,
        role: 'developer',
      });
      await built.services.repo.upsertBudgetPolicy('user', u.userId, {
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
        dailyUsdLimit: 100,
      });
      poolBlockedUsers.push(u);
    }

    // 1 personally blocked member inside healthyTeam
    const ownBlockedUser = await built.services.repo.createUser({
      orgId: org.orgId,
      buId: bu.buId,
      teamId: healthyTeam.teamId,
      email: 'own-blocked@acme.example',
      displayName: 'Own Blocked User',
      role: 'developer',
    });
    await built.services.repo.upsertBudgetPolicy('user', ownBlockedUser.userId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
      dailyUsdLimit: 20,
      alertPct1: 70,
      downgradePct: 90,
      hardStopPct: 100,
    });

    // Seed Redis live counters:
    // nearTeam: $750 / $1000 = 75% (alert)
    kv.set(`agy:spend:team_monthly:${nearTeam.teamId}:2026-12`, String(750 * 1_000_000));
    // blockedTeam: $525 / $500 = 105% (blocked)
    kv.set(`agy:spend:team_monthly:${blockedTeam.teamId}:2026-12`, String(525 * 1_000_000));
    // ownNearUser: $20 / $25 = 80% daily (alert)
    kv.set(`agy:spend:user_daily:${ownNearUser.userId}:2026-12-15`, String(20 * 1_000_000));
    // poolBlockedUsers[0]: $10 / $100 = 10% daily (personally healthy)
    kv.set(`agy:spend:user_daily:${poolBlockedUsers[0]!.userId}:2026-12-15`, String(10 * 1_000_000));
    // ownBlockedUser: $21 / $20 = 105% daily (blocked)
    kv.set(`agy:spend:user_daily:${ownBlockedUser.userId}:2026-12-15`, String(21 * 1_000_000));

    const adminCookie = await cookieFor(built, admin);
    const res = await built.app.inject({
      method: 'GET',
      url: '/api/v1/budgets/cap-status',
      headers: { cookie: adminCookie },
    });
    expect(res.statusCode, res.body).toBe(200);
    const raw = res.json();
    // Backwards-compatible with existing Zod contract
    expect(() => LiveCapStatusResponseSchema.parse(raw)).not.toThrow();

    expect(raw.counts).toMatchObject({
      blockedUsers: 3,
      downgradedUsers: 0,
      nearCapUsers: 1,
      personalNearCapCount: 1,
      personalDowngradedCount: 0,
      personalAtCapCount: 1,
      sharedPoolsNearCapCount: 1,
      sharedPoolsDowngradedCount: 0,
      sharedPoolsAtCapCount: 1,
      constrainedPools: 2,
      totalActiveUsers: 9,
    });

    expect(raw.sharedPools).toHaveLength(2);
    const nearPool = raw.sharedPools.find((p: { scopeId: string }) => p.scopeId === nearTeam.teamId);
    const blkPool = raw.sharedPools.find(
      (p: { scopeId: string }) => p.scopeId === blockedTeam.teamId,
    );
    expect(nearPool).toMatchObject({
      scopeType: 'team',
      status: 'alert',
      affectedUserCount: 6,
      memberCount: 6,
    });
    expect(blkPool).toMatchObject({
      scopeType: 'team',
      status: 'blocked',
      affectedUserCount: 2,
      memberCount: 2,
    });

    // Healthy members of nearTeam are NOT included by default; only 3 blocked + 1 own-near = 4 users
    const returnedIds = raw.users.map((u: { userId: string }) => u.userId);
    expect(returnedIds).toHaveLength(4);
    expect(returnedIds).toContain(ownNearUser.userId);
    expect(returnedIds).toContain(ownBlockedUser.userId);
    expect(returnedIds).not.toContain(healthyNearTeamUsers[0]!.userId);

    const ownNearRow = raw.users.find((u: { userId: string }) => u.userId === ownNearUser.userId);
    expect(ownNearRow).toMatchObject({
      effectiveStatus: 'alert',
      personalStatus: 'alert',
      limitingScope: 'user_daily',
      limitingScopeName: 'Daily allowance',
      limitingScopePct: 80,
      personalUtilizationPct: 80,
    });

    const poolBlockedRow = raw.users.find(
      (u: { userId: string }) => u.userId === poolBlockedUsers[0]!.userId,
    );
    expect(poolBlockedRow).toMatchObject({
      effectiveStatus: 'blocked',
      personalStatus: 'healthy',
      limitingScope: 'team_monthly',
      limitingScopeName: 'Blocked Pool Team',
      limitingScopePct: 105,
      personalUtilizationPct: 10,
    });

    // includeHealthy=true still exposes pool limiting scope and null personalUtilizationPct when uncapped
    const allRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/budgets/cap-status?includeHealthy=true',
      headers: { cookie: adminCookie },
    });
    expect(allRes.statusCode).toBe(200);
    const allRaw = allRes.json();
    // sharedPools remains restricted to constrained pools even when includeHealthy=true
    expect(allRaw.sharedPools).toHaveLength(2);
    expect(allRaw.pools.length).toBeGreaterThanOrEqual(3);
    const healthyNtRow = allRaw.users.find(
      (u: { userId: string }) => u.userId === healthyNearTeamUsers[0]!.userId,
    );
    expect(healthyNtRow).toMatchObject({
      effectiveStatus: 'alert',
      personalStatus: 'healthy',
      limitingScope: 'team_monthly',
      limitingScopeName: nearTeam.name,
      limitingScopePct: 75,
      personalUtilizationPct: null,
    });
  });
});

describe('Release 2 Item #47 (wa3): personal usage real month total and consistent cache hit rate', () => {
  it('sums personalReqsMtd across all models (not just top 3), matches windows.month.requestCount, and uses token-weighted cache hit rate', () => {
    const mkBucket = (
      usageDate: string,
      model: string,
      requestCount: number,
      inputTokens: number,
      cachedInputTokens: number,
      estimatedUsd: number,
    ): UsageAnalyticsBucketRow => ({
      usageDate,
      orgId: 'org-1',
      buId: 'bu-1',
      teamId: 'team-1',
      userId: 'user-1',
      userEmail: 'dev@acme.example',
      clientSurface: 'antigravity',
      requestedModel: model,
      servedModel: model,
      budgetAction: 'ALLOW',
      requestCount,
      inputTokens,
      cachedInputTokens,
      outputTokens: 100,
      thinkingTokens: 0,
      estimatedUsd,
      totalLatencyMs: 1000,
    });

    // 7 distinct models in MTD: top 3 by spend have 2 + 2 + 1 = 5 requests; all 7 sum to 11 requests.
    // Day 10 has 1 huge request (100k input, 90k cached -> 90% on that day);
    // remaining 10 requests have 1k input each, 0 cached (0%).
    // Token-weighted rate = 90k / 110k = 81.8% (NOT request-weighted ~8.2%).
    const buckets: UsageAnalyticsBucketRow[] = [
      mkBucket('2026-12-10', 'model-1', 1, 100_000, 90_000, 5.0),
      mkBucket('2026-12-11', 'model-1', 1, 1_000, 0, 1.0),
      mkBucket('2026-12-11', 'model-2', 2, 2_000, 0, 4.0),
      mkBucket('2026-12-12', 'model-3', 1, 1_000, 0, 3.0),
      mkBucket('2026-12-12', 'model-4', 2, 2_000, 0, 0.5),
      mkBucket('2026-12-13', 'model-5', 2, 2_000, 0, 0.4),
      mkBucket('2026-12-14', 'model-6', 1, 1_000, 0, 0.3),
      mkBucket('2026-12-15', 'model-7', 1, 1_000, 0, 0.2),
      // Prior month (must be excluded from MTD)
      mkBucket('2026-11-30', 'model-1', 99, 50_000, 0, 20.0),
      // Synthetic probe (must be excluded everywhere)
      mkBucket('2026-12-15', '__agy_probe_health', 50, 10_000, 0, 1.0),
    ];

    const agg = aggregatePersonalUsageBuckets({
      buckets,
      catalogById: new Map(),
      todayKey: '2026-12-15',
      monthStartDate: '2026-12-01',
      burnDayKeys: Array.from({ length: 14 }, (_, i) => `2026-12-${String(i + 2).padStart(2, '0')}`),
    });

    expect(agg.personalReqsMtd).toBe(11);
    expect(agg.windows.month.requestCount).toBe(11);
    expect(agg.coachingTopModels).toHaveLength(3);
    expect(agg.coachingTopModels.reduce((s, m) => s + m.requests, 0)).toBe(5);
    expect(agg.coachingTopModels[0]?.requestSharePct).toBeCloseTo(18.2, 1);

    const expectedCachePct = computeCacheHitRatePct(90_000, 110_000);
    expect(expectedCachePct).toBe(81.8);
    expect(agg.windows.month.cacheHitRatePct).toBe(expectedCachePct);
    expect(agg.personalCacheHitRatePct).toBe(expectedCachePct);
    expect(computeCacheHitRatePct(agg.personalCachedTok, agg.personalInputTok)).toBe(
      expectedCachePct,
    );
  });

  it('returns personalReqsMtd on buildBrokerPersonalUsage and keeps 0 BigQuery calls when includeDetails is false', async () => {
    const fixedNow = new Date('2026-12-15T12:00:00.000Z');
    let devRef: User | null = null;
    const { bq, calls } = createFakeBqService((query) => {
      if (query.includes('GROUP BY 1, 2, 3, 4, 5, 6, 7')) {
        return ['m1', 'm2', 'm3', 'm4', 'm5'].map((m, idx) => ({
          usage_date: '2026-12-15',
          org_id: devRef?.orgId ?? '',
          bu_id: devRef?.buId ?? '',
          team_id: devRef?.teamId ?? '',
          user_id: devRef?.userId ?? '',
          requested_model: m,
          served_model: m,
          req_count: String(idx + 1), // 1+2+3+4+5 = 15 (top 3 would be 12)
          input_tokens: '10000',
          cached_input_tokens: idx === 0 ? '5000' : '0',
          output_tokens: '500',
          thinking_tokens: '0',
          estimated_usd: String((idx + 1) * 0.5),
          total_latency_ms: '1000',
        }));
      }
      return [];
    });

    const { built, kv } = await startApp({ bqTelemetry: bq });
    const { org, bu, team } = await seedBase(built);
    const dev = await built.services.repo.createUser({
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      email: 'usage-dev@acme.example',
      displayName: 'Usage Dev',
      role: 'developer',
    });
    devRef = dev;
    kv.set(`agy:spend:user_monthly:${dev.userId}:2026-12`, String(4 * 1_000_000));

    // includeDetails: false -> zero BigQuery queries
    const fast = await buildBrokerPersonalUsage(built.services, dev, null, {
      includeDetails: false,
      now: fixedNow,
    });
    expect(calls).toHaveLength(0);
    expect(fast.detailsLoaded).toBe(false);
    expect(fast.personalReqsMtd).toBe(0);
    expect(fast.windows.month.requestCount).toBe(0);
    expect(fast.windows.month.spendUsd).toBeCloseTo(4, 4);

    // includeDetails: true -> full 15-request total across all 5 models + consistent cache rate (5k / 50k = 10%)
    const full = await buildBrokerPersonalUsage(built.services, dev, null, {
      includeDetails: true,
      now: fixedNow,
    });
    expect(calls.length).toBeGreaterThan(0);
    expect(full.detailsLoaded).toBe(true);
    expect(full.personalReqsMtd).toBe(15);
    expect(full.windows.month.requestCount).toBe(15);
    expect(full.windows.month.cacheHitRatePct).toBe(10);
  });
});
