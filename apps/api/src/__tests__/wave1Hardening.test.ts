import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';
import type { Redis } from 'ioredis';
import type {
  BrokerPersonalUsageResponse,
  ChargebackReportResponse,
  EcP256PublicJwk,
  FinOpsEfficiencyResponse,
  MdmBundleResponse,
  PortalMeResponse,
  ToolUsageAnalyticsResponse,
  User,
} from '@agy/shared';
import { SEED_BU_IDS, SEED_ORG_ID, SEED_TEAM_IDS, SEED_USER_IDS } from '../db/seed.js';
import { BigQueryTelemetryService } from '../services/bigqueryTelemetry.js';
import { computeAccessTokenHash, computeJwkThumbprint } from '../services/brokerCrypto.js';
import { SESSION_COOKIE_NAME, createSessionToken, hashPassword } from '../services/sessionAuth.js';
import { buildApp, type BuiltApp } from '../server.js';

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
    lrange: async () => [],
    smembers: async () => [],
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

interface TestDeviceKeyPair {
  privateKey: crypto.KeyObject;
  publicKey: crypto.KeyObject;
  publicJwk: EcP256PublicJwk;
  thumbprint: string;
}

function generateDeviceKeyPair(): TestDeviceKeyPair {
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
  return {
    privateKey,
    publicKey,
    publicJwk,
    thumbprint: computeJwkThumbprint(publicJwk),
  };
}

async function createDpopProof(params: {
  keyPair: TestDeviceKeyPair;
  method: string;
  url: string;
  jti?: string;
  iat?: number;
  ath?: string;
}): Promise<string> {
  const claims: Record<string, unknown> = {
    jti: params.jti ?? crypto.randomUUID(),
    htm: params.method.toUpperCase(),
    htu: params.url,
    iat: params.iat ?? Math.floor(Date.now() / 1000),
  };
  if (params.ath !== undefined) {
    claims.ath = params.ath;
  }
  return new SignJWT(claims)
    .setProtectedHeader({
      typ: 'dpop+jwt',
      alg: 'ES256',
      jwk: params.keyPair.publicJwk,
    })
    .sign(params.keyPair.privateKey);
}

function extractSessionCookie(setCookieHeader: string | string[] | undefined): string {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  expect(raw).toBeTruthy();
  const match = String(raw).match(new RegExp(`(${SESSION_COOKIE_NAME}=[^;]+)`));
  expect(match).toBeTruthy();
  return match![1];
}

async function buildCookieForUser(
  built: BuiltApp,
  user: Pick<User, 'userId' | 'email' | 'role' | 'sessionVersion'>,
): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

async function enrollDeviceDirectly(built: BuiltApp, user: User, deviceName = 'workstation-1') {
  const keyPair = generateDeviceKeyPair();
  const refreshExpiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const device = await built.services.repo.createEnrolledDevice({
    userId: user.userId,
    deviceName,
    os: 'macos',
    arch: 'arm64',
    clientVersion: '1.1.0',
    publicJwkJson: JSON.stringify(keyPair.publicJwk),
    jwkThumbprint: keyPair.thumbprint,
    refreshTokenHash: built.services.brokerCrypto.hashOpaqueToken(
      `rt_${crypto.randomBytes(24).toString('base64url')}`,
    ),
    refreshExpiresAt,
  });
  const accessToken = await built.services.brokerCrypto.signBrokerAccessToken({
    user,
    deviceId: device.deviceId,
    jwkThumbprint: keyPair.thumbprint,
    ttlSeconds: 900,
    cohortExpiresAt: null,
  });
  return { device, keyPair, accessToken };
}

