import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWK,
} from 'jose';
import type { Redis } from 'ioredis';
import type { User } from '@agy/shared';
import { buildApp, type BuiltApp } from '../server.js';
import {
  arePatScopesWithinCaller,
  canOwnerHoldAdminToken,
} from '../routes/adminTokens.js';
import {
  BigQueryTelemetryService,
  EMPTY_PORTAL_TELEMETRY_HEALTH,
} from '../services/bigqueryTelemetry.js';
import { BudgetSnapshotService } from '../services/budgetSnapshot.js';
import { getAppRateLimiter } from '../services/rateLimiter.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';
import type { AppConfig } from '../config.js';
import type { BuildAppServiceOverrides } from '../server.js';

const TEST_SESSION_SECRET = 'release1-auth-tokens-broker-session-secret-0123456789';
const TEST_RELAY_SECRET = 'release1-verified-relay-secret-0123456789';

const activeApps: BuiltApp[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (activeApps.length > 0) {
    const built = activeApps.pop()!;
    await built.app.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempSqlitePath(prefix = 'agy-r1-auth-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return path.join(dir, 'control-plane.db');
}

function createMockRedis(): { redis: Redis; kv: Map<string, string> } {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const mock = {
    status: 'ready',
    on: () => mock,
    once: () => mock,
    off: () => mock,
    removeListener: () => mock,
    connect: async () => undefined,
    quit: async () => 'OK',
    disconnect: () => undefined,
    ping: async () => 'PONG',
    get: async (key: string) => kv.get(key) ?? null,
    mget: async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null),
    set: async (key: string, value: string, ...args: unknown[]) => {
      if (args.includes('NX') && kv.has(key)) {
        return null;
      }
      kv.set(key, String(value));
      return 'OK';
    },
    del: async (...keys: string[]) => {
      let count = 0;
      for (const k of keys) {
        if (kv.delete(k)) count += 1;
        hashes.delete(k);
      }
      return count;
    },
    exists: async (key: string) => (kv.has(key) || hashes.has(key) ? 1 : 0),
    expire: async () => 1,
    incr: async (key: string) => {
      const next = Number(kv.get(key) ?? '0') + 1;
      kv.set(key, String(next));
      return next;
    },
    incrby: async (key: string, delta: number) => {
      const next = Number(kv.get(key) ?? '0') + delta;
      kv.set(key, String(next));
      return next;
    },
    hset: async (key: string, fieldOrObj: string | Record<string, string>, value?: string) => {
      let h = hashes.get(key);
      if (!h) {
        h = new Map<string, string>();
        hashes.set(key, h);
      }
      if (typeof fieldOrObj === 'string') {
        h.set(fieldOrObj, String(value ?? ''));
      } else {
        for (const [f, v] of Object.entries(fieldOrObj)) {
          h.set(f, String(v));
        }
      }
      return 1;
    },
    hget: async (key: string, field: string) => hashes.get(key)?.get(field) ?? null,
    hgetall: async (key: string) => Object.fromEntries(hashes.get(key)?.entries() ?? []),
    hdel: async (key: string, ...fields: string[]) => {
      const h = hashes.get(key);
      if (!h) return 0;
      let removed = 0;
      for (const f of fields) {
        if (h.delete(f)) removed += 1;
      }
      return removed;
    },
    keys: async (pattern: string) => {
      const prefix = pattern.replace(/\*$/, '');
      return Array.from(kv.keys()).filter((k) => k.startsWith(prefix));
    },
    scan: async (_cursor: string, ...args: unknown[]) => {
      const matchIdx = args.indexOf('MATCH');
      const pattern = matchIdx >= 0 ? String(args[matchIdx + 1] ?? '*') : '*';
      const prefix = pattern.replace(/\*$/, '');
      return ['0', Array.from(kv.keys()).filter((k) => k.startsWith(prefix))];
    },
    eval: async (_script: string, numKeys: number, ...args: unknown[]) => {
      const keys = args.slice(0, numKeys).map(String);
      const argv = args.slice(numKeys).map(String);
      const key = keys[0] ?? '';
      if (argv.length === 2 && !Number.isNaN(Number(argv[0])) && !Number.isNaN(Number(argv[1]))) {
        // SET_SPEND_IF_HIGHER_LUA or fixed-window rate limiter script
        if (_script.includes('INCR')) {
          const next = Number(kv.get(key) ?? '0') + 1;
          kv.set(key, String(next));
          return [next, Number(argv[0])];
        }
        const incoming = BigInt(argv[0]!);
        const existingRaw = kv.get(key);
        const existing = existingRaw !== undefined ? BigInt(existingRaw) : -1n;
        if (incoming > existing) {
          kv.set(key, incoming.toString());
          return incoming.toString();
        }
        return existingRaw ?? '0';
      }
      if (argv.length === 1 && _script.includes('DEL')) {
        if (kv.get(key) === argv[0]) {
          kv.delete(key);
          return 1;
        }
        return 0;
      }
      return 1;
    },
    pipeline: () => {
      const ops: Array<() => Promise<unknown>> = [];
      const pipe = {
        set: (k: string, v: string, ...a: unknown[]) => {
          ops.push(() => mock.set(k, v, ...a));
          return pipe;
        },
        del: (...k: string[]) => {
          ops.push(() => mock.del(...k));
          return pipe;
        },
        hset: (k: string, f: string | Record<string, string>, v?: string) => {
          ops.push(() => mock.hset(k, f, v));
          return pipe;
        },
        incr: (k: string) => {
          ops.push(() => mock.incr(k));
          return pipe;
        },
        expire: () => {
          ops.push(async () => 1);
          return pipe;
        },
        exec: async () => Promise.all(ops.map(async (fn) => [null, await fn()] as const)),
      };
      return pipe;
    },
  };
  return { redis: mock as unknown as Redis, kv };
}

async function createTestApp(
  overrides: Partial<AppConfig> = {},
  serviceOverrides: BuildAppServiceOverrides = {},
): Promise<{ built: BuiltApp; sqlitePath: string; kv: Map<string, string> }> {
  const sqlitePath = overrides.sqlitePath ?? makeTempSqlitePath();
  const { redis, kv } = createMockRedis();
  const built = await buildApp(
    {
      nodeEnv: 'test',
      logLevel: 'silent',
      databaseUrl: '',
      sqlitePath,
      redisUrl: '',
      litellmInternalUrl: '',
      seedMode: 'bootstrap',
      authMode: 'oidc_sso',
      oidcEnforce: true,
      sessionSecret: TEST_SESSION_SECRET,
      brokerRelaySecret: TEST_RELAY_SECRET,
      trustedProxyHops: 1,
      controlPlaneHost: 'https://portal.acme.test',
      gatewayPublicHost: 'https://gateway.acme.test',
      bootstrapAdminEmail: 'owner-admin@acme.test',
      bootstrapAdminPassword: 'Test-Admin-Password-2026!',
      bootstrapForcePasswordChange: false,
      ...overrides,
    },
    {
      redisClient: redis,
      ...serviceOverrides,
    },
  );
  activeApps.push(built);
  return { built, sqlitePath, kv };
}

async function sessionCookie(built: BuiltApp, user: User): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

async function makeDeviceKeyPair() {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  const publicJwk = await exportJWK(publicKey);
  return {
    privateKey,
    publicJwk: {
      kty: 'EC' as const,
      crv: 'P-256' as const,
      x: String(publicJwk.x),
      y: String(publicJwk.y),
    },
  };
}

function makePkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

type TestPrivateKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

async function signDpop(params: {
  privateKey: TestPrivateKey;
  publicJwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string };
  method: string;
  url: string;
  accessToken?: string;
}): Promise<string> {
  const claims: Record<string, unknown> = {
    htm: params.method.toUpperCase(),
    htu: params.url,
    jti: crypto.randomUUID(),
  };
  if (params.accessToken) {
    claims.ath = crypto.createHash('sha256').update(params.accessToken).digest('base64url');
  }
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: params.publicJwk })
    .setIssuedAt()
    .sign(params.privateKey);
}

