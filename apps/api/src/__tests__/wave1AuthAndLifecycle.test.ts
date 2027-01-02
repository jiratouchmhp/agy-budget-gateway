import crypto from 'node:crypto';
import { SignJWT, createLocalJWKSet, decodeJwt, exportJWK, generateKeyPair } from 'jose';
import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { User } from '@agy/shared';
import { bootstrapProductionData } from '../db/bootstrap.js';
import { SqliteControlPlaneRepository } from '../db/repository.js';
import { loadConfig } from '../config.js';
import { parsePatScope } from '../routes/adminTokens.js';
import { setWorkloadOidcVerifierForTests } from '../routes/broker.js';
import { GOOGLE_IAP_JWT_ISSUER, setIapJwksForTests } from '../routes/context.js';
import { isValidWifSubjectPattern } from '../routes/serviceAccounts.js';
import { buildApp, isRouteAllowedByPatScopes, type BuiltApp } from '../server.js';
import {
  BrokerCryptoService,
  DEFAULT_DPOP_JTI_REPLAY_TTL_SECONDS,
} from '../services/brokerCrypto.js';
import { offboardUserLifecycle } from '../services/offboardingLifecycle.js';
import {
  SESSION_COOKIE_NAME,
  createSessionToken,
  hashPasswordAsync,
  verifyPasswordAsync,
  verifyPasswordConstantTimeAsync,
} from '../services/sessionAuth.js';
import {
  decryptTotpSecret,
  encryptTotpSecret,
  generateRecoveryCodes,
  generateTotpCode,
  hashLegacyRecoveryCode,
  hashRecoveryCodeV2,
  verifyAndConsumeRecoveryCode,
} from '../services/totp.js';

const TEST_SESSION_SECRET = 'wave1-stage2-test-session-secret-0123456789abcdef';
const TEST_MFA_KEY = 'wave1-stage2-dedicated-mfa-key-0123456789abcdef';
const TEST_RELAY_SECRET = 'wave1-stage2-relay-secret-0123456789abcdef';
const PORTAL_ORIGIN = 'https://portal.wave1.example';
const GATEWAY_ORIGIN = 'https://gateway.wave1.example';

