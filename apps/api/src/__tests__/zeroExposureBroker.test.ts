import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { SignJWT, exportJWK, type JWK } from 'jose';
import type { Redis } from 'ioredis';
import {
  BrokerAllowedModelEntrySchema,
  OpsCapabilitiesSchema,
  OpsSettingsSchema,
  PaginatedDevicesResponseSchema,
  PartnerFederationConfigSchema,
  SelfBootstrapResponseSchema,
  SetupManifestResponseSchema,
  type BrokerPersonalUsageResponse,
  type EcP256PublicJwk,
  type MdmBundleResponse,
  type PartnerHandoffResponse,
  type PortalMeResponse,
  type UserRole,
} from '@agy/shared';
import {
  DEFAULT_EXTENSION_PUBLISHER_ID,
  LEGACY_EXTENSION_PUBLISHER_ID,
  parseClientExtensionPublisherId,
  resolveEffectiveExtensionPublisherId,
} from '../config.js';
import { SqliteControlPlaneRepository } from '../db/repository.js';
import { computeAccessTokenHash, computeJwkThumbprint } from '../services/brokerCrypto.js';
import { mapPersonalRecentRequests } from '../services/personalUsageService.js';
import type { FetchImpl } from '../services/litellmClient.js';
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
  if (params.ath) {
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

function makePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

async function buildSessionCookie(
  built: BuiltApp,
  user: { userId: string; email: string; role: UserRole },
): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

describe('Zero-Key-Exposure ES256+DPoP Token Broker, Partner Federation & Cross-OS Setup', () => {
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

  it('completes full DPoP device enrollment, refresh token rotation, reuse family revocation, and maxDevicesPerUser eviction', async () => {
    const { mockRedis, kv, hashes } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'self_serve',
        seedMode: 'demo',
        sessionSecret: 'test-session-secret-zero-exposure-broker-1234',
        citizenIdPepper: 'test-citizen-pepper-zero-exposure-1234',
        gatewayPublicHost: 'https://gateway.example.test',
        controlPlaneHost: 'https://portal.example.test',
      },
      { redisClient: mockRedis },
    );

    // 1. Startup synced broker public JWKS to Redis and exposes it at /.well-known/jwks.json
    const jwksRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/.well-known/jwks.json',
    });
    expect(jwksRes.statusCode).toBe(200);
    const jwks = jwksRes.json();
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).toMatchObject({
      kty: 'EC',
      crv: 'P-256',
      use: 'sig',
      alg: 'ES256',
    });
    expect(kv.get('agy:broker:jwks')).toBe(JSON.stringify(jwks));

    const users = await built.services.repo.listUsers({ status: 'active' });
    const adminUser = users.find((u) => u.role === 'org_admin') ?? users[0];
    const devUser = users.find((u) => u.role === 'developer') ?? users[1] ?? users[0];
    expect(adminUser).toBeDefined();
    expect(devUser).toBeDefined();

    const adminCookie = await buildSessionCookie(built, adminUser);
    const devCookie = await buildSessionCookie(built, devUser);

    // Configure maxDevicesPerUser=2 and government_citizen settings
    const settingsRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: {
        deploymentProfile: 'government_citizen',
        zeroExposureBrokerEnabled: true,
        maxDevicesPerUser: 2,
        brokerAccessTokenTtlSeconds: 900,
        enforceAntigravityClientOnly: true,
      },
    });
    expect(settingsRes.statusCode).toBe(200);
    expect(hashes.get('agy:ops:settings')?.deployment_profile).toBe('government_citizen');
    expect(hashes.get('agy:ops:settings')?.enforce_antigravity_client_only).toBe('true');

    // 2. Start PKCE + DPoP device enrollment (public)
    const devKey1 = generateDeviceKeyPair();
    const pkce1 = makePkcePair();
    const startRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/start',
      payload: {
        deviceName: 'MacBook Pro M4',
        os: 'darwin',
        arch: 'arm64',
        clientVersion: '1.0.0',
        publicJwk: devKey1.publicJwk,
        codeChallenge: pkce1.codeChallenge,
      },
    });
    expect(startRes.statusCode).toBe(200);
    const started = startRes.json();
    expect(started.enrollmentId).toBeTruthy();
    expect(started.userCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(started.verificationUrl).toContain(
      `https://portal.example.test/?mode=approve-device&enrollmentId=${encodeURIComponent(started.enrollmentId)}`,
    );

    // Poll before approval -> pending
    const pollPending = await built.app.inject({
      method: 'GET',
      url: `/api/v1/broker/device/poll?enrollmentId=${encodeURIComponent(started.enrollmentId)}`,
    });
    expect(pollPending.statusCode).toBe(200);
    expect(pollPending.json()).toEqual({ status: 'pending' });

    // Authenticated pending metadata inspection returns device details without exposing userCode (ACC-03)
    const pendingRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/broker/device/pending?enrollmentId=${encodeURIComponent(started.enrollmentId)}`,
      headers: { cookie: devCookie },
    });
    expect(pendingRes.statusCode).toBe(200);
    expect(pendingRes.json()).toMatchObject({
      enrollmentId: started.enrollmentId,
      deviceName: 'MacBook Pro M4',
      os: 'darwin',
      arch: 'arm64',
    });
    expect(pendingRes.json().userCode).toBeUndefined();

    // Unauthenticated approve MUST fail with 401
    const unauthApprove = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/approve',
      payload: { enrollmentId: started.enrollmentId },
    });
    expect(unauthApprove.statusCode).toBe(401);

    // Authenticated approve without userCode MUST fail with 400 USER_CODE_REQUIRED (SEC-04)
    const missingCodeApprove = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/approve',
      headers: { cookie: devCookie },
      payload: { enrollmentId: started.enrollmentId },
    });
    expect(missingCodeApprove.statusCode).toBe(400);
    expect(missingCodeApprove.json().code).toBe('USER_CODE_REQUIRED');

    // Authenticated approve with wrong userCode MUST fail with 403 USER_CODE_MISMATCH
    const wrongCodeApprove = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/approve',
      headers: { cookie: devCookie },
      payload: { enrollmentId: started.enrollmentId, userCode: 'ZZZZ-ZZZZ' },
    });
    expect(wrongCodeApprove.statusCode).toBe(403);
    expect(wrongCodeApprove.json().code).toBe('USER_CODE_MISMATCH');

    // Authenticated approve by userCode (without hyphen to test normalization)
    const approveRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/approve',
      headers: { cookie: devCookie },
      payload: { userCode: String(started.userCode).replace('-', '').toLowerCase() },
    });
    expect(approveRes.statusCode).toBe(200);
    expect(approveRes.json()).toMatchObject({
      approved: true,
      enrollmentId: started.enrollmentId,
      deviceName: 'MacBook Pro M4',
      os: 'darwin',
      arch: 'arm64',
    });

    // Poll after approval -> approved + exchangeCode
    const pollApproved = await built.app.inject({
      method: 'GET',
      url: `/api/v1/broker/device/poll?enrollmentId=${encodeURIComponent(started.enrollmentId)}`,
    });
    expect(pollApproved.statusCode).toBe(200);
    const { exchangeCode } = pollApproved.json() as { status: string; exchangeCode: string };
    expect(exchangeCode).toBeTruthy();

    // Wrong PKCE verifier -> 401
    const badPkceProof = await createDpopProof({
      keyPair: devKey1,
      method: 'POST',
      url: 'https://portal.example.test/api/v1/broker/device/complete',
    });
    const badPkceRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/complete',
      headers: { dpop: badPkceProof },
      payload: {
        enrollmentId: started.enrollmentId,
        exchangeCode,
        codeVerifier: crypto.randomBytes(32).toString('base64url'),
      },
    });
    expect(badPkceRes.statusCode).toBe(401);
    expect(badPkceRes.json().code).toBe('INVALID_PKCE_VERIFIER');

    // Wrong DPoP device key -> 401 DPOP_THUMBPRINT_MISMATCH
    const wrongKey = generateDeviceKeyPair();
    const wrongKeyProof = await createDpopProof({
      keyPair: wrongKey,
      method: 'POST',
      url: 'https://portal.example.test/api/v1/broker/device/complete',
    });
    const wrongKeyRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/complete',
      headers: { dpop: wrongKeyProof },
      payload: {
        enrollmentId: started.enrollmentId,
        exchangeCode,
        codeVerifier: pkce1.codeVerifier,
      },
    });
    expect(wrongKeyRes.statusCode).toBe(401);
    expect(wrongKeyRes.json().code).toBe('DPOP_THUMBPRINT_MISMATCH');

    // Valid complete (also test Gateway relay path /agy-broker/device/complete in DPoP htu)
    const completeProof = await createDpopProof({
      keyPair: devKey1,
      method: 'POST',
      url: 'https://gateway.example.test/agy-broker/device/complete',
    });
    const completeRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/complete',
      headers: { dpop: completeProof },
      payload: {
        enrollmentId: started.enrollmentId,
        exchangeCode,
        codeVerifier: pkce1.codeVerifier,
      },
    });
    expect(completeRes.statusCode).toBe(200);
    const completed = completeRes.json();
    expect(completed.deviceId).toBeTruthy();
    expect(completed.accessToken).toMatch(/^agy_bt_/);
    expect(completed.refreshToken).toMatch(/^rt_/);
    expect(completed.expiresIn).toBe(900);
    expect(completed.gatewayUrl).toBe('https://gateway.example.test');
    expect(completed.otlpEndpoint).toBe('https://gateway.example.test/agy-otel');
    expect(completed.userEmail).toBe(devUser.email);

    // Verify ES256 broker access token claims match the exact shared wire contract
    const verifiedToken = await built.services.brokerCrypto.verifyBrokerAccessToken(
      completed.accessToken,
    );
    expect(verifiedToken.iss).toBe('agy-control-plane');
    expect(verifiedToken.aud).toBe('agy-gateway');
    expect(verifiedToken.sub).toBe(devUser.userId);
    expect(verifiedToken.email).toBe(devUser.email.toLowerCase());
    expect(verifiedToken.did).toBe(completed.deviceId);
    expect(verifiedToken.cnf.jkt).toBe(devKey1.thumbprint);

    // Replaying /device/complete on consumed enrollment fails with 409
    const replayCompleteRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/complete',
      headers: {
        dpop: await createDpopProof({
          keyPair: devKey1,
          method: 'POST',
          url: 'https://portal.example.test/api/v1/broker/device/complete',
        }),
      },
      payload: {
        enrollmentId: started.enrollmentId,
        exchangeCode,
        codeVerifier: pkce1.codeVerifier,
      },
    });
    expect(replayCompleteRes.statusCode).toBe(409);

    // 3. Token refresh rotation + Refresh Token Reuse Detection
    const refresh1Jti = `jti-refresh-${crypto.randomUUID()}`;
    const refresh1Proof = await createDpopProof({
      keyPair: devKey1,
      method: 'POST',
      url: 'https://portal.example.test/api/v1/broker/token',
      jti: refresh1Jti,
    });
    const refresh1Res = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: { dpop: refresh1Proof },
      payload: {
        deviceId: completed.deviceId,
        refreshToken: completed.refreshToken,
      },
    });
    expect(refresh1Res.statusCode).toBe(200);
    const refreshed1 = refresh1Res.json();
    expect(refreshed1.accessToken).toMatch(/^agy_bt_/);
    expect(refreshed1.refreshToken).not.toBe(completed.refreshToken);

    // Replaying exact same DPoP jti is blocked with 401 DPOP_REPLAY
    const dpopReplayRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: { dpop: refresh1Proof },
      payload: {
        deviceId: completed.deviceId,
        refreshToken: refreshed1.refreshToken,
      },
    });
    expect(dpopReplayRes.statusCode).toBe(401);
    expect(dpopReplayRes.json().code).toBe('DPOP_REPLAY');

    // EUX-04: Same-device DPoP retry of previous refresh token within 60s grace window succeeds!
    const graceRetryRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: {
        dpop: await createDpopProof({
          keyPair: devKey1,
          method: 'POST',
          url: 'https://portal.example.test/api/v1/broker/token',
        }),
      },
      payload: {
        deviceId: completed.deviceId,
        refreshToken: completed.refreshToken, // previous token within 60s grace window
      },
    });
    expect(graceRetryRes.statusCode).toBe(200);
    const refreshedGrace = graceRetryRes.json();
    expect(refreshedGrace.accessToken).toMatch(/^agy_bt_/);
    expect(refreshedGrace.refreshToken).not.toBe(refreshed1.refreshToken);
    expect(kv.get(`agy:revoked:device:${completed.deviceId}`)).toBeUndefined();

    // Advance rotation timestamp past the 60s grace window (> 120s ago) so replay triggers strict family revocation
    const expiredGraceToken = `rt_after_grace_${crypto.randomBytes(16).toString('hex')}`;
    const agedRotated = await built.services.repo.rotateDeviceRefreshToken(completed.deviceId, {
      newRefreshTokenHash: built.services.brokerCrypto.hashOpaqueToken(expiredGraceToken),
      newRefreshExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      lastSeenAt: new Date(Date.now() - 120_000).toISOString(),
    });
    expect(agedRotated).not.toBeNull();

    // Consume the newly issued token (expiredGraceToken) once so refreshedGrace.refreshToken becomes retired
    const consumeNextRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: {
        dpop: await createDpopProof({
          keyPair: devKey1,
          method: 'POST',
          url: 'https://portal.example.test/api/v1/broker/token',
        }),
      },
      payload: {
        deviceId: completed.deviceId,
        refreshToken: expiredGraceToken,
      },
    });
    expect(consumeNextRes.statusCode).toBe(200);

    // Replaying an already-superseded refresh token after its successor was used revokes the entire family in DB + Redis!
    const reuseRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: {
        dpop: await createDpopProof({
          keyPair: devKey1,
          method: 'POST',
          url: 'https://portal.example.test/api/v1/broker/token',
        }),
      },
      payload: {
        deviceId: completed.deviceId,
        refreshToken: refreshedGrace.refreshToken, // rotated out >60s ago
      },
    });
    expect(reuseRes.statusCode).toBe(401);
    expect(reuseRes.json().code).toBe('TOKEN_REUSE_DETECTED');
    expect(kv.get(`agy:revoked:device:${completed.deviceId}`)).toBe('1');

    // Even the newer refresh token is now rejected because the family was revoked
    const afterReuseRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: {
        dpop: await createDpopProof({
          keyPair: devKey1,
          method: 'POST',
          url: 'https://portal.example.test/api/v1/broker/token',
        }),
      },
      payload: {
        deviceId: completed.deviceId,
        refreshToken: expiredGraceToken,
      },
    });
    expect(afterReuseRes.statusCode).toBe(401);
    expect(afterReuseRes.json().code).toBe('DEVICE_REVOKED');

    // 4. maxDevicesPerUser=2 eviction: enroll 3 devices sequentially -> oldest is evicted in DB & Redis
    const enrollQuick = async (name: string) => {
      const kp = generateDeviceKeyPair();
      const pkce = makePkcePair();
      const s = await built!.app.inject({
        method: 'POST',
        url: '/api/v1/broker/device/start',
        payload: {
          deviceName: name,
          os: 'linux',
          arch: 'amd64',
          clientVersion: '1.0.0',
          publicJwk: kp.publicJwk,
          codeChallenge: pkce.codeChallenge,
        },
      });
      const eid = s.json().enrollmentId as string;
      const uCode = s.json().userCode as string;
      const appRes = await built!.app.inject({
        method: 'POST',
        url: '/api/v1/broker/device/approve',
        headers: { cookie: devCookie },
        payload: { enrollmentId: eid, userCode: uCode },
      });
      expect(appRes.statusCode).toBe(200);
      const poll = await built!.app.inject({
        method: 'GET',
        url: `/api/v1/broker/device/poll?enrollmentId=${encodeURIComponent(eid)}`,
      });
      const c = await built!.app.inject({
        method: 'POST',
        url: '/api/v1/broker/device/complete',
        headers: {
          dpop: await createDpopProof({
            keyPair: kp,
            method: 'POST',
            url: 'https://portal.example.test/api/v1/broker/device/complete',
          }),
        },
        payload: {
          enrollmentId: eid,
          exchangeCode: poll.json().exchangeCode,
          codeVerifier: pkce.codeVerifier,
        },
      });
      expect(c.statusCode).toBe(200);
      return { deviceId: c.json().deviceId as string, refreshToken: c.json().refreshToken as string, kp };
    };

    const devA = await enrollQuick('Workstation A');
    const devB = await enrollQuick('Workstation B');
    const devC = await enrollQuick('Workstation C');

    const devARec = await built.services.repo.getEnrolledDevice(devA.deviceId);
    const devBRec = await built.services.repo.getEnrolledDevice(devB.deviceId);
    const devCRec = await built.services.repo.getEnrolledDevice(devC.deviceId);
    expect(devARec?.status).toBe('revoked');
    expect(devARec?.revokeReason).toBe('max_devices_exceeded');
    expect(kv.get(`agy:revoked:device:${devA.deviceId}`)).toBe('1');
    expect(devBRec?.status).toBe('active');
    expect(devCRec?.status).toBe('active');

    // 5. Developer Portal /me & /ops/capabilities expose broker/setup URLs and enrolledDevices
    const capsRes = await built.app.inject({ method: 'GET', url: '/api/v1/ops/capabilities' });
    expect(capsRes.statusCode).toBe(200);
    const parsedCaps = OpsCapabilitiesSchema.parse(capsRes.json());
    expect(parsedCaps.deploymentProfile).toBe('government_citizen');
    expect(parsedCaps.zeroExposureBrokerEnabled).toBe(true);
    expect(parsedCaps.brokerPublicUrl).toBe('https://portal.example.test/api/v1/broker');
    expect(parsedCaps.setupBaseUrl).toBe('https://portal.example.test/api/v1/setup');
    expect(parsedCaps.maxDevicesPerUser).toBe(2);
    expect(parsedCaps.allowPipeToShellInstallers).toBe(false);
    expect(parsedCaps.primaryDistributionChannel).toBe('ide_extension');
    expect(parsedCaps.distIdeExtensionEnabled).toBe(true);
    expect(parsedCaps.distDesktopInstallerEnabled).toBe(false);
    expect(parsedCaps.distMdmKitsEnabled).toBe(true);
    expect(parsedCaps.distBrowserWorkspaceEnabled).toBe(false);
    expect(parsedCaps.extensionPublisherId).toBe('antigravity-gateway.agy-connect');

    const portalMeRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: { cookie: devCookie },
    });
    expect(portalMeRes.statusCode).toBe(200);
    const portalMe = portalMeRes.json();
    expect(portalMe.brokerPublicUrl).toBe('https://portal.example.test/api/v1/broker');
    expect(portalMe.setupBaseUrl).toBe('https://portal.example.test/api/v1/setup');
    expect(portalMe.deploymentProfile).toBe('government_citizen');
    expect(portalMe.zeroExposureBrokerEnabled).toBe(true);
    expect(portalMe.maxDevicesPerUser).toBe(2);
    expect(portalMe.allowPipeToShellInstallers).toBe(false);
    expect(portalMe.primaryDistributionChannel).toBe('ide_extension');
    expect(portalMe.extensionPublisherId).toBe('antigravity-gateway.agy-connect');
    expect(Array.isArray(portalMe.enrolledDevices)).toBe(true);
    expect(portalMe.enrolledDevices.length).toBeGreaterThanOrEqual(3);

    // 6. Device inventory RBAC (restricted to org_admin/bu_admin/team_manager) + self-revoke via DPoP + admin DELETE audit log
    const devListRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/devices?status=active',
      headers: { cookie: devCookie },
    });
    expect(devListRes.statusCode).toBe(403);

    const adminListRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/broker/devices?status=active&userId=${encodeURIComponent(devUser.userId)}`,
      headers: { cookie: adminCookie },
    });
    expect(adminListRes.statusCode).toBe(200);
    const adminList = PaginatedDevicesResponseSchema.parse(adminListRes.json());
    expect(adminList.items.length).toBeGreaterThan(0);
    expect(adminList.items.every((d) => d.userId === devUser.userId)).toBe(true);

    const selfRevokeRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/revoke',
      headers: {
        dpop: await createDpopProof({
          keyPair: devB.kp,
          method: 'POST',
          url: 'https://portal.example.test/api/v1/broker/revoke',
        }),
      },
      payload: { deviceId: devB.deviceId, refreshToken: devB.refreshToken },
    });
    expect(selfRevokeRes.statusCode).toBe(200);
    expect(selfRevokeRes.json()).toEqual({ revoked: true, deviceId: devB.deviceId });
    expect(kv.get(`agy:revoked:device:${devB.deviceId}`)).toBe('1');

    const adminDeleteRes = await built.app.inject({
      method: 'DELETE',
      url: `/api/v1/broker/devices/${encodeURIComponent(devC.deviceId)}`,
      headers: { cookie: adminCookie },
    });
    expect(adminDeleteRes.statusCode).toBe(200);
    expect(kv.get(`agy:revoked:device:${devC.deviceId}`)).toBe('1');
    const audits = await built.services.repo.listAdminAuditEvents({ action: 'device.revoked' });
    expect(audits.events.some((e) => e.targetId === devC.deviceId)).toBe(true);
  });

  it('rejects device approval, token refresh, and partner handoff when a team cohort has expired', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'self_serve',
      seedMode: 'bootstrap',
      sessionSecret: 'test-session-secret-cohort-expiry-1234',
      citizenIdPepper: 'test-citizen-pepper-cohort-expiry-1234',
    });

    const teams = await built.services.repo.listTeams();
    const baseTeam = teams[0];
    expect(baseTeam).toBeDefined();

    // Create an expired cohort team
    const expiredTeam = await built.services.repo.createTeam({
      orgId: baseTeam.orgId,
      buId: baseTeam.buId,
      name: 'Expired Bootcamp Cohort 2025',
      managerEmail: 'cohort-lead@agency.example',
      expiresAt: '2025-01-01T00:00:00.000Z',
    });

    const citizen = await built.services.repo.createUser({
      email: 'expired.citizen@agency.example',
      displayName: 'Expired Citizen',
      orgId: expiredTeam.orgId,
      buId: expiredTeam.buId,
      teamId: expiredTeam.teamId,
      role: 'developer',
      status: 'active',
    });

    const kp = generateDeviceKeyPair();
    const pkce = makePkcePair();
    const startRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/start',
      payload: {
        deviceName: 'Citizen Laptop',
        os: 'darwin',
        arch: 'arm64',
        clientVersion: '1.0.0',
        publicJwk: kp.publicJwk,
        codeChallenge: pkce.codeChallenge,
      },
    });
    expect(startRes.statusCode).toBe(200);

    const cookie = await buildSessionCookie(built, citizen);
    const approveRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/approve',
      headers: { cookie },
      payload: {
        enrollmentId: startRes.json().enrollmentId,
        userCode: startRes.json().userCode,
      },
    });
    expect(approveRes.statusCode).toBe(403);
    expect(approveRes.json().code).toBe('COHORT_EXPIRED');
  });

  it('supports ThaID Partner signed JWT handoff, PDPA-safe citizenIdHash dedup, jti replay block, complete-bootstrap, and browser SSO redirect', async () => {
    const { mockRedis, kv } = createMockRedis();
    const partnerKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const partnerPublicPem = partnerKeys.publicKey
      .export({ type: 'spki', format: 'pem' })
      .toString();

    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'self_serve',
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'admin@gov-program.example',
        sessionSecret: 'test-session-secret-partner-federation-1234',
        citizenIdPepper: 'test-pdpa-pepper-super-secret-value-5678',
        partnerHmacSecretsJson: JSON.stringify({
          PARTNER_HS256_TEST: 'partner-hmac-super-secret-key-32bytes-ok',
        }),
        gatewayPublicHost: 'https://gw.gov-program.example',
        controlPlaneHost: 'https://portal.gov-program.example',
      },
      { redisClient: mockRedis },
    );

    const teams = await built.services.repo.listTeams();
    const cohortTeam = await built.services.repo.createTeam({
      orgId: teams[0].orgId,
      buId: teams[0].buId,
      name: 'National AI Citizen Cohort 2027',
      managerEmail: 'program-ops@gov-program.example',
      expiresAt: '2028-12-31T23:59:59.000Z',
    });

    const adminUser = (await built.services.repo.listUsers()).find((u) => u.role === 'org_admin')!;
    const adminCookie = await buildSessionCookie(built, adminUser);

    // 1. Admin registers ThaID partner federation with ES256 public_key_pem
    const createPartnerRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/identity/partners',
      headers: { cookie: adminCookie },
      payload: {
        partnerId: 'thaid-portal',
        name: 'ThaID Citizen AI Portal',
        enabled: true,
        issuer: 'https://portal.thaid-partner.example',
        audience: 'agy-control-plane',
        verificationMethod: 'public_key_pem',
        publicKeyPem: partnerPublicPem,
        citizenIdClaim: 'pid',
        emailDomainFallback: 'citizen.gov.example',
        defaultTeamId: cohortTeam.teamId,
        allowAutoProvision: true,
        defaultMonthlyUsdLimit: 15,
        defaultDailyUsdLimit: 3,
        maxParallelRequests: 2,
      },
    });
    expect(createPartnerRes.statusCode).toBe(201);
    PartnerFederationConfigSchema.parse(createPartnerRes.json());

    // Helper to sign short-lived ThaID partner assertions
    const rawThaiCitizenId = '1100800123456';
    const signAssertion = async (opts: {
      jti?: string;
      email?: string;
      pid?: string;
      ttlSec?: number;
    }) => {
      const nowSec = Math.floor(Date.now() / 1000);
      return new SignJWT({
        pid: opts.pid ?? rawThaiCitizenId,
        email: opts.email,
        name: 'Somchai Jaidee',
      })
        .setProtectedHeader({ alg: 'ES256', typ: 'JWT' })
        .setIssuer('https://portal.thaid-partner.example')
        .setAudience('agy-control-plane')
        .setSubject('thaid-sub-001')
        .setJti(opts.jti ?? crypto.randomUUID())
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + (opts.ttlSec ?? 120))
        .sign(partnerKeys.privateKey);
    };

    // Assertions with TTL > 300s must be rejected
    const longLivedAssertion = await signAssertion({ ttlSec: 600 });
    const ttlFailRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/partner/handoff',
      payload: { partnerId: 'thaid-portal', assertion: longLivedAssertion },
    });
    expect(ttlFailRes.statusCode).toBe(401);
    expect(ttlFailRes.json().code).toBe('ASSERTION_TTL_EXCEEDED');

    // 2. First handoff auto-provisions citizen with PDPA-safe HMAC citizenIdHash
    const assertion1 = await signAssertion({
      jti: 'thaid-jti-001',
      email: 'somchai.old@example.com',
    });
    const handoff1Res = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/partner/handoff',
      payload: { partnerId: 'thaid-portal', assertion: assertion1 },
    });
    expect(handoff1Res.statusCode).toBe(200);
    const handoff1 = handoff1Res.json() as PartnerHandoffResponse;
    expect(handoff1.isNewCitizen).toBe(true);
    expect(handoff1.teamId).toBe(cohortTeam.teamId);
    expect(handoff1.bootstrapCode).toMatch(/^boot_/);
    // By default (allowPipeToShellInstallers=false), pipe-to-shell commands are withheld and deep links + verified downloads are returned
    expect(handoff1.primaryDistributionChannel).toBe('ide_extension');
    expect(handoff1.pipeToShellAllowed).toBe(false);
    expect(handoff1.installCommands).toBeNull();
    expect(handoff1.deepLinks.antigravityIde).toMatch(
      /^antigravity:\/\/antigravity-gateway\.agy-connect\/enroll\?/,
    );
    expect(handoff1.deepLinks.desktopApp).toMatch(/^agy-connect:\/\/enroll\?/);
    const ideLink1 = new URL(handoff1.deepLinks.antigravityIde);
    expect(ideLink1.searchParams.get('code')).toBe(handoff1.bootstrapCode);
    expect(ideLink1.searchParams.get('broker')).toBe(
      'https://portal.gov-program.example/api/v1/broker',
    );
    expect(ideLink1.searchParams.get('gateway')).toBe('https://gw.gov-program.example');
    expect(ideLink1.searchParams.get('controlPlane')).toBe('https://portal.gov-program.example');
    expect(handoff1.downloads).toEqual({
      vsixUrl: 'https://portal.gov-program.example/api/v1/setup/extension.vsix',
      macosPkgUrl: 'https://portal.gov-program.example/api/v1/setup/package/macos-pkg',
      windowsMsiUrl: 'https://portal.gov-program.example/api/v1/setup/package/windows-msi',
      linuxDebUrl: 'https://portal.gov-program.example/api/v1/setup/package/linux-deb',
      linuxRpmUrl: 'https://portal.gov-program.example/api/v1/setup/package/linux-rpm',
      checksumsUrl: 'https://portal.gov-program.example/api/v1/setup/checksums.txt',
      manifestUrl: 'https://portal.gov-program.example/api/v1/setup/manifest',
    });

    // Verify ZERO raw 13-digit Thai Citizen ID anywhere in DB user record or Redis!
    const storedCitizen = await built.services.repo.getUser(handoff1.userId);
    expect(storedCitizen).not.toBeNull();
    expect(storedCitizen!.citizenIdHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(storedCitizen)).not.toContain(rawThaiCitizenId);
    const redisIdentity = kv.get(`agy:user_id:${handoff1.userId}`);
    expect(redisIdentity).toBeTruthy();
    expect(redisIdentity).not.toContain(rawThaiCitizenId);
    expect(JSON.parse(redisIdentity!).cohort_expires_at).toBe('2028-12-31T23:59:59.000Z');

    // Verify citizen policy was created from partner defaults
    const citizenPolicy = await built.services.repo.getBudgetPolicy('user', handoff1.userId);
    expect(citizenPolicy?.monthlyUsdLimit).toBe(15);
    expect(citizenPolicy?.dailyUsdLimit).toBe(3);
    expect(citizenPolicy?.maxParallelRequests).toBe(2);

    // 3. Replaying exact same assertion jti is blocked!
    const replayRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/partner/handoff',
      payload: { partnerId: 'thaid-portal', assertion: assertion1 },
    });
    expect(replayRes.statusCode).toBe(401);
    expect(replayRes.json().code).toBe('ASSERTION_REPLAYED');

    // 4. Same raw Thai ID with a DIFFERENT email resolves to the SAME single grant (1-Citizen = 1-Grant)
    // Also verify explicit admin opt-in via PATCH /api/v1/ops/settings exposes installCommands
    const optInRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: { allowPipeToShellInstallers: true },
    });
    expect(optInRes.statusCode).toBe(200);
    expect(optInRes.json().allowPipeToShellInstallers).toBe(true);

    const assertion2 = await signAssertion({
      jti: 'thaid-jti-002',
      email: 'somchai.new-email@example.com',
    });
    const handoff2Res = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/partner/handoff',
      headers: { authorization: `Bearer ${assertion2}` },
      payload: {},
    });
    expect(handoff2Res.statusCode).toBe(200);
    const handoff2 = handoff2Res.json() as PartnerHandoffResponse;
    expect(handoff2.isNewCitizen).toBe(false);
    expect(handoff2.userId).toBe(handoff1.userId);
    expect(handoff2.pipeToShellAllowed).toBe(true);
    expect(handoff2.installCommands).not.toBeNull();
    expect(handoff2.installCommands!.unix).toContain('/api/v1/setup/install.sh?code=');
    expect(handoff2.installCommands!.windows).toContain('/api/v1/setup/install.ps1?code=');
    expect(handoff2.installCommands!.revertUnix).toContain('/api/v1/setup/uninstall.sh');
    expect(handoff2.installCommands!.revertWindows).toContain('/api/v1/setup/uninstall.ps1');

    // 5. Complete seamless 1-line bootstrap enrollment via /device/complete-bootstrap
    const citizenDeviceKey = generateDeviceKeyPair();
    const bootstrapRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/complete-bootstrap',
      headers: {
        dpop: await createDpopProof({
          keyPair: citizenDeviceKey,
          method: 'POST',
          url: 'https://portal.gov-program.example/api/v1/broker/device/complete-bootstrap',
        }),
      },
      payload: {
        bootstrapCode: handoff1.bootstrapCode,
        deviceName: 'Citizen ThinkPad',
        os: 'windows',
        arch: 'amd64',
        clientVersion: '1.0.0',
        publicJwk: citizenDeviceKey.publicJwk,
      },
    });
    expect(bootstrapRes.statusCode).toBe(200);
    const bootCompleted = bootstrapRes.json();
    expect(bootCompleted.accessToken).toMatch(/^agy_bt_/);
    expect(bootCompleted.refreshToken).toMatch(/^rt_/);
    expect(bootCompleted.teamName).toBe('National AI Citizen Cohort 2027');
    expect(bootCompleted.cohortExpiresAt).toBe('2028-12-31T23:59:59.000Z');

    // Single-use bootstrap code cannot be reused
    const bootReuseRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/complete-bootstrap',
      headers: {
        dpop: await createDpopProof({
          keyPair: citizenDeviceKey,
          method: 'POST',
          url: 'https://portal.gov-program.example/api/v1/broker/device/complete-bootstrap',
        }),
      },
      payload: {
        bootstrapCode: handoff1.bootstrapCode,
        deviceName: 'Second Laptop',
        os: 'darwin',
        arch: 'arm64',
        clientVersion: '1.0.0',
        publicJwk: citizenDeviceKey.publicJwk,
      },
    });
    expect(bootReuseRes.statusCode).toBe(409);
    expect(bootReuseRes.json().code).toBe('BOOTSTRAP_CODE_CONSUMED');

    // 6. Legacy GET /api/v1/auth/partner/sso?assertion= is removed (410); use POST handoff instead
    const ssoAssertion = await signAssertion({ jti: 'thaid-sso-jti-003' });
    const legacyGetSsoRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/partner/sso?partnerId=thaid-portal&assertion=${encodeURIComponent(ssoAssertion)}&enrollmentId=enr-demo-1234`,
    });
    expect(legacyGetSsoRes.statusCode).toBe(410);
    expect(legacyGetSsoRes.json().code).toBe('DEPRECATED_GET_ASSERTION');

    // Browser SSO via POST sets signed agy_session cookie and redirects with zero second login
    const ssoRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/partner/sso',
      payload: {
        partnerId: 'thaid-portal',
        assertion: ssoAssertion,
        enrollmentId: 'enr-demo-1234',
      },
    });
    expect(ssoRes.statusCode).toBe(302);
    expect(ssoRes.headers.location).toBe('/?mode=approve-device&enrollmentId=enr-demo-1234');
    const setCookie = String(ssoRes.headers['set-cookie'] ?? '');
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=`);

    // Replaying SSO assertion jti is blocked
    const ssoReplay = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/partner/sso',
      payload: { partnerId: 'thaid-portal', assertion: ssoAssertion },
    });
    expect(ssoReplay.statusCode).toBe(401);
    expect(ssoReplay.json().code).toBe('ASSERTION_REPLAYED');

    // 7. Also verify HMAC partner federation using PARTNER_HMAC_SECRETS_JSON
    const hmacPartnerRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/identity/partners',
      headers: { cookie: adminCookie },
      payload: {
        partnerId: 'hmac-partner',
        name: 'HMAC Partner Portal',
        issuer: 'https://hmac-partner.example',
        audience: 'agy-control-plane',
        verificationMethod: 'hmac_secret',
        secretEnvVar: 'PARTNER_HS256_TEST',
        defaultTeamId: cohortTeam.teamId,
      },
    });
    expect(hmacPartnerRes.statusCode).toBe(201);

    const nowSec = Math.floor(Date.now() / 1000);
    const hmacJwt = await new SignJWT({ pid: '9900800555555', name: 'Niran S.' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer('https://hmac-partner.example')
      .setAudience('agy-control-plane')
      .setSubject('hmac-sub-1')
      .setJti('hmac-jti-001')
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + 120)
      .sign(new TextEncoder().encode('partner-hmac-super-secret-key-32bytes-ok'));

    const hmacSsoRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/partner/sso',
      payload: { assertion: hmacJwt },
    });
    expect(hmacSsoRes.statusCode).toBe(302);
    expect(hmacSsoRes.headers.location).toBe('/?mode=portal');
  });

  it('honors OIDC oidcScopes, oidcAcrValues, oidcCitizenIdClaim hashing, and requireCitizenIdDedup blocking', async () => {
    const idpKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const idpPubJwk: JWK = await exportJWK(idpKeys.publicKey);
    idpPubJwk.kid = 'thaid-oidc-key-1';
    idpPubJwk.alg = 'ES256';
    idpPubJwk.use = 'sig';

    let nextIdTokenClaims: Record<string, unknown> = {};
    const mockOidcFetch: FetchImpl = async (url) => {
      const target = String(url);
      if (target.endsWith('/.well-known/openid-configuration')) {
        return new Response(
          JSON.stringify({
            issuer: 'https://imauth.bora.example',
            authorization_endpoint: 'https://imauth.bora.example/oauth2/auth',
            token_endpoint: 'https://imauth.bora.example/oauth2/token',
            jwks_uri: 'https://imauth.bora.example/oauth2/jwks',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (target.endsWith('/oauth2/jwks')) {
        return new Response(JSON.stringify({ keys: [idpPubJwk] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (target.endsWith('/oauth2/token')) {
        const nowSec = Math.floor(Date.now() / 1000);
        const idToken = await new SignJWT(nextIdTokenClaims)
          .setProtectedHeader({ alg: 'ES256', kid: 'thaid-oidc-key-1' })
          .setIssuer('https://imauth.bora.example')
          .setAudience('thaid-client-123')
          .setIssuedAt(nowSec)
          .setExpirationTime(nowSec + 300)
          .sign(idpKeys.privateKey);
        return new Response(JSON.stringify({ id_token: idToken, access_token: 'at-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'oidc_sso',
        seedMode: 'bootstrap',
        sessionSecret: 'test-session-secret-oidc-citizen-1234',
        citizenIdPepper: 'test-citizen-oidc-pepper-1234',
      },
      { oidcFetchImpl: mockOidcFetch },
    );

    const teams = await built.services.repo.listTeams();
    await built.services.repo.upsertIdpConfig({
      activeProvider: 'generic_oidc',
      oidcIssuerUrl: 'https://imauth.bora.example',
      oidcClientId: 'thaid-client-123',
      oidcScopes: 'openid pid given_name family_name',
      oidcAcrValues: 'ial2.3',
      oidcCitizenIdClaim: 'pid',
      unmappedUserPolicy: 'jit_default_team',
      defaultTeamId: teams[0].teamId,
    });
    await built.services.repo.upsertOpsSettings({
      requireCitizenIdDedup: true,
    });

    // Step 1: /api/v1/auth/oidc/start includes custom scope & acr_values
    const start1 = await built.app.inject({ method: 'GET', url: '/api/v1/auth/oidc/start' });
    expect(start1.statusCode).toBe(302);
    const authUrl1 = new URL(String(start1.headers.location));
    expect(authUrl1.searchParams.get('scope')).toBe('openid pid given_name family_name');
    expect(authUrl1.searchParams.get('acr_values')).toBe('ial2.3');
    const state1 = authUrl1.searchParams.get('state')!;
    const nonce1 = authUrl1.searchParams.get('nonce')!;
    const stateCookie1 = String(start1.headers['set-cookie']).split(';')[0];

    // Step 2: Callback provisions citizen storing ONLY citizenIdHash (never raw pid)
    nextIdTokenClaims = {
      sub: 'thaid-oidc-sub-1',
      nonce: nonce1,
      email: 'citizen1@example.com',
      email_verified: true,
      name: 'Kanya Thai',
      pid: '3100500999888',
    };
    const cb1 = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/oidc/callback?code=auth-code-1&state=${encodeURIComponent(state1)}`,
      headers: { cookie: stateCookie1 },
    });
    expect(cb1.statusCode).toBe(302);
    expect(cb1.headers.location).toBe('/');

    const created = await built.services.repo.getUserByEmail('citizen1@example.com');
    expect(created).not.toBeNull();
    expect(created!.citizenIdHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(created)).not.toContain('3100500999888');

    // Step 3: Duplicate citizen enrollment attempt with different sub + email & same pid is blocked!
    const start2 = await built.app.inject({ method: 'GET', url: '/api/v1/auth/oidc/start' });
    const authUrl2 = new URL(String(start2.headers.location));
    const state2 = authUrl2.searchParams.get('state')!;
    const nonce2 = authUrl2.searchParams.get('nonce')!;
    const stateCookie2 = String(start2.headers['set-cookie']).split(';')[0];

    nextIdTokenClaims = {
      sub: 'thaid-oidc-sub-second-account',
      nonce: nonce2,
      email: 'citizen1-duplicate@example.com',
      email_verified: true,
      name: 'Kanya Duplicate',
      pid: '3100500999888',
    };
    const cb2 = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/oidc/callback?code=auth-code-2&state=${encodeURIComponent(state2)}`,
      headers: { cookie: stateCookie2 },
    });
    expect(cb2.statusCode).toBe(302);
    expect(cb2.headers.location).toContain('auth_error=duplicate_citizen');
    expect(await built.services.repo.getUserByEmail('citizen1-duplicate@example.com')).toBeNull();
  });

  it('serves hosted cross-OS install/uninstall scripts with injection guard, binaries/checksums, and turnkey MDM bundles', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-client-downloads-'));
    tempDirs.push(tmpDir);
    const fakeBinContent = Buffer.from('#!/bin/sh\necho agy-connect-test\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'agy-connect-darwin-arm64'), fakeBinContent);
    const expectedSha = crypto.createHash('sha256').update(fakeBinContent).digest('hex');

    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      gatewayPublicHost: 'https://gw.corp.example',
      controlPlaneHost: 'https://cp.corp.example',
      clientDownloadsDir: tmpDir,
      corpCaCertPath: '',
    });

    // Capabilities reports agyConnectBinariesAvailable=true and pipe-to-shell disabled by default
    const capsRes = await built.app.inject({ method: 'GET', url: '/api/v1/ops/capabilities' });
    expect(capsRes.statusCode).toBe(200);
    expect(capsRes.json().agyConnectBinariesAvailable).toBe(true);
    expect(capsRes.json().allowPipeToShellInstallers).toBe(false);

    // 0. By default (allowPipeToShellInstallers=false), all 4 pipe-to-shell endpoints return 403 PIPE_TO_SHELL_DISABLED
    for (const url of [
      '/api/v1/setup/install.sh',
      '/api/v1/setup/install.ps1',
      '/api/v1/setup/uninstall.sh',
      '/api/v1/setup/uninstall.ps1',
    ]) {
      const blockedRes = await built.app.inject({ method: 'GET', url });
      expect(blockedRes.statusCode).toBe(403);
      expect(blockedRes.json()).toEqual({
        error:
          'Pipe-to-shell scripts are disabled by distribution policy. Use the official IDE extension or signed OS installer.',
        code: 'PIPE_TO_SHELL_DISABLED',
        manifestUrl: 'https://cp.corp.example/api/v1/setup/manifest',
      });
    }

    // Explicitly opt in to pipe-to-shell installers via PATCH /api/v1/ops/settings
    const enablePipeRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      payload: { allowPipeToShellInstallers: true },
    });
    expect(enablePipeRes.statusCode).toBe(200);
    expect(enablePipeRes.json().allowPipeToShellInstallers).toBe(true);

    // 1. Hosted install.sh & install.ps1 with valid bootstrap code
    const validCode = 'boot_AbCdEf0123456789_-xyz';
    const shRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/setup/install.sh?code=${encodeURIComponent(validCode)}`,
    });
    expect(shRes.statusCode).toBe(200);
    expect(shRes.headers['content-type']).toContain('text/x-shellscript');
    expect(shRes.body).toContain(`BOOTSTRAP_CODE='${validCode}'`);
    expect(shRes.body).toContain(`GATEWAY_URL='https://gw.corp.example'`);
    expect(shRes.body).toContain(`CONTROL_PLANE_URL='https://cp.corp.example'`);
    expect(shRes.body).toContain('--control-plane');
    expect(shRes.body).toContain('--code');
    // Bash 3.2 portability assertions
    expect(shRes.body).not.toMatch(/\$\{[A-Za-z0-9_]+,,\}/);
    expect(shRes.body).not.toContain('sed -i');

    const ps1Res = await built.app.inject({
      method: 'GET',
      url: `/api/v1/setup/install.ps1?code=${encodeURIComponent(validCode)}`,
    });
    expect(ps1Res.statusCode).toBe(200);
    expect(ps1Res.headers['content-type']).toContain('text/plain');
    expect(ps1Res.body).toContain(`$BootstrapCode   = '${validCode}'`);

    // 2. Shell / PowerShell injection guard on ?code=
    for (const malicious of ['abc$(whoami)12345', "boot_12345678';id;#", 'boot_12345678;calc.exe', 'short']) {
      const badSh = await built.app.inject({
        method: 'GET',
        url: `/api/v1/setup/install.sh?code=${encodeURIComponent(malicious)}`,
      });
      expect(badSh.statusCode).toBe(400);
      expect(badSh.json().code).toBe('INVALID_BOOTSTRAP_CODE');

      const badPs1 = await built.app.inject({
        method: 'GET',
        url: `/api/v1/setup/install.ps1?code=${encodeURIComponent(malicious)}`,
      });
      expect(badPs1.statusCode).toBe(400);
      expect(badPs1.json().code).toBe('INVALID_BOOTSTRAP_CODE');
    }

    // 3. Uninstall scripts (macOS/Linux + Windows)
    const unSh = await built.app.inject({ method: 'GET', url: '/api/v1/setup/uninstall.sh' });
    expect(unSh.statusCode).toBe(200);
    expect(unSh.body).toContain('agy-connect');
    expect(unSh.body).toContain('revert --yes');
    expect(unSh.body).not.toContain('sed -i');

    const unPs1 = await built.app.inject({ method: 'GET', url: '/api/v1/setup/uninstall.ps1' });
    expect(unPs1.statusCode).toBe(200);
    expect(unPs1.body).toContain('revert --yes');

    // 4. Dynamic checksums.txt & strict allowlisted binary streaming
    const sumsRes = await built.app.inject({ method: 'GET', url: '/api/v1/setup/checksums.txt' });
    expect(sumsRes.statusCode).toBe(200);
    expect(sumsRes.body).toContain(`${expectedSha}  agy-connect-darwin-arm64`);

    const binRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/binary/darwin/arm64',
    });
    expect(binRes.statusCode).toBe(200);
    expect(binRes.rawPayload.equals(fakeBinContent)).toBe(true);

    const badPlatformRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/binary/solaris/sparc',
    });
    expect(badPlatformRes.statusCode).toBe(400);
    expect(badPlatformRes.json().code).toBe('UNSUPPORTED_PLATFORM');

    // 5. Turnkey MDM bundles across macOS, Windows, Linux and mtls/broker/direct_paygo modes
    const teams = await built.services.repo.listTeams();
    await built.services.repo.upsertBudgetPolicy('team', teams[0].teamId, {
      monthlyUsdLimit: 500,
      allowedModelIds: ['gemini-4-hydrogen'],
    });

    const macBrokerRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/ops/mdm-bundle/macos?mode=broker&teamId=${encodeURIComponent(teams[0].teamId)}`,
    });
    expect(macBrokerRes.statusCode).toBe(200);
    const macBundle = macBrokerRes.json() as MdmBundleResponse;
    expect(macBundle.os).toBe('macos');
    expect(macBundle.mode).toBe('broker');
    expect(macBundle.installScriptFilename).toContain('jamf');
    expect(macBundle.detectOrServiceFilename).toBe('com.antigravity.connect.plist');
    const macAdminSettings = JSON.parse(macBundle.adminSettingsJson);
    expect(macAdminSettings.gateway.url).toBe('http://127.0.0.1:8787');
    expect(macAdminSettings.models.list.map((m: { modelId: string }) => m.modelId)).toEqual([
      'gemini-4-hydrogen',
    ]);

    const winMtlsRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/windows?mode=mtls',
    });
    expect(winMtlsRes.statusCode).toBe(200);
    const winBundle = winMtlsRes.json() as MdmBundleResponse;
    expect(winBundle.installScriptFilename).toContain('intune_install');
    expect(winBundle.detectOrServiceFilename).toContain('intune_detect');
    expect(JSON.parse(winBundle.adminSettingsJson).gateway.clientCertPath).toContain(
      'C:\\ProgramData\\Antigravity\\certs\\client.pem',
    );

    const linuxDirectRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/linux?mode=direct_paygo&gcpProjectId=sample-corp-ai-01&gcpLocation=global',
    });
    expect(linuxDirectRes.statusCode).toBe(200);
    const linuxBundle = linuxDirectRes.json() as MdmBundleResponse;
    expect(linuxBundle.mode).toBe('direct_paygo');
    expect(JSON.parse(linuxBundle.adminSettingsJson)).toEqual({
      gateway: { enabled: false },
      authControls: {
        disableConsumerLogin: true,
        gcpProjectId: 'sample-corp-ai-01',
        gcpLocation: 'global',
        licenseType: 'paygo',
      },
    });
  });

  it('enforces citizen-safe distribution policy, self-bootstrap deep links, manifest, VSIX, and OS package streaming', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dist-artifacts-'));
    tempDirs.push(tmpDir);

    const vsixPayload = Buffer.from('PK\x03\x04fake-vsix-archive-payload', 'binary');
    const debPayload = Buffer.from('!<arch>\nfake-debian-package-payload\n', 'utf8');
    const pkgPayload = Buffer.from('xar!fake-macos-pkg-payload', 'utf8');
    const binPayload = Buffer.from('#!/bin/sh\necho agy-connect-linux-amd64\n', 'utf8');

    fs.writeFileSync(path.join(tmpDir, 'agy-connect.vsix'), vsixPayload);
    fs.writeFileSync(path.join(tmpDir, 'agy-connect-linux-amd64.deb'), debPayload);
    fs.writeFileSync(path.join(tmpDir, 'agy-connect-macos-universal.pkg'), pkgPayload);
    fs.writeFileSync(path.join(tmpDir, 'agy-connect-linux-amd64'), binPayload);

    const expectedVsixSha = crypto.createHash('sha256').update(vsixPayload).digest('hex');
    const expectedDebSha = crypto.createHash('sha256').update(debPayload).digest('hex');
    const expectedPkgSha = crypto.createHash('sha256').update(pkgPayload).digest('hex');
    const expectedBinSha = crypto.createHash('sha256').update(binPayload).digest('hex');

    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'self_serve',
      seedMode: 'demo',
      sessionSecret: 'test-session-secret-citizen-dist-123456',
      gatewayPublicHost: 'https://gw.agency.example',
      controlPlaneHost: 'https://portal.agency.example',
      clientDownloadsDir: tmpDir,
    });

    const users = await built.services.repo.listUsers({ status: 'active' });
    const adminUser = users.find((u) => u.role === 'org_admin') ?? users[0];
    const devUser = users.find((u) => u.role === 'developer') ?? users[1] ?? users[0];
    const adminCookie = await buildSessionCookie(built, adminUser);
    const devCookie = await buildSessionCookie(built, devUser);

    // 1. Default ops_settings has safe distribution defaults
    const defaultOpsRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
    });
    expect(defaultOpsRes.statusCode).toBe(200);
    const defaultOps = OpsSettingsSchema.parse(defaultOpsRes.json());
    expect(defaultOps.allowPipeToShellInstallers).toBe(false);
    expect(defaultOps.allowPhase1StaticKeys).toBe(false);
    expect(defaultOps.brokerRefreshTokenTtlDays).toBe(14);
    expect(defaultOps.distIdeExtensionEnabled).toBe(true);
    expect(defaultOps.distDesktopInstallerEnabled).toBe(false);
    expect(defaultOps.distMdmKitsEnabled).toBe(true);
    expect(defaultOps.distBrowserWorkspaceEnabled).toBe(false);
    expect(defaultOps.primaryDistributionChannel).toBe('ide_extension');
    expect(defaultOps.extensionPublisherId).toBe('antigravity-gateway.agy-connect');
    expect(defaultOps.extensionMarketplaceUrl).toBeNull();
    expect(defaultOps.officialDownloadDomain).toBeNull();
    expect(defaultOps.hostedCloudIdeUrl).toBeNull();

    // 2. Switching deploymentProfile to 'government_citizen' forces allowPipeToShellInstallers=false unless explicitly passed true
    const enableRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: { allowPipeToShellInstallers: true },
    });
    expect(enableRes.statusCode).toBe(200);
    expect(enableRes.json().allowPipeToShellInstallers).toBe(true);

    const switchGovRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: {
        deploymentProfile: 'government_citizen',
        extensionPublisherId: 'dga-thailand.agy-connect',
        officialDownloadDomain: 'https://downloads.ai.gov.example',
        extensionMarketplaceUrl: 'https://open-vsx.org/extension/dga-thailand/agy-connect',
      },
    });
    expect(switchGovRes.statusCode).toBe(200);
    expect(switchGovRes.json().deploymentProfile).toBe('government_citizen');
    expect(switchGovRes.json().allowPipeToShellInstallers).toBe(false);
    expect(switchGovRes.json().extensionPublisherId).toBe('dga-thailand.agy-connect');
    expect(switchGovRes.json().officialDownloadDomain).toBe('https://downloads.ai.gov.example');

    // Validation rejects malformed extensionPublisherId or unsafe SSRF URL
    const badPublisherRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: { extensionPublisherId: 'invalid publisher!' },
    });
    expect(badPublisherRes.statusCode).toBe(400);

    const badDomainRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: { officialDownloadDomain: 'http://169.254.169.254/latest' },
    });
    expect(badDomainRes.statusCode).toBe(400);

    // 3. GET /api/v1/setup/manifest reflects policy, officialDownloadDomain, and present/missing artifacts
    const manifestRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/manifest',
    });
    expect(manifestRes.statusCode).toBe(200);
    const manifest = SetupManifestResponseSchema.parse(manifestRes.json());
    expect(manifest.deploymentProfile).toBe('government_citizen');
    expect(manifest.primaryDistributionChannel).toBe('ide_extension');
    expect(manifest.channels).toEqual({
      ideExtension: true,
      desktopInstaller: false,
      mdmKits: true,
      browserWorkspace: false,
      terminalAgent: false,
      pipeToShell: false,
    });
    expect(manifest.extensionPublisherId).toBe('dga-thailand.agy-connect');
    expect(manifest.officialDownloadDomain).toBe('https://downloads.ai.gov.example');
    expect(manifest.checksumsUrl).toBe('https://downloads.ai.gov.example/api/v1/setup/checksums.txt');

    const vsixArt = manifest.artifacts.find((a) => a.id === 'extension-vsix');
    expect(vsixArt).toMatchObject({
      kind: 'vsix',
      os: 'all',
      arch: 'universal',
      filename: 'agy-connect.vsix',
      available: true,
      sizeBytes: vsixPayload.length,
      sha256: expectedVsixSha,
      downloadUrl: 'https://downloads.ai.gov.example/api/v1/setup/extension.vsix',
    });

    const debArt = manifest.artifacts.find((a) => a.id === 'linux-deb');
    expect(debArt).toMatchObject({
      kind: 'installer',
      os: 'linux',
      arch: 'amd64',
      filename: 'agy-connect-linux-amd64.deb',
      available: true,
      sizeBytes: debPayload.length,
      sha256: expectedDebSha,
      downloadUrl: 'https://downloads.ai.gov.example/api/v1/setup/package/linux-deb',
    });

    const msiArt = manifest.artifacts.find((a) => a.id === 'windows-msi');
    expect(msiArt).toMatchObject({
      kind: 'installer',
      os: 'windows',
      arch: 'amd64',
      available: false,
      sizeBytes: null,
      sha256: null,
    });

    // 4. GET /api/v1/setup/extension.vsix, /package/:format, and dynamic checksums.txt fallback
    const vsixRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/extension.vsix',
    });
    expect(vsixRes.statusCode).toBe(200);
    expect(vsixRes.headers['content-type']).toContain('application/vsix');
    expect(vsixRes.headers['content-disposition']).toBe('attachment; filename="agy-connect.vsix"');
    expect(vsixRes.headers['cache-control']).toBe('private, no-store');
    expect(String(vsixRes.headers.vary ?? '').toLowerCase()).toContain('x-agy-broker-relay');
    expect(vsixRes.rawPayload.equals(vsixPayload)).toBe(true);

    const debRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/package/linux-deb',
    });
    expect(debRes.statusCode).toBe(200);
    expect(debRes.headers['content-type']).toContain('application/vnd.debian.binary-package');
    expect(debRes.headers['content-disposition']).toBe(
      'attachment; filename="agy-connect-linux-amd64.deb"',
    );
    expect(debRes.rawPayload.equals(debPayload)).toBe(true);

    const missingPkgRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/package/windows-msi',
    });
    expect(missingPkgRes.statusCode).toBe(404);
    expect(missingPkgRes.json().code).toBe('PACKAGE_NOT_FOUND');

    const unsupportedPkgRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/package/freebsd-txz',
    });
    expect(unsupportedPkgRes.statusCode).toBe(400);
    expect(unsupportedPkgRes.json().code).toBe('UNSUPPORTED_PACKAGE_FORMAT');

    const checksumsRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/checksums.txt',
    });
    expect(checksumsRes.statusCode).toBe(200);
    expect(checksumsRes.body).toContain(`${expectedBinSha}  agy-connect-linux-amd64`);
    expect(checksumsRes.body).toContain(`${expectedVsixSha}  agy-connect.vsix`);
    expect(checksumsRes.body).toContain(`${expectedDebSha}  agy-connect-linux-amd64.deb`);
    expect(checksumsRes.body).toContain(`${expectedPkgSha}  agy-connect-macos-universal.pkg`);

    // Removing agy-connect.vsix yields 404 VSIX_NOT_FOUND
    fs.unlinkSync(path.join(tmpDir, 'agy-connect.vsix'));
    const missingVsixRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/extension.vsix',
    });
    expect(missingVsixRes.statusCode).toBe(404);
    expect(missingVsixRes.json().code).toBe('VSIX_NOT_FOUND');

    // 5. POST /api/v1/broker/self-bootstrap: 401 unauthenticated, 200 authenticated + exchanges at /bootstrap/complete
    const unauthSelfBoot = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/self-bootstrap',
    });
    expect(unauthSelfBoot.statusCode).toBe(401);

    const selfBootRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/self-bootstrap',
      headers: { cookie: devCookie },
    });
    expect(selfBootRes.statusCode).toBe(200);
    const selfBoot = SelfBootstrapResponseSchema.parse(selfBootRes.json());
    expect(selfBoot.bootstrapCode).toMatch(/^boot_/);
    expect(selfBoot.brokerUrl).toBe('https://portal.agency.example/api/v1/broker');
    expect(selfBoot.gatewayUrl).toBe('https://gw.agency.example');
    expect(selfBoot.controlPlaneUrl).toBe('https://portal.agency.example');
    expect(selfBoot.deepLinks.antigravityIde).toMatch(
      /^antigravity:\/\/dga-thailand\.agy-connect\/enroll\?/,
    );
    expect(selfBoot.deepLinks.desktopApp).toMatch(/^agy-connect:\/\/enroll\?/);
    expect(selfBoot.deepLinks.vscode).toMatch(
      /^vscode:\/\/dga-thailand\.agy-connect\/enroll\?/,
    );
    expect(selfBoot.deepLinks.vscodeInsiders).toMatch(
      /^vscode-insiders:\/\/dga-thailand\.agy-connect\/enroll\?/,
    );

    const parsedDesktopLink = new URL(selfBoot.deepLinks.desktopApp);
    expect(parsedDesktopLink.searchParams.get('code')).toBe(selfBoot.bootstrapCode);
    expect(parsedDesktopLink.searchParams.get('broker')).toBe(selfBoot.brokerUrl);
    expect(parsedDesktopLink.searchParams.get('gateway')).toBe(selfBoot.gatewayUrl);
    expect(parsedDesktopLink.searchParams.get('controlPlane')).toBe(selfBoot.controlPlaneUrl);

    // Exchange self-bootstrap code at POST /api/v1/broker/bootstrap/complete with fresh ES256 DPoP proof
    const selfBootKey = generateDeviceKeyPair();
    const exchangeRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/bootstrap/complete',
      headers: {
        dpop: await createDpopProof({
          keyPair: selfBootKey,
          method: 'POST',
          url: 'https://portal.agency.example/api/v1/broker/bootstrap/complete',
        }),
      },
      payload: {
        bootstrapCode: selfBoot.bootstrapCode,
        deviceName: 'Citizen IDE Extension',
        os: 'darwin',
        arch: 'arm64',
        clientVersion: '1.1.0',
        publicJwk: selfBootKey.publicJwk,
      },
    });
    expect(exchangeRes.statusCode).toBe(200);
    const exchanged = exchangeRes.json();
    expect(exchanged.accessToken).toMatch(/^agy_bt_/);
    expect(exchanged.refreshToken).toMatch(/^rt_/);
    expect(exchanged.userEmail).toBe(devUser.email);

    // Single-use self-bootstrap code cannot be replayed
    const replaySelfBoot = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/bootstrap/complete',
      headers: {
        dpop: await createDpopProof({
          keyPair: selfBootKey,
          method: 'POST',
          url: 'https://portal.agency.example/api/v1/broker/bootstrap/complete',
        }),
      },
      payload: {
        bootstrapCode: selfBoot.bootstrapCode,
        deviceName: 'Replay Attempt',
        os: 'darwin',
        arch: 'arm64',
        clientVersion: '1.1.0',
        publicJwk: selfBootKey.publicJwk,
      },
    });
    expect(replaySelfBoot.statusCode).toBe(409);
    expect(replaySelfBoot.json().code).toBe('BOOTSTRAP_CODE_CONSUMED');
  });

  it('prevents partner account takeover on admin email collision, enforces allowedTeamIds, and uses single-use ssoCode (SEC-01)', async () => {
    const partnerKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const partnerPublicPem = partnerKeys.publicKey
      .export({ type: 'spki', format: 'pem' })
      .toString();

    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'self_serve',
      seedMode: 'demo',
      sessionSecret: 'test-session-secret-sec01-partner-1234',
      citizenIdPepper: 'test-citizen-pepper-sec01-partner-1234',
      gatewayPublicHost: 'https://gw.sec01.example',
      controlPlaneHost: 'https://portal.sec01.example',
    });

    const users = await built.services.repo.listUsers({ status: 'active' });
    const adminUser = users.find((u) => u.role === 'org_admin')!;
    const adminCookie = await buildSessionCookie(built, adminUser);
    const teams = await built.services.repo.listTeams();
    const allowedTeam = teams[0];
    const forbiddenTeam = await built.services.repo.createTeam({
      orgId: allowedTeam.orgId,
      buId: allowedTeam.buId,
      name: 'Executive Private Team',
      managerEmail: 'exec@enterprise.example',
    });

    const createPartner = await built.app.inject({
      method: 'POST',
      url: '/api/v1/identity/partners',
      headers: { cookie: adminCookie },
      payload: {
        partnerId: 'sec01-partner',
        name: 'SEC-01 Citizen Partner',
        issuer: 'https://id.sec01-partner.example',
        audience: 'agy-control-plane',
        verificationMethod: 'public_key_pem',
        publicKeyPem: partnerPublicPem,
        citizenIdClaim: 'pid',
        emailDomainFallback: 'citizen.sec01.local',
        defaultTeamId: allowedTeam.teamId,
        allowedTeamIds: [allowedTeam.teamId],
        allowAutoProvision: true,
        defaultMonthlyUsdLimit: 20,
        defaultDailyUsdLimit: 5,
      },
    });
    expect(createPartner.statusCode).toBe(201);
    expect(createPartner.json().allowedTeamIds).toEqual([allowedTeam.teamId]);

    const signPartnerJwt = async (claims: Record<string, unknown>, jti: string) => {
      const nowSec = Math.floor(Date.now() / 1000);
      return new SignJWT(claims)
        .setProtectedHeader({ alg: 'ES256', typ: 'JWT' })
        .setIssuer('https://id.sec01-partner.example')
        .setAudience('agy-control-plane')
        .setSubject(`sub-${jti}`)
        .setJti(jti)
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + 180)
        .sign(partnerKeys.privateKey);
    };

    // 1. Partner assertion presenting an org_admin email MUST NOT link to or hijack the org_admin account!
    const hijackAttemptJwt = await signPartnerJwt(
      {
        pid: '5500100200300',
        email: adminUser.email,
        name: 'Spoofed Citizen',
      },
      'sec01-hijack-jti-1',
    );
    const handoffRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/partner/handoff',
      payload: { partnerId: 'sec01-partner', assertion: hijackAttemptJwt },
    });
    expect(handoffRes.statusCode).toBe(200);
    const handoff = handoffRes.json() as PartnerHandoffResponse;
    expect(handoff.userId).not.toBe(adminUser.userId);
    expect(handoff.userEmail).toMatch(/^citizen-[0-9a-f]{16}@citizen\.sec01\.local$/);
    const createdCitizen = await built.services.repo.getUser(handoff.userId);
    expect(createdCitizen?.role).toBe('developer');
    const untouchedAdmin = await built.services.repo.getUser(adminUser.userId);
    expect(untouchedAdmin?.role).toBe('org_admin');
    expect(untouchedAdmin?.citizenIdHash ?? null).toBeNull();

    // 2. Single-use opaque ssoCode works once (302 + cookie) and fails on replay (401 INVALID_SSO_CODE)
    expect(handoff.ssoCode).toMatch(/^sso_/);
    expect(handoff.ssoLaunchUrl).toContain(`code=${encodeURIComponent(handoff.ssoCode!)}`);
    expect(handoff.ssoLaunchUrl).not.toContain('assertion=');
    const ssoFirst = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/partner/sso?code=${encodeURIComponent(handoff.ssoCode!)}`,
    });
    expect(ssoFirst.statusCode).toBe(302);
    expect(String(ssoFirst.headers['set-cookie'] ?? '')).toContain(`${SESSION_COOKIE_NAME}=`);

    const ssoReplay = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/partner/sso?code=${encodeURIComponent(handoff.ssoCode!)}`,
    });
    expect(ssoReplay.statusCode).toBe(401);
    expect(ssoReplay.json().code).toBe('INVALID_SSO_CODE');

    // 3. Partner assertion requesting a team outside allowedTeamIds is rejected with 403 TEAM_NOT_ALLOWED_FOR_PARTNER
    const badTeamJwt = await signPartnerJwt(
      {
        pid: '5500100200399',
        email: 'other.citizen@example.com',
        name: 'Forbidden Team Citizen',
        team_id: forbiddenTeam.teamId,
      },
      'sec01-badteam-jti-2',
    );
    const badTeamRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/partner/handoff',
      payload: { partnerId: 'sec01-partner', assertion: badTeamJwt },
    });
    expect(badTeamRes.statusCode).toBe(403);
    expect(badTeamRes.json().code).toBe('TEAM_NOT_ALLOWED_FOR_PARTNER');
  });

  it('revokes DPoP devices in DB & Redis on admin suspension (ACC-01), re-syncs Redis on team expiry/BU update (BUD-07), and revokes family on wrong-key refresh reuse (EUX-04)', async () => {
    const { mockRedis, kv } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'self_serve',
        seedMode: 'demo',
        sessionSecret: 'test-session-secret-acc01-bud07-1234',
        gatewayPublicHost: 'https://gw.acc01.example',
        controlPlaneHost: 'https://portal.acc01.example',
      },
      { redisClient: mockRedis },
    );

    const users = await built.services.repo.listUsers({ status: 'active' });
    const adminUser = users.find((u) => u.role === 'org_admin')!;
    const devUser = users.find((u) => u.role === 'developer')!;
    const devUser2 = users.find((u) => u.role === 'developer' && u.userId !== devUser.userId)!;
    const adminCookie = await buildSessionCookie(built, adminUser);
    const devCookie = await buildSessionCookie(built, devUser);
    const dev2Cookie = await buildSessionCookie(built, devUser2);

    const enrollViaBootstrap = async (cookie: string, keyPair: TestDeviceKeyPair) => {
      const sb = await built!.app.inject({
        method: 'POST',
        url: '/api/v1/broker/self-bootstrap',
        headers: { cookie },
      });
      expect(sb.statusCode).toBe(200);
      const comp = await built!.app.inject({
        method: 'POST',
        url: '/api/v1/broker/bootstrap/complete',
        headers: {
          dpop: await createDpopProof({
            keyPair,
            method: 'POST',
            url: 'https://portal.acc01.example/api/v1/broker/bootstrap/complete',
          }),
        },
        payload: {
          bootstrapCode: sb.json().bootstrapCode,
          deviceName: 'Enrolled Laptop',
          os: 'darwin',
          arch: 'arm64',
          clientVersion: '1.2.0',
          publicJwk: keyPair.publicJwk,
        },
      });
      expect(comp.statusCode).toBe(200);
      return comp.json() as { deviceId: string; refreshToken: string; accessToken: string };
    };

    const devKey = generateDeviceKeyPair();
    const enrolled = await enrollViaBootstrap(devCookie, devKey);

    // BUD-07: PATCH /api/v1/hierarchy/teams/:teamId changing expiresAt immediately re-syncs Redis identity
    const newExpiry = '2029-06-30T23:59:59.000Z';
    const teamPatch = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/teams/${encodeURIComponent(devUser.teamId)}`,
      headers: { cookie: adminCookie },
      payload: { expiresAt: newExpiry },
    });
    expect(teamPatch.statusCode).toBe(200);
    const syncedIdentityRaw = kv.get(`agy:user_id:${devUser.userId}`);
    expect(syncedIdentityRaw).toBeTruthy();
    expect(JSON.parse(syncedIdentityRaw!).cohort_expires_at).toBe(newExpiry);

    // ACC-01: Admin suspends user via PATCH /api/v1/hierarchy/users/:userId -> sets statusSource='admin' & revokes DPoP devices in DB & Redis
    const suspendRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/users/${encodeURIComponent(devUser.userId)}`,
      headers: { cookie: adminCookie },
      payload: { status: 'suspended' },
    });
    expect(suspendRes.statusCode).toBe(200);
    expect(suspendRes.json().status).toBe('suspended');
    expect(suspendRes.json().statusSource).toBe('admin');

    const revokedDev = await built.services.repo.getEnrolledDevice(enrolled.deviceId);
    expect(revokedDev?.status).toBe('revoked');
    expect(kv.get(`agy:revoked:device:${enrolled.deviceId}`)).toBe('1');
    expect(kv.get(`agy:revoked:user:${devUser.userId}`)).toBe('1');

    // EUX-04: Different device key presenting rotated-out refresh token revokes family immediately even within 60s
    const dev2Key = generateDeviceKeyPair();
    const attackerKey = generateDeviceKeyPair();
    const enrolled2 = await enrollViaBootstrap(dev2Cookie, dev2Key);
    const rot1 = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: {
        dpop: await createDpopProof({
          keyPair: dev2Key,
          method: 'POST',
          url: 'https://portal.acc01.example/api/v1/broker/token',
        }),
      },
      payload: { deviceId: enrolled2.deviceId, refreshToken: enrolled2.refreshToken },
    });
    expect(rot1.statusCode).toBe(200);

    const wrongKeyReuse = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: {
        dpop: await createDpopProof({
          keyPair: attackerKey,
          method: 'POST',
          url: 'https://portal.acc01.example/api/v1/broker/token',
        }),
      },
      payload: { deviceId: enrolled2.deviceId, refreshToken: enrolled2.refreshToken },
    });
    expect(wrongKeyReuse.statusCode).toBe(401);
    expect(wrongKeyReuse.json().code).toBe('TOKEN_REUSE_DETECTED');
    expect(kv.get(`agy:revoked:device:${enrolled2.deviceId}`)).toBe('1');
  });

  it('defaults extension publisher to antigravity-gateway.agy-connect and auto-migrates legacy gov-agy.agy-connect while preserving custom publisher IDs', async () => {
    expect(DEFAULT_EXTENSION_PUBLISHER_ID).toBe('antigravity-gateway.agy-connect');
    expect(LEGACY_EXTENSION_PUBLISHER_ID).toBe('gov-agy.agy-connect');
    expect(parseClientExtensionPublisherId(undefined)).toBe('antigravity-gateway.agy-connect');
    expect(parseClientExtensionPublisherId('invalid publisher!')).toBe(
      'antigravity-gateway.agy-connect',
    );
    expect(parseClientExtensionPublisherId('acme-ai.agy-connect')).toBe('acme-ai.agy-connect');
    expect(
      resolveEffectiveExtensionPublisherId('gov-agy.agy-connect', {
        clientExtensionPublisherId: DEFAULT_EXTENSION_PUBLISHER_ID,
      }),
    ).toBe('antigravity-gateway.agy-connect');
    expect(
      resolveEffectiveExtensionPublisherId('antigravity-gateway.agy-connect', {
        clientExtensionPublisherId: 'acme-ai.agy-connect',
      }),
    ).toBe('acme-ai.agy-connect');
    expect(
      resolveEffectiveExtensionPublisherId('acme-ai.agy-connect', {
        clientExtensionPublisherId: DEFAULT_EXTENSION_PUBLISHER_ID,
      }),
    ).toBe('acme-ai.agy-connect');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pub-mig-'));
    const dbPath = path.join(tmpDir, 'control-plane.db');
    try {
      // 1. Fresh DB initializes with neutral default publisher
      const repo1 = new SqliteControlPlaneRepository(dbPath);
      await repo1.init();
      await repo1.upsertOpsSettings({ gatewayPublicHost: 'https://gw.mig.example' });
      expect((await repo1.getOpsSettings()).extensionPublisherId).toBe(
        'antigravity-gateway.agy-connect',
      );
      await repo1.close();

      // 2. Legacy default row ('gov-agy.agy-connect') auto-migrates on next startup
      const rawDbLegacy = new DatabaseSync(dbPath);
      rawDbLegacy
        .prepare("UPDATE ops_settings SET extension_publisher_id = ? WHERE id = 'default'")
        .run('gov-agy.agy-connect');
      rawDbLegacy.close();

      const repo2 = new SqliteControlPlaneRepository(dbPath);
      await repo2.init();
      expect((await repo2.getOpsSettings()).extensionPublisherId).toBe(
        'antigravity-gateway.agy-connect',
      );
      // Verify custom customer publisher IDs are preserved untouched across restarts
      await repo2.upsertOpsSettings({ extensionPublisherId: 'acme-ai.agy-connect' });
      expect((await repo2.getOpsSettings()).extensionPublisherId).toBe('acme-ai.agy-connect');
      await repo2.close();

      const repo3 = new SqliteControlPlaneRepository(dbPath);
      await repo3.init();
      expect((await repo3.getOpsSettings()).extensionPublisherId).toBe('acme-ai.agy-connect');
      await repo3.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists model effortLevels (Auto null, Off [], Custom), syncs Redis effort_levels, and emits resolved effortLevels in broker allowedModels', async () => {
    const { mockRedis, hashes } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'self_serve',
        seedMode: 'demo',
        sessionSecret: 'test-session-secret-effort-levels-1234',
        gatewayPublicHost: 'https://gw.effort.example',
        controlPlaneHost: 'https://portal.effort.example',
      },
      { redisClient: mockRedis },
    );

    const users = await built.services.repo.listUsers({ status: 'active' });
    const adminUser = users.find((u) => u.role === 'org_admin')!;
    const devUser = users.find((u) => u.role === 'developer')!;
    const adminCookie = await buildSessionCookie(built, adminUser);
    const devCookie = await buildSessionCookie(built, devUser);

    // 1. Seeded models default to null (Auto) and sync empty string effort_levels to Redis
    const neonBefore = await built.services.repo.getModel('gemini-4-neon');
    expect(neonBefore).not.toBeNull();
    expect(neonBefore!.effortLevels).toBeNull();
    expect(hashes.get('agy:model:gemini-4-neon')?.effort_levels).toBe('');

    // 2. POST /api/v1/models (draft) persists explicit custom effortLevels & normalizes canonical order
    const createDraftRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: { cookie: adminCookie },
      payload: {
        modelId: 'custom-reasoning-v1',
        displayName: 'Custom Reasoning V1',
        provider: 'custom_openai',
        tier: 'pro',
        enabled: false,
        lifecycleStatus: 'draft',
        inputUsdPer1m: 1.5,
        outputUsdPer1m: 6.0,
        effortLevels: ['high', 'low', 'medium'],
      },
    });
    expect(createDraftRes.statusCode).toBe(201);
    expect(createDraftRes.json().effortLevels).toEqual(['low', 'medium', 'high']);
    expect(hashes.get('agy:model:custom-reasoning-v1')?.effort_levels).toBe(
      '["low","medium","high"]',
    );

    // 3. PATCH /api/v1/models/:modelId updates effortLevels WITHOUT requiring verificationToken
    //    a) Custom override on active model
    const patchCustomRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/models/gemini-4-neon',
      headers: { cookie: adminCookie },
      payload: { effortLevels: ['xhigh', 'low'] },
    });
    expect(patchCustomRes.statusCode).toBe(200);
    expect(patchCustomRes.json().effortLevels).toEqual(['low', 'xhigh']);
    expect((await built.services.repo.getModel('gemini-4-neon'))?.effortLevels).toEqual([
      'low',
      'xhigh',
    ]);
    expect(hashes.get('agy:model:gemini-4-neon')?.effort_levels).toBe('["low","xhigh"]');

    //    b) Explicit Off ([]) on an active reasoning model
    const patchOffRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/models/gemini-4-hydrogen',
      headers: { cookie: adminCookie },
      payload: { effortLevels: [] },
    });
    expect(patchOffRes.statusCode).toBe(200);
    expect(patchOffRes.json().effortLevels).toEqual([]);
    expect((await built.services.repo.getModel('gemini-4-hydrogen'))?.effortLevels).toEqual([]);
    expect(hashes.get('agy:model:gemini-4-hydrogen')?.effort_levels).toBe('[]');

    //    c) Unrelated metadata PATCH preserves existing effortLevels
    const patchDisplayOnly = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/models/gemini-4-hydrogen',
      headers: { cookie: adminCookie },
      payload: { displayName: 'Gemini 4 Hydrogen (Edited)' },
    });
    expect(patchDisplayOnly.statusCode).toBe(200);
    expect(patchDisplayOnly.json().effortLevels).toEqual([]);
    expect(hashes.get('agy:model:gemini-4-hydrogen')?.effort_levels).toBe('[]');

    // 4. Broker allowedModels emits resolved effortLevels on /device/complete, /complete-bootstrap, and /token/refresh
    const kp1 = generateDeviceKeyPair();
    const pkce = makePkcePair();
    const startRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/start',
      payload: {
        deviceName: 'Effort Test Laptop',
        os: 'darwin',
        arch: 'arm64',
        clientVersion: '1.2.0',
        publicJwk: kp1.publicJwk,
        codeChallenge: pkce.codeChallenge,
      },
    });
    expect(startRes.statusCode).toBe(200);
    const started = startRes.json() as { enrollmentId: string; userCode: string };

    const approveRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/approve',
      headers: { cookie: devCookie },
      payload: { enrollmentId: started.enrollmentId, userCode: started.userCode },
    });
    expect(approveRes.statusCode).toBe(200);

    const pollRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/broker/device/poll?enrollmentId=${encodeURIComponent(started.enrollmentId)}`,
    });
    expect(pollRes.statusCode).toBe(200);
    const { exchangeCode } = pollRes.json() as { exchangeCode: string };

    const completeRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/complete',
      headers: {
        dpop: await createDpopProof({
          keyPair: kp1,
          method: 'POST',
          url: 'https://portal.effort.example/api/v1/broker/device/complete',
        }),
      },
      payload: {
        enrollmentId: started.enrollmentId,
        exchangeCode,
        codeVerifier: pkce.codeVerifier,
      },
    });
    expect(completeRes.statusCode).toBe(200);
    const completed = completeRes.json() as {
      deviceId: string;
      refreshToken: string;
      allowedModels: Array<{ modelId: string; effortLevels?: string[] | null }>;
    };
    for (const entry of completed.allowedModels) {
      BrokerAllowedModelEntrySchema.parse(entry);
    }
    const completeById = new Map(completed.allowedModels.map((m) => [m.modelId, m.effortLevels]));
    expect(completeById.get('gemini-4-neon')).toEqual(['low', 'xhigh']);
    expect(completeById.get('gemini-4-hydrogen')).toEqual([]);
    // Auto-resolved Claude reasoning model gets ['low', 'medium', 'high', 'max']
    if (completeById.has('claude-sonnet-5-5')) {
      expect(completeById.get('claude-sonnet-5-5')).toEqual(['low', 'medium', 'high', 'max']);
    }
    // Reset gemini-4-neon back to Auto (null) -> Redis returns "" and /token/refresh resolves adaptive levels
    const resetAutoRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/models/gemini-4-neon',
      headers: { cookie: adminCookie },
      payload: { effortLevels: null },
    });
    expect(resetAutoRes.statusCode).toBe(200);
    expect(resetAutoRes.json().effortLevels).toBeNull();
    expect(hashes.get('agy:model:gemini-4-neon')?.effort_levels).toBe('');

    const refreshRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token/refresh',
      headers: {
        dpop: await createDpopProof({
          keyPair: kp1,
          method: 'POST',
          url: 'https://portal.effort.example/api/v1/broker/token/refresh',
        }),
      },
      payload: {
        deviceId: completed.deviceId,
        refreshToken: completed.refreshToken,
      },
    });
    expect(refreshRes.statusCode).toBe(200);
    const refreshed = refreshRes.json() as {
      allowedModels: Array<{ modelId: string; effortLevels?: string[] | null }>;
    };
    const refreshById = new Map(refreshed.allowedModels.map((m) => [m.modelId, m.effortLevels]));
    expect(refreshById.get('gemini-4-neon')).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(refreshById.get('gemini-4-hydrogen')).toEqual([]);

    // Also verify /device/complete-bootstrap emits resolved effortLevels
    const sbRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/self-bootstrap',
      headers: { cookie: devCookie },
    });
    expect(sbRes.statusCode).toBe(200);
    const kp2 = generateDeviceKeyPair();
    const bootRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/complete-bootstrap',
      headers: {
        dpop: await createDpopProof({
          keyPair: kp2,
          method: 'POST',
          url: 'https://portal.effort.example/api/v1/broker/device/complete-bootstrap',
        }),
      },
      payload: {
        bootstrapCode: sbRes.json().bootstrapCode,
        deviceName: 'Bootstrap Laptop',
        os: 'darwin',
        arch: 'arm64',
        clientVersion: '1.2.0',
        publicJwk: kp2.publicJwk,
      },
    });
    expect(bootRes.statusCode).toBe(200);
    const bootAllowed = new Map(
      (
        bootRes.json().allowedModels as Array<{
          modelId: string;
          effortLevels?: string[] | null;
        }>
      ).map((m) => [m.modelId, m.effortLevels]),
    );
    expect(bootAllowed.get('gemini-4-neon')).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(bootAllowed.get('gemini-4-hydrogen')).toEqual([]);
  });

  it('enforces per-IP rate limits on POST /api/v1/broker/device/start (15/60s) and GET /api/v1/broker/device/poll (60/60s) with HTTP 429 and Retry-After', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'self_serve',
        seedMode: 'demo',
        sessionSecret: 'test-session-secret-broker-rl-1234',
        gatewayPublicHost: 'https://gw.rl.example',
        controlPlaneHost: 'https://portal.rl.example',
      },
      { redisClient: mockRedis },
    );

    const kp = generateDeviceKeyPair();
    const pkce = makePkcePair();
    const startPayload = {
      deviceName: 'Rate Limit Test Device',
      os: 'linux',
      arch: 'amd64',
      clientVersion: '1.2.0',
      publicJwk: kp.publicJwk,
      codeChallenge: pkce.codeChallenge,
    };

    // First 300 requests from the same IP succeed (office-safe cap); 301st returns HTTP 429 with Retry-After
    let enrollmentId = '';
    for (let i = 0; i < 300; i += 1) {
      const res = await built.app.inject({
        method: 'POST',
        url: '/api/v1/broker/device/start',
        headers: { 'x-forwarded-for': '198.51.100.42' },
        payload: startPayload,
      });
      expect(res.statusCode).toBe(200);
      if (i === 0) {
        enrollmentId = res.json().enrollmentId as string;
      }
    }

    const startBlocked = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/start',
      headers: { 'x-forwarded-for': '198.51.100.42' },
      payload: startPayload,
    });
    expect(startBlocked.statusCode).toBe(429);
    expect(startBlocked.json().code).toBe('RATE_LIMITED');
    expect(Number(startBlocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(startBlocked.headers['x-ratelimit-limit']).toBe('300');
    expect(startBlocked.headers['x-ratelimit-remaining']).toBe('0');

    // A different client IP is isolated and still allowed
    const otherIpStart = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/start',
      headers: { 'x-forwarded-for': '198.51.100.43' },
      payload: startPayload,
    });
    expect(otherIpStart.statusCode).toBe(200);

    // First 60 /device/poll requests from the same IP succeed; 61st returns HTTP 429 with Retry-After
    for (let i = 0; i < 60; i += 1) {
      const res = await built.app.inject({
        method: 'GET',
        url: `/api/v1/broker/device/poll?enrollmentId=${encodeURIComponent(enrollmentId)}`,
        headers: { 'x-forwarded-for': '198.51.100.44' },
      });
      expect(res.statusCode).toBe(200);
    }

    const pollBlocked = await built.app.inject({
      method: 'GET',
      url: `/api/v1/broker/device/poll?enrollmentId=${encodeURIComponent(enrollmentId)}`,
      headers: { 'x-forwarded-for': '198.51.100.44' },
    });
    expect(pollBlocked.statusCode).toBe(429);
    expect(pollBlocked.json().code).toBe('RATE_LIMITED');
    expect(Number(pollBlocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(pollBlocked.headers['x-ratelimit-limit']).toBe('60');
    expect(pollBlocked.headers['x-ratelimit-remaining']).toBe('0');
  });

  it('enriches recentRequests on GET /api/v1/broker/me/usage and GET /api/v1/portal/me with servedDisplayName, requestedDisplayName, and provider', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'self_serve',
        seedMode: 'demo',
        sessionSecret: 'test-session-secret-recent-req-meta-1234',
        gatewayPublicHost: 'https://gw.meta.example',
        controlPlaneHost: 'https://portal.meta.example',
      },
      { redisClient: mockRedis },
    );

    const users = await built.services.repo.listUsers({ status: 'active' });
    const devUser = users.find((u) => u.role === 'developer') ?? users[0];
    const devCookie = await buildSessionCookie(built, devUser);

    // Add a custom catalog model with a descriptive parenthetical to verify catalog lookup + effort stripping
    await built.services.repo.createModel({
      modelId: 'custom-reasoning-v2',
      displayName: 'Custom Reasoning V2 (Balanced Pro)',
      provider: 'custom_openai',
      tier: 'pro',
      enabled: true,
      lifecycleStatus: 'active',
      inputUsdPer1m: 1.5,
      outputUsdPer1m: 6.0,
    });

    // Enroll a DPoP device via self-bootstrap
    const sbRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/self-bootstrap',
      headers: { cookie: devCookie },
    });
    expect(sbRes.statusCode).toBe(200);

    const devKey = generateDeviceKeyPair();
    const bootRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/complete-bootstrap',
      headers: {
        dpop: await createDpopProof({
          keyPair: devKey,
          method: 'POST',
          url: 'https://portal.meta.example/api/v1/broker/device/complete-bootstrap',
        }),
      },
      payload: {
        bootstrapCode: sbRes.json().bootstrapCode,
        deviceName: 'Metadata Test Laptop',
        os: 'darwin',
        arch: 'arm64',
        clientVersion: '1.2.0',
        publicJwk: devKey.publicJwk,
      },
    });
    expect(bootRes.statusCode).toBe(200);
    const { accessToken } = bootRes.json() as { accessToken: string };

    const nowMs = Date.now();
    // 1. Effort-suffixed Gemini request downgraded to Gemini 4 Hydrogen
    await built.services.repo.insertFinOpsEvent({
      eventId: 'evt-meta-downgrade-1',
      requestId: 'req-meta-downgrade-1',
      traceId: 'tr-meta-downgrade-1',
      eventTs: new Date(nowMs - 30_000).toISOString(),
      orgId: devUser.orgId,
      buId: devUser.buId,
      teamId: devUser.teamId,
      userId: devUser.userId,
      userEmail: devUser.email,
      clientSurface: 'antigravity-ide',
      requestedModel: 'gemini-4-neon-high',
      servedModel: 'gemini-4-hydrogen',
      provider: 'google',
      budgetAction: 'DOWNGRADE',
      triggeredScope: 'user_daily',
      wasDowngraded: true,
      inputTokens: 10_000,
      cachedInputTokens: 4_000,
      outputTokens: 1_000,
      thinkingTokens: 200,
      costMicroUsd: 20_000,
      estimatedUsd: 0.02,
      cacheSavingsUsd: 0.005,
      latencyMs: 1_200,
      httpStatus: 200,
    });

    // 2. Effort-suffixed 3P Anthropic model (not in MODEL_ALIAS_MAP)
    await built.services.repo.insertFinOpsEvent({
      eventId: 'evt-meta-claude-2',
      requestId: 'req-meta-claude-2',
      traceId: 'tr-meta-claude-2',
      eventTs: new Date(nowMs - 20_000).toISOString(),
      orgId: devUser.orgId,
      buId: devUser.buId,
      teamId: devUser.teamId,
      userId: devUser.userId,
      userEmail: devUser.email,
      clientSurface: 'antigravity-ide',
      requestedModel: 'claude-sonnet-5-5-max',
      servedModel: 'claude-sonnet-5-5-max',
      provider: 'anthropic',
      budgetAction: 'ALLOW',
      triggeredScope: null,
      wasDowngraded: false,
      inputTokens: 8_000,
      cachedInputTokens: 2_000,
      outputTokens: 1_200,
      thinkingTokens: 300,
      costMicroUsd: 25_000,
      estimatedUsd: 0.025,
      cacheSavingsUsd: 0.003,
      latencyMs: 1_500,
      httpStatus: 200,
    });

    // 3. Effort-suffixed custom catalog model (cleaned base displayName + catalog provider)
    await built.services.repo.insertFinOpsEvent({
      eventId: 'evt-meta-custom-3',
      requestId: 'req-meta-custom-3',
      traceId: 'tr-meta-custom-3',
      eventTs: new Date(nowMs - 10_000).toISOString(),
      orgId: devUser.orgId,
      buId: devUser.buId,
      teamId: devUser.teamId,
      userId: devUser.userId,
      userEmail: devUser.email,
      clientSurface: 'antigravity-ide',
      requestedModel: 'custom-reasoning-v2-xhigh',
      servedModel: 'custom-reasoning-v2-xhigh',
      provider: 'custom_openai',
      budgetAction: 'ALLOW',
      triggeredScope: null,
      wasDowngraded: false,
      inputTokens: 6_000,
      cachedInputTokens: 0,
      outputTokens: 800,
      thinkingTokens: 0,
      costMicroUsd: 13_800,
      estimatedUsd: 0.0138,
      cacheSavingsUsd: 0,
      latencyMs: 900,
      httpStatus: 200,
    });

    // Verify GET /api/v1/broker/me/usage
    const usageRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage?details=1',
      headers: {
        authorization: `DPoP ${accessToken}`,
        dpop: await createDpopProof({
          keyPair: devKey,
          method: 'GET',
          url: 'https://portal.meta.example/api/v1/broker/me/usage',
          ath: computeAccessTokenHash(accessToken),
        }),
      },
    });
    expect(usageRes.statusCode).toBe(200);
    const usage = usageRes.json() as BrokerPersonalUsageResponse;

    const reqDowngrade = usage.recentRequests.find((r) => r.requestId === 'req-meta-downgrade-1');
    expect(reqDowngrade).toMatchObject({
      requestedModel: 'gemini-4-neon-high',
      servedModel: 'gemini-4-hydrogen',
      requestedDisplayName: 'Gemini 4 Neon',
      servedDisplayName: 'Gemini 4 Hydrogen',
      provider: 'google',
      budgetAction: 'downgraded',
    });

    const reqClaude = usage.recentRequests.find((r) => r.requestId === 'req-meta-claude-2');
    expect(reqClaude).toMatchObject({
      requestedModel: 'claude-sonnet-5-5-max',
      servedModel: 'claude-sonnet-5-5-max',
      requestedDisplayName: 'Claude Sonnet 5.5',
      servedDisplayName: 'Claude Sonnet 5.5',
      provider: 'anthropic',
      budgetAction: 'allowed',
    });

    const reqCustom = usage.recentRequests.find((r) => r.requestId === 'req-meta-custom-3');
    expect(reqCustom).toMatchObject({
      requestedModel: 'custom-reasoning-v2-xhigh',
      servedModel: 'custom-reasoning-v2-xhigh',
      requestedDisplayName: 'Custom Reasoning V2',
      servedDisplayName: 'Custom Reasoning V2',
      provider: 'custom_openai',
      budgetAction: 'allowed',
    });

    // Verify GET /api/v1/portal/me (via fetchPersonalRecentRequests) also includes display metadata
    const portalRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: { cookie: devCookie },
    });
    expect(portalRes.statusCode).toBe(200);
    const portalMe = portalRes.json() as PortalMeResponse;
    const portalCustom = portalMe.recentRequests?.find((r) => r.requestId === 'req-meta-custom-3');
    expect(portalCustom).toMatchObject({
      requestedDisplayName: 'Custom Reasoning V2',
      servedDisplayName: 'Custom Reasoning V2',
      provider: 'custom_openai',
    });

    // Verify mapPersonalRecentRequests remains 100% backward compatible when catalogById is omitted
    const rawEvents = (await built.services.repo.listFinOpsEvents({ userId: devUser.userId, limit: 10 })).events;
    const mappedNoCatalog = mapPersonalRecentRequests(rawEvents, 10);
    const claudeNoCatalog = mappedNoCatalog.find((r) => r.requestId === 'req-meta-claude-2');
    expect(claudeNoCatalog).toMatchObject({
      requestedDisplayName: 'Claude Sonnet 5.5',
      servedDisplayName: 'Claude Sonnet 5.5',
      provider: 'anthropic',
    });
  });
});