async function enrollViaStartApproveComplete(
  built: BuiltApp,
  user: User,
  opts: { deviceName?: string } = {},
) {
  const kp = await makeDeviceKeyPair();
  const pkce = makePkcePair();
  const startRes = await built.app.inject({
    method: 'POST',
    url: '/api/v1/broker/device/start',
    payload: {
      deviceName: opts.deviceName ?? 'Test Laptop',
      os: 'linux',
      arch: 'amd64',
      clientVersion: '1.5.0',
      publicJwk: kp.publicJwk,
      codeChallenge: pkce.codeChallenge,
    },
  });
  expect(startRes.statusCode, startRes.body).toBe(200);
  const started = startRes.json() as { enrollmentId: string; userCode: string };

  const cookie = await sessionCookie(built, user);
  const approveRes = await built.app.inject({
    method: 'POST',
    url: '/api/v1/broker/device/approve',
    headers: { cookie },
    payload: { enrollmentId: started.enrollmentId, userCode: started.userCode },
  });
  expect(approveRes.statusCode, approveRes.body).toBe(200);

  const pollRes = await built.app.inject({
    method: 'GET',
    url: `/api/v1/broker/device/poll?enrollmentId=${encodeURIComponent(started.enrollmentId)}`,
  });
  expect(pollRes.statusCode, pollRes.body).toBe(200);
  const polled = pollRes.json() as { status: string; exchangeCode: string };
  expect(polled.status).toBe('approved');

  const dpop = await signDpop({
    privateKey: kp.privateKey,
    publicJwk: kp.publicJwk,
    method: 'POST',
    url: 'https://portal.acme.test/api/v1/broker/device/complete',
  });
  const completeRes = await built.app.inject({
    method: 'POST',
    url: '/api/v1/broker/device/complete',
    headers: { dpop },
    payload: {
      enrollmentId: started.enrollmentId,
      exchangeCode: polled.exchangeCode,
      codeVerifier: pkce.codeVerifier,
    },
  });
  expect(completeRes.statusCode, completeRes.body).toBe(200);
  const completed = completeRes.json() as {
    deviceId: string;
    accessToken: string;
    refreshToken: string;
  };
  return { ...completed, ...kp };
}

async function createOrgAndTwoBus(built: BuiltApp) {
  const orgs = await built.services.repo.listOrganizations();
  const org = orgs[0]!;
  const bus = await built.services.repo.listBusinessUnits();
  const buA = bus[0]!;
  const buB = await built.services.repo.createBusinessUnit({
    orgId: org.orgId,
    name: 'Secondary Unit',
    buAdminEmail: 'owner-admin@acme.test',
  });
  const teams = await built.services.repo.listTeams();
  const teamA = teams.find((t) => t.buId === buA.buId)!;
  const teamB = await built.services.repo.createTeam({
    orgId: org.orgId,
    buId: buB.buId,
    name: 'Secondary Team',
    managerEmail: 'owner-admin@acme.test',
  });
  return { org, buA, buB, teamA, teamB };
}

