import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { SignJWT } from 'jose';
import type { Redis } from 'ioredis';
import {
  DEFAULT_OPS_SETTINGS,
  OpsCapabilitiesSchema,
  OpsSettingsSchema,
  PendingDeviceEnrollmentInfoSchema,
  UpdateOpsSettingsInputSchema,
  isModelVisibleToUser,
  type EcP256PublicJwk,
  type UserRole,
} from '@agy/shared';
import { DEFAULT_CLIENT_LATEST_VERSION } from '../config.js';
import { SqliteControlPlaneRepository } from '../db/repository.js';
import { computeAccessTokenHash, computeJwkThumbprint } from '../services/brokerCrypto.js';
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
  thumbprint: string;
}

function generateDeviceKeyPair(): DeviceKeyPair {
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
  return { privateKey, publicJwk, thumbprint: computeJwkThumbprint(publicJwk) };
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

async function makeSessionCookie(
  built: BuiltApp,
  user: { userId: string; email: string; role: UserRole },
): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

async function startEnrollment(built: BuiltApp, deviceName: string, kp = generateDeviceKeyPair()) {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const startRes = await built.app.inject({
    method: 'POST',
    url: '/api/v1/broker/device/start',
    payload: {
      deviceName,
      os: 'darwin',
      arch: 'arm64',
      clientVersion: '1.6.0',
      publicJwk: kp.publicJwk,
      codeChallenge,
    },
  });
  expect(startRes.statusCode).toBe(200);
  return {
    kp,
    codeVerifier,
    enrollmentId: startRes.json().enrollmentId as string,
    userCode: startRes.json().userCode as string,
  };
}

async function enrollDevice(built: BuiltApp, cookie: string, deviceName: string) {
  const started = await startEnrollment(built, deviceName);
  const approveRes = await built.app.inject({
    method: 'POST',
    url: '/api/v1/broker/device/approve',
    headers: { cookie },
    payload: { enrollmentId: started.enrollmentId, userCode: started.userCode },
  });
  expect(approveRes.statusCode).toBe(200);
  const pollRes = await built.app.inject({
    method: 'GET',
    url: `/api/v1/broker/device/poll?enrollmentId=${encodeURIComponent(started.enrollmentId)}`,
  });
  expect(pollRes.statusCode).toBe(200);
  const completeRes = await built.app.inject({
    method: 'POST',
    url: '/api/v1/broker/device/complete',
    headers: {
      dpop: await createDpopProof({
        keyPair: started.kp,
        method: 'POST',
        url: 'https://portal.example.test/api/v1/broker/device/complete',
      }),
    },
    payload: {
      enrollmentId: started.enrollmentId,
      exchangeCode: pollRes.json().exchangeCode,
      codeVerifier: started.codeVerifier,
    },
  });
  expect(completeRes.statusCode).toBe(200);
  return {
    kp: started.kp,
    body: completeRes.json() as Record<string, unknown>,
    deviceId: completeRes.json().deviceId as string,
    accessToken: completeRes.json().accessToken as string,
    refreshToken: completeRes.json().refreshToken as string,
  };
}

describe('Release 2: Connections that hold (A10, A11, C3, C7, C9)', () => {
  let built: BuiltApp | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    if (built) {
      await built.app.close();
      built = null;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function makeTempSqlitePath(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-r2-'));
    tempDirs.push(dir);
    return path.join(dir, 'control-plane.db');
  }

  it('A10: includes pilot models assigned to any of the user teams in isModelVisibleToUser and broker token', async () => {
    const pilotModel = {
      modelId: 'pilot-secondary',
      enabled: true,
      lifecycleStatus: 'pilot' as const,
      lastLiveTestStatus: 'passed' as const,
      routeSyncStatus: 'synced' as const,
      pilotTeamIds: ['team-beta'],
    };
    expect(isModelVisibleToUser(pilotModel, { teamId: 'team-alpha' })).toBe(false);
    expect(
      isModelVisibleToUser(pilotModel, { teamId: 'team-alpha', teamIds: ['team-alpha', 'team-beta'] }),
    ).toBe(true);
    expect(
      isModelVisibleToUser(pilotModel, { teamIds: [' team-beta '] }),
    ).toBe(true);
    expect(
      isModelVisibleToUser(pilotModel, {
        teamId: 'team-alpha',
        teamIds: ['team-beta'],
        allowPilot: false,
      }),
    ).toBe(false);
    expect(
      isModelVisibleToUser({ ...pilotModel, pilotTeamIds: [] }, { teamIds: ['team-beta'] }),
    ).toBe(false);

    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: makeTempSqlitePath(),
        authMode: 'self_serve',
        seedMode: 'demo',
        sessionSecret: 'test-session-secret-r2-a10-1234567890',
        citizenIdPepper: 'test-citizen-pepper-r2-a10-1234567890',
        gatewayPublicHost: 'https://gateway.example.test',
        controlPlaneHost: 'https://portal.example.test',
      },
      { redisClient: mockRedis },
    );

    const users = await built.services.repo.listUsers({ status: 'active' });
    const dev = users.find((u) => u.role === 'developer') ?? users[0]!;
    const secondaryTeam = await built.services.repo.createTeam({
      orgId: dev.orgId,
      buId: dev.buId,
      name: 'Pilot Beta',
      managerEmail: 'mgr@example.test',
    });
    const otherTeam = await built.services.repo.createTeam({
      orgId: dev.orgId,
      buId: dev.buId,
      name: 'Pilot Gamma',
      managerEmail: 'mgr@example.test',
    });

    await built.services.repo.createModel({
      modelId: 'pilot-beta-model',
      displayName: 'Pilot Beta Model',
      provider: 'google',
      tier: 'pro',
      enabled: true,
      lifecycleStatus: 'pilot',
      pilotTeamIds: [secondaryTeam.teamId],
      inputUsdPer1m: 1,
      outputUsdPer1m: 2,
    });
    await built.services.repo.createModel({
      modelId: 'pilot-gamma-model',
      displayName: 'Pilot Gamma Model',
      provider: 'google',
      tier: 'pro',
      enabled: true,
      lifecycleStatus: 'pilot',
      pilotTeamIds: [otherTeam.teamId],
      inputUsdPer1m: 1,
      outputUsdPer1m: 2,
    });

    await built.services.repo.upsertUserMembership({
      userId: dev.userId,
      orgId: dev.orgId,
      buId: dev.buId,
      teamId: secondaryTeam.teamId,
      membershipType: 'secondary',
      source: 'manual',
    });

    const devCookie = await makeSessionCookie(built, dev);
    const enrolled = await enrollDevice(built, devCookie, 'Laptop A10');
    const enrolledIds = (enrolled.body.allowedModels as Array<{ modelId: string }>).map(
      (m) => m.modelId,
    );
    expect(enrolledIds).toContain('pilot-beta-model');
    expect(enrolledIds).not.toContain('pilot-gamma-model');

    const refreshRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: {
        dpop: await createDpopProof({
          keyPair: enrolled.kp,
          method: 'POST',
          url: 'https://portal.example.test/api/v1/broker/token',
        }),
      },
      payload: { deviceId: enrolled.deviceId, refreshToken: enrolled.refreshToken },
    });
    expect(refreshRes.statusCode).toBe(200);
    const refreshedIds = (refreshRes.json().allowedModels as Array<{ modelId: string }>).map(
      (m) => m.modelId,
    );
    expect(refreshedIds).toContain('pilot-beta-model');
    expect(refreshedIds).not.toContain('pilot-gamma-model');
  });

  it('A11: evicts least-recently-used device, previews eviction on pending lookup, and includes revokeReason on 401 DEVICE_REVOKED', async () => {
    const dbPath = makeTempSqlitePath();
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: dbPath,
        authMode: 'self_serve',
        seedMode: 'demo',
        sessionSecret: 'test-session-secret-r2-a11-1234567890',
        citizenIdPepper: 'test-citizen-pepper-r2-a11-1234567890',
        gatewayPublicHost: 'https://gateway.example.test',
        controlPlaneHost: 'https://portal.example.test',
      },
      { redisClient: mockRedis },
    );

    await built.services.repo.upsertOpsSettings({
      maxDevicesPerUser: 2,
      brokerRefreshTokenTtlDays: 21,
    });
    const users = await built.services.repo.listUsers({ status: 'active' });
    const dev = users.find((u) => u.role === 'developer') ?? users[0]!;
    const devCookie = await makeSessionCookie(built, dev);

    const devA = await enrollDevice(built, devCookie, 'Older Active Laptop');
    const pendingBelowLimit = await startEnrollment(built, 'Second Laptop');
    const previewBelow = await built.app.inject({
      method: 'GET',
      url: `/api/v1/broker/device/pending?enrollmentId=${encodeURIComponent(pendingBelowLimit.enrollmentId)}`,
      headers: { cookie: devCookie },
    });
    expect(previewBelow.statusCode).toBe(200);
    const parsedBelow = PendingDeviceEnrollmentInfoSchema.parse(previewBelow.json());
    expect(parsedBelow.maxDevicesPerUser).toBe(2);
    expect(parsedBelow.activeDeviceCount).toBe(1);
    expect(parsedBelow.willSignOutDevices).toEqual([]);

    const devB = await enrollDevice(built, devCookie, 'Newer Idle Laptop');

    // Make devA older by created_at, but MORE recently seen than devB.
    const sql = new DatabaseSync(dbPath);
    try {
      sql
        .prepare('UPDATE enrolled_devices SET created_at = ?, last_seen_at = ? WHERE device_id = ?')
        .run('2026-12-01T00:00:00.000Z', '2026-12-20T00:00:00.000Z', devA.deviceId);
      sql
        .prepare('UPDATE enrolled_devices SET created_at = ?, last_seen_at = ? WHERE device_id = ?')
        .run('2026-12-10T00:00:00.000Z', '2026-12-12T00:00:00.000Z', devB.deviceId);
    } finally {
      sql.close();
    }

    const pendingThird = await startEnrollment(built, 'Third Laptop');
    const previewAtLimit = await built.app.inject({
      method: 'GET',
      url: `/api/v1/broker/device/pending?enrollmentId=${encodeURIComponent(pendingThird.enrollmentId)}`,
      headers: { cookie: devCookie },
    });
    expect(previewAtLimit.statusCode).toBe(200);
    const parsedAtLimit = PendingDeviceEnrollmentInfoSchema.parse(previewAtLimit.json());
    expect(parsedAtLimit.maxDevicesPerUser).toBe(2);
    expect(parsedAtLimit.activeDeviceCount).toBe(2);
    expect(parsedAtLimit.willSignOutDevices).toEqual([
      {
        deviceId: devB.deviceId,
        deviceName: 'Newer Idle Laptop',
        os: 'darwin',
        arch: 'arm64',
        lastSeenAt: '2026-12-12T00:00:00.000Z',
      },
    ]);

    // Enroll third device -> devB (least recently used) must be evicted, NOT devA.
    const devC = await enrollDevice(built, devCookie, 'Third Laptop');
    expect((await built.services.repo.getEnrolledDevice(devA.deviceId))?.status).toBe('active');
    expect((await built.services.repo.getEnrolledDevice(devB.deviceId))?.status).toBe('revoked');
    expect((await built.services.repo.getEnrolledDevice(devC.deviceId))?.status).toBe('active');

    const evictedRefresh = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: {
        dpop: await createDpopProof({
          keyPair: devB.kp,
          method: 'POST',
          url: 'https://portal.example.test/api/v1/broker/token',
        }),
      },
      payload: { deviceId: devB.deviceId, refreshToken: devB.refreshToken },
    });
    expect(evictedRefresh.statusCode).toBe(401);
    expect(evictedRefresh.json()).toMatchObject({
      code: 'DEVICE_REVOKED',
      revokeReason: 'max_devices_exceeded',
      maxDevicesPerUser: 2,
      refreshTokenTtlDays: 21,
    });

    // Admin revocation reason is surfaced verbatim.
    await built.services.repo.revokeEnrolledDevice(devA.deviceId, 'admin_revoked');
    const adminRevokedRefresh = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: {
        dpop: await createDpopProof({
          keyPair: devA.kp,
          method: 'POST',
          url: 'https://portal.example.test/api/v1/broker/token',
        }),
      },
      payload: { deviceId: devA.deviceId, refreshToken: devA.refreshToken },
    });
    expect(adminRevokedRefresh.statusCode).toBe(401);
    expect(adminRevokedRefresh.json()).toMatchObject({
      code: 'DEVICE_REVOKED',
      revokeReason: 'admin_revoked',
      maxDevicesPerUser: 2,
      refreshTokenTtlDays: 21,
    });

    // Active device past refresh_expires_at reports inactivity_expired.
    const sql2 = new DatabaseSync(dbPath);
    try {
      sql2
        .prepare('UPDATE enrolled_devices SET refresh_expires_at = ? WHERE device_id = ?')
        .run('2020-01-01T00:00:00.000Z', devC.deviceId);
    } finally {
      sql2.close();
    }
    const expiredRefresh = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: {
        dpop: await createDpopProof({
          keyPair: devC.kp,
          method: 'POST',
          url: 'https://portal.example.test/api/v1/broker/token',
        }),
      },
      payload: { deviceId: devC.deviceId, refreshToken: devC.refreshToken },
    });
    expect(expiredRefresh.statusCode).toBe(401);
    expect(expiredRefresh.json()).toMatchObject({
      code: 'DEVICE_REVOKED',
      revokeReason: 'inactivity_expired',
      maxDevicesPerUser: 2,
      refreshTokenTtlDays: 21,
    });
  });

  it('C7/C9/C3: validates, persists, syncs, exports/imports copilot model settings and exposes copilotSettings + modelPricing', async () => {
    expect(DEFAULT_OPS_SETTINGS.copilotDefaultModelId).toBeNull();
    expect(DEFAULT_OPS_SETTINGS.copilotSmallTaskModelId).toBe('gemini-4-hydrogen');
    expect(UpdateOpsSettingsInputSchema.parse({ copilotDefaultModelId: '   ' })).toEqual({
      copilotDefaultModelId: null,
    });
    expect(UpdateOpsSettingsInputSchema.parse({ cacheTargetPct: 65 })).toEqual({
      cacheTargetPct: 65,
    });
    expect(
      UpdateOpsSettingsInputSchema.safeParse({ copilotDefaultModelId: 'a'.repeat(129) }).success,
    ).toBe(false);
    expect(
      UpdateOpsSettingsInputSchema.safeParse({ copilotSmallTaskModelId: 'a'.repeat(128) }).success,
    ).toBe(true);

    const { copilotSmallTaskModelId: _omitSmall, ...legacyOps } = DEFAULT_OPS_SETTINGS;
    expect(
      OpsSettingsSchema.parse({ ...legacyOps, updatedAt: '2026-12-31T00:00:00.000Z' })
        .copilotSmallTaskModelId,
    ).toBe('gemini-4-hydrogen');
    expect(
      OpsSettingsSchema.parse({
        ...DEFAULT_OPS_SETTINGS,
        copilotSmallTaskModelId: null,
        updatedAt: '2026-12-31T00:00:00.000Z',
      }).copilotSmallTaskModelId,
    ).toBeNull();

    const dbPath = makeTempSqlitePath();
    const { mockRedis, hashes } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: dbPath,
        authMode: 'self_serve',
        seedMode: 'none',
        sessionSecret: 'test-session-secret-r2-c7-1234567890',
        citizenIdPepper: 'test-citizen-pepper-r2-c7-1234567890',
        gatewayPublicHost: 'https://gateway.example.test',
        controlPlaneHost: 'https://portal.example.test',
      },
      { redisClient: mockRedis },
    );

    const org = await built.services.repo.createOrganization({ name: 'Acme' });
    const bu = await built.services.repo.createBusinessUnit({ orgId: org.orgId, name: 'Eng' });
    const team = await built.services.repo.createTeam({
      orgId: org.orgId,
      buId: bu.buId,
      name: 'Core',
      managerEmail: 'mgr@example.test',
    });
    const admin = await built.services.repo.createUser({
      email: 'admin@example.test',
      displayName: 'Admin',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      role: 'org_admin',
    });
    const adminCookie = await makeSessionCookie(built, admin);

    // Patching an unrelated field succeeds even on an empty catalog where 'gemini-4-hydrogen' is absent.
    const unrelatedRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: { cacheTargetPct: 68 },
    });
    expect(unrelatedRes.statusCode).toBe(200);
    expect(unrelatedRes.json()).toMatchObject({
      copilotDefaultModelId: null,
      copilotSmallTaskModelId: 'gemini-4-hydrogen',
    });
    expect(hashes.get('agy:ops:settings')).toMatchObject({
      copilot_default_model_id: '',
      copilot_small_task_model_id: 'gemini-4-hydrogen',
    });

    // Re-sending the unchanged saved default (gemini-4-hydrogen) when not in catalog still succeeds.
    const unchangedMissing = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: { copilotSmallTaskModelId: 'gemini-4-hydrogen', cacheTargetPct: 67 },
    });
    expect(unchangedMissing.statusCode).toBe(200);

    // Explicitly patching missing models fails with 400 MODEL_NOT_FOUND.
    const missingDefault = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: { copilotDefaultModelId: 'does-not-exist' },
    });
    expect(missingDefault.statusCode).toBe(400);
    expect(missingDefault.json().code).toBe('MODEL_NOT_FOUND');

    const missingSmall = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: { copilotSmallTaskModelId: 'does-not-exist' },
    });
    expect(missingSmall.statusCode).toBe(400);
    expect(missingSmall.json().code).toBe('MODEL_NOT_FOUND');

    // Seed enabled and disabled models.
    await built.services.repo.createModel({
      modelId: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      provider: 'google',
      tier: 'pro',
      enabled: true,
      inputUsdPer1m: 3.0,
      outputUsdPer1m: 15.0,
      cachedInputUsdPer1m: 0.15,
      thinkingOutputUsdPer1m: 15.0,
      cacheWriteUsdPer1m: 3.75,
      cacheWriteEffectiveAt: '2027-01-12T00:00:00Z',
      longContextThreshold: 1_000_000,
      longContextMultiplier: 1.0,
    });
    await built.services.repo.createModel({
      modelId: 'fast-model',
      displayName: 'Fast Model',
      provider: 'google',
      tier: 'flash',
      enabled: true,
      inputUsdPer1m: 0.5,
      outputUsdPer1m: 2.0,
      cachedInputUsdPer1m: 0.05,
      thinkingOutputUsdPer1m: 2.0,
      longContextThreshold: 200_000,
      longContextMultiplier: 1.0,
    });
    await built.services.repo.createModel({
      modelId: 'disabled-model',
      displayName: 'Disabled Model',
      provider: 'google',
      tier: 'pro',
      enabled: false,
      inputUsdPer1m: 9.0,
      outputUsdPer1m: 18.0,
    });

    const setRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: { copilotDefaultModelId: ' gemini-4-neon ', copilotSmallTaskModelId: 'fast-model' },
    });
    expect(setRes.statusCode).toBe(200);
    expect(setRes.json()).toMatchObject({
      copilotDefaultModelId: 'gemini-4-neon',
      copilotSmallTaskModelId: 'fast-model',
    });
    expect(hashes.get('agy:ops:settings')).toMatchObject({
      copilot_default_model_id: 'gemini-4-neon',
      copilot_small_task_model_id: 'fast-model',
    });

    const capsRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/capabilities',
      headers: { cookie: adminCookie },
    });
    expect(capsRes.statusCode).toBe(200);
    const caps = OpsCapabilitiesSchema.parse(capsRes.json());
    expect(caps.copilotDefaultModelId).toBe('gemini-4-neon');
    expect(caps.copilotSmallTaskModelId).toBe('fast-model');

    // Verify broker token refresh and /broker/me/usage expose copilotSettings and modelPricing.
    const enrolled = await enrollDevice(built, adminCookie, 'Admin Laptop');
    expect(enrolled.body.copilotSettings).toEqual({
      enabled: true,
      defaultModelId: 'gemini-4-neon',
      smallTaskModelId: 'fast-model',
    });

    const tokenRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: {
        dpop: await createDpopProof({
          keyPair: enrolled.kp,
          method: 'POST',
          url: 'https://portal.example.test/api/v1/broker/token',
        }),
      },
      payload: { deviceId: enrolled.deviceId, refreshToken: enrolled.refreshToken },
    });
    expect(tokenRes.statusCode).toBe(200);
    expect(tokenRes.json().copilotSettings).toEqual({
      enabled: true,
      defaultModelId: 'gemini-4-neon',
      smallTaskModelId: 'fast-model',
    });

    const accessToken = tokenRes.json().accessToken as string;
    const usageRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: {
        authorization: `Bearer ${accessToken}`,
        dpop: await createDpopProof({
          keyPair: enrolled.kp,
          method: 'GET',
          url: 'https://portal.example.test/api/v1/broker/me/usage',
          ath: computeAccessTokenHash(accessToken),
        }),
      },
    });
    expect(usageRes.statusCode).toBe(200);
    expect(usageRes.json().copilotSettings).toEqual({
      enabled: true,
      defaultModelId: 'gemini-4-neon',
      smallTaskModelId: 'fast-model',
    });
    expect(usageRes.json().modelPricing).toEqual({
      'gemini-4-neon': {
        inputUsdPer1m: 3.0,
        outputUsdPer1m: 15.0,
        cachedInputUsdPer1m: 0.15,
        thinkingOutputUsdPer1m: 15.0,
        cacheWriteUsdPer1m: 3.75,
        cacheWriteEffectiveAt: '2027-01-12T00:00:00Z',
        longContextThreshold: 1_000_000,
        longContextMultiplier: 1.0,
      },
      'fast-model': {
        inputUsdPer1m: 0.5,
        outputUsdPer1m: 2.0,
        cachedInputUsdPer1m: 0.05,
        thinkingOutputUsdPer1m: 2.0,
        cacheWriteUsdPer1m: null,
        cacheWriteEffectiveAt: null,
        longContextThreshold: 200_000,
        longContextMultiplier: 1.0,
      },
    });

    // Clear both to null and confirm null sticks across unrelated update and export/import.
    const clearRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: { copilotDefaultModelId: '', copilotSmallTaskModelId: null },
    });
    expect(clearRes.statusCode).toBe(200);
    expect(clearRes.json()).toMatchObject({
      copilotDefaultModelId: null,
      copilotSmallTaskModelId: null,
    });
    expect(hashes.get('agy:ops:settings')).toMatchObject({
      copilot_default_model_id: '',
      copilot_small_task_model_id: '',
    });

    const keepNullRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: { cacheTargetPct: 71 },
    });
    expect(keepNullRes.statusCode).toBe(200);
    expect(keepNullRes.json().copilotSmallTaskModelId).toBeNull();

    const exportRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/export-config',
      headers: { cookie: adminCookie },
    });
    expect(exportRes.statusCode).toBe(200);
    const exported = exportRes.json();
    expect(exported.opsSettings.copilotDefaultModelId).toBeNull();
    expect(exported.opsSettings.copilotSmallTaskModelId).toBeNull();

    // Set a value, then re-import the exported explicit nulls -> nulls are restored.
    await built.services.repo.upsertOpsSettings({
      copilotDefaultModelId: 'gemini-4-neon',
      copilotSmallTaskModelId: 'fast-model',
    });
    const importRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/ops/import-config',
      headers: { cookie: adminCookie },
      payload: { config: { schemaVersion: '1.0', opsSettings: exported.opsSettings } },
    });
    expect(importRes.statusCode).toBe(200);
    const afterImport = await built.services.repo.getOpsSettings();
    expect(afterImport.copilotDefaultModelId).toBeNull();
    expect(afterImport.copilotSmallTaskModelId).toBeNull();

    // Importing an older config that omits the fields preserves existing values.
    await built.services.repo.upsertOpsSettings({ copilotSmallTaskModelId: 'fast-model' });
    const importLegacyRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/ops/import-config',
      headers: { cookie: adminCookie },
      payload: { config: { schemaVersion: '1.0', opsSettings: { cacheTargetPct: 73 } } },
    });
    expect(importLegacyRes.statusCode).toBe(200);
    expect((await built.services.repo.getOpsSettings()).copilotSmallTaskModelId).toBe('fast-model');
  });

  it('migrates SQLite ops_settings columns and keeps PostgreSQL schema/placeholders consistent', async () => {
    const dbPath = makeTempSqlitePath();
    const repo = new SqliteControlPlaneRepository(dbPath);
    await repo.init();
    await repo.upsertOpsSettings({
      copilotDefaultModelId: 'gemini-4-neon',
      copilotSmallTaskModelId: null,
    });
    await repo.close();

    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb.exec('ALTER TABLE ops_settings DROP COLUMN copilot_default_model_id');
      rawDb.exec('ALTER TABLE ops_settings DROP COLUMN copilot_small_task_model_id');
    } finally {
      rawDb.close();
    }

    const upgraded = new SqliteControlPlaneRepository(dbPath);
    await upgraded.init();
    try {
      const settings = await upgraded.getOpsSettings();
      expect(settings.copilotDefaultModelId).toBeNull();
      expect(settings.copilotSmallTaskModelId).toBe('gemini-4-hydrogen');
    } finally {
      await upgraded.close();
    }

    const schemaSql = fs.readFileSync(new URL('../../../../db/schema.sql', import.meta.url), 'utf8');
    expect(schemaSql).toContain('ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS copilot_default_model_id TEXT;');
    expect(schemaSql).toContain(
      "ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS copilot_small_task_model_id TEXT DEFAULT 'gemini-4-hydrogen';",
    );

    const pgSrc = fs.readFileSync(new URL('../db/pgRepository.ts', import.meta.url), 'utf8');
    const insertMatch = pgSrc.match(
      /INSERT INTO ops_settings \(([\s\S]*?)\) VALUES \(([\s\S]*?)\)\s*ON CONFLICT \(id\) DO UPDATE SET[\s\S]*?RETURNING \*`,\s*\[([\s\S]*?)\],\s*\);/,
    );
    expect(insertMatch).not.toBeNull();
    const cols = insertMatch![1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const placeholders = Array.from(insertMatch![2].matchAll(/\$(\d+)/g)).map((m) => Number(m[1]));
    expect(placeholders).toEqual(Array.from({ length: 72 }, (_, i) => i + 1));
    // 'default' for id and NOW() for updated_at account for the other 2 columns.
    expect(cols.length).toBe(placeholders.length + 2);
  });

  it('bumps server-side client version to 2.0.0 and updates leftover observability friendly_name', () => {
    expect(DEFAULT_CLIENT_LATEST_VERSION).toBe('2.0.0');
    const dockerfile = fs.readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8');
    expect(dockerfile.match(/ARG AGY_CONNECT_VERSION=2\.0\.0/g)).toHaveLength(2);

    const obsTf = fs.readFileSync(
      new URL('../../../../infra/terraform/modules/observability/main.tf', import.meta.url),
      'utf8',
    );
    expect(obsTf).toContain('AI Enterprise Gateway Tool & Agentic Usage Events');
    expect(obsTf).not.toContain('Antigravity Tool & Agentic Usage Events');
    expect(obsTf).toContain('Vertex AI / Antigravity PAYG');
  });
});
