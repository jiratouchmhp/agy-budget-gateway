import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SignJWT, decodeJwt } from 'jose';
import type { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChargebackReportResponse,
  DeleteScopeResponse,
  EcP256PublicJwk,
  HierarchyTreeResponse,
  IdpGroupMapping,
  PaginatedUsersResponse,
  RevokeUserResponse,
  ScopeDeleteImpact,
  User,
  UserOffboardImpact,
} from '@agy/shared';
import { DEFAULT_CLIENT_LATEST_VERSION } from '../config.js';
import { buildApp, type BuiltApp } from '../server.js';
import { computeJwkThumbprint } from '../services/brokerCrypto.js';
import { computeDailyActiveTopup } from '../services/budgetEngine.js';
import { IdpDirectorySyncService } from '../services/idpDirectorySync.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';
import { computeAutoApproveExpiresAt } from '../routes/topups.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TEST_SESSION_SECRET = 'offboarding-hierarchy-lifecycle-secret-min-32-chars';

const TEMP_ENV_KEYS = [
  'AUTH_MODE',
  'SEED_MODE',
  'IDP_PROVIDER',
  'OIDC_ENFORCE',
  'SESSION_SECRET',
  'BOOTSTRAP_ADMIN_EMAIL',
  'BOOTSTRAP_ADMIN_PASSWORD',
  'BOOTSTRAP_CONFIG_JSON',
  'BOOTSTRAP_CONFIG_PATH',
  'BOOTSTRAP_SKIP_WIZARD',
] as const;

function createMockRedis() {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();
  const listeners = new Map<string, Array<() => void>>();

  const mockRedis = {
    on: (event: string, fn: () => void) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return mockRedis;
    },
    connect: async () => 'OK',
    script: async () => 'sha-mock-lua',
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
    del: async (...keys: string[]) => {
      let deleted = 0;
      for (const key of keys) {
        const hadKv = kv.delete(key);
        const hadHash = hashes.delete(key);
        if (hadKv || hadHash) deleted += 1;
      }
      return deleted;
    },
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

  return { mockRedis, kv, hashes, listeners };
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
}): Promise<string> {
  return new SignJWT({
    jti: crypto.randomUUID(),
    htm: params.method.toUpperCase(),
    htu: params.url,
    iat: Math.floor(Date.now() / 1000),
  })
    .setProtectedHeader({
      typ: 'dpop+jwt',
      alg: 'ES256',
      jwk: params.keyPair.publicJwk,
    })
    .sign(params.keyPair.privateKey);
}

async function cookieFor(
  built: BuiltApp,
  user: Pick<User, 'userId' | 'email' | 'role'>,
): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

async function enrollDevice(
  built: BuiltApp,
  userCookie: string,
  deviceName: string,
): Promise<{ deviceId: string; keyPair: TestDeviceKeyPair; accessToken: string }> {
  const keyPair = generateDeviceKeyPair();
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

  const startRes = await built.app.inject({
    method: 'POST',
    url: '/api/v1/broker/device/start',
    payload: {
      deviceName,
      os: 'darwin',
      arch: 'arm64',
      clientVersion: '1.2.1',
      publicJwk: keyPair.publicJwk,
      codeChallenge,
    },
  });
  expect(startRes.statusCode).toBe(200);
  const { enrollmentId, userCode } = startRes.json() as {
    enrollmentId: string;
    userCode: string;
  };

  const approveRes = await built.app.inject({
    method: 'POST',
    url: '/api/v1/broker/device/approve',
    headers: { cookie: userCookie },
    payload: { enrollmentId, userCode },
  });
  expect(approveRes.statusCode).toBe(200);
  const approvedRow = await built.services.repo.getBrokerEnrollment(enrollmentId);
  const exchangeCode = approvedRow?.exchangeCode ?? '';
  expect(exchangeCode).toBeTruthy();

  const dpop = await createDpopProof({
    keyPair,
    method: 'POST',
    url: `${built.services.config.controlPlaneHost}/api/v1/broker/device/complete`,
  });
  const completeRes = await built.app.inject({
    method: 'POST',
    url: '/api/v1/broker/device/complete',
    headers: { dpop },
    payload: { enrollmentId, exchangeCode, codeVerifier },
  });
  expect(completeRes.statusCode).toBe(200);
  const body = completeRes.json() as { deviceId: string; accessToken: string };
  return { deviceId: body.deviceId, keyPair, accessToken: body.accessToken };
}