function generateEcP256Pem(): string {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

function createMockRedis() {
  const kv = new Map<string, string>();
  const ttls = new Map<string, number>();
  const hashes = new Map<string, Record<string, string>>();
  const mockRedis = {
    status: 'ready',
    on: () => mockRedis,
    hset: async (key: string, fields: Record<string, string>) => {
      hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
      return Object.keys(fields).length;
    },
    hgetall: async (key: string) => ({ ...(hashes.get(key) ?? {}) }),
    set: async (key: string, val: string, ...args: Array<string | number>) => {
      const hasNx = args.some((a) => String(a).toUpperCase() === 'NX');
      if (hasNx && kv.has(key)) return null;
      kv.set(key, val);
      const exIdx = args.findIndex((a) => String(a).toUpperCase() === 'EX');
      if (exIdx >= 0 && args[exIdx + 1] !== undefined) {
        ttls.set(key, Number(args[exIdx + 1]));
      }
      return 'OK';
    },
    get: async (key: string) => kv.get(key) ?? null,
    mget: async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null),
    del: async (key: string) => {
      kv.delete(key);
      ttls.delete(key);
      hashes.delete(key);
      return 1;
    },
    incr: async (key: string) => {
      const next = (Number.parseInt(kv.get(key) ?? '0', 10) || 0) + 1;
      kv.set(key, String(next));
      return next;
    },
    expire: async (key: string, ttl: number) => {
      ttls.set(key, ttl);
      return 1;
    },
    lrange: async () => [],
    smembers: async () => [],
    ping: async () => 'PONG',
    quit: async () => 'OK',
    disconnect: () => {},
    pipeline: () => {
      const ops: Array<() => void> = [];
      const pipe = {
        hset: (key: string, fields: Record<string, string>) => {
          ops.push(() => hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields }));
          return pipe;
        },
        set: (key: string, val: string, ...args: Array<string | number>) => {
          ops.push(() => {
            kv.set(key, val);
            const exIdx = args.findIndex((a) => String(a).toUpperCase() === 'EX');
            if (exIdx >= 0 && args[exIdx + 1] !== undefined) {
              ttls.set(key, Number(args[exIdx + 1]));
            }
          });
          return pipe;
        },
        del: (key: string) => {
          ops.push(() => {
            kv.delete(key);
            ttls.delete(key);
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
  return { mockRedis, kv, ttls, hashes };
}

async function makeDeviceKeyPair() {
  const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
  const jwk = await exportJWK(publicKey);
  return {
    privateKey,
    publicJwk: {
      kty: 'EC' as const,
      crv: 'P-256' as const,
      x: jwk.x!,
      y: jwk.y!,
    },
  };
}

async function signDpop(params: {
  keyPair: Awaited<ReturnType<typeof makeDeviceKeyPair>>;
  method: string;
  url: string;
  jti?: string;
  iat?: number;
}): Promise<string> {
  return new SignJWT({
    jti: params.jti ?? crypto.randomUUID(),
    htm: params.method,
    htu: params.url,
    iat: params.iat ?? Math.floor(Date.now() / 1000),
  })
    .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: params.keyPair.publicJwk })
    .sign(params.keyPair.privateKey);
}

function extractCookie(setCookie: string | string[] | undefined): string {
  const raw = Array.isArray(setCookie) ? setCookie[0] : (setCookie ?? '');
  return raw.split(';')[0] ?? '';
}

function decodeCookieJwt(cookieHeader: string): Record<string, unknown> {
  const val = cookieHeader.replace(`${SESSION_COOKIE_NAME}=`, '');
  return decodeJwt(decodeURIComponent(val)) as Record<string, unknown>;
}

const openApps: BuiltApp[] = [];

async function startApp(
  overrides: Parameters<typeof buildApp>[0] = {},
  serviceOverrides: Parameters<typeof buildApp>[1] = {},
): Promise<BuiltApp> {
  const built = await buildApp(
    {
      nodeEnv: 'test',
      logLevel: 'silent',
      databaseUrl: '',
      redisUrl: '',
      litellmInternalUrl: '',
      sqlitePath: ':memory:',
      seedMode: 'bootstrap',
      authMode: 'local_pilot',
      sessionSecret: TEST_SESSION_SECRET,
      mfaEncryptionKey: TEST_MFA_KEY,
      brokerRelaySecret: TEST_RELAY_SECRET,
      controlPlaneHost: PORTAL_ORIGIN,
      gatewayPublicHost: GATEWAY_ORIGIN,
      bootstrapAdminEmail: 'admin@wave1.example',
      bootstrapAdminPassword: 'InitAdminPassword2027!',
      bootstrapForcePasswordChange: false,
      bootstrapSkipWizard: true,
      ...overrides,
    },
    serviceOverrides,
  );
  openApps.push(built);
  return built;
}

async function seedHierarchyAndUser(
  built: BuiltApp,
  spec: { email: string; role: User['role']; password?: string; mustChangePassword?: boolean },
) {
  const [team] = await built.services.repo.listTeams();
  const user = await built.services.repo.createUser({
    email: spec.email,
    displayName: spec.email.split('@')[0],
    orgId: team.orgId,
    buId: team.buId,
    teamId: team.teamId,
    role: spec.role,
    status: 'active',
    idpProvider: 'standalone_local',
    idpSubject: `standalone_local:${spec.email}`,
    mustChangePassword: spec.mustChangePassword ?? false,
  });
  await built.services.repo.upsertBudgetPolicy('user', user.userId, {
    monthlyUsdLimit: 200,
    dailyUsdLimit: 50,
  });
  if (spec.password) {
    await built.services.repo.setUserPasswordHash(user.userId, await hashPasswordAsync(spec.password));
  }
  return user;
}

afterEach(async () => {
  setWorkloadOidcVerifierForTests(null);
  setIapJwksForTests(null);
  vi.restoreAllMocks();
  delete process.env.CSRF_REQUIRE_ORIGIN;
  while (openApps.length > 0) {
    const app = openApps.pop()!;
    await app.app.close();
  }
});

describe('Wave 1 Stage 2 Worker C — Auth, Broker, MFA, PAT, WIF & Lifecycle Hardening', () => {
  it('API-26: BrokerCryptoService throws in production without valid non-placeholder signing key and loads with valid EC P-256 key', () => {
    expect(
      () =>
        new BrokerCryptoService({
          nodeEnv: 'production',
          brokerSigningPrivateKeyPem: '',
          brokerSigningKeysJson: '',
          citizenIdPepper: 'pepper',
        }),
    ).toThrow(/BROKER_SIGNING_PRIVATE_KEY_PEM/i);

    expect(
      () =>
        new BrokerCryptoService({
          nodeEnv: 'production',
          brokerSigningPrivateKeyPem: 'placeholder-broker-signing-key',
          brokerSigningKeysJson: 'placeholder-json',
          citizenIdPepper: 'pepper',
        }),
    ).toThrow(/BROKER_SIGNING_PRIVATE_KEY_PEM/i);

    const svc = new BrokerCryptoService({
      nodeEnv: 'production',
      brokerSigningPrivateKeyPem: generateEcP256Pem(),
      citizenIdPepper: 'pepper',
    });
    expect(svc.getPublicJwks().keys).toHaveLength(1);
  });

  it('API-32: widens recovery codes to 16 chars (80 bits) with v2 HMAC-SHA256, binds userId in TOTP v2 AAD, keeps legacy verification, enforces lockout, and rotates session on verify/disable', async () => {
    // Unit crypto checks
    const codes = generateRecoveryCodes(8);
    expect(codes).toHaveLength(8);
    for (const c of codes) {
      expect(c).toMatch(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
    }
    const v2Hash = hashRecoveryCodeV2(codes[0], TEST_MFA_KEY);
    expect(v2Hash.startsWith('v2:')).toBe(true);
    expect(
      verifyAndConsumeRecoveryCode(codes[0], [v2Hash], { hmacKey: TEST_MFA_KEY }).matched,
    ).toBe(true);
    expect(
      verifyAndConsumeRecoveryCode(codes[0], [v2Hash], { hmacKey: 'wrong-key-value-123456' }).matched,
    ).toBe(false);

    // Legacy unsalted SHA-256 recovery code still verifies
    const legacyHash = hashLegacyRecoveryCode('ABCD-2345');
    expect(
      verifyAndConsumeRecoveryCode('ABCD-2345', [legacyHash], { hmacKey: TEST_MFA_KEY }).matched,
    ).toBe(true);

    // TOTP v2 AAD binds userId; prevents cross-account transplant; legacy v1 still decrypts
    const encV2 = encryptTotpSecret('JBSWY3DPEHPK3PXP', TEST_MFA_KEY, 'user-alice');
    expect(encV2.startsWith('v2:')).toBe(true);
    expect(decryptTotpSecret(encV2, TEST_MFA_KEY, undefined, 'user-alice')).toBe('JBSWY3DPEHPK3PXP');
    expect(decryptTotpSecret(encV2, TEST_MFA_KEY, undefined, 'user-bob')).toBeNull();
    expect(decryptTotpSecret(encV2, TEST_MFA_KEY)).toBeNull();
    const encV1 = encryptTotpSecret('JBSWY3DPEHPK3PXP', TEST_MFA_KEY);
    expect(encV1.startsWith('v1:')).toBe(true);
    expect(decryptTotpSecret(encV1, TEST_MFA_KEY, undefined, 'user-alice')).toBe('JBSWY3DPEHPK3PXP');

    // End-to-end enroll -> lockout on wrong verify -> valid verify rotates session & stores v2 hashes
    const built = await startApp();
    const dev = await seedHierarchyAndUser(built, {
      email: 'mfa-dev@wave1.example',
      role: 'developer',
      password: 'MfaDevPassword2027!',
    });
    const loginRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: dev.email, password: 'MfaDevPassword2027!' },
    });
    expect(loginRes.statusCode).toBe(200);
    const oldCookie = extractCookie(loginRes.headers['set-cookie']);
    const oldClaims = decodeCookieJwt(oldCookie);

    const enrollRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/enroll',
      headers: { cookie: oldCookie },
    });
    expect(enrollRes.statusCode).toBe(200);
    const { secretBase32 } = enrollRes.json() as { secretBase32: string };
    const storedEnc = await built.services.repo.getUserMfaSecret(dev.userId);
    expect(storedEnc?.startsWith('v2:')).toBe(true);

    // 5 bad attempts -> 6th locked out with 429 (even from distinct IPs)
    for (let i = 0; i < 5; i += 1) {
      const bad = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/mfa/verify',
        headers: { cookie: oldCookie, 'x-forwarded-for': `198.51.100.${i + 10}` },
        payload: { totpCode: '000000' },
      });
      expect(bad.statusCode).toBe(401);
    }
    const locked = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/verify',
      headers: { cookie: oldCookie, 'x-forwarded-for': '198.51.100.99' },
      payload: { totpCode: generateTotpCode(secretBase32) },
    });
    expect(locked.statusCode).toBe(429);

    // Fresh user verifies MFA -> session rotated (old cookie revoked, new cookie has mfa=true & new sv/jti)
    const dev2 = await seedHierarchyAndUser(built, {
      email: 'mfa-dev2@wave1.example',
      role: 'developer',
      password: 'MfaDevPassword2027!',
    });
    const login2 = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: dev2.email, password: 'MfaDevPassword2027!' },
    });
    const cookie2 = extractCookie(login2.headers['set-cookie']);
    const claims2Before = decodeCookieJwt(cookie2);
    const enroll2 = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/enroll',
      headers: { cookie: cookie2 },
    });
    const sec2 = (enroll2.json() as { secretBase32: string }).secretBase32;
    const verify2 = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/verify',
      headers: { cookie: cookie2 },
      payload: { totpCode: generateTotpCode(sec2) },
    });
    expect(verify2.statusCode).toBe(200);
    const rotatedCookie = extractCookie(verify2.headers['set-cookie']);
    expect(rotatedCookie).not.toBe(cookie2);
    const claims2After = decodeCookieJwt(rotatedCookie);
    expect(Number(claims2After.sv)).toBeGreaterThan(Number(claims2Before.sv));
    expect(claims2After.jti).not.toBe(claims2Before.jti);
    expect(claims2After.jti).not.toBe(oldClaims.jti);
    expect(claims2After.mfa).toBe(true);

    const oldRejected = await built.app.inject({
      method: 'GET',
      url: '/api/v1/models',
      headers: { cookie: cookie2 },
    });
    expect(oldRejected.statusCode).toBe(401);
    expect(oldRejected.json().code).toBe('SESSION_REVOKED');

    const mfaState2 = await built.services.repo.getUserMfaState(dev2.userId);
    expect(mfaState2?.recoveryCodeHashes.every((h) => h.startsWith('v2:'))).toBe(true);

    // Disable rotates again and accepts a v2 recovery code
    const recoveryCodes2 = (verify2.json() as { recoveryCodes: string[] }).recoveryCodes;
    const disableRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/disable',
      headers: { cookie: rotatedCookie },
      payload: { currentPassword: 'MfaDevPassword2027!', recoveryCode: recoveryCodes2[0] },
    });
    expect(disableRes.statusCode).toBe(200);
    const postDisableCookie = extractCookie(disableRes.headers['set-cookie']);
    expect(decodeCookieJwt(postDisableCookie).sv).toBe(Number(claims2After.sv) + 1);
  });

  it('API-25: enforces idpConfig.requireAdminMfa on password/break_glass admin sessions while exempting enrollment endpoints, developers, OIDC SSO, and IAP', async () => {
    const built = await startApp();
    await built.services.repo.upsertIdpConfig({ requireAdminMfa: true });
    const admin = (await built.services.repo.getUserByEmail('admin@wave1.example'))!;
    const auditor = await seedHierarchyAndUser(built, {
      email: 'auditor@wave1.example',
      role: 'security_auditor',
      password: 'AuditorPassword2027!',
    });
    const dev = await seedHierarchyAndUser(built, {
      email: 'dev@wave1.example',
      role: 'developer',
      password: 'DevPassword2027!',
    });

    // Admin password login surfaces mfaEnrollmentRequired
    const adminLogin = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: admin.email, password: 'InitAdminPassword2027!' },
    });
    expect(adminLogin.statusCode).toBe(200);
    expect(adminLogin.json().mfaEnrollmentRequired).toBe(true);
    const adminCookie = extractCookie(adminLogin.headers['set-cookie']);

    // Blocked on regular API routes
    const blocked = await built.app.inject({
      method: 'GET',
      url: '/api/v1/overview',
      headers: { cookie: adminCookie },
    });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().code).toBe('MFA_ENROLLMENT_REQUIRED');

    // Auditor also blocked
    const auditorCookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(
      await createSessionToken(auditor, TEST_SESSION_SECRET, { authMethod: 'password', mfaVerified: false }),
    )}`;
    const auditorBlocked = await built.app.inject({
      method: 'GET',
      url: '/api/v1/overview',
      headers: { cookie: auditorCookie },
    });
    expect(auditorBlocked.statusCode).toBe(403);
    expect(auditorBlocked.json().code).toBe('MFA_ENROLLMENT_REQUIRED');

    // Developer NOT blocked
    const devCookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(
      await createSessionToken(dev, TEST_SESSION_SECRET, { authMethod: 'password', mfaVerified: false }),
    )}`;
    expect(
      (await built.app.inject({ method: 'GET', url: '/api/v1/models', headers: { cookie: devCookie } }))
        .statusCode,
    ).toBe(200);

    // OIDC SSO admin session (am !== 'password') NOT blocked
    const oidcAdminCookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(
      await createSessionToken(admin, TEST_SESSION_SECRET, { authMethod: 'oidc' }),
    )}`;
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/overview',
          headers: { cookie: oidcAdminCookie },
        })
      ).statusCode,
    ).toBe(200);

    // Admin can enroll & verify MFA using exempt endpoints, then access routes with rotated cookie
    const enroll = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/enroll',
      headers: { cookie: adminCookie },
    });
    expect(enroll.statusCode).toBe(200);
    const verify = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/verify',
      headers: { cookie: adminCookie },
      payload: { totpCode: generateTotpCode((enroll.json() as { secretBase32: string }).secretBase32) },
    });
    expect(verify.statusCode).toBe(200);
    const verifiedCookie = extractCookie(verify.headers['set-cookie']);
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/overview',
          headers: { cookie: verifiedCookie },
        })
      ).statusCode,
    ).toBe(200);

    // IAP human admin and allowlisted SA are NOT blocked
    const iapBuilt = await startApp({
      authMode: 'gcp_identity',
      trustIapHeaders: true,
      requireIapJwtAssertion: false,
      oidcAllowedServiceAccounts: ['sync-sa@demo.iam.gserviceaccount.com'],
    });
    await iapBuilt.services.repo.upsertIdpConfig({ requireAdminMfa: true });
    expect(
      (
        await iapBuilt.app.inject({
          method: 'GET',
          url: '/api/v1/overview',
          headers: { 'x-goog-authenticated-user-email': 'accounts.google.com:admin@wave1.example' },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await iapBuilt.app.inject({
          method: 'GET',
          url: '/api/v1/overview',
          headers: {
            'x-goog-authenticated-user-email':
              'accounts.google.com:sync-sa@demo.iam.gserviceaccount.com',
          },
        })
      ).statusCode,
    ).toBe(200);
  });

  it('API-42 & API-45 & API-16 & API-44: verifies IAP JWT assertion, enforces CSRF missing-origin when enabled, restricts GET /identity/* to org_admin, and rate-limits public endpoints', async () => {
    const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
    const pubJwk = await exportJWK(publicKey);
    pubJwk.kid = 'iap-k1';
    pubJwk.alg = 'ES256';
    setIapJwksForTests(createLocalJWKSet({ keys: [pubJwk] }));

    process.env.CSRF_REQUIRE_ORIGIN = 'true';
    const built = await startApp({
      authMode: 'gcp_identity',
      trustIapHeaders: true,
      requireIapJwtAssertion: true,
      iapJwtAudience: ['/projects/1/global/backendServices/1'],
    });
    const buAdmin = await seedHierarchyAndUser(built, {
      email: 'buadmin@wave1.example',
      role: 'bu_admin',
    });

    // Unsigned IAP email header rejected when requireIapJwtAssertion=true
    const missingJwt = await built.app.inject({
      method: 'GET',
      url: '/api/v1/overview',
      headers: { 'x-goog-authenticated-user-email': 'accounts.google.com:admin@wave1.example' },
    });
    expect(missingJwt.statusCode).toBe(401);
    expect(missingJwt.json().code).toBe('MISSING_IAP_JWT_ASSERTION');

    // Invalid IAP JWT rejected
    const badJwt = await built.app.inject({
      method: 'GET',
      url: '/api/v1/overview',
      headers: {
        'x-goog-authenticated-user-email': 'accounts.google.com:admin@wave1.example',
        'x-goog-iap-jwt-assertion': 'not-a-jwt',
      },
    });
    expect(badJwt.statusCode).toBe(401);
    expect(badJwt.json().code).toBe('INVALID_IAP_JWT_ASSERTION');

    const signIap = (email: string, sub: string) =>
      new SignJWT({ email })
        .setProtectedHeader({ alg: 'ES256', kid: 'iap-k1' })
        .setIssuer(GOOGLE_IAP_JWT_ISSUER)
        .setAudience('/projects/1/global/backendServices/1')
        .setSubject(sub)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);

    const adminJwt = await signIap('admin@wave1.example', 'sub-admin-1');
    const buAdminJwt = await signIap(buAdmin.email, 'sub-bu-1');
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/overview',
          headers: {
            'x-goog-authenticated-user-email': 'accounts.google.com:admin@wave1.example',
            'x-goog-iap-jwt-assertion': adminJwt,
          },
        })
      ).statusCode,
    ).toBe(200);

    // API-16: bu_admin blocked from GET /api/v1/identity/config, /sources, /readiness; allowed on own-BU user identities
    for (const url of [
      '/api/v1/identity/config',
      '/api/v1/identity/sources',
      '/api/v1/identity/auth-posture/readiness',
    ]) {
      const res = await built.app.inject({
        method: 'GET',
        url,
        headers: {
          'x-goog-authenticated-user-email': `accounts.google.com:${buAdmin.email}`,
          'x-goog-iap-jwt-assertion': buAdminJwt,
        },
      });
      expect(res.statusCode, url).toBe(403);
    }
    const ownIdentities = await built.app.inject({
      method: 'GET',
      url: `/api/v1/identity/users/${encodeURIComponent(buAdmin.userId)}/identities`,
      headers: {
        'x-goog-authenticated-user-email': `accounts.google.com:${buAdmin.email}`,
        'x-goog-iap-jwt-assertion': buAdminJwt,
      },
    });
    expect(ownIdentities.statusCode).toBe(200);

    // API-45: CSRF rejects cookie/IAP mutation when Origin, Referer, and Sec-Fetch-Site are all absent
    const csrfMissing = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: {
        'x-goog-authenticated-user-email': 'accounts.google.com:admin@wave1.example',
        'x-goog-iap-jwt-assertion': adminJwt,
      },
    });
    expect(csrfMissing.statusCode).toBe(403);
    expect(csrfMissing.json().code).toBe('CSRF_ORIGIN_MISSING');

    // Allowed with Sec-Fetch-Site: same-origin
    const csrfSameOrigin = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: {
        'x-goog-authenticated-user-email': 'accounts.google.com:admin@wave1.example',
        'x-goog-iap-jwt-assertion': adminJwt,
        'sec-fetch-site': 'same-origin',
      },
    });
    expect(csrfSameOrigin.statusCode).toBe(200);

    // API-44: public /api/v1/auth/register rate limited after 30 requests/min from same IP
    let saw429 = false;
    for (let i = 0; i < 35; i += 1) {
      const r = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        headers: { 'x-forwarded-for': '203.0.113.77' },
        payload: {},
      });
      if (r.statusCode === 429) {
        saw429 = true;
        break;
      }
    }
    expect(saw429).toBe(true);
  });

  it('API-24: rejects wildcard-only wifSubjectPattern, sets revokedBefore on narrowing/revoke, rejects older WIF OIDC iat, and does NOT clear agy:revoked:sa on exchange', async () => {
    expect(isValidWifSubjectPattern('*')).toBe(false);
    expect(isValidWifSubjectPattern('**')).toBe(false);
    expect(isValidWifSubjectPattern('*:*')).toBe(false);
    expect(isValidWifSubjectPattern('*:main')).toBe(false);
    expect(isValidWifSubjectPattern('a*')).toBe(false);
    expect(isValidWifSubjectPattern('repo:acme/app:*')).toBe(true);
    expect(isValidWifSubjectPattern('exact-subject')).toBe(true);

    const { mockRedis, kv } = createMockRedis();
    const built = await startApp({}, { redisClient: mockRedis });
    const admin = (await built.services.repo.getUserByEmail('admin@wave1.example'))!;
    const [team] = await built.services.repo.listTeams();
    const adminCookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(
      await createSessionToken(admin, TEST_SESSION_SECRET),
    )}`;

    const badSa = await built.app.inject({
      method: 'POST',
      url: '/api/v1/service-accounts',
      headers: { cookie: adminCookie },
      payload: {
        name: 'Wildcard Bot',
        orgId: team.orgId,
        buId: team.buId,
        teamId: team.teamId,
        wifIssuer: 'https://token.actions.githubusercontent.com',
        wifSubjectPattern: '*',
        monthlyUsdLimit: 50,
      },
    });
    expect(badSa.statusCode).toBe(400);
    expect(badSa.json().code).toBe('INVALID_WIF_SUBJECT_PATTERN');

    const okSa = await built.app.inject({
      method: 'POST',
      url: '/api/v1/service-accounts',
      headers: { cookie: adminCookie },
      payload: {
        name: 'Release Bot',
        orgId: team.orgId,
        buId: team.buId,
        teamId: team.teamId,
        wifIssuer: 'https://token.actions.githubusercontent.com',
        wifSubjectPattern: 'repo:acme/release:*',
        allowedCidrs: ['10.0.0.0/8', '10.1.0.0/16'],
        monthlyUsdLimit: 50,
      },
    });
    expect(okSa.statusCode).toBe(201);
    const saId = (okSa.json() as { saId: string }).saId;

    // Narrow CIDR -> bumps revokedBefore and syncs revoked_before without setting boolean tombstone while active
    const narrowRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/service-accounts/${saId}`,
      headers: { cookie: adminCookie },
      payload: { allowedCidrs: ['10.0.0.0/8'] },
    });
    expect(narrowRes.statusCode).toBe(200);
    const updatedSa = await built.services.repo.getServiceAccount(saId);
    expect(updatedSa?.revokedBefore).toBeTruthy();
    expect(kv.get(`agy:revoked:sa:${saId}`)).toBeUndefined();
    const saIdentityRaw = kv.get(`agy:user_id:sa:${saId}`);
    expect(saIdentityRaw).toBeTruthy();
    expect(JSON.parse(saIdentityRaw!).revoked_before).toBe(updatedSa!.revokedBefore);
    const revokedBeforeSec = Math.floor(Date.parse(updatedSa!.revokedBefore!) / 1000);

    // Reject WIF OIDC JWT issued before revokedBefore
    setWorkloadOidcVerifierForTests(async ({ oidcToken }) => ({
      iss: 'https://token.actions.githubusercontent.com',
      sub: 'repo:acme/release:main',
      aud: PORTAL_ORIGIN,
      iat: oidcToken.startsWith('old-') ? revokedBeforeSec - 10 : revokedBeforeSec + 1,
    }));

    const oldExch = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/workload-exchange',
      payload: { saId, oidcToken: 'old-oidc-token-123456' },
    });
    expect(oldExch.statusCode).toBe(401);
    expect(oldExch.json().code).toBe('WIF_TOKEN_REVOKED_BEFORE');

    // Fresh OIDC JWT succeeds while keeping revoked_before intact and boolean tombstone unset
    const freshExch = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/workload-exchange',
      payload: { saId, oidcToken: 'new-oidc-token-123456' },
    });
    expect(freshExch.statusCode).toBe(200);
    expect(kv.get(`agy:revoked:sa:${saId}`)).toBeUndefined();
    expect(JSON.parse(kv.get(`agy:user_id:sa:${saId}`)!).revoked_before).toBe(
      updatedSa!.revokedBefore,
    );
  });

  it('API-38, API-43 & API-50: enforces DPoP 300s jti TTL, validates htu origin/scheme, preserves R2 on concurrent refresh, enforces 60s prev grace TTL, and ignores spoofed relay header', async () => {
    const { mockRedis, ttls } = createMockRedis();
    const built = await startApp({}, { redisClient: mockRedis });
    const admin = (await built.services.repo.getUserByEmail('admin@wave1.example'))!;
    const kp = await makeDeviceKeyPair();
    const otherKp = await makeDeviceKeyPair();
    const jkt = built.services.brokerCrypto.computeJwkThumbprint(kp.publicJwk);

    // Spoofed relay header does NOT flip brokerUrl to /agy-broker
    const spoofStart = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/start',
      headers: { 'x-agy-broker-relay': 'true', 'x-agy-relay-secret': 'wrong' },
      payload: {
        deviceName: 'DevBox',
        os: 'linux',
        arch: 'amd64',
        clientVersion: '1.9.0',
        publicJwk: kp.publicJwk,
        codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      },
    });
    expect(spoofStart.statusCode).toBe(200);

    const r1 = 'rt_initial_token_0123456789abcdef';
    const device = await built.services.repo.createEnrolledDevice({
      userId: admin.userId,
      deviceName: 'DevBox',
      os: 'linux',
      arch: 'amd64',
      clientVersion: '1.9.0',
      publicJwkJson: JSON.stringify(kp.publicJwk),
      jwkThumbprint: jkt,
      refreshTokenHash: built.services.brokerCrypto.hashOpaqueToken(r1),
      refreshExpiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });

    // Wrong origin and scheme downgrade rejected
    for (const badUrl of [
      'https://evil.example/api/v1/broker/token',
      'http://portal.wave1.example/api/v1/broker/token',
      `${GATEWAY_ORIGIN}/api/v1/broker/token`,
    ]) {
      const badRes = await built.app.inject({
        method: 'POST',
        url: '/api/v1/broker/token',
        headers: { dpop: await signDpop({ keyPair: kp, method: 'POST', url: badUrl }) },
        payload: { deviceId: device.deviceId, refreshToken: r1 },
      });
      expect(badRes.statusCode, badUrl).toBe(401);
      expect(badRes.json().code).toBe('DPOP_HTU_ORIGIN_MISMATCH');
    }

    // Concurrent refresh of R1: both succeed with distinct R2 and R3, AND R2 stays valid (not lost)
    const jtiA = `jti-a-${crypto.randomUUID()}`;
    const jtiB = `jti-b-${crypto.randomUUID()}`;
    const [resA, resB] = await Promise.all([
      built.app.inject({
        method: 'POST',
        url: '/api/v1/broker/token',
        headers: {
          dpop: await signDpop({
            keyPair: kp,
            method: 'POST',
            url: `${PORTAL_ORIGIN}/api/v1/broker/token`,
            jti: jtiA,
          }),
        },
        payload: { deviceId: device.deviceId, refreshToken: r1 },
      }),
      built.app.inject({
        method: 'POST',
        url: '/api/v1/broker/token',
        headers: {
          dpop: await signDpop({
            keyPair: kp,
            method: 'POST',
            url: `${PORTAL_ORIGIN}/api/v1/broker/token`,
            jti: jtiB,
          }),
        },
        payload: { deviceId: device.deviceId, refreshToken: r1 },
      }),
    ]);
    expect(resA.statusCode).toBe(200);
    expect(resB.statusCode).toBe(200);
    const rA = resA.json().refreshToken as string;
    const rB = resB.json().refreshToken as string;
    expect(rA).not.toBe(rB);

    // DPoP jti stored with 300s TTL
    const digestA = crypto.createHash('sha256').update(jtiA, 'utf8').digest('hex');
    expect(DEFAULT_DPOP_JTI_REPLAY_TTL_SECONDS).toBe(300);
    expect(ttls.get(`agy:dpop:jti:${digestA}`)).toBe(300);

    // The displaced earlier token (rA) is still accepted within 60s grace!
    const useRA = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: {
        dpop: await signDpop({
          keyPair: kp,
          method: 'POST',
          url: `${PORTAL_ORIGIN}/api/v1/broker/token`,
        }),
      },
      payload: { deviceId: device.deviceId, refreshToken: rA },
    });
    expect(useRA.statusCode).toBe(200);

    // Expired prevRefreshRotatedAt (> 60s) triggers family revocation
    const prevTok = 'rt_prev_expired_0123456789abcdef';
    const curTok = 'rt_curr_after_0123456789abcdef';
    await built.services.repo.rotateDeviceRefreshToken(device.deviceId, {
      newRefreshTokenHash: built.services.brokerCrypto.hashOpaqueToken(prevTok),
      newRefreshExpiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      lastSeenAt: new Date(Date.now() - 120_000).toISOString(),
    });
    await built.services.repo.rotateDeviceRefreshToken(device.deviceId, {
      newRefreshTokenHash: built.services.brokerCrypto.hashOpaqueToken(curTok),
      newRefreshExpiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      lastSeenAt: new Date(Date.now() - 120_000).toISOString(),
    });
    const expiredGrace = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: {
        dpop: await signDpop({
          keyPair: kp,
          method: 'POST',
          url: `${PORTAL_ORIGIN}/api/v1/broker/token`,
        }),
      },
      payload: { deviceId: device.deviceId, refreshToken: prevTok },
    });
    expect(expiredGrace.statusCode).toBe(401);
    expect(expiredGrace.json().code).toBe('TOKEN_REUSE_DETECTED');

    // Wrong DPoP key presenting current refresh token revokes family + audits
    const rDev2 = 'rt_dev2_current_0123456789abcdef';
    const dev2 = await built.services.repo.createEnrolledDevice({
      userId: admin.userId,
      deviceName: 'DevBox2',
      os: 'linux',
      arch: 'amd64',
      clientVersion: '1.9.0',
      publicJwkJson: JSON.stringify(kp.publicJwk),
      jwkThumbprint: jkt,
      refreshTokenHash: built.services.brokerCrypto.hashOpaqueToken(rDev2),
      refreshExpiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    const stolenCur = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: {
        dpop: await signDpop({
          keyPair: otherKp,
          method: 'POST',
          url: `${PORTAL_ORIGIN}/api/v1/broker/token`,
        }),
      },
      payload: { deviceId: dev2.deviceId, refreshToken: rDev2 },
    });
    expect(stolenCur.statusCode).toBe(401);
    expect(stolenCur.json().code).toBe('TOKEN_REUSE_DETECTED');
    expect((await built.services.repo.getEnrolledDevice(dev2.deviceId))?.status).toBe('revoked');

    // Authenticated relay works for extractBrokerAccessToken while spoofed relay is ignored
    const bt = await built.services.brokerCrypto.signBrokerAccessToken({
      user: admin,
      deviceId: dev2.deviceId,
      jwkThumbprint: jkt,
      ttlSeconds: 300,
    });
    const spoofMe = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: {
        'x-agy-broker-relay': 'true',
        'x-agy-broker-access-token': bt,
      },
    });
    expect(spoofMe.statusCode).toBe(401);
    expect(spoofMe.json().code).toBe('MISSING_BROKER_TOKEN');
    const realRelayMe = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: {
        'x-agy-broker-relay': 'true',
        'x-agy-relay-secret': TEST_RELAY_SECRET,
        'x-agy-broker-access-token': bt,
      },
    });
    // Relay header accepted, proceeds to MISSING_DPOP_HEADER instead of MISSING_BROKER_TOKEN
    expect(realRelayMe.json().code).toBe('MISSING_DPOP_HEADER');
  });

  it('API-41: enforces PAT expiry cap/requirement, blocks self-extension, fails closed on unknown/empty scopes, blocks bu_admin revoking org_admin PAT, and binds ownerUserId on self-decision', async () => {
    expect(parsePatScope('')).toBeNull();
    expect(parsePatScope('budgets:readonly')).toBeNull();
    expect(parsePatScope('budgets')).toBeNull();
    expect(parsePatScope('budgets:read')).toEqual({ kind: 'domain', domain: 'budgets', access: 'read' });
    expect(isRouteAllowedByPatScopes([], 'GET', '/api/v1/users')).toBe(false);

    const built = await startApp();
    const admin = (await built.services.repo.getUserByEmail('admin@wave1.example'))!;
    const buAdmin = await seedHierarchyAndUser(built, {
      email: 'bu-pat@wave1.example',
      role: 'bu_admin',
    });
    const adminCookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(
      await createSessionToken(admin, TEST_SESSION_SECRET),
    )}`;
    const buCookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(
      await createSessionToken(buAdmin, TEST_SESSION_SECRET),
    )}`;

    // Missing expiry rejected
    expect(
      (
        await built.app.inject({
          method: 'POST',
          url: '/api/v1/auth/api-tokens',
          headers: { cookie: adminCookie },
          payload: { name: 'NoExp', role: 'org_admin', scopes: ['identity:write'] },
        })
      ).statusCode,
    ).toBe(400);

    // > 365 days rejected
    expect(
      (
        await built.app.inject({
          method: 'POST',
          url: '/api/v1/auth/api-tokens',
          headers: { cookie: adminCookie },
          payload: {
            name: 'TooLong',
            role: 'org_admin',
            scopes: ['identity:write'],
            expiresAt: new Date(Date.now() + 400 * 86_400_000).toISOString(),
          },
        })
      ).statusCode,
    ).toBe(400);

    // Empty / unknown scopes rejected
    for (const scopes of [[], ['budgets:readonly']]) {
      expect(
        (
          await built.app.inject({
            method: 'POST',
            url: '/api/v1/auth/api-tokens',
            headers: { cookie: adminCookie },
            payload: { name: 'BadScope', role: 'org_admin', scopes, expiresInDays: 7 },
          })
        ).statusCode,
      ).toBe(400);
    }

    // Valid org_admin PAT scoped to buAdmin's BU for 10 days
    const orgPatRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-tokens',
      headers: { cookie: adminCookie },
      payload: {
        name: 'Org PAT 10d',
        role: 'org_admin',
        buId: buAdmin.buId,
        scopes: ['identity:write'],
        expiresInDays: 10,
      },
    });
    expect(orgPatRes.statusCode).toBe(201);
    const { token: orgPatMeta, rawToken: orgPat } = orgPatRes.json() as {
      token: { tokenId: string };
      rawToken: string;
    };

    // PAT cannot self-extend beyond its own 10-day expiry
    const extRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-tokens',
      headers: { authorization: `Bearer ${orgPat}` },
      payload: {
        name: 'Child 30d',
        role: 'org_admin',
        buId: buAdmin.buId,
        scopes: ['identity:read'],
        expiresInDays: 30,
      },
    });
    expect(extRes.statusCode).toBe(403);
    expect(extRes.json().code).toBe('FORBIDDEN_EXPIRY_EXTENSION');

    // bu_admin cannot revoke org_admin PAT even in same BU
    const revokeOrgPat = await built.app.inject({
      method: 'DELETE',
      url: `/api/v1/auth/api-tokens/${orgPatMeta.tokenId}`,
      headers: { cookie: buCookie },
    });
    expect(revokeOrgPat.statusCode).toBe(403);
    expect(revokeOrgPat.json().code).toBe('FORBIDDEN_ROLE_ESCALATION');

    // PAT owner cannot certify their own access review item (ownerUserId self-decision guard)
    const campaign = await built.services.repo.createAccessReviewCampaign({
      name: 'Q1 Review',
      quarterLabel: '2027-Q1',
      scopeType: 'org',
      scopeId: admin.orgId,
      createdBy: admin.email,
      items: [
        {
          userId: admin.userId,
          userEmail: admin.email,
          displayName: admin.displayName,
          buId: admin.buId,
          teamId: admin.teamId,
          currentRole: admin.role,
          currentStatus: admin.status,
          activeKeyCount: 0,
          activeDeviceCount: 0,
        },
      ],
    });
    const selfDecide = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${campaign.reviewId}/items/${campaign.items[0].itemId}/decide`,
      headers: { authorization: `Bearer ${orgPat}` },
      payload: { decision: 'certify' },
    });
    expect(selfDecide.statusCode).toBe(403);
    expect(selfDecide.json().code).toBe('FORBIDDEN_SELF_DECISION');
  });

  it('API-22 & API-49: offboardUserLifecycle revokes owned SAs, removes secondary memberships, enqueues failed LiteLLM/Redis revocations; accessReviews claims atomically before mutating', async () => {
    const built = await startApp();
    const admin = (await built.services.repo.getUserByEmail('admin@wave1.example'))!;
    const [team1, team2] = await built.services.repo.listTeams();
    const target = await seedHierarchyAndUser(built, {
      email: 'leaving@wave1.example',
      role: 'developer',
    });
    const successor = await seedHierarchyAndUser(built, {
      email: 'successor@wave1.example',
      role: 'bu_admin',
    });

    await built.services.repo.upsertUserMembership({
      userId: target.userId,
      orgId: team2.orgId,
      buId: team2.buId,
      teamId: team2.teamId,
      membershipType: 'secondary',
      source: 'manual',
    });
    const ownedSa = await built.services.repo.createServiceAccount({
      name: 'Owned Bot',
      ownerUserId: target.userId,
      orgId: team1.orgId,
      buId: team1.buId,
      teamId: team1.teamId,
      wifIssuer: 'https://token.actions.githubusercontent.com',
      wifSubjectPattern: 'repo:acme/owned:*',
      monthlyUsdLimit: 25,
    });
    await built.services.repo.createIssuedKey({
      userId: target.userId,
      keyPrefix: 'sk-test',
      litellmKeyHash: 'hash-fail-delete',
      keyAlias: 'test-key',
      authPhase: 'phase1_portal',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    await built.services.repo.createAdminApiToken({
      name: 'Target PAT',
      tokenPrefix: 'pat_agy_123456',
      tokenHash: 'pat-hash-target',
      role: 'developer',
      buId: team1.buId,
      teamId: team1.teamId,
      scopes: ['users:read'],
      ownerUserId: target.userId,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    await built.services.repo.createTopUpRequest({
      requesterUserId: target.userId,
      scopeType: 'user',
      scopeId: target.userId,
      requestedUsd: 25,
      durationDays: 3,
      justification: 'Pending before revoke',
    });

    // Claim-before-mutate: if decideAccessReviewItem throws ALREADY_DECIDED, user MUST stay active
    const campaign = await built.services.repo.createAccessReviewCampaign({
      name: 'Race Review',
      quarterLabel: '2027-Q1',
      scopeType: 'org',
      scopeId: team1.orgId,
      createdBy: admin.email,
      items: [
        {
          userId: target.userId,
          userEmail: target.email,
          displayName: target.displayName,
          buId: target.buId,
          teamId: target.teamId,
          currentRole: target.role,
          currentStatus: target.status,
          activeKeyCount: 1,
          activeDeviceCount: 0,
        },
      ],
    });
    const adminCookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(
      await createSessionToken(admin, TEST_SESSION_SECRET),
    )}`;
    const conflictSpy = vi
      .spyOn(built.services.repo, 'decideAccessReviewItem')
      .mockRejectedValueOnce(
        Object.assign(new Error('already decided'), {
          code: 'ACCESS_REVIEW_ITEM_ALREADY_DECIDED',
        }),
      );
    const raceRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${campaign.reviewId}/items/${campaign.items[0].itemId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'revoke' },
    });
    expect(raceRes.statusCode).toBe(409);
    expect((await built.services.repo.getUser(target.userId))?.status).toBe('active');
    conflictSpy.mockRestore();

    // Actual revoke via accessReviews invokes offboardUserLifecycle & enqueues failed LiteLLM/Redis calls
    vi.spyOn(built.services.litellmClient, 'deleteKey').mockRejectedValueOnce(
      new Error('litellm 503'),
    );
    vi.spyOn(built.services.budgetEngine, 'revokeUserInRedis').mockRejectedValueOnce(
      new Error('redis down'),
    );
    const revokeRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${campaign.reviewId}/items/${campaign.items[0].itemId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'revoke' },
    });
    expect(revokeRes.statusCode).toBe(200);
    expect((await built.services.repo.getUser(target.userId))?.status).toBe('suspended');
    expect((await built.services.repo.getServiceAccount(ownedSa.saId))?.status).toBe('revoked');
    const remainingMemberships = await built.services.repo.listUserMemberships(target.userId);
    expect(remainingMemberships.every((m) => m.membershipType === 'primary')).toBe(true);
    const remainingTokens = await built.services.repo.listAdminApiTokens({ status: 'active' });
    expect(remainingTokens.filter((t) => t.ownerUserId === target.userId)).toHaveLength(0);
    const pendingTopups = await built.services.repo.listTopUpRequests({ status: 'pending' });
    expect(pendingTopups.filter((r) => r.requesterUserId === target.userId)).toHaveLength(0);

    const outbox = await built.services.repo.listDueRevocationOutbox();
    expect(outbox.some((e) => e.kind === 'litellm_delete_key' && e.targetId === 'hash-fail-delete')).toBe(true);
    expect(outbox.some((e) => e.kind === 'redis_revoke_user' && e.targetId === target.userId)).toBe(true);

    // Reassign SA option on offboardUserLifecycle
    const target2 = await seedHierarchyAndUser(built, {
      email: 'leaving2@wave1.example',
      role: 'developer',
    });
    const reassignSa = await built.services.repo.createServiceAccount({
      name: 'Reassign Bot',
      ownerUserId: target2.userId,
      orgId: team1.orgId,
      buId: team1.buId,
      teamId: team1.teamId,
      wifIssuer: 'https://token.actions.githubusercontent.com',
      wifSubjectPattern: 'repo:acme/reassign:*',
      monthlyUsdLimit: 25,
    });
    const res2 = await offboardUserLifecycle({
      repo: built.services.repo,
      user: target2,
      targetStatus: 'offboarded',
      statusSource: 'admin',
      reason: 'departed',
      reassignServiceAccountsToUserId: successor.userId,
    });
    expect(res2.reassignedServiceAccountsCount).toBe(1);
    expect((await built.services.repo.getServiceAccount(reassignSa.saId))?.ownerUserId).toBe(
      successor.userId,
    );
  });

  it('API-68: uses async scrypt N=32768, verifies legacy N=16384 transparently, runs dummy scrypt for missing users, and honors bootstrapAdminRetired', async () => {
    const newHash = await hashPasswordAsync('StrongPass2027!');
    expect(newHash.startsWith('scrypt$32768$8$1$')).toBe(true);
    expect(await verifyPasswordAsync('StrongPass2027!', newHash)).toBe(true);
    expect(await verifyPasswordAsync('WrongPass2027!', newHash)).toBe(false);

    // Legacy N=16384 hash
    const salt = crypto.randomBytes(16);
    const derivedLegacy = crypto.scryptSync('LegacyPass2027!', salt, 64, { N: 16384, r: 8, p: 1 });
    const legacyHash = `scrypt$16384$8$1$${salt.toString('hex')}$${derivedLegacy.toString('hex')}`;
    expect(await verifyPasswordAsync('LegacyPass2027!', legacyHash)).toBe(true);

    // Dummy scrypt executes when storedHash is null (still returns false)
    const scryptSpy = vi.spyOn(crypto, 'scrypt');
    expect(await verifyPasswordConstantTimeAsync('AnyPass2027!', null)).toBe(false);
    expect(scryptSpy).toHaveBeenCalled();
    scryptSpy.mockRestore();

    // bootstrapProductionData honors bootstrapAdminRetired === true
    const repo = new SqliteControlPlaneRepository(':memory:');
    await repo.init();
    const cfg = loadConfig({
      nodeEnv: 'test',
      seedMode: 'bootstrap',
      authMode: 'local_pilot',
      bootstrapAdminEmail: 'boot-admin@wave1.example',
      bootstrapAdminPassword: 'BootPassword2027!',
      sessionSecret: TEST_SESSION_SECRET,
    });
    await bootstrapProductionData(repo, cfg);
    const bootAdmin = (await repo.getUserByEmail('boot-admin@wave1.example'))!;
    expect(bootAdmin).toBeTruthy();

    // Retire & suspend & clear password hash, then re-run bootstrapProductionData
    await repo.upsertIdpConfig({ bootstrapAdminRetired: true });
    await repo.updateUser(bootAdmin.userId, { status: 'offboarded', statusSource: 'admin' });
    await repo.setUserPasswordHash(bootAdmin.userId, null);
    await bootstrapProductionData(repo, cfg);
    expect((await repo.getUser(bootAdmin.userId))?.status).toBe('offboarded');
    expect(await repo.getUserPasswordHashByEmail('boot-admin@wave1.example')).toBeNull();

    // Delete retired bootstrap admin -> re-run bootstrapProductionData must NOT recreate it
    await repo.deleteUser(bootAdmin.userId);
    await bootstrapProductionData(repo, cfg);
    expect(await repo.getUserByEmail('boot-admin@wave1.example')).toBeNull();
    await repo.close();
  });

  it('API-11: /api/v1/auth/exchange enforces mustChangePassword, policy toggles, canonical OIDC check, and emits audit event', async () => {
    const built = await startApp();
    const dev = await seedHierarchyAndUser(built, {
      email: 'exch-dev@wave1.example',
      role: 'developer',
      password: 'TempPassword2027!',
      mustChangePassword: true,
    });
    const devCookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(
      await createSessionToken(dev, TEST_SESSION_SECRET, { authMethod: 'password' }),
    )}`;

    // Blocked when mustChangePassword=true
    const mcpRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/exchange',
      headers: { cookie: devCookie },
      payload: {},
    });
    expect(mcpRes.statusCode).toBe(403);
    expect(mcpRes.json().code).toBe('PASSWORD_CHANGE_REQUIRED');

    // Clear mustChangePassword, disable broker -> blocked
    await built.services.repo.setUserMustChangePassword(dev.userId, false);
    await built.services.repo.upsertOpsSettings({ zeroExposureBrokerEnabled: false });
    const brokerOffRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/exchange',
      headers: { cookie: devCookie },
      payload: {},
    });
    expect(brokerOffRes.statusCode).toBe(403);
    expect(brokerOffRes.json().code).toBe('BROKER_DISABLED');

    // government_citizen profile -> blocked
    await built.services.repo.upsertOpsSettings({
      zeroExposureBrokerEnabled: true,
      deploymentProfile: 'government_citizen',
    });
    const citizenRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/exchange',
      headers: { cookie: devCookie },
      payload: {},
    });
    expect(citizenRes.statusCode).toBe(403);
    expect(citizenRes.json().code).toBe('EXCHANGE_DISABLED');

    // Valid exchange succeeds and emits auth.token_exchange audit event
    await built.services.repo.upsertOpsSettings({ deploymentProfile: 'enterprise' });
    const okRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/exchange',
      headers: { cookie: devCookie },
      payload: {},
    });
    expect(okRes.statusCode).toBe(200);
    const { events } = await built.services.repo.listAdminAuditEvents({
      action: 'auth.token_exchange',
    });
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0].targetId).toBe(okRes.json().keyId);
  });
});