describe('Wave 1 Hardening API Integration Suite', () => {
  let built: BuiltApp | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (built) {
      await built.app.close();
      built = null;
    }
  });

  // -------------------------------------------------------------------------
  // (a) sessionVersion invalidation on logout, change-password, and admin password reset
  // -------------------------------------------------------------------------
  it('(a) invalidates prior session cookies with 401 SESSION_REVOKED on logout, change-password, and admin password reset', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'self_serve',
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'admin@corp.test',
        bootstrapAdminPassword: 'AdminInitPassword123!',
        sessionSecret: 'wave1-test-session-secret-0001',
        citizenIdPepper: 'wave1-test-pepper-0001',
        logLevel: 'silent',
      },
      { redisClient: mockRedis },
    );

    // 1. Login -> cookie works -> logout -> old cookie returns 401 SESSION_REVOKED
    const login1 = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@corp.test', password: 'AdminInitPassword123!' },
    });
    expect(login1.statusCode).toBe(200);
    const cookie1 = extractSessionCookie(login1.headers['set-cookie']);

    const okBeforeLogout = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: { cookie: cookie1 },
    });
    expect(okBeforeLogout.statusCode).toBe(200);

    const logoutRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie: cookie1 },
    });
    expect(logoutRes.statusCode).toBe(200);

    const revokedAfterLogout = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: { cookie: cookie1 },
    });
    expect(revokedAfterLogout.statusCode).toBe(401);
    expect(revokedAfterLogout.json().code).toBe('SESSION_REVOKED');

    // 2. Login -> change-password -> old cookie revoked (401 SESSION_REVOKED), new rotated cookie works
    const login2 = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@corp.test', password: 'AdminInitPassword123!' },
    });
    expect(login2.statusCode).toBe(200);
    const cookie2 = extractSessionCookie(login2.headers['set-cookie']);

    const changePwRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      headers: { cookie: cookie2 },
      payload: {
        currentPassword: 'AdminInitPassword123!',
        newPassword: 'AdminRotatedPassword456!',
      },
    });
    expect(changePwRes.statusCode).toBe(200);
    const rotatedCookie = extractSessionCookie(changePwRes.headers['set-cookie']);

    const revokedAfterChange = await built.app.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: { cookie: cookie2 },
    });
    expect(revokedAfterChange.statusCode).toBe(401);
    expect(revokedAfterChange.json().code).toBe('SESSION_REVOKED');

    const okWithRotated = await built.app.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: { cookie: rotatedCookie },
    });
    expect(okWithRotated.statusCode).toBe(200);

    // 3. Admin password reset revokes target developer's existing session cookie
    const teams = await built.services.repo.listTeams();
    const devUser = await built.services.repo.createUser({
      email: 'dev.local@corp.test',
      displayName: 'Local Dev',
      orgId: teams[0].orgId,
      buId: teams[0].buId,
      teamId: teams[0].teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'standalone_local:dev.local@corp.test',
    });
    await built.services.repo.setUserPasswordHash(devUser.userId, hashPassword('DevStartPass123!'));

    const devLogin = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'dev.local@corp.test', password: 'DevStartPass123!' },
    });
    expect(devLogin.statusCode).toBe(200);
    const devCookie = extractSessionCookie(devLogin.headers['set-cookie']);

    const devOkBeforeReset = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: { cookie: devCookie },
    });
    expect(devOkBeforeReset.statusCode).toBe(200);

    const adminReset = await built.app.inject({
      method: 'POST',
      url: `/api/v1/hierarchy/users/${devUser.userId}/password`,
      headers: { cookie: rotatedCookie },
      payload: { password: 'AdminForcedReset789!' },
    });
    expect(adminReset.statusCode).toBe(200);

    const devRevokedAfterReset = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: { cookie: devCookie },
    });
    expect(devRevokedAfterReset.statusCode).toBe(401);
    expect(devRevokedAfterReset.json().code).toBe('SESSION_REVOKED');
  });

  // -------------------------------------------------------------------------
  // (b) PUT /api/v1/identity/config lockout guard: 409 SSO_ADMIN_UNVERIFIED
  // -------------------------------------------------------------------------
  it('(b) rejects PUT /api/v1/identity/config bootstrapAdminRetired: true with 409 SSO_ADMIN_UNVERIFIED when no verified SSO admin exists', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'local_pilot',
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'bootstrap-admin@corp.test',
        bootstrapAdminPassword: 'BootstrapPassword123!',
        sessionSecret: 'wave1-test-session-secret-0002',
        citizenIdPepper: 'wave1-test-pepper-0002',
        logLevel: 'silent',
      },
      { redisClient: mockRedis },
    );

    const loginRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'bootstrap-admin@corp.test', password: 'BootstrapPassword123!' },
    });
    expect(loginRes.statusCode).toBe(200);
    const adminCookie = extractSessionCookie(loginRes.headers['set-cookie']);

    const retireRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/identity/config',
      headers: { cookie: adminCookie },
      payload: {
        activeProvider: 'entra_id',
        bootstrapAdminRetired: true,
      },
    });
    expect(retireRes.statusCode).toBe(409);
    expect(retireRes.json().code).toBe('SSO_ADMIN_UNVERIFIED');
  });

  // -------------------------------------------------------------------------
  // (c) POST /api/v1/topups strict RBAC & hierarchical scope isolation
  // -------------------------------------------------------------------------
  it('(c) enforces POST /api/v1/topups role & scope isolation for finops_viewer, team_manager, and bu_admin', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'self_serve',
        seedMode: 'demo',
        sessionSecret: 'wave1-test-session-secret-0003',
        citizenIdPepper: 'wave1-test-pepper-0003',
        logLevel: 'silent',
      },
      { redisClient: mockRedis },
    );

    const finopsUser = (await built.services.repo.getUser(SEED_USER_IDS.chloe))!;
    const teamManager = (await built.services.repo.getUser(SEED_USER_IDS.david))!; // bu-platform / team-payments-core
    const buAdmin = (await built.services.repo.getUser(SEED_USER_IDS.elena))!; // bu-platform

    const finopsCookie = await buildCookieForUser(built, finopsUser);
    const tmCookie = await buildCookieForUser(built, teamManager);
    const buCookie = await buildCookieForUser(built, buAdmin);

    // 1. finops_viewer is strictly blocked (403)
    const finopsAttempt = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: finopsCookie },
      payload: {
        scopeType: 'user',
        scopeId: finopsUser.userId,
        requestedUsd: 50,
        durationDays: 7,
        justification: 'Read-only role should not submit topups',
      },
    });
    expect(finopsAttempt.statusCode).toBe(403);
    expect(finopsAttempt.json().code).toBe('FORBIDDEN_ROLE');

    // 2. team_manager out-of-scope submissions rejected (403): BU scope, other team, other team's user
    const tmBuDenied = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: tmCookie },
      payload: {
        scopeType: 'bu',
        scopeId: SEED_BU_IDS.platform,
        requestedUsd: 100,
        durationDays: 7,
        justification: 'Out of scope BU request',
      },
    });
    expect(tmBuDenied.statusCode).toBe(403);
    expect(tmBuDenied.json().code).toBe('FORBIDDEN_TEAM_SCOPE');

    const tmOtherTeamDenied = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: tmCookie },
      payload: {
        scopeType: 'team',
        scopeId: SEED_TEAM_IDS.cloudInfra,
        requestedUsd: 100,
        durationDays: 7,
        justification: 'Out of scope sibling team request',
      },
    });
    expect(tmOtherTeamDenied.statusCode).toBe(403);
    expect(tmOtherTeamDenied.json().code).toBe('FORBIDDEN_TEAM_SCOPE');

    const tmOtherUserDenied = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: tmCookie },
      payload: {
        scopeType: 'user',
        scopeId: SEED_USER_IDS.alex, // in team-cloud-infra, NOT team-payments-core
        requestedUsd: 50,
        durationDays: 7,
        justification: 'Out of scope user in another team',
      },
    });
    expect(tmOtherUserDenied.statusCode).toBe(403);
    expect(tmOtherUserDenied.json().code).toBe('FORBIDDEN_TEAM_SCOPE');

    // team_manager valid in-scope submission (own team member Hannah) succeeds (201)
    const tmValidOk = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: tmCookie },
      payload: {
        scopeType: 'user',
        scopeId: SEED_USER_IDS.hannah,
        requestedUsd: 40,
        durationDays: 7,
        justification: 'Valid in-scope top-up for payments team member',
      },
    });
    expect(tmValidOk.statusCode).toBe(201);
    expect(tmValidOk.json().scopeId).toBe(SEED_USER_IDS.hannah);
    expect(tmValidOk.json().requesterUserId).toBe(teamManager.userId);

    // 3. bu_admin out-of-scope submissions rejected (403): other BU, other BU team, other BU user
    const buOtherBuDenied = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: buCookie },
      payload: {
        scopeType: 'bu',
        scopeId: SEED_BU_IDS.digital,
        requestedUsd: 200,
        durationDays: 7,
        justification: 'Cross-BU topup should fail',
      },
    });
    expect(buOtherBuDenied.statusCode).toBe(403);
    expect(buOtherBuDenied.json().code).toBe('FORBIDDEN_BU_SCOPE');

    const buOtherTeamDenied = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: buCookie },
      payload: {
        scopeType: 'team',
        scopeId: SEED_TEAM_IDS.mobileBanking,
        requestedUsd: 100,
        durationDays: 7,
        justification: 'Cross-BU team topup should fail',
      },
    });
    expect(buOtherTeamDenied.statusCode).toBe(403);
    expect(buOtherTeamDenied.json().code).toBe('FORBIDDEN_BU_SCOPE');

    const buOtherUserDenied = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: buCookie },
      payload: {
        scopeType: 'user',
        scopeId: SEED_USER_IDS.maya,
        requestedUsd: 50,
        durationDays: 7,
        justification: 'Cross-BU user topup should fail',
      },
    });
    expect(buOtherUserDenied.statusCode).toBe(403);
    expect(buOtherUserDenied.json().code).toBe('FORBIDDEN_BU_SCOPE');

    // bu_admin valid in-scope submission (team inside bu-platform) joins the existing open request (200) or creates (201)
    const buValidOk = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: buCookie },
      payload: {
        scopeType: 'team',
        scopeId: SEED_TEAM_IDS.paymentsCore,
        requestedUsd: 150,
        durationDays: 7,
        justification: 'Valid in-scope BU admin team top-up',
      },
    });
    expect(buValidOk.statusCode).toBe(200);
    expect(buValidOk.json().joined).toBe(true);
    expect(buValidOk.json().scopeType).toBe('team');
    expect(buValidOk.json().scopeId).toBe(SEED_TEAM_IDS.paymentsCore);
  });

  // -------------------------------------------------------------------------
  // (d) POST /api/v1/broker/me/topups with ES256 + DPoP proof
  // -------------------------------------------------------------------------
  it('(d) accepts valid ES256 + DPoP proof on POST /api/v1/broker/me/topups and creates a pending top-up request', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'self_serve',
        seedMode: 'demo',
        sessionSecret: 'wave1-test-session-secret-0004',
        citizenIdPepper: 'wave1-test-pepper-0004',
        gatewayPublicHost: 'https://gateway.example.test',
        controlPlaneHost: 'https://portal.example.test',
        logLevel: 'silent',
      },
      { redisClient: mockRedis },
    );

    const devUser = (await built.services.repo.getUser(SEED_USER_IDS.hannah))!;
    const { keyPair, accessToken } = await enrollDeviceDirectly(built, devUser, 'macbook-pro');

    const jti = crypto.randomUUID();
    const dpop = await createDpopProof({
      keyPair,
      method: 'POST',
      url: 'https://portal.example.test/api/v1/broker/me/topups',
      jti,
      ath: computeAccessTokenHash(accessToken),
    });

    const res = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/me/topups',
      headers: {
        authorization: `DPoP ${accessToken}`,
        dpop,
      },
      payload: {
        scopeType: 'user',
        requestedUsd: 35,
        durationDays: 7,
        justification: 'Emergency migration sprint via agy-connect CLI',
      },
    });
    expect(res.statusCode).toBe(201);
    const created = res.json();
    expect(created.status).toBe('pending');
    expect(created.requesterUserId).toBe(devUser.userId);
    expect(created.scopeType).toBe('user');
    expect(created.scopeId).toBe(devUser.userId);
    expect(created.requestedUsd).toBe(35);

    const persisted = await built.services.repo.getTopUpRequest(created.requestId);
    expect(persisted).not.toBeNull();
    expect(persisted!.requestedUsd).toBe(35);

    // Replaying exact same DPoP jti is rejected
    const replayRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/me/topups',
      headers: {
        authorization: `DPoP ${accessToken}`,
        dpop,
      },
      payload: {
        scopeType: 'user',
        requestedUsd: 35,
        durationDays: 7,
        justification: 'Replay attempt must be blocked',
      },
    });
    expect(replayRes.statusCode).toBe(401);

    // finops_viewer calling broker topups with valid DPoP is rejected (403)
    const viewer = (await built.services.repo.getUser(SEED_USER_IDS.chloe))!;
    const viewerDev = await enrollDeviceDirectly(built, viewer, 'viewer-laptop');
    const viewerDpop = await createDpopProof({
      keyPair: viewerDev.keyPair,
      method: 'POST',
      url: 'https://portal.example.test/api/v1/broker/me/topups',
      ath: computeAccessTokenHash(viewerDev.accessToken),
    });
    const viewerDenied = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/me/topups',
      headers: {
        authorization: `DPoP ${viewerDev.accessToken}`,
        dpop: viewerDpop,
      },
      payload: {
        scopeType: 'user',
        requestedUsd: 10,
        durationDays: 7,
        justification: 'FinOps viewer cannot submit broker topups',
      },
    });
    expect(viewerDenied.statusCode).toBe(403);
    expect(viewerDenied.json().code).toBe('FORBIDDEN_ROLE');
  });

  // -------------------------------------------------------------------------
  // (e) GET /api/v1/portal/me returns recentRequests, dynamic effectiveAllowedModels,
  //     v1.1.0 agy-connect / VSIX snippets, and /broker/me/usage deep-link uses ?mode=portal&action=topup
  // -------------------------------------------------------------------------
  it('(e) returns recentRequests, dynamic effectiveAllowedModels, v1.1.0 snippets in /portal/me, and action=topup deep link in /broker/me/usage', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'self_serve',
        seedMode: 'demo',
        sessionSecret: 'wave1-test-session-secret-0005',
        citizenIdPepper: 'wave1-test-pepper-0005',
        gatewayPublicHost: 'https://gateway.example.test',
        controlPlaneHost: 'https://portal.example.test',
        logLevel: 'silent',
      },
      { redisClient: mockRedis },
    );

    const devUser = (await built.services.repo.getUser(SEED_USER_IDS.hannah))!;
    const devCookie = await buildCookieForUser(built, devUser);

    // Restrict Hannah's personal policy to 2 allowed models
    const existingPol = (await built.services.repo.getBudgetPolicy('user', devUser.userId))!;
    await built.services.repo.upsertBudgetPolicy('user', devUser.userId, {
      monthlyUsdLimit: existingPol.monthlyUsdLimit,
      dailyUsdLimit: existingPol.dailyUsdLimit,
      allowedModelIds: ['gemini-4-hydrogen', 'gemini-4-neon'],
    });

    // Also add a pilot model targeting another team (must NOT appear in Hannah's effectiveAllowedModels)
    await built.services.repo.createModel({
      modelId: 'pilot-other-team-model',
      displayName: 'Pilot Other Team Model',
      provider: 'google',
      tier: 'frontier',
      enabled: true,
      lifecycleStatus: 'pilot',
      pilotTeamIds: [SEED_TEAM_IDS.cloudInfra],
      inputUsdPer1m: 5,
      outputUsdPer1m: 20,
    });

    const nowMs = Date.now();
    await built.services.repo.insertFinOpsEvent({
      eventId: 'evt-portal-parity-1',
      requestId: 'req-portal-parity-1',
      traceId: 'trace-portal-parity-1',
      eventTs: new Date(nowMs - 5_000).toISOString(),
      orgId: devUser.orgId,
      buId: devUser.buId,
      teamId: devUser.teamId,
      userId: devUser.userId,
      userEmail: devUser.email,
      clientSurface: 'vscode-ext',
      requestedModel: 'gemini-4-neon',
      servedModel: 'gemini-4-hydrogen',
      provider: 'google',
      budgetAction: 'DOWNGRADE',
      triggeredScope: 'user_monthly',
      wasDowngraded: true,
      inputTokens: 10_000,
      cachedInputTokens: 4_000,
      outputTokens: 2_000,
      thinkingTokens: 500,
      costMicroUsd: 25_000,
      estimatedUsd: 0.025,
      cacheSavingsUsd: 0.0057,
      latencyMs: 2_500,
      httpStatus: 200,
    });
    await built.services.repo.insertFinOpsEvent({
      eventId: 'evt-portal-probe-skip',
      requestId: 'req-portal-probe-skip',
      traceId: 'trace-portal-probe-skip',
      eventTs: new Date(nowMs - 1_000).toISOString(),
      orgId: devUser.orgId,
      buId: devUser.buId,
      teamId: devUser.teamId,
      userId: devUser.userId,
      userEmail: devUser.email,
      clientSurface: 'ops-model-preflight',
      requestedModel: '__agy_probe_test',
      servedModel: '__agy_probe_test',
      provider: 'google',
      budgetAction: 'ALLOW',
      triggeredScope: null,
      wasDowngraded: false,
      inputTokens: 10,
      cachedInputTokens: 0,
      outputTokens: 10,
      thinkingTokens: 0,
      costMicroUsd: 100,
      estimatedUsd: 0.0001,
      cacheSavingsUsd: 0,
      latencyMs: 100,
      httpStatus: 200,
    });

    const meRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: { cookie: devCookie },
    });
    expect(meRes.statusCode).toBe(200);
    const me = meRes.json() as PortalMeResponse;

    // 1. recentRequests populated, excludes synthetic probes, includes downgrade flag, tok/s, traceId
    expect(Array.isArray(me.recentRequests)).toBe(true);
    expect(me.recentRequests!.length).toBeGreaterThan(0);
    expect(me.recentRequests!.length).toBeLessThanOrEqual(20);
    expect(me.recentRequests!.some((r) => r.requestId === 'req-portal-probe-skip')).toBe(false);
    const newest = me.recentRequests![0];
    expect(newest.requestId).toBe('req-portal-parity-1');
    expect(newest.requestedModel).toBe('gemini-4-neon');
    expect(newest.servedModel).toBe('gemini-4-hydrogen');
    expect(newest.budgetAction).toBe('downgraded');
    expect(newest.costUsd).toBeCloseTo(0.025, 4);
    expect(newest.latencyMs).toBe(2500);
    expect(newest.tokensPerSec).toBeGreaterThan(0);
    expect(newest.traceId).toBe('trace-portal-parity-1');

    // 2. effectiveAllowedModels strictly honors allowlist & excludes out-of-team pilot model
    const allowedIds = (me.effectiveAllowedModels ?? []).map((m) => m.modelId);
    expect(allowedIds).toEqual(['gemini-4-hydrogen', 'gemini-4-neon']);
    expect(allowedIds).not.toContain('pilot-other-team-model');

    // 3. setupSnippets dynamically use effectiveAllowedModels + v1.1.0 agy-connect / VSIX (no legacy scripts)
    expect(me.setupSnippets?.macosLinux).toContain('AGY_LLM_GATEWAY_MODELS="gemini-4-hydrogen,gemini-4-neon"');
    expect(me.setupSnippets?.macosLinux).toContain('agy-connect login');
    expect(me.setupSnippets?.macosLinux).not.toContain('setup_laptop_unix.sh');
    expect(me.setupSnippets?.windowsPowerShell).toContain('$env:AGY_LLM_GATEWAY_MODELS = "gemini-4-hydrogen,gemini-4-neon"');
    expect(me.setupSnippets?.windowsPowerShell).not.toContain('setup_laptop_windows.ps1');
    expect(me.setupSnippets?.phase2Helper).toContain('agy-connect');
    expect(me.setupSnippets?.phase2Helper).not.toContain('agy_auth_helper.py');
    const parsedCfg = JSON.parse(me.setupSnippets!.userConfigJson!);
    expect(parsedCfg.models.list.map((m: { modelId: string }) => m.modelId)).toEqual([
      'gemini-4-hydrogen',
      'gemini-4-neon',
    ]);

    // 4. Broker personal usage top-up deep link uses /?mode=portal&action=topup
    const enrolled = await enrollDeviceDirectly(built, devUser, 'hannah-laptop');
    const dpopUsage = await createDpopProof({
      keyPair: enrolled.keyPair,
      method: 'GET',
      url: 'https://portal.example.test/api/v1/broker/me/usage',
      ath: computeAccessTokenHash(enrolled.accessToken),
    });
    const brokerUsageRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: {
        authorization: `DPoP ${enrolled.accessToken}`,
        dpop: dpopUsage,
      },
    });
    expect(brokerUsageRes.statusCode).toBe(200);
    const brokerUsage = brokerUsageRes.json() as BrokerPersonalUsageResponse;
    expect(brokerUsage.links.topUpUrl).toBe('https://portal.example.test/?mode=portal&action=topup');
  });

  // -------------------------------------------------------------------------
  // (f) GET /api/v1/ops/mdm-bundle/macos?mode=broker omits customHeaders & verifies SHA-256
  // -------------------------------------------------------------------------
  it('(f) omits gateway.customHeaders and includes SHA-256 verification on GET /api/v1/ops/mdm-bundle/macos?mode=broker', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'self_serve',
        seedMode: 'demo',
        sessionSecret: 'wave1-test-session-secret-0006',
        citizenIdPepper: 'wave1-test-pepper-0006',
        gatewayPublicHost: 'https://gateway.example.test',
        controlPlaneHost: 'https://portal.example.test',
        logLevel: 'silent',
      },
      { redisClient: mockRedis },
    );

    const admin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, admin);

    const res = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/macos?mode=broker',
      headers: { cookie: adminCookie },
    });
    expect(res.statusCode).toBe(200);
    const bundle = res.json() as MdmBundleResponse;
    const adminSettings = JSON.parse(bundle.adminSettingsJson);
    expect(adminSettings.gateway.enabled).toBe(true);
    expect(adminSettings.gateway.customHeaders).toBeUndefined();
    expect(bundle.installScriptContent).toMatch(/shasum\s+-a\s+256|sha256/i);
  });

  // -------------------------------------------------------------------------
  // (g) finops_digest SA role isolation
  // -------------------------------------------------------------------------
  it('(g) permits finops_digest SA on POST /api/v1/analytics/digest/send and blocks GET /api/v1/users with 403', async () => {
    const { mockRedis } = createMockRedis();
    const digestSaEmail = 'finops-digest-sa@corp-proj.iam.gserviceaccount.com';
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        oidcEnforce: true,
        seedMode: 'demo',
        oidcServiceAccountRoles: {
          [digestSaEmail]: 'finops_digest',
        },
        sessionSecret: 'wave1-test-session-secret-0007',
        citizenIdPepper: 'wave1-test-pepper-0007',
        logLevel: 'silent',
      },
      { redisClient: mockRedis },
    );

    const saHeaders = {
      'x-goog-authenticated-user-email': `accounts.google.com:${digestSaEmail}`,
    };

    // Blocked on GET /api/v1/users (403 FORBIDDEN_ROLE)
    const usersDenied = await built.app.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: saHeaders,
    });
    expect(usersDenied.statusCode).toBe(403);
    expect(usersDenied.json().code).toBe('FORBIDDEN_ROLE');

    // Permitted on GET /api/v1/health
    const healthOk = await built.app.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: saHeaders,
    });
    expect(healthOk.statusCode).toBe(200);

    // Permitted past RBAC on POST /api/v1/analytics/digest/send
    await built.services.repo.upsertOpsSettings({
      slackWebhookUrl: 'https://hooks.slack.com/services/T000/B000/WAVE1TEST',
      updatedBy: 'test-setup',
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('ok', { status: 200 }));

    const digestOk = await built.app.inject({
      method: 'POST',
      url: '/api/v1/analytics/digest/send',
      headers: saHeaders,
      payload: { target: 'slack', range: '7d' },
    });
    expect(digestOk.statusCode).toBe(200);
    expect(digestOk.json().ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // (h) GET /api/v1/ops/mdm-config/phase2 excludes pilot models from org-wide MDM config
  // -------------------------------------------------------------------------
  it('(h) excludes pilot models from org-wide GET /api/v1/ops/mdm-config/phase2 while allowing targeted pilot team', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'self_serve',
        seedMode: 'demo',
        sessionSecret: 'wave1-test-session-secret-0008',
        citizenIdPepper: 'wave1-test-pepper-0008',
        logLevel: 'silent',
      },
      { redisClient: mockRedis },
    );

    const admin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, admin);

    await built.services.repo.createModel({
      modelId: 'gemini-4-pilot-lab',
      displayName: 'Gemini 4 Pilot Lab',
      provider: 'google',
      tier: 'frontier',
      enabled: true,
      lifecycleStatus: 'pilot',
      pilotTeamIds: [SEED_TEAM_IDS.cloudInfra],
      inputUsdPer1m: 6,
      outputUsdPer1m: 24,
    });

    // Org-wide MDM config excludes pilot models
    const orgWideRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-config/phase2',
      headers: { cookie: adminCookie },
    });
    expect(orgWideRes.statusCode).toBe(200);
    const orgWideModelIds = orgWideRes.json().models.list.map((m: { modelId: string }) => m.modelId);
    expect(orgWideModelIds).not.toContain('gemini-4-pilot-lab');

    // Pilot team explicitly receives the pilot model
    const pilotTeamRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/ops/mdm-config/phase2?teamId=${SEED_TEAM_IDS.cloudInfra}`,
      headers: { cookie: adminCookie },
    });
    expect(pilotTeamRes.statusCode).toBe(200);
    const pilotTeamModelIds = pilotTeamRes
      .json()
      .models.list.map((m: { modelId: string }) => m.modelId);
    expect(pilotTeamModelIds).toContain('gemini-4-pilot-lab');

    // Non-pilot team does NOT receive the pilot model
    const otherTeamRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/ops/mdm-config/phase2?teamId=${SEED_TEAM_IDS.paymentsCore}`,
      headers: { cookie: adminCookie },
    });
    expect(otherTeamRes.statusCode).toBe(200);
    const otherTeamModelIds = otherTeamRes
      .json()
      .models.list.map((m: { modelId: string }) => m.modelId);
    expect(otherTeamModelIds).not.toContain('gemini-4-pilot-lab');
  });

  // -------------------------------------------------------------------------
  // (i) GCP Billing Reconciliation excludes gateway_estimated_only & fixes UTC/filter mismatch
  // -------------------------------------------------------------------------
  it('(i) excludes gateway_estimated_only external models from GCP Billing reconciliation and handles non-GCP/historical filters cleanly', async () => {
    const { mockRedis } = createMockRedis();
    const now = new Date();
    const utcYesterday = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1),
    )
      .toISOString()
      .slice(0, 10);

    const mockBqFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('http://metadata.google.internal/')) {
        return new Response(JSON.stringify({ access_token: 'mock-tok' }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { query: string };
      if (body.query.includes('gcp_billed_net_usd')) {
        return new Response(
          JSON.stringify({
            jobComplete: true,
            schema: {
              fields: [
                { name: 'usage_date', type: 'STRING' },
                { name: 'gcp_billed_net_usd', type: 'NUMERIC' },
              ],
            },
            // GCP Cloud Billing only bills the Vertex AI model ($10.00), NOT the $50.00 external OpenAI model
            rows: [{ f: [{ v: utcYesterday }, { v: '10.00' }] }],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ jobComplete: true, schema: { fields: [] }, rows: [] }), {
        status: 200,
      });
    });

    const bqTelemetry = new BigQueryTelemetryService(
      {
        bqFinopsTable: '',
        bqSocAuditTable: '',
        bqBillingExportTable: 'demo-proj.billing_export.gcp_billing_export_v1',
      },
      { fetchImpl: mockBqFetch },
    );

    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'self_serve',
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'finops-admin@corp.test',
        bootstrapAdminPassword: 'FinOpsPassword123!',
        bqBillingExportTable: 'demo-proj.billing_export.gcp_billing_export_v1',
        sessionSecret: 'wave1-test-session-secret-0009',
        citizenIdPepper: 'wave1-test-pepper-0009',
        logLevel: 'silent',
      },
      { redisClient: mockRedis, bqTelemetry },
    );

    const admin = (await built.services.repo.getUserByEmail('finops-admin@corp.test'))!;
    const adminCookie = await buildCookieForUser(built, admin);

    // Register an external-key OpenAI model (`gateway_estimated_only`)
    await built.services.repo.createModel({
      modelId: 'ext-openai-gpt5',
      displayName: 'External OpenAI GPT-5',
      provider: 'openai',
      tier: 'frontier',
      enabled: true,
      deploymentBackend: 'external_provider_key',
      billingReconciliation: 'gateway_estimated_only',
      egressBoundary: 'external_egress',
      inputUsdPer1m: 10,
      outputUsdPer1m: 30,
    });

    // Set non-UTC timezone (Asia/Bangkok) to also verify UTC alignment in reconciliation!
    await built.services.repo.upsertOpsSettings({
      defaultResetTimezone: 'Asia/Bangkok',
      bqBillingExportTable: 'demo-proj.billing_export.gcp_billing_export_v1',
      updatedBy: admin.email,
    });

    const eventTs = `${utcYesterday}T12:00:00.000Z`;
    await built.services.repo.insertFinOpsEvent({
      eventId: 'evt-recon-gcp',
      requestId: 'req-recon-gcp',
      traceId: 'tr-recon-gcp',
      eventTs,
      orgId: admin.orgId,
      buId: admin.buId,
      teamId: admin.teamId,
      userId: admin.userId,
      userEmail: admin.email,
      clientSurface: 'antigravity-ide',
      requestedModel: 'gemini-4-hydrogen',
      servedModel: 'gemini-4-hydrogen',
      provider: 'google',
      budgetAction: 'ALLOW',
      triggeredScope: null,
      wasDowngraded: false,
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      outputTokens: 1_000_000,
      thinkingTokens: 0,
      costMicroUsd: 10_000_000,
      estimatedUsd: 10.0,
      cacheSavingsUsd: 0,
      latencyMs: 1200,
      httpStatus: 200,
    });
    await built.services.repo.insertFinOpsEvent({
      eventId: 'evt-recon-ext',
      requestId: 'req-recon-ext',
      traceId: 'tr-recon-ext',
      eventTs,
      orgId: admin.orgId,
      buId: admin.buId,
      teamId: admin.teamId,
      userId: admin.userId,
      userEmail: admin.email,
      clientSurface: 'antigravity-ide',
      requestedModel: 'ext-openai-gpt5',
      servedModel: 'ext-openai-gpt5',
      provider: 'openai',
      budgetAction: 'ALLOW',
      triggeredScope: null,
      wasDowngraded: false,
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      outputTokens: 1_000_000,
      thinkingTokens: 0,
      costMicroUsd: 50_000_000,
      estimatedUsd: 50.0,
      cacheSavingsUsd: 0,
      latencyMs: 1200,
      httpStatus: 200,
    });

    // 1. Org-wide usage reconciles accurately ($10.00 vs $10.00 -> RECONCILED, external $50 excluded!)
    const usageRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/usage?range=7d',
      headers: { cookie: adminCookie },
    });
    expect(usageRes.statusCode).toBe(200);
    const usage = usageRes.json();
    expect(usage.reconciliation.status).toBe('RECONCILED');
    expect(usage.reconciliation.excludedExternalUsd).toBeCloseTo(50, 2);
    const yRow = usage.reconciliation.rows.find(
      (r: { usageDate: string }) => r.usageDate === utcYesterday,
    );
    expect(yRow).toBeDefined();
    expect(yRow.gatewayEstimatedUsd).toBeCloseTo(10, 2);
    expect(yRow.gcpBilledNetUsd).toBeCloseTo(10, 2);
    expect(yRow.status).toBe('RECONCILED');

    // 2. Filtering to external-only model skips mismatched comparison with informative note
    const nonGcpRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/usage?range=7d&modelId=ext-openai-gpt5',
      headers: { cookie: adminCookie },
    });
    expect(nonGcpRes.statusCode).toBe(200);
    expect(nonGcpRes.json().reconciliation.rows).toHaveLength(0);
    expect(nonGcpRes.json().reconciliation.status).toBe('NOT_CONFIGURED');
    expect(nonGcpRes.json().reconciliation.note).toContain('gateway_estimated_only');

    // 3. Filtering to historical month outside UTC 7d window skips mismatched comparison
    const histRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/usage?month=2025-01',
      headers: { cookie: adminCookie },
    });
    expect(histRes.statusCode).toBe(200);
    expect(histRes.json().reconciliation.rows).toHaveLength(0);
    expect(histRes.json().reconciliation.status).toBe('PENDING_BILLING_EXPORT');
    expect(histRes.json().reconciliation.note).toContain('outside this window');
  });

  // -------------------------------------------------------------------------
  // (j) FOCUS 1.2 dynamic ProviderName/ServiceName & Digest per-model missed cache + displayCurrency
  // -------------------------------------------------------------------------
  it('(j) sets accurate FOCUS 1.2 ProviderName/ServiceName and formats FinOps digest using per-model missed cache + displayCurrency', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'self_serve',
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'finops-focus@corp.test',
        bootstrapAdminPassword: 'FinOpsPassword123!',
        sessionSecret: 'wave1-test-session-secret-0010',
        citizenIdPepper: 'wave1-test-pepper-0010',
        logLevel: 'silent',
      },
      { redisClient: mockRedis },
    );

    const admin = (await built.services.repo.getUserByEmail('finops-focus@corp.test'))!;
    const adminCookie = await buildCookieForUser(built, admin);

    await built.services.repo.createModel({
      modelId: 'ext-openai-focus',
      displayName: 'OpenAI Direct',
      provider: 'openai',
      tier: 'frontier',
      enabled: true,
      deploymentBackend: 'external_provider_key',
      billingReconciliation: 'gateway_estimated_only',
      inputUsdPer1m: 10.0,
      cachedInputUsdPer1m: 1.0,
      outputUsdPer1m: 30.0,
    });
    await built.services.repo.createModel({
      modelId: 'ext-azure-focus',
      displayName: 'Azure OpenAI Direct',
      provider: 'azure_openai',
      tier: 'pro',
      enabled: true,
      deploymentBackend: 'external_provider_key',
      billingReconciliation: 'gateway_estimated_only',
      inputUsdPer1m: 5.0,
      cachedInputUsdPer1m: 0.5,
      outputUsdPer1m: 15.0,
    });

    await built.services.repo.upsertOpsSettings({
      displayCurrency: 'THB',
      exchangeRateToUsd: 35,
      cacheTargetPct: 70,
      runawayHourlyUsdThreshold: 500,
      slackWebhookUrl: 'https://hooks.slack.com/services/T111/B111/THBTEST',
      updatedBy: admin.email,
    });

    const nowIso = new Date(Date.now() - 60_000).toISOString();
    for (const ev of [
      {
        id: 'evt-focus-gcp',
        model: 'gemini-4-hydrogen',
        provider: 'google' as const,
        inTok: 1_000_000,
        outTok: 100_000,
        usd: 2.25,
      },
      {
        id: 'evt-focus-openai',
        model: 'ext-openai-focus',
        provider: 'openai' as const,
        inTok: 2_000_000,
        outTok: 100_000,
        usd: 23.0,
      },
      {
        id: 'evt-focus-azure',
        model: 'ext-azure-focus',
        provider: 'azure_openai' as const,
        inTok: 500_000,
        outTok: 50_000,
        usd: 3.25,
      },
    ]) {
      await built.services.repo.insertFinOpsEvent({
        eventId: ev.id,
        requestId: `req-${ev.id}`,
        traceId: `tr-${ev.id}`,
        eventTs: nowIso,
        orgId: admin.orgId,
        buId: admin.buId,
        teamId: admin.teamId,
        userId: admin.userId,
        userEmail: admin.email,
        clientSurface: 'antigravity-ide',
        requestedModel: ev.model,
        servedModel: ev.model,
        provider: ev.provider,
        budgetAction: 'ALLOW',
        triggeredScope: null,
        wasDowngraded: false,
        inputTokens: ev.inTok,
        cachedInputTokens: 0,
        outputTokens: ev.outTok,
        thinkingTokens: 0,
        costMicroUsd: Math.round(ev.usd * 1_000_000),
        estimatedUsd: ev.usd,
        cacheSavingsUsd: 0,
        latencyMs: 900,
        httpStatus: 200,
      });
    }

    // 1. Chargeback FOCUS 1.2 preview & CSV reflect actual ProviderName & ServiceName
    const cbRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/chargeback?range=30d',
      headers: { cookie: adminCookie },
    });
    expect(cbRes.statusCode).toBe(200);
    const cb = cbRes.json() as ChargebackReportResponse;
    const gcpRow = cb.focusPreview.find((r) => r.SkuId === 'gemini-4-hydrogen');
    const openaiRow = cb.focusPreview.find((r) => r.SkuId === 'ext-openai-focus');
    const azureRow = cb.focusPreview.find((r) => r.SkuId === 'ext-azure-focus');
    expect(gcpRow?.ProviderName).toBe('Google Cloud');
    expect(gcpRow?.ServiceName).toBe('Vertex AI / Antigravity PAYG');
    expect(openaiRow?.ProviderName).toBe('OpenAI');
    expect(openaiRow?.ServiceName).toBe('OpenAI API');
    expect(azureRow?.ProviderName).toBe('Azure OpenAI');
    expect(azureRow?.ServiceName).toBe('Azure OpenAI Service');

    // 2. Digest missed-cache savings matches /api/v1/analytics/efficiency per-model calculation (NOT $1.80/1M)
    const [effRes, digestPrevRes] = await Promise.all([
      built.app.inject({
        method: 'GET',
        url: '/api/v1/analytics/efficiency?range=30d',
        headers: { cookie: adminCookie },
      }),
      built.app.inject({
        method: 'GET',
        url: '/api/v1/analytics/digest/preview?range=30d',
        headers: { cookie: adminCookie },
      }),
    ]);
    expect(effRes.statusCode).toBe(200);
    expect(digestPrevRes.statusCode).toBe(200);
    const eff = effRes.json() as FinOpsEfficiencyResponse;
    const digestPrev = digestPrevRes.json();
    expect(digestPrev.topRecommendation).not.toBeNull();
    // Exact per-model missed cache across gemini ($1.425*0.7) + openai ($9*1.4) + azure ($4.5*0.35) = ~$15.17
    expect(digestPrev.topRecommendation.estimatedMonthlySavingsUsd).toBeCloseTo(
      eff.kpis.missedCacheOpportunityUsd,
      1,
    );

    // 3. Digest Slack delivery formats monetary values in configured THB displayCurrency (฿)
    let postedText = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      postedText = String(init?.body ?? '');
      return new Response('ok', { status: 200 });
    });
    const sendRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/analytics/digest/send',
      headers: { cookie: adminCookie },
      payload: { target: 'slack', range: '30d' },
    });
    expect(sendRes.statusCode).toBe(200);
    expect(postedText).toContain('฿');
    expect(postedText).not.toContain('*$');

    // 4. When runaway threshold triggers, digest recommendation title ALSO formats peak/hr in THB (฿)
    await built.services.repo.upsertOpsSettings({
      runawayHourlyUsdThreshold: 15,
      updatedBy: admin.email,
    });
    const burstPrevRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/digest/preview?range=30d',
      headers: { cookie: adminCookie },
    });
    expect(burstPrevRes.statusCode).toBe(200);
    expect(burstPrevRes.json().topRecommendation?.title).toContain('฿');
  });

  // -------------------------------------------------------------------------
  // (k) Push-Down BigQuery Tool Aggregation (v_tool_usage_unified) + Graceful Fallback
  // -------------------------------------------------------------------------
  it('(k) aggregates >20,000 tool invocations via BigQuery v_tool_usage_unified push-down and gracefully falls back if view is missing', async () => {
    const { mockRedis } = createMockRedis();
    const todayDate = new Date().toISOString().slice(0, 10);
    let failUnifiedView = false;

    const mockBqFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('http://metadata.google.internal/')) {
        return new Response(JSON.stringify({ access_token: 'mock-tool-tok' }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { query: string };
      const q = body.query;

      if (q.includes('v_tool_usage_unified') && failUnifiedView) {
        return new Response(
          JSON.stringify({
            error: {
              code: 404,
              message: 'Not found: Table demo-proj:ag_finops.v_tool_usage_unified',
            },
          }),
          { status: 404 },
        );
      }

      // Inference token summary
      if (q.includes('total_schema_est_tokens')) {
        return new Response(
          JSON.stringify({
            jobComplete: true,
            schema: {
              fields: [
                { name: 'total_requests', type: 'INT64' },
                { name: 'total_input_tokens', type: 'INT64' },
                { name: 'total_schema_est_tokens', type: 'INT64' },
                { name: 'total_estimated_usd', type: 'NUMERIC' },
              ],
            },
            rows: [{ f: [{ v: '10000' }, { v: '50000000' }, { v: '4000000' }, { v: '120.0' }] }],
          }),
          { status: 200 },
        );
      }

      // Raw coverage query on tool_usage_events
      if (q.includes('raw_total_events')) {
        return new Response(
          JSON.stringify({
            jobComplete: true,
            schema: {
              fields: [
                { name: 'raw_total_events', type: 'INT64' },
                { name: 'gateway_wire_events', type: 'INT64' },
                { name: 'client_otlp_events', type: 'INT64' },
                { name: 'client_otlp_users', type: 'INT64' },
              ],
            },
            rows: [{ f: [{ v: '75000' }, { v: '50000' }, { v: '25000' }, { v: '180' }] }],
          }),
          { status: 200 },
        );
      }

      // Push-down summary query on v_tool_usage_unified
      if (q.includes('unified_total_events')) {
        return new Response(
          JSON.stringify({
            jobComplete: true,
            schema: {
              fields: [
                { name: 'unified_total_events', type: 'INT64' },
                { name: 'total_invocations', type: 'INT64' },
                { name: 'mcp_invocations', type: 'INT64' },
                { name: 'error_count', type: 'INT64' },
                { name: 'denied_count', type: 'INT64' },
                { name: 'canceled_count', type: 'INT64' },
                { name: 'tool_result_est_tokens', type: 'INT64' },
                { name: 'dedup_wire_schema_tokens', type: 'INT64' },
                { name: 'p50_duration_ms', type: 'INT64' },
                { name: 'p95_duration_ms', type: 'INT64' },
                { name: 'total_agent_turns', type: 'INT64' },
                { name: 'avg_llm_calls_per_turn', type: 'FLOAT64' },
                { name: 'total_hook_evaluations', type: 'INT64' },
                { name: 'hook_denied_count', type: 'INT64' },
              ],
            },
            rows: [
              {
                f: [
                  { v: '50500' },
                  { v: '50000' },
                  { v: '12000' },
                  { v: '500' },
                  { v: '100' },
                  { v: '50' },
                  { v: '6000000' },
                  { v: '3500000' },
                  { v: '140' },
                  { v: '890' },
                  { v: '400' },
                  { v: '3.25' },
                  { v: '100' },
                  { v: '5' },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }

      if (q.includes('prev_invocations')) {
        return new Response(
          JSON.stringify({
            jobComplete: true,
            schema: { fields: [{ name: 'prev_invocations', type: 'INT64' }] },
            rows: [{ f: [{ v: '40000' }] }],
          }),
          { status: 200 },
        );
      }

      if (q.includes('filesystem_cnt')) {
        return new Response(
          JSON.stringify({
            jobComplete: true,
            schema: {
              fields: [
                { name: 'usage_date', type: 'STRING' },
                { name: 'total_invocations', type: 'INT64' },
                { name: 'error_count', type: 'INT64' },
                { name: 'filesystem_cnt', type: 'INT64' },
                { name: 'terminal_cnt', type: 'INT64' },
                { name: 'code_search_cnt', type: 'INT64' },
                { name: 'mcp_cnt', type: 'INT64' },
                { name: 'web_browser_cnt', type: 'INT64' },
                { name: 'subagent_cnt', type: 'INT64' },
                { name: 'planning_cnt', type: 'INT64' },
                { name: 'other_cnt', type: 'INT64' },
              ],
            },
            rows: [
              {
                f: [
                  { v: todayDate },
                  { v: '50000' },
                  { v: '600' },
                  { v: '20000' },
                  { v: '18000' },
                  { v: '0' },
                  { v: '12000' },
                  { v: '0' },
                  { v: '0' },
                  { v: '0' },
                  { v: '0' },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }

      if (q.includes('GROUP BY 1') && q.includes('tool_category') && !q.includes('tool_name')) {
        return new Response(
          JSON.stringify({
            jobComplete: true,
            schema: {
              fields: [
                { name: 'tool_category', type: 'STRING' },
                { name: 'invocations', type: 'INT64' },
                { name: 'error_count', type: 'INT64' },
                { name: 'attributed_usd', type: 'NUMERIC' },
              ],
            },
            rows: [
              { f: [{ v: 'filesystem' }, { v: '20000' }, { v: '100' }, { v: '40.0' }] },
              { f: [{ v: 'terminal' }, { v: '18000' }, { v: '300' }, { v: '50.0' }] },
              { f: [{ v: 'mcp' }, { v: '12000' }, { v: '200' }, { v: '30.0' }] },
            ],
          }),
          { status: 200 },
        );
      }

      if (q.includes('has_otlp')) {
        return new Response(
          JSON.stringify({
            jobComplete: true,
            schema: {
              fields: [
                { name: 'tool_name', type: 'STRING' },
                { name: 'tool_category', type: 'STRING' },
                { name: 'mcp_server', type: 'STRING' },
                { name: 'invocations', type: 'INT64' },
                { name: 'error_count', type: 'INT64' },
                { name: 'denied_count', type: 'INT64' },
                { name: 'canceled_count', type: 'INT64' },
                { name: 'p50_duration_ms', type: 'INT64' },
                { name: 'p95_duration_ms', type: 'INT64' },
                { name: 'avg_result_est_tokens', type: 'INT64' },
                { name: 'attributed_usd', type: 'NUMERIC' },
                { name: 'unique_users', type: 'INT64' },
                { name: 'has_otlp', type: 'BOOL' },
              ],
            },
            rows: [
              {
                f: [
                  { v: 'read_file' },
                  { v: 'filesystem' },
                  { v: null },
                  { v: '20000' },
                  { v: '100' },
                  { v: '0' },
                  { v: '0' },
                  { v: '45' },
                  { v: '180' },
                  { v: '120' },
                  { v: '40.0' },
                  { v: '180' },
                  { v: 'true' },
                ],
              },
              {
                f: [
                  { v: 'mcp__github__list_prs' },
                  { v: 'mcp' },
                  { v: 'github' },
                  { v: '12000' },
                  { v: '150' },
                  { v: '50' },
                  { v: '0' },
                  { v: '310' },
                  { v: '950' },
                  { v: '450' },
                  { v: '30.0' },
                  { v: '95' },
                  { v: 'true' },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }

      if (q.includes('top_tools_csv')) {
        return new Response(
          JSON.stringify({
            jobComplete: true,
            schema: {
              fields: [
                { name: 'mcp_server', type: 'STRING' },
                { name: 'tool_count', type: 'INT64' },
                { name: 'top_tools_csv', type: 'STRING' },
                { name: 'invocations', type: 'INT64' },
                { name: 'error_count', type: 'INT64' },
                { name: 'p95_duration_ms', type: 'INT64' },
                { name: 'attributed_usd', type: 'NUMERIC' },
                { name: 'result_est_tokens', type: 'INT64' },
                { name: 'unique_users', type: 'INT64' },
              ],
            },
            rows: [
              {
                f: [
                  { v: 'github' },
                  { v: '3' },
                  { v: 'mcp__github__list_prs,mcp__github__get_issue' },
                  { v: '12000' },
                  { v: '200' },
                  { v: '950' },
                  { v: '30.0' },
                  { v: '5400000' },
                  { v: '95' },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }

      if (q.includes('hook_name')) {
        return new Response(
          JSON.stringify({
            jobComplete: true,
            schema: {
              fields: [
                { name: 'hook_name', type: 'STRING' },
                { name: 'invocations', type: 'INT64' },
                { name: 'denied_count', type: 'INT64' },
                { name: 'error_count', type: 'INT64' },
                { name: 'avg_duration_ms', type: 'INT64' },
              ],
            },
            rows: [{ f: [{ v: 'PreToolUse:guard' }, { v: '100' }, { v: '5' }, { v: '0' }, { v: '14' }] }],
          }),
          { status: 200 },
        );
      }

      if (q.includes('otlp_enabled')) {
        return new Response(
          JSON.stringify({
            jobComplete: true,
            schema: {
              fields: [
                { name: 'client_surface', type: 'STRING' },
                { name: 'client_version', type: 'STRING' },
                { name: 'events', type: 'INT64' },
                { name: 'unique_users', type: 'INT64' },
                { name: 'otlp_enabled', type: 'BOOL' },
              ],
            },
            rows: [{ f: [{ v: 'antigravity-ide' }, { v: '1.1.0' }, { v: '50500' }, { v: '180' }, { v: 'true' }] }],
          }),
          { status: 200 },
        );
      }

      if (q.includes('AS scope_id')) {
        return new Response(
          JSON.stringify({
            jobComplete: true,
            schema: {
              fields: [
                { name: 'scope_id', type: 'STRING' },
                { name: 'fallback_name', type: 'STRING' },
                { name: 'invocations', type: 'INT64' },
                { name: 'mcp_invocations', type: 'INT64' },
                { name: 'error_count', type: 'INT64' },
                { name: 'attributed_usd', type: 'NUMERIC' },
                { name: 'result_est_tokens', type: 'INT64' },
                { name: 'top_tool', type: 'STRING' },
                { name: 'unique_users', type: 'INT64' },
              ],
            },
            rows: [
              {
                f: [
                  { v: SEED_BU_IDS.platform },
                  { v: SEED_BU_IDS.platform },
                  { v: '50000' },
                  { v: '12000' },
                  { v: '600' },
                  { v: '120.0' },
                  { v: '6000000' },
                  { v: 'read_file' },
                  { v: '180' },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }

      // Raw fallback query (listToolUsageEvents) when unified view is missing
      if (q.includes('_total_count')) {
        return new Response(
          JSON.stringify({
            jobComplete: true,
            schema: {
              fields: [
                { name: 'event_ts', type: 'STRING' },
                { name: 'event_id', type: 'STRING' },
                { name: 'telemetry_source', type: 'STRING' },
                { name: 'event_kind', type: 'STRING' },
                { name: 'org_id', type: 'STRING' },
                { name: 'bu_id', type: 'STRING' },
                { name: 'team_id', type: 'STRING' },
                { name: 'user_id', type: 'STRING' },
                { name: 'user_email', type: 'STRING' },
                { name: 'client_surface', type: 'STRING' },
                { name: 'tool_name', type: 'STRING' },
                { name: 'tool_category', type: 'STRING' },
                { name: 'status', type: 'STRING' },
                { name: 'duration_ms', type: 'INT64' },
                { name: '_total_count', type: 'INT64' },
              ],
            },
            rows: [
              {
                f: [
                  { v: `${todayDate}T10:00:00.000Z` },
                  { v: 'ev-fallback-1' },
                  { v: 'client_otlp' },
                  { v: 'tool_execution' },
                  { v: SEED_ORG_ID },
                  { v: SEED_BU_IDS.platform },
                  { v: SEED_TEAM_IDS.cloudInfra },
                  { v: SEED_USER_IDS.elena },
                  { v: 'elena.rostova@acme-fin.internal' },
                  { v: 'antigravity-ide' },
                  { v: 'run_command' },
                  { v: 'terminal' },
                  { v: 'DONE' },
                  { v: '210' },
                  { v: '1' },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }

      return new Response(JSON.stringify({ jobComplete: true, schema: { fields: [] }, rows: [] }), {
        status: 200,
      });
    });

    const bqTelemetry = new BigQueryTelemetryService(
      {
        bqFinopsTable: 'demo-proj.ag_finops.inference_usage_events',
        bqToolUsageTable: 'demo-proj.ag_finops.tool_usage_events',
        bqSocAuditTable: '',
        bqBillingExportTable: '',
      },
      { fetchImpl: mockBqFetch },
    );

    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'self_serve',
        seedMode: 'demo',
        bqFinopsTable: 'demo-proj.ag_finops.inference_usage_events',
        bqToolUsageTable: 'demo-proj.ag_finops.tool_usage_events',
        sessionSecret: 'wave1-test-session-secret-0011',
        citizenIdPepper: 'wave1-test-pepper-0011',
        logLevel: 'silent',
      },
      { redisClient: mockRedis, bqTelemetry },
    );

    const admin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, admin);

    // 1. Push-down SQL path handles 50,000 invocations with zero truncation
    const pushRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/tools?range=7d',
      headers: { cookie: adminCookie },
    });
    expect(pushRes.statusCode).toBe(200);
    const pushData = pushRes.json() as ToolUsageAnalyticsResponse & {
      coverage: ToolUsageAnalyticsResponse['coverage'] & { truncated: boolean };
    };
    expect(pushData.source).toBe('bigquery');
    expect(pushData.coverage.truncated).toBe(false);
    expect(pushData.coverage.deduplicatedCount).toBe(24_500);
    expect(pushData.summary.totalInvocations).toBe(50_000);
    expect(pushData.summary.invocationsDeltaPct).toBe(25);
    expect(pushData.summary.mcpInvocations).toBe(12_000);
    expect(pushData.summary.p95DurationMs).toBe(890);
    expect(pushData.topTools[0].toolName).toBe('read_file');
    expect(pushData.mcpServers[0].mcpServer).toBe('github');
    expect(pushData.hookOutcomes[0].hookName).toBe('PreToolUse:guard');

    // 2. Graceful fallback when v_tool_usage_unified view is not yet deployed
    failUnifiedView = true;
    bqTelemetry.invalidateQueryCaches();

    const fallbackRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/tools?range=7d',
      headers: { cookie: adminCookie },
    });
    expect(fallbackRes.statusCode).toBe(200);
    const fallbackData = fallbackRes.json() as ToolUsageAnalyticsResponse;
    expect(fallbackData.source).toBe('bigquery');
    expect(fallbackData.summary.totalInvocations).toBe(1);
    expect(fallbackData.topTools[0].toolName).toBe('run_command');
  });

  // -------------------------------------------------------------------------
  // (m) Synthetic allowlisted IAP admin SA calling GET /api/v1/portal/me
  // -------------------------------------------------------------------------
  it('(m) resolves GET /api/v1/portal/me to an active user for allowlisted org_admin IAP service accounts while keeping non-admin SAs isolated', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'gcp_identity',
        idpProvider: 'gcp_cloud_identity',
        seedMode: 'bootstrap',
        trustIapHeaders: true,
        bootstrapAdminEmail: 'admin@corp.test',
        oidcAllowedServiceAccounts: ['ops-sync-sa@proj.iam.gserviceaccount.com'],
        oidcServiceAccountRoles: {
          'ops-sync-sa@proj.iam.gserviceaccount.com': 'org_admin',
          'digest-sa@proj.iam.gserviceaccount.com': 'finops_digest',
        },
        sessionSecret: 'wave1-test-session-secret-0012',
        citizenIdPepper: 'wave1-test-pepper-0012',
        logLevel: 'silent',
      },
      { redisClient: mockRedis },
    );

    const adminSaRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: {
        'x-goog-authenticated-user-email': 'accounts.google.com:ops-sync-sa@proj.iam.gserviceaccount.com',
        'x-goog-authenticated-user-id': 'accounts.google.com:100001',
      },
    });
    expect(adminSaRes.statusCode).toBe(200);
    const adminSaBody = adminSaRes.json() as PortalMeResponse;
    expect(adminSaBody.user.email).toBe('admin@corp.test');
    expect(Array.isArray(adminSaBody.recentRequests)).toBe(true);

    const digestSaRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: {
        'x-goog-authenticated-user-email': 'accounts.google.com:digest-sa@proj.iam.gserviceaccount.com',
        'x-goog-authenticated-user-id': 'accounts.google.com:100002',
      },
    });
    expect(digestSaRes.statusCode).toBe(403);
    expect(digestSaRes.json().code).toBe('FORBIDDEN_ROLE');
  });
});