describe('Enterprise Anti-Fraud, Offboarding Lifecycle, Safe Hierarchy Deletion & Multi-Team Memberships', () => {
  const savedEnv: Record<string, string | undefined> = {};
  let built: BuiltApp | null = null;

  beforeEach(() => {
    for (const k of TEMP_ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (built) {
      await built.app.close();
      built = null;
    }
    for (const k of TEMP_ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  async function buildFixture() {
    const redis = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'bootstrap',
        authMode: 'local_pilot',
        sessionSecret: TEST_SESSION_SECRET,
        bootstrapAdminEmail: 'admin@acme.example',
        bootstrapAdminPassword: 'StrongBootstrapPassword!2026',
        bootstrapForcePasswordChange: false,
      },
      { redisClient: redis.mockRedis },
    );

    const orgs = await built.services.repo.listOrganizations();
    const org = orgs[0]!;
    const bus = await built.services.repo.listBusinessUnits(org.orgId);
    const buMain = bus[0]!;
    const teams = await built.services.repo.listTeams(buMain.buId);
    const teamMain = teams[0]!;

    const buSecond = await built.services.repo.createBusinessUnit({
      buId: 'bu-payments',
      orgId: org.orgId,
      name: 'Payments Division',
      costCenter: 'CC-PAY-404',
      buAdminEmail: 'bu-admin@acme.example',
    });
    await built.services.repo.upsertBudgetPolicy('bu', buSecond.buId, {
      monthlyUsdLimit: 10_000,
    });

    const teamSecond = await built.services.repo.createTeam({
      teamId: 'team-checkout',
      orgId: org.orgId,
      buId: buSecond.buId,
      name: 'Checkout Engineering',
      managerEmail: 'mgr-checkout@acme.example',
    });
    await built.services.repo.upsertBudgetPolicy('team', teamSecond.teamId, {
      monthlyUsdLimit: 3_000,
    });
    await built.services.budgetEngine.syncAllPoliciesToRedis();

    const admin = (await built.services.repo.getUserByEmail('admin@acme.example'))!;
    const adminCookie = await cookieFor(built, admin);

    const createUserWithPolicy = async (input: {
      email: string;
      displayName: string;
      buId?: string;
      teamId?: string;
      role?: User['role'];
      idpProvider?: User['idpProvider'];
      idpSubject?: string;
      authoritativeSourceId?: string | null;
      dailyUsdLimit?: number | null;
      monthlyUsdLimit?: number;
      monthlyUncapped?: boolean;
    }) => {
      const targetTeamId = input.teamId ?? teamMain.teamId;
      const targetTeam = (await built!.services.repo.getTeam(targetTeamId))!;
      const user = await built!.services.repo.createUser({
        email: input.email,
        displayName: input.displayName,
        orgId: org.orgId,
        buId: input.buId ?? targetTeam.buId,
        teamId: targetTeam.teamId,
        role: input.role ?? 'developer',
        status: 'active',
        statusSource: 'idp',
        idpProvider: input.idpProvider ?? 'standalone_local',
        idpSubject: input.idpSubject,
        authoritativeSourceId: input.authoritativeSourceId ?? null,
      });
      const pol = await built!.services.repo.upsertBudgetPolicy('user', user.userId, {
        monthlyUsdLimit: input.monthlyUncapped ? 0 : (input.monthlyUsdLimit ?? 200),
        monthlyUncapped: Boolean(input.monthlyUncapped),
        dailyUsdLimit: input.dailyUsdLimit !== undefined ? input.dailyUsdLimit : 25,
      });
      await built!.services.budgetEngine.syncPolicyToRedis(pol);
      await built!.services.budgetEngine.syncUserIdentityToRedis(user);
      return user;
    };

    return {
      built,
      redis,
      org,
      buMain,
      buSecond,
      teamMain,
      teamSecond,
      admin,
      adminCookie,
      createUserWithPolicy,
    };
  }

  // -------------------------------------------------------------------------
  // 1. Version alignment (v1.2.3) + Redis bootstrap sentinel & revocation replay
  // -------------------------------------------------------------------------
  it('sets DEFAULT_CLIENT_LATEST_VERSION=1.2.3, writes agy:bootstrap:policies_ready=1, replays revoked users on Redis reconnect, and serializes cache_creation & long_context_output pricing', async () => {
    expect(DEFAULT_CLIENT_LATEST_VERSION).toBe('1.9.0');
    const { built: appCtx, redis, createUserWithPolicy } = await buildFixture();

    // Manifest defaults to 1.2.3
    const manifestRes = await appCtx.app.inject({
      method: 'GET',
      url: '/api/v1/setup/manifest',
    });
    expect(manifestRes.statusCode).toBe(200);
    expect(manifestRes.json().extensionVersion).toBe('1.9.0');

    // Bootstrap sentinel is set in Redis
    expect(redis.kv.get('agy:bootstrap:policies_ready')).toBe('1');

    // Model serialization includes cache_creation_input_usd_per_1m and long_context_output_multiplier
    const models = await appCtx.services.repo.listModels();
    expect(models.length).toBeGreaterThan(0);
    const sampleModel = models[0]!;
    await appCtx.services.budgetEngine.syncModelToRedis(sampleModel);
    const modelHash = redis.hashes.get(`agy:model:${sampleModel.modelId}`);
    expect(modelHash).toBeDefined();
    expect(Number(modelHash!.cache_creation_input_usd_per_1m)).toBeCloseTo(
      sampleModel.inputUsdPer1m * 1.25,
      5,
    );
    expect(Number(modelHash!.long_context_output_multiplier)).toBe(
      sampleModel.longContextMultiplier,
    );

    // Offboard a user, simulate Redis flush, fire 'ready' -> policies_ready & revoked user tombstone are replayed!
    const offUser = await createUserWithPolicy({
      email: 'departed@acme.example',
      displayName: 'Departed Dev',
    });
    await appCtx.services.repo.updateUser(offUser.userId, {
      status: 'offboarded',
      statusSource: 'admin',
      offboardedReason: 'left_company',
    });

    redis.kv.clear();
    redis.hashes.clear();
    expect(redis.kv.get('agy:bootstrap:policies_ready')).toBeUndefined();
    expect(redis.kv.get(`agy:revoked:user:${offUser.userId}`)).toBeUndefined();

    // Trigger Redis ready event (simulating Memorystore restart/reconnect)
    const readyListeners = redis.listeners.get('ready') ?? [];
    for (const fn of readyListeners) fn();
    // Also directly await ping/handleRedisReady via private helper
    await (appCtx.services.budgetEngine as unknown as { handleRedisReady: () => Promise<void> }).handleRedisReady();

    expect(redis.kv.get('agy:bootstrap:policies_ready')).toBe('1');
    expect(redis.kv.get(`agy:revoked:user:${offUser.userId}`)).toBe('1');
  });

  // -------------------------------------------------------------------------
  // 2. Pillar 2: Admin PAT instant rejection & revocation on offboard,
  //    auto-canceled top-ups, rejected inactive approval, Inbox filter,
  //    guided impact modal endpoint, & manual reactivation
  // -------------------------------------------------------------------------
  it('revokes Admin PATs, cancels pending top-ups, filters Inbox, blocks inactive top-up approval, returns offboard impact, and cleanly reactivates users without post-commit 500 on LiteLLM failure', async () => {
    const {
      built: appCtx,
      redis,
      org,
      buMain,
      buSecond,
      teamMain,
      teamSecond,
      adminCookie,
      createUserWithPolicy,
    } = await buildFixture();

    await appCtx.services.repo.upsertOpsSettings({ allowPhase1StaticKeys: true });

    const secondAdmin = await createUserWithPolicy({
      email: 'lead-admin@acme.example',
      displayName: 'Lead Admin',
      role: 'org_admin',
      buId: buMain.buId,
      teamId: teamMain.teamId,
    });
    const secondAdminCookie = await cookieFor(appCtx, secondAdmin);

    // Give lead-admin: PAT, enrolled device, active key, owned SA, pending top-up, managed team, managed BU, secondary membership
    const patRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-tokens',
      headers: { cookie: secondAdminCookie },
      payload: {
        name: 'Lead Admin Automation PAT',
        role: 'org_admin',
        scopes: ['*'],
        expiresInDays: 30,
      },
    });
    expect(patRes.statusCode).toBe(201);
    const rawPat = patRes.json().rawToken as string;
    const patId = patRes.json().token.tokenId as string;

    // PAT works while owner is active
    const patActiveCheck = await appCtx.app.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: { authorization: `Bearer ${rawPat}` },
    });
    expect(patActiveCheck.statusCode).toBe(200);

    const { deviceId } = await enrollDevice(appCtx, secondAdminCookie, 'Lead Admin MacBook');
    const key = await appCtx.services.repo.createIssuedKey({
      userId: secondAdmin.userId,
      keyPrefix: 'sk-lead',
      litellmKeyHash: 'hash-lead-admin-1',
      keyAlias: 'lead-admin-key',
      authPhase: 'phase1_portal',
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    await appCtx.services.repo.createServiceAccount({
      name: 'Lead Owned Pipeline',
      ownerUserId: secondAdmin.userId,
      orgId: org.orgId,
      buId: buMain.buId,
      teamId: teamMain.teamId,
      wifIssuer: 'https://token.actions.githubusercontent.com',
      wifSubjectPattern: 'repo:acme/lead:*',
      monthlyUsdLimit: 250,
    });
    const pendingTopup = await appCtx.services.repo.createTopUpRequest({
      requesterUserId: secondAdmin.userId,
      scopeType: 'user',
      scopeId: secondAdmin.userId,
      requestedUsd: 75,
      durationDays: 7,
      justification: 'Benchmark sprint',
    });
    await appCtx.services.repo.updateTeam(teamSecond.teamId, {
      managerEmail: secondAdmin.email,
    });
    await appCtx.services.repo.updateBusinessUnit(buSecond.buId, {
      buAdminEmail: secondAdmin.email,
    });
    await appCtx.services.repo.upsertUserMembership({
      userId: secondAdmin.userId,
      orgId: org.orgId,
      buId: buSecond.buId,
      teamId: teamSecond.teamId,
      membershipType: 'secondary',
      source: 'manual',
    });

    // Check pre-flight offboard impact endpoint
    const impactRes = await appCtx.app.inject({
      method: 'GET',
      url: `/api/v1/hierarchy/users/${secondAdmin.userId}/offboard-impact`,
      headers: { cookie: adminCookie },
    });
    expect(impactRes.statusCode).toBe(200);
    const impact = impactRes.json() as UserOffboardImpact;
    expect(impact.activeDevicesCount).toBe(1);
    expect(impact.activeKeysCount).toBe(1);
    expect(impact.activeAdminTokensCount).toBe(1);
    expect(impact.ownedServiceAccountsCount).toBe(1);
    expect(impact.ownedServiceAccountNames).toEqual(['Lead Owned Pipeline']);
    expect(impact.pendingTopupRequestsCount).toBe(1);
    expect(impact.managedTeams).toHaveLength(1);
    expect(impact.managedBus).toHaveLength(1);
    expect(impact.secondaryMembershipCount).toBe(1);
    expect(impact.isLastActiveOrgAdmin).toBe(false);

    // Even if LiteLLM deleteKey fails, POST /revoke MUST commit cleanly with HTTP 200 (no post-commit 500!)
    vi.spyOn(appCtx.services.litellmClient, 'deleteKey').mockRejectedValueOnce(
      new Error('LiteLLM upstream 503'),
    );

    const revokeRes = await appCtx.app.inject({
      method: 'POST',
      url: `/api/v1/identity/users/${secondAdmin.userId}/revoke`,
      headers: { cookie: adminCookie },
      payload: { reason: 'role_transition_offboard', offboard: true },
    });
    expect(revokeRes.statusCode).toBe(200);
    const revokeBody = revokeRes.json() as RevokeUserResponse;
    expect(revokeBody.status).toBe('offboarded');
    expect(revokeBody.revokedKeysCount).toBe(1);
    expect(revokeBody.revokedDevicesCount).toBe(1);
    expect(revokeBody.revokedAdminTokensCount).toBe(1);
    expect(revokeBody.canceledTopupRequestsCount).toBe(1);
    expect(revokeBody.offboardedAt).toBeTruthy();

    // DB & Redis state verified
    expect((await appCtx.services.repo.getAdminApiTokenById(patId))?.status).toBe('revoked');
    expect((await appCtx.services.repo.getTopUpRequest(pendingTopup.requestId))?.status).toBe('rejected');
    expect((await appCtx.services.repo.getEnrolledDevice(deviceId))?.revokedAt).toBeTruthy();
    expect((await appCtx.services.repo.getIssuedKeyById(key.keyId))?.revokedAt).toBeTruthy();
    expect(redis.kv.get(`agy:revoked:user:${secondAdmin.userId}`)).toBe('1');
    expect(redis.kv.get(`agy:revoked:device:${deviceId}`)).toBe('1');

    // Revoked PAT fails immediately
    const patAfterRevoke = await appCtx.app.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: { authorization: `Bearer ${rawPat}` },
    });
    expect(patAfterRevoke.statusCode).toBe(401);

    // Defense-in-depth: even an active PAT whose owner is inactive is rejected with 403 USER_INACTIVE
    const rawDefensePat = `pat_agy_${crypto.randomBytes(16).toString('hex')}`;
    await appCtx.services.repo.createAdminApiToken({
      name: 'Stale Active PAT',
      tokenPrefix: rawDefensePat.slice(0, 14),
      tokenHash: crypto.createHash('sha256').update(rawDefensePat).digest('hex'),
      role: 'org_admin',
      buId: null,
      teamId: null,
      scopes: ['*'],
      ownerUserId: secondAdmin.userId,
      expiresAt: null,
    });
    const staleOwnerPatRes = await appCtx.app.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: { authorization: `Bearer ${rawDefensePat}` },
    });
    expect(staleOwnerPatRes.statusCode).toBe(403);
    expect(staleOwnerPatRes.json().code).toBe('USER_INACTIVE');

    // Defense-in-depth for top-ups: pending top-up for an inactive user is filtered from Inbox AND rejected with 409 TARGET_USER_INACTIVE on approve
    const strayTopup = await appCtx.services.repo.createTopUpRequest({
      requesterUserId: secondAdmin.userId,
      scopeType: 'user',
      scopeId: secondAdmin.userId,
      requestedUsd: 50,
      durationDays: 7,
      justification: 'Stale pending request',
    });
    const inboxRes = await appCtx.app.inject({
      method: 'GET',
      url: '/api/v1/inbox',
      headers: { cookie: adminCookie },
    });
    expect(inboxRes.statusCode).toBe(200);
    const inboxItems = (inboxRes.json().items ?? []) as Array<{ id: string }>;
    expect(inboxItems.some((i) => i.id === `request:${strayTopup.requestId}`)).toBe(false);

    const approveInactiveRes = await appCtx.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${strayTopup.requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'approved' },
    });
    expect(approveInactiveRes.statusCode).toBe(409);
    expect(approveInactiveRes.json().code).toBe('TARGET_USER_INACTIVE');

    // Manual reactivation restores user_identities, clears offboardedAt/Reason, lifts Redis tombstone, and audits user.reactivated
    const idLinks = await appCtx.services.repo.listUserIdentities(secondAdmin.userId);
    expect(idLinks.length).toBeGreaterThan(0);
    await appCtx.services.repo.updateUserIdentityStatus(idLinks[0]!.identityId, {
      status: 'disabled_in_idp',
    });

    const reactivateRes = await appCtx.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/users/${secondAdmin.userId}`,
      headers: { cookie: adminCookie },
      payload: { status: 'active' },
    });
    expect(reactivateRes.statusCode).toBe(200);
    const reactivatedUser = reactivateRes.json() as User;
    expect(reactivatedUser.status).toBe('active');
    expect(reactivatedUser.offboardedAt).toBeNull();
    expect(reactivatedUser.offboardedReason).toBeNull();
    expect(redis.kv.get(`agy:revoked:user:${secondAdmin.userId}`)).toBeUndefined();
    const linksAfter = await appCtx.services.repo.listUserIdentities(secondAdmin.userId);
    expect(linksAfter.every((l) => l.status === 'active')).toBe(true);
    const reactAudit = await appCtx.services.repo.listAdminAuditEvents({
      action: 'user.reactivated',
    });
    expect(reactAudit.total).toBeGreaterThanOrEqual(1);
  });

  // -------------------------------------------------------------------------
  // 3. Pillar 2: SCIM 2.0 crossSourceOffboardPolicy, DELETE ownership guard, & admin lock
  // -------------------------------------------------------------------------
  it('enforces evaluateCrossSourceOffboarding, source ownership on DELETE, and statusSource=admin lock in SCIM 2.0', async () => {
    const { built: appCtx, adminCookie, createUserWithPolicy } = await buildFixture();

    const primarySrc = await appCtx.services.repo.createIdpSource({
      sourceId: 'src-google-primary',
      name: 'Google Primary',
      provider: 'gcp_cloud_identity',
      enabled: true,
      isPrimary: true,
      priority: 10,
      allowedDomains: ['acme.example'],
    });
    const secondarySrc = await appCtx.services.repo.createIdpSource({
      sourceId: 'src-okta-secondary',
      name: 'Okta Secondary',
      provider: 'generic_oidc',
      enabled: true,
      isPrimary: false,
      priority: 50,
      scimEnabled: true,
      allowedDomains: ['acme.example'],
    });
    const scimToken = 'scim_test_secondary_token_0123456789abcdef';
    const scimHash = crypto.createHash('sha256').update(scimToken).digest('hex');
    await appCtx.services.repo.setIdpSourceScimTokenHash(secondarySrc.sourceId, scimHash);
    await appCtx.services.repo.upsertIdpConfig({
      crossSourceOffboardPolicy: 'primary_authoritative',
    });

    const dualUser = await createUserWithPolicy({
      email: 'dual@acme.example',
      displayName: 'Dual Identity User',
      idpProvider: 'gcp_cloud_identity',
      idpSubject: 'google-sub-dual',
      authoritativeSourceId: primarySrc.sourceId,
    });
    await appCtx.services.repo.upsertUserIdentity({
      userId: dualUser.userId,
      sourceId: secondarySrc.sourceId,
      idpProvider: 'generic_oidc',
      idpSubject: 'okta-sub-dual',
      externalEmail: dualUser.email,
      isAuthoritative: false,
      status: 'active',
    });

    // Secondary SCIM deactivates dualUser -> unlinks secondary identity ONLY; user remains active!
    const secPatch = await appCtx.app.inject({
      method: 'PATCH',
      url: `/scim/v2/Users/${dualUser.userId}`,
      headers: {
        authorization: `Bearer ${scimToken}`,
        'content-type': 'application/scim+json',
      },
      payload: {
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [{ op: 'replace', path: 'active', value: false }],
      },
    });
    expect(secPatch.statusCode).toBe(200);
    expect((await appCtx.services.repo.getUser(dualUser.userId))?.status).toBe('active');
    const dualLinks = await appCtx.services.repo.listUserIdentities(dualUser.userId);
    const oktaLink = dualLinks.find((l) => l.sourceId === secondarySrc.sourceId);
    expect(oktaLink?.status).toBe('disabled_in_idp');

    // Primary-only user cannot be deleted by Secondary SCIM source (403)
    const primaryOnly = await createUserWithPolicy({
      email: 'primary-only@acme.example',
      displayName: 'Primary Only',
      idpProvider: 'gcp_cloud_identity',
      idpSubject: 'google-sub-only',
      authoritativeSourceId: primarySrc.sourceId,
    });
    const crossDeleteRes = await appCtx.app.inject({
      method: 'DELETE',
      url: `/scim/v2/Users/${primaryOnly.userId}`,
      headers: { authorization: `Bearer ${scimToken}` },
    });
    expect(crossDeleteRes.statusCode).toBe(403);
    expect((await appCtx.services.repo.getUser(primaryOnly.userId))?.status).toBe('active');

    // Admin-offboarded user (statusSource='admin') CANNOT be reactivated by SCIM
    const lockedUser = await createUserWithPolicy({
      email: 'admin-locked@acme.example',
      displayName: 'Admin Locked',
      idpProvider: 'generic_oidc',
      idpSubject: 'okta-sub-locked',
      authoritativeSourceId: secondarySrc.sourceId,
    });
    await appCtx.app.inject({
      method: 'POST',
      url: `/api/v1/identity/users/${lockedUser.userId}/revoke`,
      headers: { cookie: adminCookie },
      payload: { reason: 'security_incident', offboard: true },
    });
    const scimReactivateAttempt = await appCtx.app.inject({
      method: 'PATCH',
      url: `/scim/v2/Users/${lockedUser.userId}`,
      headers: {
        authorization: `Bearer ${scimToken}`,
        'content-type': 'application/scim+json',
      },
      payload: {
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [{ op: 'replace', path: 'active', value: true }],
      },
    });
    expect(scimReactivateAttempt.statusCode).toBe(200);
    const stillLocked = await appCtx.services.repo.getUser(lockedUser.userId);
    expect(stillLocked?.status).toBe('offboarded');
    expect(stillLocked?.statusSource).toBe('admin');
  });

  // -------------------------------------------------------------------------
  // 4. Pillar 2 & 3: IdP Directory Sync — saml_sso guard, all 3 circuit-breaker
  //    blind spots, idp_group_mapped reactivation/dry-run fix, & deterministic multi-group resolution
  // -------------------------------------------------------------------------
  it('guards saml_sso, closes all 3 circuit-breaker blind spots, fixes idp_group_mapped admin-offboard reactivation, and resolves multi-group ties deterministically', async () => {
    const {
      built: appCtx,
      org,
      buMain,
      buSecond,
      teamMain,
      teamSecond,
      createUserWithPolicy,
    } = await buildFixture();

    // (a) Explicit saml_sso guard in IdpDirectorySyncService (never falls through to Google Directory)
    const dirSync = new IdpDirectorySyncService(appCtx.services.config);
    const samlCfg = {
      ...(await appCtx.services.repo.getIdpConfig()),
      activeProvider: 'saml_sso' as const,
    };
    const samlUsers = await dirSync.fetchAllDirectoryUsers(samlCfg);
    expect(samlUsers.syncMode).toBe('jit_claims_only');
    expect(samlUsers.warning).toMatch(/SAML 2\.0/i);
    const samlMapped = await dirSync.fetchMappedMemberships(samlCfg, []);
    expect(samlMapped.syncMode).toBe('jit_claims_only');

    // (b) Deterministic multi-group tie resolution: priority ASC, ROLE_PRIVILEGE_RANK DESC, mappingId ASC
    const mappingsFixture: IdpGroupMapping[] = [
      {
        mappingId: 'map-b-dev',
        idpProvider: 'entra_id',
        idpGroupId: 'grp-dev',
        idpGroupName: 'Eng-Devs',
        orgId: org.orgId,
        buId: buMain.buId,
        teamId: teamMain.teamId,
        assignedRole: 'developer',
        priority: 10,
        createdAt: new Date().toISOString(),
      },
      {
        mappingId: 'map-a-mgr',
        idpProvider: 'entra_id',
        idpGroupId: 'grp-mgr',
        idpGroupName: 'Checkout-Managers',
        orgId: org.orgId,
        buId: buSecond.buId,
        teamId: teamSecond.teamId,
        assignedRole: 'team_manager',
        priority: 10,
        createdAt: new Date().toISOString(),
      },
    ];
    const resolved = appCtx.services.idpAdapter.resolveMappingForGroups(
      'entra_id',
      ['grp-dev', 'grp-mgr'],
      mappingsFixture,
    );
    expect(resolved.primary?.mappingId).toBe('map-a-mgr'); // Higher privilege wins tie!
    expect(resolved.secondaries.map((m) => m.teamId)).toEqual([teamMain.teamId]);
    expect(resolved.hasAmbiguousTie).toBe(true);

    // (c) Configure entra_id source in idp_group_mapped mode
    const entraSrc = await appCtx.services.repo.createIdpSource({
      sourceId: 'src-entra-main',
      name: 'Entra Corporate',
      provider: 'entra_id',
      enabled: true,
      isPrimary: true,
      priority: 10,
      entraTenantId: 'tenant-123',
      entraClientId: 'client-123',
      roleManagementMode: 'idp_group_mapped',
      autoOffboardEnabled: true,
      allowedDomains: ['corp.example'],
    });
    await appCtx.services.repo.upsertIdpConfig({
      activeProvider: 'entra_id',
      roleManagementMode: 'idp_group_mapped',
      autoOffboardEnabled: true,
    });
    await appCtx.services.repo.createIdpGroupMapping({
      mappingId: 'map-entra-mgr',
      sourceId: entraSrc.sourceId,
      idpProvider: 'entra_id',
      idpGroupId: 'grp-mgr',
      idpGroupName: 'Checkout-Managers',
      orgId: org.orgId,
      buId: buSecond.buId,
      teamId: teamSecond.teamId,
      assignedRole: 'team_manager',
      priority: 10,
    });
    await appCtx.services.repo.createIdpGroupMapping({
      mappingId: 'map-entra-dev',
      sourceId: entraSrc.sourceId,
      idpProvider: 'entra_id',
      idpGroupId: 'grp-dev',
      idpGroupName: 'Eng-Devs',
      orgId: org.orgId,
      buId: buMain.buId,
      teamId: teamMain.teamId,
      assignedRole: 'developer',
      priority: 10,
    });

    // Seed 6 active Entra users
    const entraUsers: User[] = [];
    for (let i = 1; i <= 6; i += 1) {
      entraUsers.push(
        await createUserWithPolicy({
          email: `emp${i}@corp.example`,
          displayName: `Employee ${i}`,
          idpProvider: 'entra_id',
          idpSubject: `entra-sub-${i}`,
          authoritativeSourceId: entraSrc.sourceId,
        }),
      );
    }

    // Blind spot 1: Empty directory in idp_group_mapped mode -> paused by empty-directory guard!
    vi.spyOn(appCtx.services.idpDirectorySync, 'fetchMappedMemberships').mockResolvedValueOnce({
      syncMode: 'directory_api_live',
      groupsDiscovered: 2,
      members: [],
      allMappedGroupsSucceeded: true,
      truncated: false,
      warning: null,
      actionRequired: null,
      serviceAccountEmail: null,
    });
    const emptyRes = await appCtx.services.idpAdapter.runDirectorySync(
      appCtx.services.repo,
      appCtx.services.litellmClient,
      appCtx.services.budgetEngine,
      appCtx.services.config,
      appCtx.services.idpDirectorySync,
      { sourceId: entraSrc.sourceId },
    );
    expect(emptyRes.usersOffboarded).toBe(0);
    expect(emptyRes.offboardSkippedReason).toMatch(/empty-directory guard/i);

    // Blind spot 2: Inline accountEnabled=false for 4 of 6 users (67% > 25%) -> circuit breaker pauses BEFORE committing!
    vi.spyOn(appCtx.services.idpDirectorySync, 'fetchMappedMemberships').mockResolvedValueOnce({
      syncMode: 'directory_api_live',
      groupsDiscovered: 2,
      members: entraUsers.map((u, idx) => ({
        idpSubject: u.idpSubject,
        email: u.email,
        displayName: u.displayName,
        accountEnabled: idx < 2, // 4 of 6 disabled!
        groupIds: ['grp-dev'],
      })),
      allMappedGroupsSucceeded: true,
      truncated: false,
      warning: null,
      actionRequired: null,
      serviceAccountEmail: null,
    });
    const bulkDisabledRes = await appCtx.services.idpAdapter.runDirectorySync(
      appCtx.services.repo,
      appCtx.services.litellmClient,
      appCtx.services.budgetEngine,
      appCtx.services.config,
      appCtx.services.idpDirectorySync,
      { sourceId: entraSrc.sourceId },
    );
    expect(bulkDisabledRes.usersOffboarded).toBe(0);
    expect(bulkDisabledRes.offboardSkippedReason).toMatch(/circuit breaker|>25%/i);
    for (const u of entraUsers) {
      expect((await appCtx.services.repo.getUser(u.userId))?.status).toBe('active');
    }

    // Admin-offboard emp1 (statusSource='admin') -> idp_group_mapped dry-run & live sync MUST skip reactivation!
    // Also emp2 matches BOTH grp-dev and grp-mgr -> persists secondary membership + tie warning!
    await appCtx.services.repo.updateUser(entraUsers[0]!.userId, {
      status: 'offboarded',
      statusSource: 'admin',
      offboardedReason: 'hr_hold',
    });
    const multiGroupMembers = entraUsers.map((u, idx) => ({
      idpSubject: u.idpSubject,
      email: u.email,
      displayName: u.displayName,
      accountEnabled: true,
      groupIds: idx === 1 ? ['grp-dev', 'grp-mgr'] : ['grp-dev'],
    }));
    vi.spyOn(appCtx.services.idpDirectorySync, 'fetchMappedMemberships').mockResolvedValueOnce({
      syncMode: 'directory_api_live',
      groupsDiscovered: 2,
      members: multiGroupMembers,
      allMappedGroupsSucceeded: true,
      truncated: false,
      warning: null,
      actionRequired: null,
      serviceAccountEmail: null,
    });
    const dryPreview = await appCtx.services.idpAdapter.runDirectorySync(
      appCtx.services.repo,
      appCtx.services.litellmClient,
      appCtx.services.budgetEngine,
      appCtx.services.config,
      appCtx.services.idpDirectorySync,
      { sourceId: entraSrc.sourceId, dryRun: true },
    );
    expect(
      dryPreview.plannedActions?.some(
        (a) => a.email === entraUsers[0]!.email && a.action === 'skip_admin_suspended',
      ),
    ).toBe(true);
    expect(dryPreview.multiGroupMatches).toBe(1);
    expect(dryPreview.priorityTieWarnings).toBe(1);

    vi.spyOn(appCtx.services.idpDirectorySync, 'fetchMappedMemberships').mockResolvedValueOnce({
      syncMode: 'directory_api_live',
      groupsDiscovered: 2,
      members: multiGroupMembers,
      allMappedGroupsSucceeded: true,
      truncated: false,
      warning: null,
      actionRequired: null,
      serviceAccountEmail: null,
    });
    const liveMultiRes = await appCtx.services.idpAdapter.runDirectorySync(
      appCtx.services.repo,
      appCtx.services.litellmClient,
      appCtx.services.budgetEngine,
      appCtx.services.config,
      appCtx.services.idpDirectorySync,
      { sourceId: entraSrc.sourceId, dryRun: false },
    );
    expect(liveMultiRes.multiGroupMatches).toBe(1);
    expect(liveMultiRes.priorityTieWarnings).toBe(1);
    expect((await appCtx.services.repo.getUser(entraUsers[0]!.userId))?.status).toBe('offboarded');
    const emp2After = (await appCtx.services.repo.getUser(entraUsers[1]!.userId))!;
    expect(emp2After.teamId).toBe(teamSecond.teamId); // Primary resolved to higher-privilege team_manager
    const emp2Mems = await appCtx.services.repo.listUserMemberships(emp2After.userId);
    expect(
      emp2Mems.some(
        (m) =>
          m.teamId === teamMain.teamId &&
          m.membershipType === 'secondary' &&
          m.source === 'idp_group',
      ),
    ).toBe(true);

    // Blind spot 3: 100% wipeout on 3 active users (<5 users) -> paused by circuit breaker!
    for (const u of entraUsers.slice(3)) {
      await appCtx.services.repo.updateUser(u.userId, { status: 'offboarded', statusSource: 'admin' });
    }
    // Now only 2 active Entra users remain (emp2, emp3); mark both disabled -> 100% wipeout on >=2 active users!
    vi.spyOn(appCtx.services.idpDirectorySync, 'fetchMappedMemberships').mockResolvedValueOnce({
      syncMode: 'directory_api_live',
      groupsDiscovered: 2,
      members: [entraUsers[1]!, entraUsers[2]!].map((u) => ({
        idpSubject: u.idpSubject,
        email: u.email,
        displayName: u.displayName,
        accountEnabled: false,
        groupIds: ['grp-dev'],
      })),
      allMappedGroupsSucceeded: true,
      truncated: false,
      warning: null,
      actionRequired: null,
      serviceAccountEmail: null,
    });
    const smallWipeoutRes = await appCtx.services.idpAdapter.runDirectorySync(
      appCtx.services.repo,
      appCtx.services.litellmClient,
      appCtx.services.budgetEngine,
      appCtx.services.config,
      appCtx.services.idpDirectorySync,
      { sourceId: entraSrc.sourceId },
    );
    expect(smallWipeoutRes.usersOffboarded).toBe(0);
    expect(smallWipeoutRes.offboardSkippedReason).toMatch(/100%/i);
  });

  // -------------------------------------------------------------------------
  // 5. Pillar 3: Safe BU/Team Deletion (service_accounts preserved, delete-impact,
  //    deleted_bu_labels historical chargeback, updateTeam BU move, deleteTeam pruning)
  // -------------------------------------------------------------------------
  it('preserves service_accounts on BU/Team delete, archives deleted BU labels for historical Chargeback, updates all dependent rows on BU move, and prunes pilot/partner team refs', async () => {
    const {
      built: appCtx,
      org,
      buMain,
      buSecond,
      teamMain,
      teamSecond,
      adminCookie,
      createUserWithPolicy,
    } = await buildFixture();

    // Create a legacy BU + team with user, IdP mapping, SA, pilot model, partner config, and historical spend
    const buLegacy = await appCtx.services.repo.createBusinessUnit({
      buId: 'bu-legacy',
      orgId: org.orgId,
      name: 'Legacy Consumer BU',
      costCenter: 'CC-LEG-99',
    });
    await appCtx.services.repo.upsertBudgetPolicy('bu', buLegacy.buId, { monthlyUsdLimit: 5_000 });
    const teamLegacy = await appCtx.services.repo.createTeam({
      teamId: 'team-legacy',
      orgId: org.orgId,
      buId: buLegacy.buId,
      name: 'Legacy Mobile',
      managerEmail: 'mgr-legacy@acme.example',
    });
    await appCtx.services.repo.upsertBudgetPolicy('team', teamLegacy.teamId, { monthlyUsdLimit: 1_500 });

    const teamOnlySa = await appCtx.services.repo.createTeam({
      teamId: 'team-only-sa',
      orgId: org.orgId,
      buId: buLegacy.buId,
      name: 'SA-Only Automation',
      managerEmail: 'mgr-sa@acme.example',
    });
    await appCtx.services.repo.upsertBudgetPolicy('team', teamOnlySa.teamId, { monthlyUsdLimit: 500 });

    const legacyUser = await createUserWithPolicy({
      email: 'legacy-dev@acme.example',
      displayName: 'Legacy Dev',
      buId: buLegacy.buId,
      teamId: teamLegacy.teamId,
    });
    const legacyMapping = await appCtx.services.repo.createIdpGroupMapping({
      idpProvider: 'entra_id',
      idpGroupId: 'grp-legacy',
      idpGroupName: 'Legacy-Group',
      orgId: org.orgId,
      buId: buLegacy.buId,
      teamId: teamLegacy.teamId,
      assignedRole: 'developer',
      priority: 50,
    });
    const legacySa = await appCtx.services.repo.createServiceAccount({
      saId: 'sa-legacy-ci',
      name: 'Legacy CI Bot',
      orgId: org.orgId,
      buId: buLegacy.buId,
      teamId: teamLegacy.teamId,
      wifIssuer: 'https://token.actions.githubusercontent.com',
      wifSubjectPattern: 'repo:acme/legacy:*',
      monthlyUsdLimit: 100,
    });
    const saOnlyBot = await appCtx.services.repo.createServiceAccount({
      saId: 'sa-only-bot',
      name: 'SA Only Bot',
      orgId: org.orgId,
      buId: buLegacy.buId,
      teamId: teamOnlySa.teamId,
      wifIssuer: 'https://token.actions.githubusercontent.com',
      wifSubjectPattern: 'repo:acme/saonly:*',
      monthlyUsdLimit: 100,
    });

    // Attach team-legacy to a model's pilotTeamIds and a partner's allowedTeamIds
    const models = await appCtx.services.repo.listModels();
    const pilotModel = models[0]!;
    await appCtx.services.repo.updateModel(pilotModel.modelId, {
      pilotTeamIds: [teamLegacy.teamId, teamMain.teamId],
    });
    const partner = await appCtx.services.repo.createPartnerConfig({
      name: 'Partner Test',
      issuer: 'https://partner.example',
      audience: 'agy-broker',
      verificationMethod: 'jwks_url',
      jwksUrl: 'https://partner.example/.well-known/jwks.json',
      defaultTeamId: teamLegacy.teamId,
      allowedTeamIds: [teamLegacy.teamId, teamMain.teamId],
    });

    // Insert historical FinOps spend under bu-legacy ($42.50)
    await appCtx.services.repo.insertFinOpsEvent({
      eventId: 'evt-legacy-chargeback-1',
      requestId: 'req-legacy-chargeback-1',
      traceId: 'trace-legacy-chargeback-1',
      eventTs: new Date().toISOString(),
      orgId: org.orgId,
      buId: buLegacy.buId,
      teamId: teamLegacy.teamId,
      userId: legacyUser.userId,
      userEmail: legacyUser.email,
      clientSurface: 'antigravity-ide',
      requestedModel: pilotModel.modelId,
      servedModel: pilotModel.modelId,
      provider: pilotModel.provider,
      budgetAction: 'ALLOW',
      triggeredScope: null,
      wasDowngraded: false,
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      outputTokens: 500_000,
      thinkingTokens: 0,
      costMicroUsd: 42_500_000,
      estimatedUsd: 42.5,
      cacheSavingsUsd: 0,
      latencyMs: 500,
      httpStatus: 200,
    });

    // Delete-impact endpoints return exact serviceAccountCount & mapping counts
    const buImpactRes = await appCtx.app.inject({
      method: 'GET',
      url: `/api/v1/hierarchy/bus/${buLegacy.buId}/delete-impact`,
      headers: { cookie: adminCookie },
    });
    expect(buImpactRes.statusCode).toBe(200);
    const buImpact = buImpactRes.json() as ScopeDeleteImpact;
    expect(buImpact.childTeamCount).toBe(2);
    expect(buImpact.userCount).toBe(1);
    expect(buImpact.idpMappingCount).toBe(1);
    expect(buImpact.serviceAccountCount).toBe(2);
    expect(buImpact.requiresReassignment).toBe(true);

    const teamImpactRes = await appCtx.app.inject({
      method: 'GET',
      url: `/api/v1/hierarchy/teams/${teamOnlySa.teamId}/delete-impact`,
      headers: { cookie: adminCookie },
    });
    expect(teamImpactRes.statusCode).toBe(200);
    expect((teamImpactRes.json() as ScopeDeleteImpact).serviceAccountCount).toBe(1);
    expect((teamImpactRes.json() as ScopeDeleteImpact).requiresReassignment).toBe(true);

    // Deleting team with ONLY a service account and no reassignToTeamId MUST fail 409 TEAM_NOT_EMPTY
    const blockedSaTeamDel = await appCtx.app.inject({
      method: 'DELETE',
      url: `/api/v1/hierarchy/teams/${teamOnlySa.teamId}`,
      headers: { cookie: adminCookie },
    });
    expect(blockedSaTeamDel.statusCode).toBe(409);
    expect(blockedSaTeamDel.json().code).toBe('TEAM_NOT_EMPTY');
    expect(blockedSaTeamDel.json().serviceAccountCount).toBe(1);

    // Move teamLegacy to buSecond via PATCH /hierarchy/teams/:id -> updates idp_group_mappings, memberships, AND service_accounts!
    const moveTeamRes = await appCtx.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/teams/${teamLegacy.teamId}`,
      headers: { cookie: adminCookie },
      payload: { buId: buSecond.buId },
    });
    expect(moveTeamRes.statusCode).toBe(200);
    expect((await appCtx.services.repo.getServiceAccount(legacySa.saId))?.buId).toBe(buSecond.buId);
    expect((await appCtx.services.repo.getIdpGroupMapping(legacyMapping.mappingId))?.buId).toBe(
      buSecond.buId,
    );
    const movedUserMems = await appCtx.services.repo.listUserMemberships(legacyUser.userId);
    expect(movedUserMems.find((m) => m.teamId === teamLegacy.teamId)?.buId).toBe(buSecond.buId);

    // Delete teamLegacy reassigning to teamSecond -> SA reassigned (NOT cascade-wiped!), pilotTeamIds & partner allowedTeamIds pruned!
    const delTeamRes = await appCtx.app.inject({
      method: 'DELETE',
      url: `/api/v1/hierarchy/teams/${teamLegacy.teamId}?reassignToTeamId=${teamSecond.teamId}`,
      headers: { cookie: adminCookie },
    });
    expect(delTeamRes.statusCode).toBe(200);
    expect(delTeamRes.json() as DeleteScopeResponse).toMatchObject({
      deleted: true,
      scopeType: 'team',
      scopeId: teamLegacy.teamId,
      reassignedUsers: 1,
      reassignedMappings: 1,
      reassignedServiceAccounts: 1,
    });
    const saAfterTeamDel = await appCtx.services.repo.getServiceAccount(legacySa.saId);
    expect(saAfterTeamDel).not.toBeNull();
    expect(saAfterTeamDel?.teamId).toBe(teamSecond.teamId);
    const modelAfterTeamDel = await appCtx.services.repo.getModel(pilotModel.modelId);
    expect(modelAfterTeamDel?.pilotTeamIds).toEqual([teamMain.teamId]);
    const partnerAfterTeamDel = await appCtx.services.repo.getPartnerConfig(partner.partnerId);
    expect(partnerAfterTeamDel?.allowedTeamIds).toEqual([teamMain.teamId]);

    // Delete buLegacy reassigning to buMain -> saOnlyBot MUST survive (NOT cascade-wiped!), deleted_bu_labels archived!
    const delBuRes = await appCtx.app.inject({
      method: 'DELETE',
      url: `/api/v1/hierarchy/bus/${buLegacy.buId}?reassignToBuId=${buMain.buId}`,
      headers: { cookie: adminCookie },
    });
    expect(delBuRes.statusCode).toBe(200);
    expect(delBuRes.json() as DeleteScopeResponse).toMatchObject({
      deleted: true,
      scopeType: 'bu',
      scopeId: buLegacy.buId,
      reassignedTeams: 1,
      reassignedServiceAccounts: 1,
    });
    const saAfterBuDel = await appCtx.services.repo.getServiceAccount(saOnlyBot.saId);
    expect(saAfterBuDel).not.toBeNull();
    expect(saAfterBuDel?.buId).toBe(buMain.buId);

    // Historical Chargeback attributes bu-legacy's $42.50 under CC-LEG-99 ("Legacy Consumer BU (Archived)") with $0 unallocated!
    const cbRes = await appCtx.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/chargeback',
      headers: { cookie: adminCookie },
    });
    expect(cbRes.statusCode).toBe(200);
    const cb = cbRes.json() as ChargebackReportResponse;
    expect(cb.summary.unallocatedDirectVertexUsd).toBe(0);
    const archivedRow = cb.costCenterRows.find((r) => r.costCenter === 'CC-LEG-99');
    expect(archivedRow).toBeDefined();
    expect(archivedRow?.buNames).toContain('Legacy Consumer BU (Archived)');
    expect(archivedRow!.actualSpendUsd).toBeGreaterThan(0);
  });

  // -------------------------------------------------------------------------
  // 6. Pillar 3: Multi-Team / Multi-BU CRUD, Primary Promotion, Secondary Visibility, & Redis Sync
  // -------------------------------------------------------------------------
  it('manages Primary + Secondary team memberships across BUs, syncs secondary_team_ids/team_bu_map to Redis, and enforces primary removal protection', async () => {
    const {
      built: appCtx,
      redis,
      buMain,
      buSecond,
      teamMain,
      teamSecond,
      adminCookie,
      createUserWithPolicy,
    } = await buildFixture();

    const eng = await createUserWithPolicy({
      email: 'matrix-eng@acme.example',
      displayName: 'Matrix Engineer',
      buId: buMain.buId,
      teamId: teamMain.teamId,
    });
    const secMgr = await createUserWithPolicy({
      email: 'mgr-checkout@acme.example',
      displayName: 'Checkout Manager',
      role: 'team_manager',
      buId: buSecond.buId,
      teamId: teamSecond.teamId,
    });
    const secMgrCookie = await cookieFor(appCtx, secMgr);

    // Add eng as secondary member of teamSecond (in buSecond!)
    const addSecRes = await appCtx.app.inject({
      method: 'POST',
      url: `/api/v1/hierarchy/users/${eng.userId}/memberships`,
      headers: { cookie: adminCookie },
      payload: { teamId: teamSecond.teamId, membershipType: 'secondary' },
    });
    expect(addSecRes.statusCode).toBe(201);
    expect(addSecRes.json().secondaryTeamIds).toEqual([teamSecond.teamId]);

    // Redis user records contain secondary_team_ids and team_bu_map
    const redisRec = JSON.parse(redis.kv.get(`agy:user_id:${eng.userId}`)!) as {
      team_id: string;
      bu_id: string;
      secondary_team_ids: string[];
      team_bu_map: Record<string, string>;
    };
    expect(redisRec.team_id).toBe(teamMain.teamId);
    expect(redisRec.bu_id).toBe(buMain.buId);
    expect(redisRec.secondary_team_ids).toEqual([teamSecond.teamId]);
    expect(redisRec.team_bu_map).toEqual({
      [teamMain.teamId]: buMain.buId,
      [teamSecond.teamId]: buSecond.buId,
    });

    // /api/v1/users and /api/v1/hierarchy expose batched memberships + secondaryTeamIds
    const usersRes = await appCtx.app.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: { cookie: adminCookie },
    });
    const usersBody = usersRes.json() as PaginatedUsersResponse;
    const engRow = usersBody.items.find((u) => u.userId === eng.userId);
    expect(engRow?.secondaryTeamIds).toEqual([teamSecond.teamId]);
    expect(engRow?.memberships?.length).toBe(2);

    const treeRes = await appCtx.app.inject({
      method: 'GET',
      url: '/api/v1/hierarchy',
      headers: { cookie: adminCookie },
    });
    const treeBody = treeRes.json() as HierarchyTreeResponse;
    const engNode = treeBody.organizations
      .flatMap((o) => o.businessUnits)
      .flatMap((b) => b.teams)
      .flatMap((t) => t.users)
      .find((u) => u.userId === eng.userId);
    expect(engNode?.secondaryTeamIds).toEqual([teamSecond.teamId]);
    expect(engNode?.memberships?.length).toBe(2);

    // Secondary team manager sees eng in /api/v1/users and can remove eng from teamSecond
    const mgrViewRes = await appCtx.app.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: { cookie: secMgrCookie },
    });
    expect(mgrViewRes.statusCode).toBe(200);
    expect(
      (mgrViewRes.json() as PaginatedUsersResponse).items.some((u) => u.userId === eng.userId),
    ).toBe(true);

    // Cannot remove primary home team membership (409)
    const delPrimaryRes = await appCtx.app.inject({
      method: 'DELETE',
      url: `/api/v1/hierarchy/users/${eng.userId}/memberships/${teamMain.teamId}`,
      headers: { cookie: adminCookie },
    });
    expect(delPrimaryRes.statusCode).toBe(409);
    expect(delPrimaryRes.json().code).toBe('CANNOT_REMOVE_PRIMARY_MEMBERSHIP');

    // Secondary team manager removes eng from teamSecond
    const delSecRes = await appCtx.app.inject({
      method: 'DELETE',
      url: `/api/v1/hierarchy/users/${eng.userId}/memberships/${teamSecond.teamId}`,
      headers: { cookie: secMgrCookie },
    });
    expect(delSecRes.statusCode).toBe(200);
    expect(delSecRes.json().secondaryTeamIds).toEqual([]);

    // Promote teamSecond to Primary -> atomically updates users.team_id/bu_id & demotes teamMain to secondary
    const promoteRes = await appCtx.app.inject({
      method: 'POST',
      url: `/api/v1/hierarchy/users/${eng.userId}/memberships`,
      headers: { cookie: adminCookie },
      payload: { teamId: teamSecond.teamId, membershipType: 'primary' },
    });
    expect(promoteRes.statusCode).toBe(201);
    const engAfterPromote = (await appCtx.services.repo.getUser(eng.userId))!;
    expect(engAfterPromote.teamId).toBe(teamSecond.teamId);
    expect(engAfterPromote.buId).toBe(buSecond.buId);
    const memsAfterPromote = await appCtx.services.repo.listUserMemberships(eng.userId);
    expect(memsAfterPromote.filter((m) => m.membershipType === 'primary')).toHaveLength(1);
    expect(memsAfterPromote.find((m) => m.membershipType === 'primary')?.teamId).toBe(
      teamSecond.teamId,
    );
    expect(memsAfterPromote.find((m) => m.membershipType === 'secondary')?.teamId).toBe(
      teamMain.teamId,
    );
  });

  // -------------------------------------------------------------------------
  // 7. Pillar 1: Anti-Fraud Daily Top-Up 24h Cap, Billing-Month Auto-Approve Cap,
  //    Team Deactivation Redis/Cache Invalidation, Portal Cohort Checks,
  //    SA Narrowing Revocation + Error Propagation, & PG FOR UPDATE Verification
  // -------------------------------------------------------------------------
  it('caps user_daily top-ups to 24h, caps auto-approve at billing month end, invalidates gateway cache, guards portal cohorts, revokes narrowed SAs, and verifies PG FOR UPDATE', async () => {
    const {
      built: appCtx,
      redis,
      org,
      buMain,
      buSecond,
      teamMain,
      teamSecond,
      adminCookie,
      createUserWithPolicy,
    } = await buildFixture();

    const invSpy = vi
      .spyOn(appCtx.services.litellmClient, 'invalidateGatewayCache')
      .mockResolvedValue({ ok: true });

    // (a) Multi-day top-up on monthlyUncapped user honors the full approved durationDays on user_daily!
    const uncappedUser = await createUserWithPolicy({
      email: 'uncapped@acme.example',
      displayName: 'Uncapped User',
      dailyUsdLimit: 10,
      monthlyUncapped: true,
    });
    const sevenDaysIso = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const credited = (await appCtx.services.repo.applyTopUpToPolicy(
      'user',
      uncappedUser.userId,
      20,
      sevenDaysIso,
      'admin@acme.example',
      'req-7d',
    ))!;
    await appCtx.services.budgetEngine.syncPolicyToRedis(credited);

    const nowSec = Math.floor(Date.now() / 1000);
    const monthlyHash = redis.hashes.get(`agy:policy:user:${uncappedUser.userId}`)!;
    const dailyHash = redis.hashes.get(`agy:policy:user_daily:${uncappedUser.userId}`)!;
    expect(Number(monthlyHash.topup_expires_epoch)).toBeGreaterThan(nowSec + 6 * 86_400);
    expect(Number(dailyHash.topup_micro_usd)).toBe(20_000_000);
    expect(Number(dailyHash.topup_expires_epoch)).toBeGreaterThan(nowSec + 6 * 86_400);

    // 25 hours later (and 6 days later), computeDailyActiveTopup remains active; after 7 days it expires!
    const after25h = computeDailyActiveTopup(credited, Date.now() + 25 * 3600 * 1000);
    expect(after25h.sumUsd).toBe(20);
    const after8d = computeDailyActiveTopup(credited, Date.now() + 8 * 86_400 * 1000);
    expect(after8d.sumUsd).toBe(0);

    // (b) Auto-approve expiry is capped at end of current billing month
    const dec28 = new Date('2026-12-28T12:00:00.000Z');
    const cappedExp = computeAutoApproveExpiresAt(dec28, 14, 'UTC', 1);
    expect(cappedExp).toBe('2027-01-01T00:00:00.000Z');

    // (c) PUT /budgets/*, PUT /ops/settings, POST /ops/revoke-phase1-keys call invalidateGatewayCache({ reloadRouter: false })
    invSpy.mockClear();
    const putBudgetRes = await appCtx.app.inject({
      method: 'PUT',
      url: `/api/v1/budgets/user/${uncappedUser.userId}`,
      headers: { cookie: adminCookie },
      payload: { monthlyUsdLimit: 300, dailyUsdLimit: 20 },
    });
    expect(putBudgetRes.statusCode).toBe(200);
    expect(invSpy).toHaveBeenCalledWith({ reloadRouter: false });

    invSpy.mockClear();
    const putOpsRes = await appCtx.app.inject({
      method: 'PUT',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: { allowPhase1StaticKeys: true },
    });
    expect(putOpsRes.statusCode).toBe(200);
    expect(invSpy).toHaveBeenCalledWith({ reloadRouter: false });

    invSpy.mockClear();
    const revokeP1Res = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/ops/revoke-phase1-keys',
      headers: { cookie: adminCookie },
      payload: { reason: 'cutover', disablePhase1: false },
    });
    expect(revokeP1Res.statusCode).toBe(200);
    expect(invSpy).toHaveBeenCalledWith({ reloadRouter: false });

    // (d) Portal /keys/issue & /auth/exchange reject expired cohort AND inactive team
    const cohortDev = await createUserWithPolicy({
      email: 'cohort-dev@acme.example',
      displayName: 'Cohort Dev',
      buId: buSecond.buId,
      teamId: teamSecond.teamId,
    });
    const cohortDevCookie = await cookieFor(appCtx, cohortDev);
    await appCtx.services.repo.updateTeam(teamSecond.teamId, {
      expiresAt: new Date(Date.now() - 3600_000).toISOString(),
    });

    const expKeyRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/portal/keys/issue',
      headers: { cookie: cohortDevCookie },
      payload: { userId: cohortDev.userId, durationDays: 7 },
    });
    expect(expKeyRes.statusCode).toBe(403);
    expect(expKeyRes.json().code).toBe('COHORT_EXPIRED');

    const expExchRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/exchange',
      headers: { cookie: cohortDevCookie },
      payload: {},
    });
    expect(expExchRes.statusCode).toBe(403);
    expect(expExchRes.json().code).toBe('COHORT_EXPIRED');

    // (e) PATCH /hierarchy/teams/:id deactivation writes agy:revoked:team:<id>, team_active='false', revokes team SAs & humans, invalidates cache
    const teamSa = await appCtx.services.repo.createServiceAccount({
      saId: 'sa-team-second',
      name: 'Team Second Bot',
      orgId: org.orgId,
      buId: buSecond.buId,
      teamId: teamSecond.teamId,
      wifIssuer: 'https://token.actions.githubusercontent.com',
      wifSubjectPattern: 'repo:acme/second:*',
      monthlyUsdLimit: 50,
    });
    invSpy.mockClear();
    const deactTeamRes = await appCtx.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/teams/${teamSecond.teamId}`,
      headers: { cookie: adminCookie },
      payload: { active: false },
    });
    expect(deactTeamRes.statusCode).toBe(200);
    expect(redis.kv.get(`agy:revoked:team:${teamSecond.teamId}`)).toBe('1');
    expect(redis.hashes.get(`agy:policy:team:${teamSecond.teamId}`)?.team_active).toBe('false');
    expect(redis.kv.get(`agy:revoked:sa:${teamSa.saId}`)).toBe('1');
    expect(redis.kv.get(`agy:revoked:user:${cohortDev.userId}`)).toBe('1');
    expect(invSpy).toHaveBeenCalledWith({ reloadRouter: false });

    // Inactive team also rejected on /portal/keys/issue
    const inactKeyRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/portal/keys/issue',
      headers: { cookie: cohortDevCookie },
      payload: { userId: cohortDev.userId, durationDays: 7 },
    });
    expect(inactKeyRes.statusCode).toBe(403);
    expect(inactKeyRes.json().code).toBe('TEAM_INACTIVE');

    // (f) Service Account narrowing revokes active SA JWTs in Redis & syncServiceAccountBudgetPolicy propagates Redis errors!
    const activeSaRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/service-accounts',
      headers: { cookie: adminCookie },
      payload: {
        name: 'Narrowing SA',
        orgId: org.orgId,
        buId: buMain.buId,
        teamId: teamMain.teamId,
        wifIssuer: 'https://token.actions.githubusercontent.com',
        wifSubjectPattern: 'repo:acme/narrow:*',
        allowedCidrs: ['10.0.0.0/8', '192.168.0.0/16'],
        monthlyUsdLimit: 200,
      },
    });
    expect(activeSaRes.statusCode).toBe(201);
    const narrowSaId = activeSaRes.json().saId as string;

    const narrowRes = await appCtx.app.inject({
      method: 'PATCH',
      url: `/api/v1/service-accounts/${narrowSaId}`,
      headers: { cookie: adminCookie },
      payload: { allowedCidrs: ['10.0.0.0/8'] },
    });
    expect(narrowRes.statusCode).toBe(200);
    // Narrowing an active SA updates revoked_before (invalidating pre-edit JWTs without
    // setting a boolean agy:revoked:sa tombstone that would block freshly minted tokens).
    expect(redis.kv.get(`agy:revoked:sa:${narrowSaId}`)).toBeUndefined();
    const saRedisRec = JSON.parse(redis.kv.get(`agy:user_id:sa:${narrowSaId}`)!) as {
      allowed_cidrs: string[];
      revoked_before: string | null;
    };
    expect(saRedisRec.revoked_before).toBeTruthy();
    expect(saRedisRec.allowed_cidrs).toEqual(['10.0.0.0/8']);

    // Redis error during SA budget policy sync MUST NOT be swallowed (returns 503 fail-closed)
    vi.spyOn(appCtx.services.budgetEngine, 'syncPolicyToRedis').mockRejectedValueOnce(
      Object.assign(new Error('Redis write failed'), { statusCode: 503 }),
    );
    const redisFailSaRes = await appCtx.app.inject({
      method: 'PATCH',
      url: `/api/v1/service-accounts/${narrowSaId}`,
      headers: { cookie: adminCookie },
      payload: { monthlyUsdLimit: 500 },
    });
    expect(redisFailSaRes.statusCode).toBeGreaterThanOrEqual(500);

    // (g) Verify PostgreSQL repository uses FOR UPDATE in lockBudgetPolicyScope and applyTopUpToPolicy
    const pgSource = fs.readFileSync(
      path.resolve(__dirname, '../db/pgRepository.ts'),
      'utf8',
    );
    expect(pgSource).toMatch(
      /SELECT policy_id FROM budget_policies WHERE scope_type = \$1 AND scope_id = \$2 FOR UPDATE/,
    );
    expect(pgSource).toMatch(
      /SELECT \* FROM budget_policies WHERE scope_type = \$1 AND scope_id = \$2 FOR UPDATE/,
    );
  });

  // -------------------------------------------------------------------------
  // 8. Pillar 1: Workload broker token embeds cohort_exp claim
  // -------------------------------------------------------------------------
  it('embeds cohort_exp in minted workload broker JWT when team has expiresAt', async () => {
    const { built: appCtx, org, buMain, teamMain } = await buildFixture();

    const cohortFutureIso = new Date(Date.now() + 14 * 86_400_000).toISOString();
    await appCtx.services.repo.updateTeam(teamMain.teamId, { expiresAt: cohortFutureIso });

    // Generate ephemeral OIDC RSA keypair & mock JWKS fetch for WIF exchange
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = publicKey.export({ format: 'jwk' });
    const kid = 'wif-test-kid-1';
    const issuer = 'https://wif-issuer.acme.example';
    const audience = 'https://control-plane.acme.example';

    const sa = await appCtx.services.repo.createServiceAccount({
      name: 'Cohort Workload SA',
      orgId: org.orgId,
      buId: buMain.buId,
      teamId: teamMain.teamId,
      wifIssuer: issuer,
      wifSubjectPattern: 'repo:acme/cohort:*',
      wifAudience: audience,
      monthlyUsdLimit: 100,
    });

    appCtx.services.oidcFetchImpl = (async (url: string | URL) => {
      const s = String(url);
      if (s.includes('.well-known/openid-configuration')) {
        return new Response(
          JSON.stringify({ issuer, jwks_uri: `${issuer}/jwks` }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ keys: [{ ...jwk, kid, alg: 'RS256', use: 'sig' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const oidcToken = await new SignJWT({ sub: 'repo:acme/cohort:ref:refs/heads/main' })
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);

    const exchRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/broker/workload-exchange',
      payload: { saId: sa.saId, oidcToken },
    });
    expect(exchRes.statusCode).toBe(200);
    const decoded = decodeJwt(exchRes.json().accessToken as string);
    expect(decoded.cohort_exp).toBe(Math.floor(Date.parse(cohortFutureIso) / 1000));
  });
});
