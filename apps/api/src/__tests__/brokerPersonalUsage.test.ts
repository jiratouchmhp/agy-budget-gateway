import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { SignJWT } from 'jose';
import type { Redis } from 'ioredis';
import type {
  BrokerPersonalUsageResponse,
  EcP256PublicJwk,
  PortalMeResponse,
  User,
} from '@agy/shared';
import {
  computeAccessTokenHash,
  computeJwkThumbprint,
} from '../services/brokerCrypto.js';
import {
  getNextDailyResetIsoInTz,
  getNextMonthlyResetIsoInTz,
} from '../services/personalUsageService.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';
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
      if (hasNx && kv.has(key)) {
        return null;
      }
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
  const thumbprint = computeJwkThumbprint(publicJwk);
  return { privateKey, publicKey, publicJwk, thumbprint };
}

async function createDpopProof(params: {
  keyPair: TestDeviceKeyPair;
  method: string;
  url: string;
  jti?: string;
  iat?: number;
  ath?: string;
}): Promise<string> {
  const nowSec = params.iat ?? Math.floor(Date.now() / 1000);
  const claims: Record<string, unknown> = {
    jti: params.jti ?? crypto.randomUUID(),
    htm: params.method.toUpperCase(),
    htu: params.url,
    iat: nowSec,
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

async function buildSessionCookie(
  built: BuiltApp,
  user: Pick<User, 'userId' | 'email' | 'role'>,
): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

async function enrollDeviceDirectly(params: {
  built: BuiltApp;
  user: User;
  deviceName: string;
  os?: string;
  arch?: string;
  cohortExpiresAt?: string | null;
}) {
  const keyPair = generateDeviceKeyPair();
  const refreshExpiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const device = await params.built.services.repo.createEnrolledDevice({
    userId: params.user.userId,
    deviceName: params.deviceName,
    os: params.os ?? 'linux',
    arch: params.arch ?? 'amd64',
    clientVersion: '1.1.0',
    publicJwkJson: JSON.stringify(keyPair.publicJwk),
    jwkThumbprint: keyPair.thumbprint,
    refreshTokenHash: params.built.services.brokerCrypto.hashOpaqueToken(
      `rt_${crypto.randomBytes(24).toString('base64url')}`,
    ),
    refreshExpiresAt,
  });
  const accessToken = await params.built.services.brokerCrypto.signBrokerAccessToken({
    user: params.user,
    deviceId: device.deviceId,
    jwkThumbprint: keyPair.thumbprint,
    ttlSeconds: 900,
    cohortExpiresAt: params.cohortExpiresAt ?? null,
  });
  return { device, keyPair, accessToken };
}

describe('GET /api/v1/broker/me/usage (DPoP Personal Usage API)', () => {
  let built: BuiltApp | null = null;

  afterEach(async () => {
    if (built) {
      await built.app.close();
      built = null;
    }
  });

  it('computes accurate daily & monthly reset timestamps in UTC and non-UTC timezones', () => {
    const fixedNow = new Date('2026-12-18T05:00:00.000Z');
    expect(getNextDailyResetIsoInTz(fixedNow, 'UTC')).toBe('2026-12-19T00:00:00.000Z');
    expect(getNextMonthlyResetIsoInTz(fixedNow, 'UTC')).toBe('2027-01-01T00:00:00.000Z');

    // Asia/Bangkok (UTC+7): 2026-12-18 12:00 +07 -> next midnight is 2026-12-19 00:00 +07 = 2026-12-18T17:00:00Z
    expect(getNextDailyResetIsoInTz(fixedNow, 'Asia/Bangkok')).toBe('2026-12-18T17:00:00.000Z');
    // Next month 1st at 00:00 +07 = 2026-12-31T17:00:00Z
    expect(getNextMonthlyResetIsoInTz(fixedNow, 'Asia/Bangkok')).toBe('2026-12-31T17:00:00.000Z');
  });

  it('returns strict self-scoped usage via direct DPoP auth matching /api/v1/portal/me totals and excluding __agy_probe_*', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'self_serve',
        seedMode: 'demo',
        sessionSecret: 'test-session-secret-broker-personal-usage-1234',
        citizenIdPepper: 'test-citizen-pepper-broker-personal-usage-1234',
        gatewayPublicHost: 'https://gateway.example.test',
        controlPlaneHost: 'https://portal.example.test',
      },
      { redisClient: mockRedis },
    );

    const users = await built.services.repo.listUsers({ status: 'active' });
    const devUser = users.find((u) => u.role === 'developer') ?? users[0];
    const otherUser = users.find((u) => u.userId !== devUser.userId);
    expect(devUser).toBeDefined();
    expect(otherUser).toBeDefined();

    // Enroll two devices for devUser so we can assert isCurrentDevice tagging
    const primary = await enrollDeviceDirectly({
      built,
      user: devUser,
      deviceName: 'workstation-primary',
      os: 'linux',
      arch: 'amd64',
    });
    const secondary = await enrollDeviceDirectly({
      built,
      user: devUser,
      deviceName: 'laptop-secondary',
      os: 'darwin',
      arch: 'arm64',
    });

    const nowMs = Date.now();
    const t1 = new Date(nowMs - 60_000).toISOString();
    const t2 = new Date(nowMs - 10_000).toISOString();
    const tProbe = new Date(nowMs - 5_000).toISOString();

    // Insert two real FinOps events for devUser (today)
    await built.services.repo.insertFinOpsEvent({
      eventId: 'evt-dev-real-1',
      requestId: 'req-dev-real-1',
      traceId: 'tr-dev-real-1',
      eventTs: t1,
      orgId: devUser.orgId,
      buId: devUser.buId,
      teamId: devUser.teamId,
      userId: devUser.userId,
      userEmail: devUser.email,
      clientSurface: 'antigravity-ide',
      requestedModel: 'gemini-4-neon',
      servedModel: 'gemini-4-hydrogen',
      provider: 'google',
      budgetAction: 'DOWNGRADE',
      triggeredScope: 'user_daily',
      wasDowngraded: true,
      inputTokens: 20_000, // 12,000 uncached + 8,000 cached
      cachedInputTokens: 8_000,
      outputTokens: 1_500,
      thinkingTokens: 500,
      costMicroUsd: 33_600,
      estimatedUsd: 0.0336,
      cacheSavingsUsd: 0.0114,
      latencyMs: 2_000,
      httpStatus: 200,
    });

    await built.services.repo.insertFinOpsEvent({
      eventId: 'evt-dev-real-2',
      requestId: 'req-dev-real-2',
      traceId: 'tr-dev-real-2',
      eventTs: t2,
      orgId: devUser.orgId,
      buId: devUser.buId,
      teamId: devUser.teamId,
      userId: devUser.userId,
      userEmail: devUser.email,
      clientSurface: 'antigravity-cli',
      requestedModel: 'gemini-4-hydrogen',
      servedModel: 'gemini-4-hydrogen',
      provider: 'google',
      budgetAction: 'ALLOW',
      triggeredScope: null,
      wasDowngraded: false,
      inputTokens: 10_000, // 5,000 uncached + 5,000 cached
      cachedInputTokens: 5_000,
      outputTokens: 1_000,
      thinkingTokens: 0,
      costMicroUsd: 15_375,
      estimatedUsd: 0.015375,
      cacheSavingsUsd: 0.007125,
      latencyMs: 1_000,
      httpStatus: 200,
    });

    // Insert a synthetic __agy_probe_* event for devUser — must be excluded from windows/models/recentRequests
    await built.services.repo.insertFinOpsEvent({
      eventId: 'evt-dev-probe-1',
      requestId: 'req-dev-probe-1',
      traceId: 'tr-dev-probe-1',
      eventTs: tProbe,
      orgId: devUser.orgId,
      buId: devUser.buId,
      teamId: devUser.teamId,
      userId: devUser.userId,
      userEmail: devUser.email,
      clientSurface: 'ops-model-preflight',
      requestedModel: '__agy_probe_deadbeef',
      servedModel: '__agy_probe_deadbeef',
      provider: 'google',
      budgetAction: 'ALLOW',
      triggeredScope: null,
      wasDowngraded: false,
      inputTokens: 99_999,
      cachedInputTokens: 0,
      outputTokens: 9_999,
      thinkingTokens: 0,
      costMicroUsd: 0,
      estimatedUsd: 0,
      cacheSavingsUsd: 0,
      latencyMs: 500,
      httpStatus: 200,
    });

    // Insert an event for another user — must never leak into devUser's usage
    await built.services.repo.insertFinOpsEvent({
      eventId: 'evt-other-user-1',
      requestId: 'req-other-user-1',
      traceId: 'tr-other-user-1',
      eventTs: t2,
      orgId: otherUser!.orgId,
      buId: otherUser!.buId,
      teamId: otherUser!.teamId,
      userId: otherUser!.userId,
      userEmail: otherUser!.email,
      clientSurface: 'antigravity-ide',
      requestedModel: 'gemini-4-argon',
      servedModel: 'gemini-4-argon',
      provider: 'google',
      budgetAction: 'ALLOW',
      triggeredScope: null,
      wasDowngraded: false,
      inputTokens: 500_000,
      cachedInputTokens: 0,
      outputTokens: 50_000,
      thinkingTokens: 0,
      costMicroUsd: 3_000_000,
      estimatedUsd: 3.0,
      cacheSavingsUsd: 0,
      latencyMs: 3_000,
      httpStatus: 200,
    });

    // Insert personal tool events (1 success + 1 error)
    await built.services.repo.insertToolUsageEvent({
      eventId: 'tev-dev-1',
      eventTs: t1,
      telemetrySource: 'client_otlp',
      eventKind: 'tool_execution',
      requestId: 'req-dev-real-1',
      traceId: 'tr-dev-real-1',
      conversationId: 'conv-1',
      trajectoryId: null,
      executionId: 'exec-1',
      toolCallId: 'tc-1',
      orgId: devUser.orgId,
      buId: devUser.buId,
      teamId: devUser.teamId,
      userId: devUser.userId,
      userEmail: devUser.email,
      clientSurface: 'antigravity-ide',
      clientVersion: '1.1.0',
      authMethod: 'broker_dpop',
      servedModel: 'gemini-4-hydrogen',
      toolName: 'read_file',
      toolCategory: 'filesystem',
      mcpServer: null,
      stepType: null,
      status: 'DONE',
      errorCode: null,
      durationMs: 42,
      argBytes: 128,
      resultBytes: 2048,
      resultEstTokens: 512,
      declaredToolCount: 12,
      toolSchemaEstTokens: 1200,
      attributedUsd: 0.001,
      generatorInvocations: 1,
      programmingLanguage: 'typescript',
      terminationReason: null,
    });
    await built.services.repo.insertToolUsageEvent({
      eventId: 'tev-dev-2',
      eventTs: t2,
      telemetrySource: 'client_otlp',
      eventKind: 'tool_execution',
      requestId: 'req-dev-real-2',
      traceId: 'tr-dev-real-2',
      conversationId: 'conv-1',
      trajectoryId: null,
      executionId: 'exec-2',
      toolCallId: 'tc-2',
      orgId: devUser.orgId,
      buId: devUser.buId,
      teamId: devUser.teamId,
      userId: devUser.userId,
      userEmail: devUser.email,
      clientSurface: 'antigravity-ide',
      clientVersion: '1.1.0',
      authMethod: 'broker_dpop',
      servedModel: 'gemini-4-hydrogen',
      toolName: 'read_file',
      toolCategory: 'filesystem',
      mcpServer: null,
      stepType: null,
      status: 'ERROR',
      errorCode: 'ENOENT',
      durationMs: 12,
      argBytes: 64,
      resultBytes: 64,
      resultEstTokens: 16,
      declaredToolCount: 12,
      toolSchemaEstTokens: 1200,
      attributedUsd: 0,
      generatorInvocations: 1,
      programmingLanguage: 'typescript',
      terminationReason: null,
    });

    // Fetch /api/v1/portal/me for comparison
    const devCookie = await buildSessionCookie(built, devUser);
    const portalRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: { cookie: devCookie },
    });
    expect(portalRes.statusCode).toBe(200);
    const portalMe = portalRes.json() as PortalMeResponse;

    // Fetch /api/v1/broker/me/usage with direct Bearer + DPoP proof
    const dpopProof = await createDpopProof({
      keyPair: primary.keyPair,
      method: 'GET',
      url: 'https://portal.example.test/api/v1/broker/me/usage',
      ath: computeAccessTokenHash(primary.accessToken),
    });

    const usageRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage?details=1',
      headers: {
        authorization: `Bearer ${primary.accessToken}`,
        dpop: dpopProof,
      },
    });
    expect(usageRes.statusCode).toBe(200);
    expect(usageRes.headers['cache-control']).toBe('no-store');
    const usage = usageRes.json() as BrokerPersonalUsageResponse;

    // User metadata & currency
    expect(usage.user.userId).toBe(devUser.userId);
    expect(usage.user.email).toBe(devUser.email);
    expect(usage.user.displayName).toBe(devUser.displayName);
    expect(usage.user.teamName).toBe(portalMe.team.name);
    expect(usage.user.buName).toBe(portalMe.bu.name);
    expect(usage.user.orgName).toBe(portalMe.org.name);
    expect(usage.user.role).toBe(devUser.role);
    expect(usage.currency).toEqual({
      code: portalMe.displayCurrency ?? 'USD',
      exchangeRateToUsd: portalMe.exchangeRateToUsd ?? 1,
    });

    // Limits match /api/v1/portal/me personal, team, and BU spend totals
    expect(usage.limits.monthly.scope).toBe('user_monthly');
    expect(usage.limits.monthly.label).toBe('Monthly Personal');
    expect(usage.limits.monthly.spendUsd).toBeCloseTo(portalMe.user.monthlySpendUsd, 4);
    expect(usage.limits.monthly.limitUsd).toBeCloseTo(portalMe.user.effectiveLimitUsd, 4);

    expect(usage.limits.daily.scope).toBe('user_daily');
    expect(usage.limits.daily.label).toBe('Daily Personal');
    expect(usage.limits.daily.spendUsd).toBeCloseTo(portalMe.user.dailySpendUsd, 4);
    expect(Date.parse(usage.limits.daily.resetAtIso)).toBeGreaterThan(Date.now());
    expect(Date.parse(usage.limits.monthly.resetAtIso)).toBeGreaterThan(Date.now());

    expect(usage.limits.teamMonthly.scope).toBe('team_monthly');
    expect(usage.limits.teamMonthly.label).toBe('Team Pool');
    expect(usage.limits.teamMonthly.spendUsd).toBeGreaterThanOrEqual(0);
    // /api/v1/portal/me redacts org & BU exact dollar totals for developer callers
    expect(portalMe.bu.monthlySpendUsd).toBe(0);
    expect(portalMe.bu.effectiveLimitUsd).toBe(0);
    expect(portalMe.org.monthlySpendUsd).toBe(0);
    expect(portalMe.org.effectiveLimitUsd).toBe(0);

    expect(usage.limits.buMonthly.scope).toBe('bu_monthly');
    expect(usage.limits.buMonthly.label).toBe('BU Pool');
    expect(usage.limits.buMonthly.spendUsd).toBeGreaterThanOrEqual(0);

    // Windows token anatomy strictly excludes __agy_probe_* and otherUser
    // Note: seed demo data may also have events for devUser, so verify our 2 real events are present and probe/otherUser are excluded!
    expect(usage.windows.today.totalTokens).toBe(
      usage.windows.today.inputTokens +
        usage.windows.today.cachedInputTokens +
        usage.windows.today.outputTokens +
        usage.windows.today.thinkingTokens,
    );
    expect(usage.windows.today.requestCount).toBeGreaterThanOrEqual(2);
    expect(usage.windows.today.cachedInputTokens).toBeGreaterThanOrEqual(13_000);
    expect(usage.windows.today.cacheSavedUsd).toBeGreaterThan(0);
    expect(usage.windows.today.avgTokensPerSec).toBeGreaterThan(0);
    expect(usage.dailyBurn14d).toHaveLength(14);
    expect(usage.topModels.some((m) => m.modelId.startsWith('__agy_probe_'))).toBe(false);
    expect(usage.topModels.some((m) => m.modelId === 'gemini-4-hydrogen')).toBe(true);

    // Top tools
    const readFileTool = usage.topTools.find((t) => t.toolName === 'read_file');
    expect(readFileTool).toBeDefined();
    expect(readFileTool!.invocations).toBeGreaterThanOrEqual(2);
    expect(readFileTool!.errorCount).toBeGreaterThanOrEqual(1);

    // Recent requests: newest first, normalized budgetAction, excludes probe & otherUser, computes tokensPerSec
    expect(usage.recentRequests.length).toBeGreaterThanOrEqual(2);
    expect(usage.recentRequests.length).toBeLessThanOrEqual(20);
    expect(usage.recentRequests.some((r) => r.requestId === 'req-dev-probe-1')).toBe(false);
    expect(usage.recentRequests.some((r) => r.requestId === 'req-other-user-1')).toBe(false);
    const req2 = usage.recentRequests.find((r) => r.requestId === 'req-dev-real-2');
    const req1 = usage.recentRequests.find((r) => r.requestId === 'req-dev-real-1');
    expect(req2).toMatchObject({
      requestId: 'req-dev-real-2',
      requestedModel: 'gemini-4-hydrogen',
      servedModel: 'gemini-4-hydrogen',
      budgetAction: 'allowed',
      inputTokens: 5_000,
      cachedInputTokens: 5_000,
      outputTokens: 1_000,
      thinkingTokens: 0,
      latencyMs: 1_000,
      tokensPerSec: 1_000,
      clientSurface: 'antigravity-cli',
      traceId: 'tr-dev-real-2',
    });
    expect(req1).toMatchObject({
      requestId: 'req-dev-real-1',
      requestedModel: 'gemini-4-neon',
      servedModel: 'gemini-4-hydrogen',
      budgetAction: 'downgraded',
      inputTokens: 12_000,
      cachedInputTokens: 8_000,
      outputTokens: 1_500,
      thinkingTokens: 500,
      latencyMs: 2_000,
      tokensPerSec: 1_000,
      clientSurface: 'antigravity-ide',
      traceId: 'tr-dev-real-1',
    });
    // Newest first ordering
    const idx2 = usage.recentRequests.findIndex((r) => r.requestId === 'req-dev-real-2');
    const idx1 = usage.recentRequests.findIndex((r) => r.requestId === 'req-dev-real-1');
    expect(idx2).toBeLessThan(idx1);

    // Devices list marks current device vs sibling
    expect(usage.devices.length).toBe(2);
    const currentDev = usage.devices.find((d) => d.deviceId === primary.device.deviceId);
    const siblingDev = usage.devices.find((d) => d.deviceId === secondary.device.deviceId);
    expect(currentDev?.isCurrentDevice).toBe(true);
    expect(siblingDev?.isCurrentDevice).toBe(false);

    // Links & syncedAt
    expect(usage.links.portalUrl).toBe('https://portal.example.test');
    expect(usage.links.topUpUrl).toBe('https://portal.example.test/?mode=portal&action=topup');
    expect(Number.isFinite(Date.parse(usage.syncedAt))).toBe(true);

    // Also verify RFC 9449 `Authorization: DPoP <token>` prefix works
    const dpopSchemeProof = await createDpopProof({
      keyPair: primary.keyPair,
      method: 'GET',
      url: 'https://portal.example.test/api/v1/broker/me/usage',
      ath: computeAccessTokenHash(primary.accessToken),
    });
    const dpopSchemeRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: {
        authorization: `DPoP ${primary.accessToken}`,
        dpop: dpopSchemeProof,
      },
    });
    expect(dpopSchemeRes.statusCode).toBe(200);
    expect((dpopSchemeRes.json() as BrokerPersonalUsageResponse).user.userId).toBe(devUser.userId);
  });

  it('supports IAP Gateway relay headers (X-AGY-Broker-Relay + X-AGY-Broker-Access-Token + /agy-broker/me/usage htu) and strictly ignores spoofed ?userId / ?email under OIDC_ENFORCE + gcp_identity', async () => {
    const { mockRedis } = createMockRedis();
    const relaySecret = 'test-broker-relay-secret-usage-1234';
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        oidcEnforce: true,
        seedMode: 'demo',
        sessionSecret: 'test-session-secret-broker-relay-usage-1234',
        citizenIdPepper: 'test-citizen-pepper-broker-relay-usage-1234',
        brokerRelaySecret: relaySecret,
        gatewayPublicHost: 'https://gateway.example.test',
        controlPlaneHost: 'https://portal.example.test',
      },
      { redisClient: mockRedis },
    );

    const users = await built.services.repo.listUsers({ status: 'active' });
    const devUser = users.find((u) => u.role === 'developer') ?? users[0];
    const adminUser = users.find((u) => u.role === 'org_admin' && u.userId !== devUser.userId) ?? users[1];
    expect(devUser).toBeDefined();
    expect(adminUser).toBeDefined();

    const enrolled = await enrollDeviceDirectly({
      built,
      user: devUser,
      deviceName: 'cloudtop-relayed',
    });

    // Workstation signs DPoP proof for Gateway relay URL `/agy-broker/me/usage`
    const relayDpop = await createDpopProof({
      keyPair: enrolled.keyPair,
      method: 'GET',
      url: 'https://gateway.example.test/agy-broker/me/usage',
      ath: computeAccessTokenHash(enrolled.accessToken),
    });

    const relayRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/broker/me/usage?userId=${encodeURIComponent(adminUser.userId)}&email=${encodeURIComponent(adminUser.email)}`,
      headers: {
        authorization: 'Bearer eyJhbGciOiJSUzI1NiJ9.eyJlbWFpbCI6ImdhdGV3YXktc2FAZXhhbXBsZS50ZXN0In0.fake-iap-sa-jwt',
        'x-agy-broker-relay': 'true',
        'x-agy-relay-secret': relaySecret,
        'x-agy-broker-access-token': enrolled.accessToken,
        'x-goog-authenticated-user-email': `accounts.google.com:${adminUser.email}`,
        dpop: relayDpop,
      },
    });
    expect(relayRes.statusCode).toBe(200);
    const body = relayRes.json() as BrokerPersonalUsageResponse;
    // Strictly returns verifiedToken.sub (devUser), NEVER spoofed query params or IAP header identity!
    expect(body.user.userId).toBe(devUser.userId);
    expect(body.user.email).toBe(devUser.email);
    expect(body.user.userId).not.toBe(adminUser.userId);

    // Relayed call missing X-AGY-Broker-Access-Token must NOT treat the IAP SA JWT as a broker token
    const missingRelayTokenRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: {
        authorization: 'Bearer eyJhbGciOiJSUzI1NiJ9.eyJlbWFpbCI6ImdhdGV3YXktc2FAZXhhbXBsZS50ZXN0In0.fake-iap-sa-jwt',
        'x-agy-broker-relay': 'true',
        'x-agy-relay-secret': relaySecret,
        dpop: relayDpop,
      },
    });
    expect(missingRelayTokenRes.statusCode).toBe(401);
    expect(missingRelayTokenRes.json().code).toBe('MISSING_BROKER_TOKEN');
  });

  it('rejects missing DPoP, wrong ath, wrong DPoP key thumbprint, replayed jti, revoked device, suspended user, and expired cohort', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'self_serve',
        seedMode: 'demo',
        sessionSecret: 'test-session-secret-broker-errors-1234',
        citizenIdPepper: 'test-citizen-pepper-broker-errors-1234',
        gatewayPublicHost: 'https://gateway.example.test',
        controlPlaneHost: 'https://portal.example.test',
      },
      { redisClient: mockRedis },
    );

    const users = await built.services.repo.listUsers({ status: 'active' });
    const devUser = users.find((u) => u.role === 'developer') ?? users[0];
    const enrolled = await enrollDeviceDirectly({
      built,
      user: devUser,
      deviceName: 'security-test-device',
    });

    // 1. Missing broker token -> 401 MISSING_BROKER_TOKEN
    const noTokenRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
    });
    expect(noTokenRes.statusCode).toBe(401);
    expect(noTokenRes.json().code).toBe('MISSING_BROKER_TOKEN');

    // 2. Missing DPoP header -> 401 MISSING_DPOP_HEADER
    const noDpopRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: { authorization: `Bearer ${enrolled.accessToken}` },
    });
    expect(noDpopRes.statusCode).toBe(401);
    expect(noDpopRes.json().code).toBe('MISSING_DPOP_HEADER');

    // 3. Missing ath claim -> 401 DPOP_ATH_MISMATCH
    const missingAthProof = await createDpopProof({
      keyPair: enrolled.keyPair,
      method: 'GET',
      url: 'https://portal.example.test/api/v1/broker/me/usage',
    });
    const missingAthRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: {
        authorization: `Bearer ${enrolled.accessToken}`,
        dpop: missingAthProof,
      },
    });
    expect(missingAthRes.statusCode).toBe(401);
    expect(missingAthRes.json().code).toBe('DPOP_ATH_MISMATCH');

    // 4. Wrong ath claim -> 401 DPOP_ATH_MISMATCH
    const wrongAthProof = await createDpopProof({
      keyPair: enrolled.keyPair,
      method: 'GET',
      url: 'https://portal.example.test/api/v1/broker/me/usage',
      ath: computeAccessTokenHash('agy_bt_wrong_token_value'),
    });
    const wrongAthRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: {
        authorization: `Bearer ${enrolled.accessToken}`,
        dpop: wrongAthProof,
      },
    });
    expect(wrongAthRes.statusCode).toBe(401);
    expect(wrongAthRes.json().code).toBe('DPOP_ATH_MISMATCH');

    // 5. Wrong DPoP key thumbprint (attacker signs with their own P-256 key) -> 401 DPOP_THUMBPRINT_MISMATCH
    const attackerKey = generateDeviceKeyPair();
    const wrongKeyProof = await createDpopProof({
      keyPair: attackerKey,
      method: 'GET',
      url: 'https://portal.example.test/api/v1/broker/me/usage',
      ath: computeAccessTokenHash(enrolled.accessToken),
    });
    const wrongKeyRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: {
        authorization: `Bearer ${enrolled.accessToken}`,
        dpop: wrongKeyProof,
      },
    });
    expect(wrongKeyRes.statusCode).toBe(401);
    expect(wrongKeyRes.json().code).toBe('DPOP_THUMBPRINT_MISMATCH');

    // 6. Wrong htm (POST instead of GET) -> 401 DPOP_HTM_MISMATCH
    const wrongHtmProof = await createDpopProof({
      keyPair: enrolled.keyPair,
      method: 'POST',
      url: 'https://portal.example.test/api/v1/broker/me/usage',
      ath: computeAccessTokenHash(enrolled.accessToken),
    });
    const wrongHtmRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: {
        authorization: `Bearer ${enrolled.accessToken}`,
        dpop: wrongHtmProof,
      },
    });
    expect(wrongHtmRes.statusCode).toBe(401);
    expect(wrongHtmRes.json().code).toBe('DPOP_HTM_MISMATCH');

    // 7. Replayed jti -> first succeeds (200), second fails (401 DPOP_REPLAY)
    const replayProof = await createDpopProof({
      keyPair: enrolled.keyPair,
      method: 'GET',
      url: 'https://portal.example.test/api/v1/broker/me/usage',
      jti: 'fixed-replay-jti-001',
      ath: computeAccessTokenHash(enrolled.accessToken),
    });
    const firstOk = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: {
        authorization: `Bearer ${enrolled.accessToken}`,
        dpop: replayProof,
      },
    });
    expect(firstOk.statusCode).toBe(200);

    const replayFail = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: {
        authorization: `Bearer ${enrolled.accessToken}`,
        dpop: replayProof,
      },
    });
    expect(replayFail.statusCode).toBe(401);
    expect(replayFail.json().code).toBe('DPOP_REPLAY');

    // 8. Expired cohort -> 403 COHORT_EXPIRED
    await built.services.repo.updateTeam(devUser.teamId, {
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const expiredCohortProof = await createDpopProof({
      keyPair: enrolled.keyPair,
      method: 'GET',
      url: 'https://portal.example.test/api/v1/broker/me/usage',
      ath: computeAccessTokenHash(enrolled.accessToken),
    });
    const expiredCohortRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: {
        authorization: `Bearer ${enrolled.accessToken}`,
        dpop: expiredCohortProof,
      },
    });
    expect(expiredCohortRes.statusCode).toBe(403);
    expect(expiredCohortRes.json().code).toBe('COHORT_EXPIRED');

    // Restore team cohort expiry
    await built.services.repo.updateTeam(devUser.teamId, { expiresAt: null });

    // 9. Suspended user -> 403 USER_INACTIVE
    await built.services.repo.updateUser(devUser.userId, { status: 'suspended' });
    const suspendedProof = await createDpopProof({
      keyPair: enrolled.keyPair,
      method: 'GET',
      url: 'https://portal.example.test/api/v1/broker/me/usage',
      ath: computeAccessTokenHash(enrolled.accessToken),
    });
    const suspendedRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: {
        authorization: `Bearer ${enrolled.accessToken}`,
        dpop: suspendedProof,
      },
    });
    expect(suspendedRes.statusCode).toBe(403);
    expect(suspendedRes.json().code).toBe('USER_INACTIVE');

    // Restore active user
    await built.services.repo.updateUser(devUser.userId, { status: 'active' });

    // 10. Revoked device -> 401 DEVICE_REVOKED
    await built.services.repo.revokeEnrolledDevice(enrolled.device.deviceId, 'admin_revoked');
    const revokedProof = await createDpopProof({
      keyPair: enrolled.keyPair,
      method: 'GET',
      url: 'https://portal.example.test/api/v1/broker/me/usage',
      ath: computeAccessTokenHash(enrolled.accessToken),
    });
    const revokedRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: {
        authorization: `Bearer ${enrolled.accessToken}`,
        dpop: revokedProof,
      },
    });
    expect(revokedRes.statusCode).toBe(401);
    expect(revokedRes.json().code).toBe('DEVICE_REVOKED');
  });
});