describe('Release 1 Auth, Admin API Tokens, Broker & Server wiring', () => {
  it('Item #5: revokes admin API token authority on owner demotion/BU move, blocks scope escalation, and exposes owner identity', async () => {
    // Pure helper checks
    expect(
      await canOwnerHoldAdminToken(
        { status: 'active', role: 'org_admin', buId: 'bu-a', teamId: 't-a' },
        { role: 'org_admin', buId: null },
      ),
    ).toBe(true);
    expect(
      await canOwnerHoldAdminToken(
        { status: 'active', role: 'developer', buId: 'bu-a', teamId: 't-a' },
        { role: 'developer', buId: 'bu-a', teamId: 't-a' },
      ),
    ).toBe(false);
    expect(
      await canOwnerHoldAdminToken(
        { status: 'active', role: 'bu_admin', buId: 'bu-a', teamId: 't-a' },
        { role: 'finops_viewer', buId: 'bu-a' },
      ),
    ).toBe(false);
    expect(arePatScopesWithinCaller([], ['identity:write'])).toBe(false);
    expect(arePatScopesWithinCaller(['*'], ['identity:write'])).toBe(false);
    expect(arePatScopesWithinCaller(['admin:read'], ['identity:write'])).toBe(false);
    expect(arePatScopesWithinCaller(['logs:read'], ['identity:write'])).toBe(false);
    expect(arePatScopesWithinCaller(['identity:*'], ['identity:write'])).toBe(false);
    expect(arePatScopesWithinCaller(['identity:read'], ['identity:write'])).toBe(true);
    expect(arePatScopesWithinCaller(['identity:write'], ['identity:write'])).toBe(true);
    expect(arePatScopesWithinCaller([], [])).toBe(false);

    const { built } = await createTestApp();
    const { org, buA, buB, teamA, teamB } = await createOrgAndTwoBus(built);

    const superAdmin = (await built.services.repo.getUserByEmail('owner-admin@acme.test'))!;
    const secondAdmin = await built.services.repo.createUser({
      email: 'alice.admin@acme.test',
      displayName: 'Alice Admin',
      orgId: org.orgId,
      buId: buA.buId,
      teamId: teamA.teamId,
      role: 'org_admin',
      status: 'active',
      idpProvider: 'entra_id',
      idpSubject: 'entra-alice-1',
    });

    const aliceCookie = await sessionCookie(built, secondAdmin);
    const superCookie = await sessionCookie(built, superAdmin);

    const mintOrgRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-tokens',
      headers: { cookie: aliceCookie },
      payload: { name: 'Alice Org PAT', role: 'org_admin', scopes: ['admin:*'], expiresInDays: 30 },
    });
    expect(mintOrgRes.statusCode, mintOrgRes.body).toBe(201);
    const orgPat = mintOrgRes.json().rawToken as string;

    const mintBuARes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-tokens',
      headers: { cookie: aliceCookie },
      payload: { name: 'Alice BU-A PAT', role: 'bu_admin', buId: buA.buId, scopes: ['admin:*'], expiresInDays: 30 },
    });
    expect(mintBuARes.statusCode, mintBuARes.body).toBe(201);
    const buAPat = mintBuARes.json().rawToken as string;

    const mintBuBRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-tokens',
      headers: { cookie: aliceCookie },
      payload: { name: 'Alice BU-B PAT', role: 'bu_admin', buId: buB.buId, scopes: ['admin:*'], expiresInDays: 30 },
    });
    expect(mintBuBRes.statusCode, mintBuBRes.body).toBe(201);
    const buBPat = mintBuBRes.json().rawToken as string;

    const mintIdentityRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-tokens',
      headers: { cookie: superCookie },
      payload: {
        name: 'Identity Only PAT',
        role: 'org_admin',
        scopes: ['identity:write'],
        expiresInDays: 30,
      },
    });
    expect(mintIdentityRes.statusCode, mintIdentityRes.body).toBe(201);
    const identityPat = mintIdentityRes.json().rawToken as string;

    const mintBuScopedOrgRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-tokens',
      headers: { cookie: superCookie },
      payload: {
        name: 'BU-A Scoped Org PAT',
        role: 'org_admin',
        buId: buA.buId,
        scopes: ['identity:write'],
        expiresInDays: 30,
      },
    });
    expect(mintBuScopedOrgRes.statusCode, mintBuScopedOrgRes.body).toBe(201);
    const buScopedOrgPat = mintBuScopedOrgRes.json().rawToken as string;

    // GET /api/v1/auth/api-tokens exposes ownerEmail & ownerDisplayName
    const listRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/auth/api-tokens',
      headers: { cookie: superCookie },
    });
    expect(listRes.statusCode).toBe(200);
    const listedAlice = (
      listRes.json().tokens as Array<{
        name: string;
        ownerEmail?: string | null;
        ownerDisplayName?: string | null;
      }>
    ).find((t) => t.name === 'Alice Org PAT');
    expect(listedAlice).toMatchObject({
      ownerEmail: 'alice.admin@acme.test',
      ownerDisplayName: 'Alice Admin',
    });

    // While Alice is org_admin, her org PAT works
    const beforeDemote = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/admin',
      headers: { authorization: `Bearer ${orgPat}` },
    });
    expect(beforeDemote.statusCode).toBe(200);

    // Demote Alice to developer -> org PAT and BU PAT immediately rejected with TOKEN_OWNER_PRIVILEGE_REVOKED
    await built.services.repo.updateUser(secondAdmin.userId, { role: 'developer' });
    const afterDemoteLogs = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/admin',
      headers: { authorization: `Bearer ${orgPat}` },
    });
    expect(afterDemoteLogs.statusCode).toBe(403);
    expect(afterDemoteLogs.json().code).toBe('TOKEN_OWNER_PRIVILEGE_REVOKED');

    const afterDemotePromoteSelf = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/users/${encodeURIComponent(secondAdmin.userId)}`,
      headers: { authorization: `Bearer ${orgPat}` },
      payload: { role: 'org_admin' },
    });
    expect(afterDemotePromoteSelf.statusCode).toBe(403);
    expect(afterDemotePromoteSelf.json().code).toBe('TOKEN_OWNER_PRIVILEGE_REVOKED');

    // Make Alice bu_admin of BU-A -> BU-A PAT works, org PAT and BU-B PAT stay rejected
    await built.services.repo.updateUser(secondAdmin.userId, {
      role: 'bu_admin',
      buId: buA.buId,
      teamId: teamA.teamId,
    });
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/logs/admin',
          headers: { authorization: `Bearer ${buAPat}` },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/logs/admin',
          headers: { authorization: `Bearer ${orgPat}` },
        })
      ).json().code,
    ).toBe('TOKEN_OWNER_PRIVILEGE_REVOKED');
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/logs/admin',
          headers: { authorization: `Bearer ${buBPat}` },
        })
      ).json().code,
    ).toBe('TOKEN_OWNER_PRIVILEGE_REVOKED');

    // Move Alice to BU-B -> BU-A PAT stops working, BU-B PAT works
    await built.services.repo.updateUser(secondAdmin.userId, {
      buId: buB.buId,
      teamId: teamB.teamId,
    });
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/logs/admin',
          headers: { authorization: `Bearer ${buAPat}` },
        })
      ).json().code,
    ).toBe('TOKEN_OWNER_PRIVILEGE_REVOKED');

    // Suspend Alice -> preserves USER_INACTIVE
    await built.services.repo.updateUser(secondAdmin.userId, { status: 'suspended' });
    const suspendedRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/admin',
      headers: { authorization: `Bearer ${buBPat}` },
    });
    expect(suspendedRes.statusCode).toBe(403);
    expect(suspendedRes.json().code).toBe('USER_INACTIVE');

    // Scope-restricted PAT cannot mint empty/wider scopes
    for (const payload of [
      { name: 'Esc Empty', role: 'org_admin', scopes: [], expiresInDays: 30 },
      { name: 'Esc Omitted', role: 'org_admin', expiresInDays: 30 },
      { name: 'Esc Star', role: 'org_admin', scopes: ['*'], expiresInDays: 30 },
      { name: 'Esc Admin Read', role: 'org_admin', scopes: ['admin:read'], expiresInDays: 30 },
      { name: 'Esc Logs', role: 'org_admin', scopes: ['identity:write', 'logs:read'], expiresInDays: 30 },
      { name: 'Esc Identity Star', role: 'org_admin', scopes: ['identity:*'], expiresInDays: 30 },
    ]) {
      const res = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/api-tokens',
        headers: { authorization: `Bearer ${identityPat}` },
        payload,
      });
      expect(res.statusCode, `expected 403 for ${payload.name}: ${res.body}`).toBe(403);
      expect(res.json().code).toBe('FORBIDDEN_SCOPE_ESCALATION');
    }

    // Same or narrower scope (and expiry <= caller token's expiry) is allowed
    const narrowRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-tokens',
      headers: { authorization: `Bearer ${identityPat}` },
      payload: { name: 'Narrow Identity Read', role: 'org_admin', scopes: ['identity:read'], expiresInDays: 7 },
    });
    expect(narrowRes.statusCode, narrowRes.body).toBe(201);

    // BU-scoped org_admin PAT cannot widen to org-wide (buId: null) or another BU
    for (const buId of [null, buB.buId]) {
      const res = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/api-tokens',
        headers: { authorization: `Bearer ${buScopedOrgPat}` },
        payload: {
          name: 'Widen BU',
          role: 'org_admin',
          buId,
          scopes: ['identity:read'],
          expiresInDays: 30,
        },
      });
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().code).toBe('FORBIDDEN_BU_SCOPE');
    }
  });

  it('Item #14: enforces resolveCanonicalUserForSource and Entra verified-email rules for OIDC Bearer tokens', async () => {
    const { built } = await createTestApp();
    const { org, buA, teamA } = await createOrgAndTwoBus(built);

    const entraTenantId = '11111111-2222-3333-4444-555555555555';
    const entraIssuer = `https://login.microsoftonline.com/${entraTenantId}/v2.0`;
    const oktaIssuer = 'https://contractors-idp.example.test/oauth2/default';

    const entraSource = await built.services.repo.createIdpSource({
      name: 'Primary Entra ID',
      provider: 'entra_id',
      enabled: true,
      isPrimary: true,
      priority: 10,
      entraTenantId,
      entraClientId: 'entra-client-1',
      entraIssuerUrl: entraIssuer,
    });
    const oktaSource = await built.services.repo.createIdpSource({
      name: 'Secondary Contractor OIDC',
      provider: 'generic_oidc',
      enabled: true,
      isPrimary: false,
      priority: 20,
      allowedDomains: [],
      oidcIssuerUrl: oktaIssuer,
      oidcClientId: 'okta-client-1',
    });
    await built.services.repo.upsertIdpConfig({
      activeProvider: 'entra_id',
      entraTenantId,
      entraClientId: 'entra-client-1',
      entraIssuerUrl: entraIssuer,
      accountLinkingPolicy: 'verified_email',
    });

    const entraAdmin = await built.services.repo.createUser({
      email: 'corp.admin@acme.test',
      displayName: 'Corp Admin',
      orgId: org.orgId,
      buId: buA.buId,
      teamId: teamA.teamId,
      role: 'org_admin',
      status: 'active',
      idpProvider: 'entra_id',
      idpSubject: 'entra-oid-admin-1',
      authoritativeSourceId: entraSource.sourceId,
    });
    const entraDev = await built.services.repo.createUser({
      email: 'corp.dev@acme.test',
      displayName: 'Corp Dev',
      orgId: org.orgId,
      buId: buA.buId,
      teamId: teamA.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'entra_id',
      idpSubject: 'entra-oid-dev-1',
      authoritativeSourceId: entraSource.sourceId,
    });
    const entraMigratingAdmin = await built.services.repo.createUser({
      email: 'migrating.admin@acme.test',
      displayName: 'Migrating Admin',
      orgId: org.orgId,
      buId: buA.buId,
      teamId: teamA.teamId,
      role: 'org_admin',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'local:migrating-admin-1',
    });

    const devDevice = await enrollViaStartApproveComplete(built, entraDev, {
      deviceName: 'Dev Laptop',
    });

    // Inject local JWKS for both issuers so jose runs real signature/issuer/audience verification
    const entraKeys = await generateKeyPair('ES256', { extractable: true });
    const entraPub = { ...(await exportJWK(entraKeys.publicKey)), kid: 'entra-k1', alg: 'ES256' } as JWK;
    const oktaKeys = await generateKeyPair('ES256', { extractable: true });
    const oktaPub = { ...(await exportJWK(oktaKeys.publicKey)), kid: 'okta-k1', alg: 'ES256' } as JWK;
    const jwksCache = (
      built.services.idpAdapter as unknown as {
        jwksCache: Map<string, ReturnType<typeof createLocalJWKSet>>;
      }
    ).jwksCache;
    jwksCache.set(entraIssuer, createLocalJWKSet({ keys: [entraPub] }));
    jwksCache.set(oktaIssuer, createLocalJWKSet({ keys: [oktaPub] }));

    const signIdToken = async (params: {
      key: TestPrivateKey;
      kid: string;
      issuer: string;
      audience: string;
      claims: Record<string, unknown>;
    }) =>
      new SignJWT(params.claims)
        .setProtectedHeader({ alg: 'ES256', kid: params.kid })
        .setIssuer(params.issuer)
        .setAudience(params.audience)
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(params.key);

    // 1. Secondary OIDC token with admin email (even email_verified=true) is blocked on server.ts AND broker.ts
    const attackerAdminToken = await signIdToken({
      key: oktaKeys.privateKey,
      kid: 'okta-k1',
      issuer: oktaIssuer,
      audience: 'okta-client-1',
      claims: { sub: 'okta-attacker-1', email: entraAdmin.email, email_verified: true },
    });
    const adminLogsRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/admin',
      headers: { authorization: `Bearer ${attackerAdminToken}` },
    });
    expect(adminLogsRes.statusCode).toBe(403);
    expect(adminLogsRes.json().code).toBe('ACCOUNT_LINK_DENIED');

    const brokerRevokeRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/revoke',
      headers: { authorization: `Bearer ${attackerAdminToken}` },
      payload: { deviceId: devDevice.deviceId },
    });
    expect(brokerRevokeRes.statusCode).toBe(401);
    expect((await built.services.repo.getEnrolledDevice(devDevice.deviceId))?.status).toBe('active');

    // 2. Secondary OIDC token omitting email_verified cannot link to developer by email
    const unverifiedOktaDevToken = await signIdToken({
      key: oktaKeys.privateKey,
      kid: 'okta-k1',
      issuer: oktaIssuer,
      audience: 'okta-client-1',
      claims: { sub: 'okta-dev-new', email: entraDev.email },
    });
    const unverifiedRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: { authorization: `Bearer ${unverifiedOktaDevToken}` },
    });
    expect(unverifiedRes.statusCode).toBe(401);
    expect(unverifiedRes.json().code).toBe('EMAIL_UNVERIFIED');

    // 3. Revoked user_identities link is rejected even when subject matches (and a different subject on the same source is blocked by subject_mismatch_for_email)
    await built.services.repo.upsertUserIdentity({
      userId: entraDev.userId,
      sourceId: oktaSource.sourceId,
      idpProvider: 'generic_oidc',
      idpSubject: 'revoked-okta-sub',
      externalEmail: entraDev.email,
      emailVerified: true,
      isAuthoritative: false,
      status: 'unlinked',
      lastGroups: [],
      lastSeenAt: new Date().toISOString(),
    });
    const revokedLinkToken = await signIdToken({
      key: oktaKeys.privateKey,
      kid: 'okta-k1',
      issuer: oktaIssuer,
      audience: 'okta-client-1',
      claims: { sub: 'revoked-okta-sub', email: entraDev.email, email_verified: true },
    });
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/portal/me',
          headers: { authorization: `Bearer ${revokedLinkToken}` },
        })
      ).statusCode,
    ).toBe(401);

    // 4. Primary Entra ID token omitting email_verified succeeds (does not lock out Entra callers)
    const entraAdminToken = await signIdToken({
      key: entraKeys.privateKey,
      kid: 'entra-k1',
      issuer: entraIssuer,
      audience: 'entra-client-1',
      claims: { oid: 'entra-oid-admin-new', tid: entraTenantId, preferred_username: entraMigratingAdmin.email },
    });
    const entraOkRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/admin',
      headers: { authorization: `Bearer ${entraAdminToken}` },
    });
    expect(entraOkRes.statusCode, entraOkRes.body).toBe(200);

    // 5. Primary Entra ID token explicitly setting email_verified=false is rejected
    const entraFalseRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/admin',
      headers: {
        authorization: `Bearer ${await signIdToken({
          key: entraKeys.privateKey,
          kid: 'entra-k1',
          issuer: entraIssuer,
          audience: 'entra-client-1',
          claims: { oid: 'entra-oid-admin-1', tid: entraTenantId, email: entraAdmin.email, email_verified: false },
        })}`,
      },
    });
    expect(entraFalseRes.statusCode).toBe(401);

    // 6. Under strict_per_source, verified secondary OIDC token for developer is rejected
    await built.services.repo.upsertIdpConfig({ accountLinkingPolicy: 'strict_per_source' });
    const verifiedOktaDevToken = await signIdToken({
      key: oktaKeys.privateKey,
      kid: 'okta-k1',
      issuer: oktaIssuer,
      audience: 'okta-client-1',
      claims: { sub: 'okta-dev-new-2', email: entraDev.email, email_verified: true },
    });
    const strictRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: { authorization: `Bearer ${verifiedOktaDevToken}` },
    });
    expect(strictRes.statusCode).toBe(403);
    expect(strictRes.json().code).toBe('IDENTITY_CONFLICT');
  });

  it('Item #3: GET /api/v1/broker/me/usage runs 0 BigQuery queries by default and uses lightweight health on ?details=1', async () => {
    const getPersonalDeepDive = vi.fn(async () => {
      throw new Error('getPersonalDeepDive must not be called');
    });
    const getPersonalTelemetryHealth = vi.fn(
      async (
        _userId: string,
        _sinceDayIso: string,
        _scope?: { orgId?: string; buId?: string; teamId?: string },
      ) => ({
        otlpActive: true,
        lastOtlpAt: '2026-12-30T04:00:00.000Z',
        lastClientVersion: '1.5.0',
        lastClientSurface: 'vscode',
        lastRepoSlug: 'acme/service',
      }),
    );
    const getSharedPersonalDailyUsageRollup = vi.fn(async () => new Map());
    const listFinOpsEvents = vi.fn(async () => ({ events: [], total: 0 }));
    const listToolUsageEventsForRange = vi.fn(async () => []);
    const getScopeSpendSummary = vi.fn(async () => ({
      monthlyByUser: new Map(),
      dailyByUser: new Map<string, number>(),
      monthlyByTeam: new Map(),
      monthlyByBu: new Map(),
      monthlyByOrg: new Map(),
    }));

    const fakeBq = {
      isFinOpsEnabled: true,
      isToolUsageEnabled: true,
      finopsProjectId: null,
      cacheEpoch: 1,
      getPersonalDeepDive,
      getPersonalTelemetryHealth,
      getSharedPersonalDailyUsageRollup,
      listFinOpsEvents,
      listToolUsageEventsForRange,
      getScopeSpendSummary,
    } as unknown as BigQueryTelemetryService;

    const { built } = await createTestApp({}, { bqTelemetry: fakeBq });
    const admin = (await built.services.repo.getUserByEmail('owner-admin@acme.test'))!;
    const enrolled = await enrollViaStartApproveComplete(built, admin);

    // Default poll (no ?details) -> 0 BigQuery calls
    const baseDpop = await signDpop({
      privateKey: enrolled.privateKey,
      publicJwk: enrolled.publicJwk,
      method: 'GET',
      url: 'https://portal.acme.test/api/v1/broker/me/usage',
      accessToken: enrolled.accessToken,
    });
    const defaultRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: { authorization: `DPoP ${enrolled.accessToken}`, dpop: baseDpop },
    });
    expect(defaultRes.statusCode, defaultRes.body).toBe(200);
    const defaultBody = defaultRes.json();
    expect(defaultBody.detailsLoaded).toBe(false);
    expect(defaultBody.dailyBurn14d).toEqual([]);
    expect(defaultBody.topModels).toEqual([]);
    expect(defaultBody.topTools).toEqual([]);
    expect(defaultBody.recentRequests).toEqual([]);
    expect(defaultBody.telemetryHealth).toEqual(EMPTY_PORTAL_TELEMETRY_HEALTH);
    expect(getPersonalDeepDive).not.toHaveBeenCalled();
    expect(getPersonalTelemetryHealth).not.toHaveBeenCalled();
    expect(getSharedPersonalDailyUsageRollup).not.toHaveBeenCalled();
    expect(listFinOpsEvents).not.toHaveBeenCalled();
    expect(listToolUsageEventsForRange).not.toHaveBeenCalled();

    // ?details=1 -> uses getPersonalTelemetryHealth with UTC day-rounded since30dDayIso, never getPersonalDeepDive
    const detailsDpop = await signDpop({
      privateKey: enrolled.privateKey,
      publicJwk: enrolled.publicJwk,
      method: 'GET',
      url: 'https://portal.acme.test/api/v1/broker/me/usage',
      accessToken: enrolled.accessToken,
    });
    const detailsRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage?details=1',
      headers: { authorization: `DPoP ${enrolled.accessToken}`, dpop: detailsDpop },
    });
    expect(detailsRes.statusCode, detailsRes.body).toBe(200);
    const detailsBody = detailsRes.json();
    expect(detailsBody.detailsLoaded).toBe(true);
    expect(detailsBody.telemetryHealth.otlpActive).toBe(true);
    expect(getPersonalDeepDive).not.toHaveBeenCalled();
    expect(getPersonalTelemetryHealth).toHaveBeenCalledTimes(1);
    const [calledUserId, calledSinceIso, calledScope] = getPersonalTelemetryHealth.mock.calls[0]!;
    expect(calledUserId).toBe(admin.userId);
    expect(calledSinceIso).toMatch(/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
    expect(calledScope).toEqual({
      orgId: admin.orgId,
      buId: admin.buId,
      teamId: admin.teamId,
    });
    expect(getSharedPersonalDailyUsageRollup).toHaveBeenCalledTimes(1);
  });

  it('Item #8 & #25: applies rollout-day enrollment limits, trusted relay caller IP extraction, and DPoP usage bypass of 120/min IP cap', async () => {
    const { built } = await createTestApp();
    const { org, buA, teamA } = await createOrgAndTwoBus(built);
    const admin = (await built.services.repo.getUserByEmail('owner-admin@acme.test'))!;
    const adminCookie = await sessionCookie(built, admin);
    const kp = await makeDeviceKeyPair();
    const pkce = makePkcePair();
    const startPayload = {
      deviceName: 'Office Laptop',
      os: 'linux',
      arch: 'amd64',
      clientVersion: '1.5.0',
      publicJwk: kp.publicJwk,
      codeChallenge: pkce.codeChallenge,
    };

    // 1. Audit log ignores spoofed leftmost X-Forwarded-For entry and uses rightmost trusted hop
    const mintAuditRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-tokens',
      headers: {
        cookie: adminCookie,
        'x-forwarded-for': '10.1.2.3, 203.0.113.9',
      },
      payload: { name: 'Audit IP Token', role: 'finops_viewer', scopes: ['finops:read'], expiresInDays: 30 },
    });
    expect(mintAuditRes.statusCode).toBe(201);
    const mintedId = mintAuditRes.json().token.tokenId as string;
    const audits = await built.services.repo.listAdminAuditEvents({
      action: 'auth.api_token_created',
    });
    expect(audits.events.find((e) => e.targetId === mintedId)?.clientIp).toBe('203.0.113.9');

    // Audit log through authenticated Gateway relay steps one hop further left (trustedProxyHops + 1)
    const relayAuditRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-tokens',
      headers: {
        cookie: adminCookie,
        'x-forwarded-for': '203.0.113.5, 34.100.7.7',
        'x-agy-broker-relay': 'true',
        'x-agy-relay-secret': TEST_RELAY_SECRET,
      },
      payload: { name: 'Relay Audit IP Token', role: 'finops_viewer', scopes: ['finops:read'], expiresInDays: 30 },
    });
    expect(relayAuditRes.statusCode).toBe(201);
    const relayMintedId = relayAuditRes.json().token.tokenId as string;
    const relayAudits = await built.services.repo.listAdminAuditEvents({
      action: 'auth.api_token_created',
    });
    expect(relayAudits.events.find((e) => e.targetId === relayMintedId)?.clientIp).toBe(
      '203.0.113.5',
    );

    // 2. Spoofed X-Forwarded-For on /device/start cannot hide mismatch from approver
    const spoofedStart = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/start',
      headers: { 'x-forwarded-for': '203.0.113.5, 198.51.100.66' },
      payload: startPayload,
    });
    expect(spoofedStart.statusCode).toBe(200);
    const spoofedPending = await built.app.inject({
      method: 'GET',
      url: `/api/v1/broker/device/pending?enrollmentId=${encodeURIComponent(spoofedStart.json().enrollmentId)}`,
      headers: { cookie: adminCookie, 'x-forwarded-for': '203.0.113.5' },
    });
    expect(spoofedPending.json()).toMatchObject({
      requestIpPrefix: '198.51.100.0/24',
      approverIpPrefix: '203.0.113.0/24',
      ipPrefixMismatch: true,
    });

    // 3. Authenticated Gateway relay steps one hop further left (trustedProxyHops + 1) -> no false mismatch
    const relayStart = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/start',
      headers: {
        'x-forwarded-for': '203.0.113.5, 34.100.7.7',
        'x-agy-broker-relay': 'true',
        'x-agy-relay-secret': TEST_RELAY_SECRET,
      },
      payload: startPayload,
    });
    expect(relayStart.statusCode).toBe(200);
    const relayPending = await built.app.inject({
      method: 'GET',
      url: `/api/v1/broker/device/pending?enrollmentId=${encodeURIComponent(relayStart.json().enrollmentId)}`,
      headers: { cookie: adminCookie, 'x-forwarded-for': '203.0.113.5' },
    });
    expect(relayPending.json()).toMatchObject({
      requestIpPrefix: '203.0.113.0/24',
      approverIpPrefix: '203.0.113.0/24',
      ipPrefixMismatch: false,
    });

    // 4. Spoofed relay header without valid secret is ignored
    const fakeRelayStart = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/start',
      headers: {
        'x-forwarded-for': '203.0.113.5, 34.100.7.7',
        'x-agy-broker-relay': 'true',
        'x-agy-relay-secret': 'wrong-secret',
      },
      payload: startPayload,
    });
    expect(fakeRelayStart.statusCode).toBe(200);
    const fakeRelayPending = await built.app.inject({
      method: 'GET',
      url: `/api/v1/broker/device/pending?enrollmentId=${encodeURIComponent(fakeRelayStart.json().enrollmentId)}`,
      headers: { cookie: adminCookie, 'x-forwarded-for': '203.0.113.5' },
    });
    expect(fakeRelayPending.json().requestIpPrefix).toBe('34.100.7.0/24');
    expect(fakeRelayPending.json().ipPrefixMismatch).toBe(true);

    // 5. /device/start allows > 15 requests/min from one office IP and keys relay buckets on caller IP
    const officeIp = '198.51.100.200';
    const enrollmentIds: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const res = await built.app.inject({
        method: 'POST',
        url: '/api/v1/broker/device/start',
        headers: { 'x-forwarded-for': officeIp },
        payload: startPayload,
      });
      expect(res.statusCode).toBe(200);
      if (i < 3) enrollmentIds.push(res.json().enrollmentId as string);
    }

    // 6. /device/poll counts per enrollmentId (3 x 25 = 75 > 60 all succeed from one office IP)
    for (const enrollmentId of enrollmentIds) {
      for (let i = 0; i < 25; i += 1) {
        const res = await built.app.inject({
          method: 'GET',
          url: `/api/v1/broker/device/poll?enrollmentId=${encodeURIComponent(enrollmentId)}`,
          headers: { 'x-forwarded-for': officeIp },
        });
        expect(res.statusCode).toBe(200);
      }
    }
    // Single enrollmentId hits 60/min on poll #61
    for (let i = 25; i < 60; i += 1) {
      const res = await built.app.inject({
        method: 'GET',
        url: `/api/v1/broker/device/poll?enrollmentId=${encodeURIComponent(enrollmentIds[0]!)}`,
        headers: { 'x-forwarded-for': officeIp },
      });
      expect(res.statusCode).toBe(200);
    }
    const pollLimited = await built.app.inject({
      method: 'GET',
      url: `/api/v1/broker/device/poll?enrollmentId=${encodeURIComponent(enrollmentIds[0]!)}`,
      headers: { 'x-forwarded-for': officeIp },
    });
    expect(pollLimited.statusCode).toBe(429);
    expect(pollLimited.headers['x-ratelimit-limit']).toBe('60');

    // 7. /device/approve allows > 10 distinct users from one office IP while keeping 10/min per user
    for (let i = 0; i < 12; i += 1) {
      const u = await built.services.repo.createUser({
        email: `office-user-${i}@acme.test`,
        displayName: `Office User ${i}`,
        orgId: org.orgId,
        buId: buA.buId,
        teamId: teamA.teamId,
        role: 'developer',
        status: 'active',
        idpProvider: 'entra_id',
        idpSubject: `entra-office-${i}`,
      });
      const res = await built.app.inject({
        method: 'POST',
        url: '/api/v1/broker/device/approve',
        headers: { cookie: await sessionCookie(built, u), 'x-forwarded-for': officeIp },
        payload: { enrollmentId: `missing-${i}`, userCode: 'ABCD-1234' },
      });
      expect(res.statusCode).toBe(404);
    }
    for (let i = 0; i < 10; i += 1) {
      const res = await built.app.inject({
        method: 'POST',
        url: '/api/v1/broker/device/approve',
        headers: { cookie: adminCookie, 'x-forwarded-for': officeIp },
        payload: { enrollmentId: `admin-missing-${i}`, userCode: 'ABCD-1234' },
      });
      expect(res.statusCode).toBe(404);
    }
    const adminUserLimited = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/approve',
      headers: { cookie: adminCookie, 'x-forwarded-for': officeIp },
      payload: { enrollmentId: 'admin-missing-11', userCode: 'ABCD-1234' },
    });
    expect(adminUserLimited.statusCode).toBe(429);

    // 8. Authenticated relay on /device/start uses forwarded caller IP bucket, not Gateway IP
    const limiter = getAppRateLimiter(built.app)!;
    const consumeSpy = vi.spyOn(limiter, 'consume');
    await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/start',
      headers: {
        'x-forwarded-for': '203.0.113.44, 34.100.7.7',
        'x-agy-broker-relay': 'true',
        'x-agy-relay-secret': TEST_RELAY_SECRET,
      },
      payload: startPayload,
    });
    expect(consumeSpy).toHaveBeenCalledWith('broker-device-start-ip:203.0.113.44', 300, 60);
    consumeSpy.mockRestore();

    // 9. GET /api/v1/broker/me/usage: 3 valid DPoP devices sharing one IP exceed 120/min (132 total),
    // while a single device stops at 60/min and unauthenticated callers still stop at 120/min
    await built.services.repo.upsertOpsSettings({ maxDevicesPerUser: 5 });
    const usageUser = await built.services.repo.createUser({
      email: 'usage-burst@acme.test',
      displayName: 'Usage Burst User',
      orgId: org.orgId,
      buId: buA.buId,
      teamId: teamA.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'entra_id',
      idpSubject: 'entra-usage-burst',
    });
    const devices = [
      await enrollViaStartApproveComplete(built, usageUser, { deviceName: 'Dev-1' }),
      await enrollViaStartApproveComplete(built, usageUser, { deviceName: 'Dev-2' }),
      await enrollViaStartApproveComplete(built, usageUser, { deviceName: 'Dev-3' }),
    ];
    for (const dev of devices) {
      for (let i = 0; i < 44; i += 1) {
        const res = await built.app.inject({
          method: 'GET',
          url: '/api/v1/broker/me/usage',
          headers: {
            'x-forwarded-for': '198.51.100.210',
            authorization: `DPoP ${dev.accessToken}`,
            dpop: await signDpop({
              privateKey: dev.privateKey,
              publicJwk: dev.publicJwk,
              method: 'GET',
              url: 'https://portal.acme.test/api/v1/broker/me/usage',
              accessToken: dev.accessToken,
            }),
          },
        });
        expect(res.statusCode).toBe(200);
      }
    }
    // Push Dev-1 past 60/min -> 429 from per-device limiter
    for (let i = 44; i < 60; i += 1) {
      const res = await built.app.inject({
        method: 'GET',
        url: '/api/v1/broker/me/usage',
        headers: {
          'x-forwarded-for': '198.51.100.210',
          authorization: `DPoP ${devices[0]!.accessToken}`,
          dpop: await signDpop({
            privateKey: devices[0]!.privateKey,
            publicJwk: devices[0]!.publicJwk,
            method: 'GET',
            url: 'https://portal.acme.test/api/v1/broker/me/usage',
            accessToken: devices[0]!.accessToken,
          }),
        },
      });
      expect(res.statusCode).toBe(200);
    }
    const devLimited = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: {
        'x-forwarded-for': '198.51.100.210',
        authorization: `DPoP ${devices[0]!.accessToken}`,
        dpop: await signDpop({
          privateKey: devices[0]!.privateKey,
          publicJwk: devices[0]!.publicJwk,
          method: 'GET',
          url: 'https://portal.acme.test/api/v1/broker/me/usage',
          accessToken: devices[0]!.accessToken,
        }),
      },
    });
    expect(devLimited.statusCode).toBe(429);

    // Unauthenticated callers on one IP still hit 120/min
    for (let i = 0; i < 120; i += 1) {
      const res = await built.app.inject({
        method: 'GET',
        url: '/api/v1/broker/me/usage',
        headers: { 'x-forwarded-for': '198.51.100.211' },
      });
      expect(res.statusCode).toBe(401);
    }
    const unauthLimited = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: { 'x-forwarded-for': '198.51.100.211' },
    });
    expect(unauthLimited.statusCode).toBe(429);
  });

  it('Item #19: accepts previous refresh token within <60s grace window, then revokes family on expired (>60s) or retired replay', async () => {
    const { built, sqlitePath, kv } = await createTestApp();
    const admin = (await built.services.repo.getUserByEmail('owner-admin@acme.test'))!;
    const enrolled = await enrollViaStartApproveComplete(built, admin);
    const t1 = enrolled.refreshToken;

    const refreshWith = async (
      refreshToken: string,
      target: {
        deviceId: string;
        privateKey: TestPrivateKey;
        publicJwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string };
      } = {
        deviceId: enrolled.deviceId,
        privateKey: enrolled.privateKey,
        publicJwk: enrolled.publicJwk,
      },
    ) =>
      built.app.inject({
        method: 'POST',
        url: '/api/v1/broker/token',
        headers: {
          dpop: await signDpop({
            privateKey: target.privateKey,
            publicJwk: target.publicJwk,
            method: 'POST',
            url: 'https://portal.acme.test/api/v1/broker/token',
          }),
        },
        payload: { deviceId: target.deviceId, refreshToken },
      });

    // T1 -> T2
    const r1 = await refreshWith(t1);
    expect(r1.statusCode).toBe(200);
    const t2 = r1.json().refreshToken as string;
    expect(t2).not.toBe(t1);

    // Retry T1 within the 60s grace window -> succeeds, shifts T2 into prev, and retires T1
    const db = new DatabaseSync(sqlitePath);
    db.prepare('UPDATE enrolled_devices SET prev_refresh_rotated_at = ? WHERE device_id = ?').run(
      new Date(Date.now() - 15_000).toISOString(),
      enrolled.deviceId,
    );
    db.close();

    const retryWithinGrace = await refreshWith(t1);
    expect(retryWithinGrace.statusCode, retryWithinGrace.body).toBe(200);
    const t2b = retryWithinGrace.json().refreshToken as string;
    expect(t2b).not.toBe(t2);

    const midDevice = (await built.services.repo.getEnrolledDevice(enrolled.deviceId))!;
    expect(midDevice.consumedRefreshTokenHashes).toContain(
      built.services.brokerCrypto.hashOpaqueToken(t1),
    );

    // Winning caller's T2 remains valid in prev within the 60s grace window
    const r3 = await refreshWith(t2);
    expect(r3.statusCode, r3.body).toBe(200);
    const t3 = r3.json().refreshToken as string;

    // Replaying already-retired T1 now triggers TOKEN_REUSE_DETECTED and revokes family
    const replayRetired = await refreshWith(t1);
    expect(replayRetired.statusCode).toBe(401);
    expect(replayRetired.json().code).toBe('TOKEN_REUSE_DETECTED');
    expect(kv.get(`agy:revoked:device:${enrolled.deviceId}`)).toBe('1');

    // Newer T3 is rejected because family was revoked
    const afterRevoke = await refreshWith(t3);
    expect(afterRevoke.statusCode).toBe(401);
    expect(afterRevoke.json().code).toBe('DEVICE_REVOKED');

    // Retrying a previous refresh token after 10 minutes (>60s grace) triggers TOKEN_REUSE_DETECTED
    const enrolledExpired = await enrollViaStartApproveComplete(built, admin, {
      deviceName: 'Laptop Expired Grace',
    });
    const e1 = enrolledExpired.refreshToken;
    const expRot = await refreshWith(e1, enrolledExpired);
    expect(expRot.statusCode).toBe(200);
    const e2 = expRot.json().refreshToken as string;

    const dbExp = new DatabaseSync(sqlitePath);
    dbExp
      .prepare('UPDATE enrolled_devices SET prev_refresh_rotated_at = ? WHERE device_id = ?')
      .run(new Date(Date.now() - 600_000).toISOString(), enrolledExpired.deviceId);
    dbExp.close();

    const retryExpired = await refreshWith(e1, enrolledExpired);
    expect(retryExpired.statusCode).toBe(401);
    expect(retryExpired.json().code).toBe('TOKEN_REUSE_DETECTED');
    expect(kv.get(`agy:revoked:device:${enrolledExpired.deviceId}`)).toBe('1');

    const expAfterRevoke = await refreshWith(e2, enrolledExpired);
    expect(expAfterRevoke.statusCode).toBe(401);
    expect(expAfterRevoke.json().code).toBe('DEVICE_REVOKED');

    // Wrong device key presenting prev refresh token immediately revokes family
    const enrolled2 = await enrollViaStartApproveComplete(built, admin, { deviceName: 'Laptop 2' });
    const otherKey = await makeDeviceKeyPair();
    const rotOk = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: {
        dpop: await signDpop({
          privateKey: enrolled2.privateKey,
          publicJwk: enrolled2.publicJwk,
          method: 'POST',
          url: 'https://portal.acme.test/api/v1/broker/token',
        }),
      },
      payload: { deviceId: enrolled2.deviceId, refreshToken: enrolled2.refreshToken },
    });
    expect(rotOk.statusCode).toBe(200);
    const wrongKeyRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: {
        dpop: await signDpop({
          privateKey: otherKey.privateKey,
          publicJwk: otherKey.publicJwk,
          method: 'POST',
          url: 'https://portal.acme.test/api/v1/broker/token',
        }),
      },
      payload: { deviceId: enrolled2.deviceId, refreshToken: enrolled2.refreshToken },
    });
    expect(wrongKeyRes.statusCode).toBe(401);
    expect(wrongKeyRes.json().code).toBe('TOKEN_REUSE_DETECTED');
  });

  it('Item #13: enforces 30-day max enrollment lifetime for external providers without directory sync or SCIM', async () => {
    const { built, sqlitePath } = await createTestApp();
    const { org, buA, teamA } = await createOrgAndTwoBus(built);
    await built.services.repo.upsertOpsSettings({ brokerRefreshTokenTtlDays: 14 });

    const samlNoScim = await built.services.repo.createIdpSource({
      name: 'SAML Without SCIM',
      provider: 'saml_sso',
      enabled: true,
      isPrimary: true,
      priority: 10,
      autoOffboardEnabled: true,
    });
    const samlWithScim = await built.services.repo.createIdpSource({
      name: 'SAML With SCIM',
      provider: 'saml_sso',
      enabled: true,
      isPrimary: false,
      priority: 20,
      scimEnabled: true,
    });
    await built.services.repo.setIdpSourceScimTokenHash(
      samlWithScim.sourceId,
      crypto.createHash('sha256').update('scim-bearer-test').digest('hex'),
    );
    const gcpSource = await built.services.repo.createIdpSource({
      name: 'Google Cloud Identity',
      provider: 'gcp_cloud_identity',
      enabled: true,
      isPrimary: false,
      priority: 30,
      autoOffboardEnabled: true,
    });

    const mkUser = (
      email: string,
      idpProvider: User['idpProvider'],
      authoritativeSourceId: string | null,
    ) =>
      built.services.repo.createUser({
        email,
        displayName: email,
        orgId: org.orgId,
        buId: buA.buId,
        teamId: teamA.teamId,
        role: 'developer',
        status: 'active',
        idpProvider,
        idpSubject: `sub:${email}`,
        authoritativeSourceId,
      });

    const samlUser = await mkUser('saml@acme.test', 'saml_sso', samlNoScim.sourceId);
    const samlScimUser = await mkUser('saml-scim@acme.test', 'saml_sso', samlWithScim.sourceId);
    const gcpUser = await mkUser('gcp@acme.test', 'gcp_cloud_identity', gcpSource.sourceId);
    const localUser = await mkUser('local@acme.test', 'standalone_local', null);

    const setCreatedDaysAgo = (deviceId: string, daysAgo: number) => {
      const createdAt = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
      const futureExpiry = new Date(Date.now() + 20 * 86_400_000).toISOString();
      const db = new DatabaseSync(sqlitePath);
      db.prepare(
        'UPDATE enrolled_devices SET created_at = ?, refresh_expires_at = ? WHERE device_id = ?',
      ).run(createdAt, futureExpiry, deviceId);
      db.close();
      return createdAt;
    };

    const doRefresh = async (dev: Awaited<ReturnType<typeof enrollViaStartApproveComplete>>) =>
      built.app.inject({
        method: 'POST',
        url: '/api/v1/broker/token',
        headers: {
          dpop: await signDpop({
            privateKey: dev.privateKey,
            publicJwk: dev.publicJwk,
            method: 'POST',
            url: 'https://portal.acme.test/api/v1/broker/token',
          }),
        },
        payload: { deviceId: dev.deviceId, refreshToken: dev.refreshToken },
      });

    // SAML without SCIM at day 20 with 14-day TTL -> succeeds, clamped to createdAt + 30d
    const samlDev20 = await enrollViaStartApproveComplete(built, samlUser);
    const created20 = setCreatedDaysAgo(samlDev20.deviceId, 20);
    const res20 = await doRefresh(samlDev20);
    expect(res20.statusCode, res20.body).toBe(200);
    const stored20 = (await built.services.repo.getEnrolledDevice(samlDev20.deviceId))!;
    const expectedMaxMs = Date.parse(created20) + 30 * 86_400_000;
    expect(Date.parse(stored20.refreshExpiresAt)).toBe(expectedMaxMs);

    // SAML without SCIM at day 31 -> 401 DEVICE_REAUTH_REQUIRED, refreshTokenHash unchanged
    const samlDev31 = await enrollViaStartApproveComplete(built, samlUser);
    setCreatedDaysAgo(samlDev31.deviceId, 31);
    const hashBefore = (await built.services.repo.getEnrolledDevice(samlDev31.deviceId))!
      .refreshTokenHash;
    const res31 = await doRefresh(samlDev31);
    expect(res31.statusCode).toBe(401);
    expect(res31.json()).toEqual({
      code: 'DEVICE_REAUTH_REQUIRED',
      error:
        'Your sign-in has reached the 30-day limit for this identity provider. Please sign in again with your company account.',
    });
    expect((await built.services.repo.getEnrolledDevice(samlDev31.deviceId))!.refreshTokenHash).toBe(
      hashBefore,
    );

    // SAML with SCIM, GCP Cloud Identity with autoOffboard, and standalone_local all refresh past 30d
    for (const user of [samlScimUser, gcpUser, localUser]) {
      const dev = await enrollViaStartApproveComplete(built, user);
      setCreatedDaysAgo(dev.deviceId, 45);
      const res = await doRefresh(dev);
      expect(res.statusCode, `expected 200 for ${user.email}: ${res.body}`).toBe(200);
    }
  });

  it('A3 server wiring: injects bqTelemetry into BudgetEngine and manages BudgetSnapshotService lifecycle', async () => {
    const startSpy = vi.spyOn(BudgetSnapshotService.prototype, 'start');
    const stopSpy = vi.spyOn(BudgetSnapshotService.prototype, 'stop');

    const getScopeSpendSummary = vi.fn(async () => ({
      monthlyByUser: new Map(),
      dailyByUser: new Map<string, number>(),
      monthlyByTeam: new Map(),
      monthlyByBu: new Map(),
      monthlyByOrg: new Map(),
    }));
    const fakeBq = {
      isFinOpsEnabled: true,
      isToolUsageEnabled: false,
      finopsProjectId: null,
      cacheEpoch: 1,
      getScopeSpendSummary,
    } as unknown as BigQueryTelemetryService;

    // In nodeEnv=test, BudgetSnapshotService is NOT started, while bqTelemetry IS passed to BudgetEngine
    const { built: testBuilt } = await createTestApp(
      { nodeEnv: 'test' },
      { bqTelemetry: fakeBq },
    );
    expect(startSpy).not.toHaveBeenCalled();
    await testBuilt.services.budgetEngine.warmRedisSpendFromSql();
    expect(getScopeSpendSummary).toHaveBeenCalled();

    // In nodeEnv=development without DISABLE_BUDGET_SNAPSHOT, start() runs and stop() runs on close
    const prevMaint = process.env.DISABLE_IN_PROCESS_MAINTENANCE;
    const prevSnap = process.env.DISABLE_BUDGET_SNAPSHOT;
    delete process.env.DISABLE_IN_PROCESS_MAINTENANCE;
    delete process.env.DISABLE_BUDGET_SNAPSHOT;
    try {
      const { built: devBuilt } = await createTestApp({ nodeEnv: 'development' });
      expect(startSpy).toHaveBeenCalledTimes(1);
      await devBuilt.app.close();
      activeApps.pop();
      expect(stopSpy).toHaveBeenCalled();

      // DISABLE_IN_PROCESS_MAINTENANCE=true (set on Cloud Run) still starts BudgetSnapshotService
      process.env.DISABLE_IN_PROCESS_MAINTENANCE = 'true';
      startSpy.mockClear();
      const { built: maintDisabledBuilt } = await createTestApp({ nodeEnv: 'development' });
      expect(startSpy).toHaveBeenCalledTimes(1);
      await maintDisabledBuilt.app.close();
      activeApps.pop();

      // With DISABLE_BUDGET_SNAPSHOT=true, start() is skipped even when nodeEnv !== test
      process.env.DISABLE_BUDGET_SNAPSHOT = 'true';
      startSpy.mockClear();
      await createTestApp({ nodeEnv: 'development' });
      expect(startSpy).not.toHaveBeenCalled();
    } finally {
      if (prevMaint === undefined) delete process.env.DISABLE_IN_PROCESS_MAINTENANCE;
      else process.env.DISABLE_IN_PROCESS_MAINTENANCE = prevMaint;
      if (prevSnap === undefined) delete process.env.DISABLE_BUDGET_SNAPSHOT;
      else process.env.DISABLE_BUDGET_SNAPSHOT = prevSnap;
    }
  });
});
